import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { MonitorError, scopeSchema } from "../../../src/protocol.js";
import type { Store } from "../../../src/store.js";
import { clientKey } from "../../../src/rate-limit.js";
import { audit } from "../integration/schema.js";
import {
  opaque,
  digest,
  noVerifier,
  outdated,
  passwordHash,
  passwordMatches,
  unseal,
  validStep,
  recoveryHash,
  type Lane,
} from "./crypto.js";

export type Role = "Owner" | "Admin" | "Viewer";
export type User = {
  id: string;
  username: string;
  password: string;
  role: Role;
  scopes: string;
  enabled: number;
  auth_version: number;
  must_change: number;
  totp: string | null;
  recovery: string;
  last_step: number;
  created: number;
  changed: number;
};
type Session = {
  id: string;
  user_id: string;
  auth_version: number;
  csrf: string;
  verified: number;
  created: number;
  touched: number;
  expires: number;
  enrollment: string | null;
  /** 1 for a pending session started from a known device (see `newSession`). */
  device: number;
};
export const passwordSchema = z.string().min(12).max(256);
export const usernameSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/);
export const scopeList = z.array(scopeSchema).max(100);
export function safeUser(user: User) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    scopes: scopeList.parse(JSON.parse(user.scopes)),
    enabled: Boolean(user.enabled),
    mfa: Boolean(user.totp),
    created: user.created,
  };
}
/** Failures on an attempt row are forgotten after this much quiet time. */
const attemptQuietMs = 900000;
/**
 * Wait after the latest failure once a gate's `free` failures are used up:
 * 30 s, doubling per further failure, capped at the quiet period. The waits
 * run 30 s, 1, 2, 4 and 8 minutes, then 15 minutes for every further
 * failure, so the worst case is 15 minutes after the latest admitted failure
 * on a gate (by then the row is forgotten unless another failure was
 * admitted). Refused attempts are not failures and never extend a wait, so
 * every wait expires.
 */
function backoff(failures: number, free: number) {
  return failures < free
    ? 0
    : Math.min(attemptQuietMs, 30000 * 2 ** (failures - free));
}
/** A throttle row and the failures it allows before it holds anyone back. */
export type Gate = { id: string; free: number };
/** Stored id of an attempt row. Parts are keyed digests, so the table holds no usernames or addresses. */
export const attemptKey = (...parts: string[]) => parts.map(digest).join("/");
/** One account, whatever case the username was typed in. */
export const accountKey = (username: string) =>
  "login:" + username.trim().toLowerCase();
/** Failed logins on one account, from all addresses, that put it under pressure. */
export const accountPressure = 30;
/**
 * The network around a client address group (see `clientKey`): IPv4 by /24,
 * IPv6 by /48, the range one carrier-grade NAT, office, VPN exit or routed
 * IPv6 customer usually holds.
 */
export function networkKey(address: string) {
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(address);
  if (v4) return v4[1] + ".0/24";
  const v6 = /^([0-9a-f]+:[0-9a-f]+:[0-9a-f]+):[0-9a-f]+::\/64$/.exec(address);
  return v6 ? v6[1] + "::/48" : address;
}
/**
 * Failed logins from one network (see `networkKey`), across accounts and
 * addresses, after which its password checks are shaped: they run one at a
 * time in the password pool (see `Lane`). A network is only ever slowed,
 * never refused by a throttle, because unrelated people share one (a
 * carrier-grade NAT, an office, a VPN, a mobile carrier).
 */
export const networkShaping = 20;
/**
 * The address group behind a client address group (see `clientKey`) that
 * takes turns in its network's clean lane (see `loginThrottle`): the exact
 * IPv4 address, or the IPv6 /56 around a client /64. A /24 holds 256 of them
 * and a /48 holds 256 /56s.
 */
export function addressGroup(address: string) {
  const v6 = /^([0-9a-f]+:[0-9a-f]+:[0-9a-f]+):([0-9a-f]+)::\/64$/.exec(
    address,
  );
  return v6
    ? `${v6[1]}:${(parseInt(v6[2], 16) & 0xff00).toString(16)}::/56`
    : address;
}
/**
 * Clean-lane turns per address group (see `addressGroup`): at most `per` in
 * any `everyMs`, so a network's 256 groups put at most 512 checks in its
 * clean lane in six minutes, about 1.4 a second, whatever the outcome (see
 * `loginThrottle`). For IPv6 the turns belong to the whole /56: everyone's
 * sign-ins and failures in it count, including other subscribers' where a
 * carrier hands out /64s from a shared /56. `groups` bounds the memory; past it the group with the
 * oldest latest turn is forgotten (in-use entries go only when more than 64
 * networks' worth of groups take turns within `everyMs`). The window follows
 * the cost of a check: a quarter of the pool must stay above that rate,
 * also on two cores (about six checks a second in all).
 */
export const cleanTurns = { per: 2, everyMs: 360000, groups: 16384 };
/**
 * An IPv6 /56 with this many failed checks from the clean lane (one per /64,
 * since a /64 that failed is marked) sends its other /64s to the network lane
 * too, so a /48 puts at most about 1,000 failing checks in its clean lane per
 * 15 quiet minutes.
 */
export const cleanGroupFailures = 4;
/**
 * Pending (password-only) sessions kept per user and device kind (see
 * `newSession`). The session capacity of 1000 relies on it: with the 100-user
 * limit, 8 verified and this many known-device pending sessions per user keep
 * the trusted rows below 1000, so pending floods never refuse a verified or
 * known-device sign-in. Raising any of the three numbers breaks that bound.
 */
export const pendingSessions = 2;
/**
 * Throttle for a password check (login or current-password confirmation).
 *
 * Only two gates ever refuse (`429 auth_rate_limit`), each with the bounded
 * backoff of `backoff`: the (account, client address group) pair, so failures
 * from one address never lock the account for anyone else, and the client
 * address group across accounts, so one address cannot spray many accounts.
 * The client address group is the exact address (IPv4, or an IPv6 /64; see
 * `clientKey`). While an account is under pressure (`accountPressure`
 * failures from all addresses) an address that already failed on it backs off
 * from its first failure instead of after five; a correct password from an
 * address that has not failed on it is still checked.
 *
 * Networks are never refused. A network with `networkShaping` failures with
 * no 15-minute quiet gap between them is shaped in the password pool
 * instead (one check at a time). Every check picks one of three lanes in the
 * pool (see `Lane`) before the password is known to be right or wrong:
 *
 * - a request carrying a known-device cookie for this user (see
 *   `Identity.knownDevice`) queues in that user's device lane, not shaped.
 *   Device lanes get every other turn of the pool;
 * - otherwise, a request from an address (IPv4 address, IPv6 /64) with no
 *   failed check for 15 quiet minutes and none still running (an IPv6 /64 also needs fewer than
 *   `cleanGroupFailures` such failures in its /56), whose address group
 *   still has a clean turn (see `cleanTurns`), queues in its network's clean
 *   lane, not shaped. The turn is spent whatever the outcome, and given back
 *   only if the pool refuses the check as busy. A network's groups so put at
 *   most about 1.4 checks a second in that lane, valid passwords included,
 *   well below what the lane gets of the pool while it waits (one turn in
 *   every round, at least a third of the pool against one network's
 *   flood, or a quarter while known devices keep signing in too), so no
 *   flood from one network keeps it full: turns saved up and spent at once
 *   fill it only until they run out;
 * - otherwise it queues in its network's lane, shaped once the network has
 *   `networkShaping` failures (see above).
 *
 * Every failure marks its address for the quiet period, held against
 * eviction from the first failure. All lanes still pass both gates and MFA.
 */
export function loginThrottle(
  identity: Identity,
  request: FastifyRequest,
  username: string,
  user: User | undefined,
) {
  const account = attemptKey(accountKey(username)),
    address = clientKey(request.ip),
    pair = attemptKey(accountKey(username), "ip:" + address),
    network = "net:" + networkKey(address),
    group = addressGroup(address),
    // The address's mark and, for IPv6, its /56's clean-lane failures. For
    // IPv4 the group is the address, so both are one row.
    marked = attemptKey("failed:" + address),
    groupFailed = attemptKey("failed:" + group);
  const pressured = identity.failures(account) >= accountPressure;
  let lane: Lane;
  if (user && identity.knownDevice(request, user))
    lane = { key: "device:" + user.id, known: true };
  else {
    const refund =
      !identity.failures(marked) &&
      // A check already running from this address goes first: until its
      // mark lands, a second one waits in the network's lane.
      !identity.running(marked) &&
      (group === address || identity.failures(groupFailed) < cleanGroupFailures)
        ? identity.cleanTurn(group)
        : undefined;
    lane = refund
      ? { key: "clean:" + network, refused: refund }
      : {
          key: network,
          shaped: identity.failures(attemptKey(network)) >= networkShaping,
        };
  }
  return {
    gates: [
      { id: pair, free: pressured ? 1 : 5 },
      { id: attemptKey("ip:" + address), free: 20 },
    ],
    reset: [pair],
    counted: [
      { id: account, free: accountPressure },
      { id: attemptKey(network), free: networkShaping },
      // Held from the first failure, so a flood cannot evict it early.
      { id: marked, free: 1 },
      // An IPv6 /64's failure from the clean lane also counts on its /56.
      ...(lane.refused && group !== address
        ? [{ id: groupFailed, free: 1 }]
        : []),
    ],
    lane,
  };
}
/** One cookie's value from the request, if present. */
function cookieValue(request: FastifyRequest, name: string) {
  return request.headers.cookie
    ?.split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith(name + "="))
    ?.slice(name.length + 1);
}
export class Identity {
  readonly cookie: string;
  /** Known-device cookie (see `knownDevice`). */
  readonly deviceCookie: string;
  private readonly deviceKey: Buffer;
  constructor(
    readonly store: Store,
    readonly key: Buffer,
    readonly origin: string,
    readonly attemptCapacity = 10000,
  ) {
    const https = origin.startsWith("https:");
    this.cookie = https ? "__Host-pulserill" : "pulserill-local";
    this.deviceCookie = https
      ? "__Host-pulserill-device"
      : "pulserill-local-device";
    this.deviceKey = createHmac("sha256", key)
      .update("pulserill:known-device:v1")
      .digest();
  }
  originCheck(request: FastifyRequest) {
    if (
      request.headers.origin !== this.origin ||
      request.headers["sec-fetch-site"] === "cross-site"
    )
      throw new MonitorError(403, "origin_denied");
    if (!request.headers["content-type"]?.startsWith("application/json"))
      throw new MonitorError(415, "json_required");
  }
  read(request: FastifyRequest, verified = true) {
    const token = cookieValue(request, this.cookie);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new MonitorError(401, "session_expired");
    const session = this.store.one<Session>(
      "SELECT * FROM console_sessions WHERE id=?",
      digest(token),
    );
    const user =
      session &&
      this.store.one<User>(
        "SELECT * FROM console_users WHERE id=?",
        session.user_id,
      );
    const now = Date.now();
    if (
      !session ||
      !user?.enabled ||
      session.auth_version !== user.auth_version ||
      session.expires <= now ||
      session.touched + 1800000 <= now ||
      (verified && (!session.verified || !user.totp || user.must_change))
    )
      throw new MonitorError(401, "session_expired");
    return { session, user };
  }
  mutation(request: FastifyRequest, role: Role | "write" = "write") {
    this.originCheck(request);
    const context = this.read(request);
    if (request.headers["x-csrf-token"] !== context.session.csrf)
      throw new MonitorError(403, "csrf_denied");
    if (
      (role === "Owner" && context.user.role !== "Owner") ||
      (role === "write" && context.user.role === "Viewer")
    )
      throw new MonitorError(403, "role_denied");
    // Only explicit, CSRF-protected activity extends idle time. Background GETs,
    // SSE frames, reconnects and freshness polling cannot keep an idle login alive.
    const now = Date.now();
    if (context.session.touched + 60000 <= now) {
      this.store.run(
        "UPDATE console_sessions SET touched=? WHERE id=?",
        now,
        context.session.id,
      );
      context.session.touched = now;
    }
    return context;
  }
  scope(user: User, scope: { app: string; environment: string }) {
    if (user.role === "Owner") return;
    if (
      !scopeList
        .parse(JSON.parse(user.scopes))
        .some(
          (allowed) =>
            allowed.app === scope.app &&
            allowed.environment === scope.environment,
        )
    )
      throw new MonitorError(403, "scope_denied");
  }
  setCookie(
    reply: FastifyReply,
    token: string,
    seconds: number,
    name = this.cookie,
  ) {
    reply.header(
      "Set-Cookie",
      `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${this.origin.startsWith("https:") ? "; Secure" : ""}`,
    );
  }
  private deviceMac(user: User, device: string) {
    return createHmac("sha256", this.deviceKey)
      .update(`${user.id}:${user.auth_version}:${device}`)
      .digest("base64url");
  }
  /**
   * Marks this browser as a known device of `user` after a fully verified
   * login (password and MFA): a random device id and a MAC over (user id,
   * auth version, device id), kept for a year. Nothing is stored server-side;
   * changing the user's auth version (password change, recovery, authority
   * change) invalidates every such cookie.
   */
  rememberDevice(reply: FastifyReply, user: User) {
    const device = randomBytes(16).toString("base64url");
    this.setCookie(
      reply,
      `${device}.${this.deviceMac(user, device)}`,
      31536000,
      this.deviceCookie,
    );
  }
  /**
   * The device id when the request carries a known-device cookie (see
   * `rememberDevice`) for `user` at its current auth version. A known device
   * only gets the user's device lane in the password pool (one per user,
   * however many cookies they collect; see `loginThrottle`); it passes the
   * same throttle gates and MFA as anyone.
   */
  knownDevice(request: FastifyRequest, user: User) {
    const match = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(
      cookieValue(request, this.deviceCookie) ?? "",
    );
    return match &&
      timingSafeEqual(
        Buffer.from(this.deviceMac(user, match[1])),
        Buffer.from(match[2]),
      )
      ? match[1]
      : undefined;
  }
  /**
   * Starts a session: verified after MFA, otherwise pending (password only).
   * Each kind is capped per user and a new session displaces only the oldest
   * of its own kind, so a password step never ends a verified session: at
   * most eight verified sessions, and `pendingSessions` pending ones per
   * device kind, so password-only logins from unknown devices (anyone with
   * the password) never displace a pending session started from one of the
   * user's known devices (`knownDevice`). Verified and known-device pending
   * sessions are refused for capacity only past 1000 of their own (which 100
   * users cannot reach); other pending ones once the table holds 1000 rows.
   */
  newSession(
    user: User,
    reply: FastifyReply,
    verified = false,
    knownDevice = false,
  ) {
    const token = opaque(),
      now = Date.now(),
      ttl = verified ? 43200000 : 300000,
      device = Number(!verified && knownDevice),
      trusted = verified || knownDevice,
      // The user's sessions of the new one's kind.
      kind = verified
        ? "user_id=? AND verified=1"
        : `user_id=? AND verified=0 AND device=${device}`;
    this.store.transaction(() => {
      this.store.run(
        "DELETE FROM console_sessions WHERE expires<? OR touched<?",
        now,
        now - 1800000,
      );
      this.store.run(
        `DELETE FROM console_sessions WHERE ${kind} AND id NOT IN (SELECT id FROM console_sessions WHERE ${kind} ORDER BY created DESC, rowid DESC LIMIT ?)`,
        user.id,
        user.id,
        verified ? 7 : pendingSessions - 1,
      );
      if (
        (this.store.one<{ n: number }>(
          trusted
            ? "SELECT count(*) AS n FROM console_sessions WHERE verified=1 OR device=1"
            : "SELECT count(*) AS n FROM console_sessions",
        )?.n ?? 0) >= 1000
      )
        throw new MonitorError(429, "session_capacity");
      this.store.run(
        "INSERT INTO console_sessions(id,user_id,auth_version,csrf,verified,created,touched,expires,device) VALUES(?,?,?,?,?,?,?,?,?)",
        digest(token),
        user.id,
        user.auth_version,
        opaque(),
        Number(verified),
        now,
        now,
        now + ttl,
        device,
      );
    });
    this.setCookie(reply, token, ttl / 1000);
    return this.store.one<Session>(
      "SELECT * FROM console_sessions WHERE id=?",
      digest(token),
    )!;
  }
  // Credential checks currently running in this process, per attempt row id
  // (gates and counted rows alike; see `guard`).
  private readonly inflight = new Map<string, number>();
  /** Credential checks running in this process that count on row `id`. */
  running(id: string) {
    return this.inflight.get(id) ?? 0;
  }
  // Clean-lane turns taken per address group, oldest latest turn first
  // (see `cleanTurns`).
  private readonly turns = new Map<string, number[]>();
  /**
   * Takes one of `group`'s clean-lane turns (see `cleanTurns`) and returns a
   * function that gives it back, or nothing when the group has none left.
   */
  cleanTurn(group: string) {
    const now = Date.now(),
      taken = this.turns.get(group) ?? [];
    while (taken.length && taken[0] <= now - cleanTurns.everyMs) taken.shift();
    if (taken.length >= cleanTurns.per) return undefined;
    taken.push(now);
    this.turns.delete(group);
    this.turns.set(group, taken);
    if (this.turns.size > cleanTurns.groups)
      this.turns.delete(this.turns.keys().next().value!);
    return () => {
      const index = taken.indexOf(now);
      if (index >= 0) taken.splice(index, 1);
    };
  }
  // Row count past which eviction is next tried (see `guard`): once per
  // tenth of the capacity in new rows, not on every failure.
  private evictAt = 0;
  /** Recorded failures for one attempt row id (see `attemptKey`). */
  failures(id: string) {
    return (
      this.store.one<{ failures: number }>(
        "SELECT failures FROM console_attempts WHERE key=? AND window>=?",
        id,
        Date.now() - attemptQuietMs,
      )?.failures ?? 0
    );
  }
  /**
   * Runs one credential check under failure throttling with backoff.
   *
   * Each gate allows `free` failures; after that every further attempt waits
   * (see `backoff`) after the latest failure. Refused attempts are not
   * failures and never extend a wait. In-flight checks count toward `free`,
   * and a gate past it admits one check at a time, so parallel guesses cannot
   * skip the backoff. Only `invalid_credentials` is recorded, on the gates and
   * on the `counted` rows (counters others read, such as account pressure);
   * on success the `reset` rows are cleared (never the client address gate,
   * so one valid account cannot launder another account's guesses).
   *
   * The table is bounded. Rows that hold nobody back are kept to
   * `attemptCapacity` (give or take a tenth): past it they are evicted,
   * fewest failures first, then oldest. A row that holds someone back (a gate
   * inside its backoff, a counter at its threshold, an address's failed row
   * from its first failure) is never evicted and does not count toward the
   * capacity, so neither a flood of fresh rows nor a pile of held ones can
   * reset a throttled address or account, make an address clean again or
   * force out a gate's rows before their threshold. Held rows are made only
   * by failed checks (from its first failure an address's failed row, and
   * the pair row while the account is under pressure; the others only past
   * their free failures) and are deleted 15 quiet minutes after their latest
   * failure. A failed check touches five rows (six for an IPv6 check from
   * the clean lane, seven with `confirmPassword`'s session row), so the real
   * bound is `attemptCapacity` plus a tenth, plus seven rows per failed check of the
   * last 15 minutes (about one per check in a flood of fresh addresses and
   * usernames). Expiry reads the `window` index; the held/free split and
   * eviction read the `hold` index. A full table never refuses anyone.
   */
  async guard<T>(
    gates: Gate[],
    check: () => T | Promise<T>,
    reset: string[],
    counted: Gate[] = [],
  ): Promise<T> {
    const now = Date.now();
    this.store.transaction(() => {
      this.store.run(
        "DELETE FROM console_attempts WHERE window<?",
        now - attemptQuietMs,
      );
      for (const { id, free } of gates) {
        const row = this.store.one<{ failures: number; window: number }>(
          "SELECT failures, window FROM console_attempts WHERE key=?",
          id,
        );
        const failures = row?.failures ?? 0,
          running = this.inflight.get(id) ?? 0;
        if (
          failures + running >= free &&
          (running > 0 || now < (row?.window ?? 0) + backoff(failures, free))
        )
          throw new MonitorError(429, "auth_rate_limit");
      }
    });
    const ids = [...gates, ...counted].map((gate) => gate.id);
    for (const id of ids)
      this.inflight.set(id, (this.inflight.get(id) ?? 0) + 1);
    try {
      const result = await check();
      for (const id of reset)
        this.store.run("DELETE FROM console_attempts WHERE key=?", id);
      return result;
    } catch (error) {
      if (error instanceof MonitorError && error.code === "invalid_credentials")
        this.store.transaction(() => {
          const now = Date.now();
          const record = ({ id, free }: Gate, counter: boolean) => {
            const { failures } = this.store.one<{ failures: number }>(
              "INSERT INTO console_attempts(key,window,failures,hold) VALUES(?,?,1,0) ON CONFLICT(key) DO UPDATE SET failures=failures+1, window=excluded.window RETURNING failures",
              id,
              now,
            )!;
            this.store.run(
              "UPDATE console_attempts SET hold=? WHERE key=?",
              failures < free
                ? 0
                : now + (counter ? attemptQuietMs : backoff(failures, free)),
              id,
            );
          };
          for (const gate of gates) record(gate, false);
          for (const counter of counted) record(counter, true);
          // The capacity bounds the rows that hold nobody back. Held rows
          // are never evicted and do not count, so a table full of them
          // cannot force out the rows that are still counting toward a gate.
          // count(*) is cheap; the held/free split and eviction read the
          // `hold` index, and only once per tenth of the capacity in new
          // rows, when that eviction also frees a tenth more than needed.
          const rows =
              this.store.one<{ n: number }>(
                "SELECT count(*) AS n FROM console_attempts",
              )?.n ?? 0,
            slack = Math.ceil(this.attemptCapacity / 10);
          this.evictAt = Math.min(this.evictAt, rows + slack);
          if (rows > this.attemptCapacity && rows > this.evictAt) {
            const free =
              this.store.one<{ n: number }>(
                "SELECT count(*) AS n FROM console_attempts WHERE hold<=?",
                now,
              )?.n ?? 0;
            const evicted =
              free > this.attemptCapacity
                ? this.store.run(
                    "DELETE FROM console_attempts WHERE key IN (SELECT key FROM console_attempts WHERE hold<=? ORDER BY failures, window LIMIT ?)",
                    now,
                    free - this.attemptCapacity + slack,
                  ).changes
                : 0;
            this.evictAt = rows - evicted + slack;
          }
        });
      throw error;
    } finally {
      for (const id of ids) {
        const count = this.inflight.get(id)! - 1;
        if (count) this.inflight.set(id, count);
        else this.inflight.delete(id);
      }
    }
  }
  /**
   * Checks the password of a signed-in user before a sensitive change, under
   * the same throttle as login plus a gate on the session itself, so a stolen
   * cookie cannot guess from many addresses. A wrong password is 403, not
   * 401, so it never reads as an expired session.
   */
  async confirmPassword(
    request: FastifyRequest,
    { user, session }: { user: User; session: Session },
    password: string,
  ) {
    const login = loginThrottle(this, request, user.username, user),
      confirm = attemptKey("confirm:" + session.id);
    try {
      await this.guard(
        [...login.gates, { id: confirm, free: 5 }],
        () => this.verifyPassword(user, password, login.lane),
        [...login.reset, confirm],
        login.counted,
      );
    } catch (error) {
      if (error instanceof MonitorError && error.code === "invalid_credentials")
        throw new MonitorError(403, "current_password_invalid");
      throw error;
    }
  }
  secondFactor(user: User, code: string) {
    if (!user.totp) throw new MonitorError(401, "mfa_required");
    const step = validStep(
      unseal(user.totp, this.key, user.id),
      code,
      user.last_step,
    );
    if (step !== null) {
      const update = this.store.run(
        "UPDATE console_users SET last_step=? WHERE id=? AND last_step<?",
        step,
        user.id,
        step,
      );
      if (!update.changes) throw new MonitorError(401, "invalid_credentials");
      return;
    }
    const codes: string[] = JSON.parse(user.recovery);
    const hash = recoveryHash(code, this.key),
      index = codes.indexOf(hash);
    if (index < 0) throw new MonitorError(401, "invalid_credentials");
    codes.splice(index, 1);
    const update = this.store.run(
      "UPDATE console_users SET recovery=? WHERE id=? AND recovery=?",
      JSON.stringify(codes),
      user.id,
      user.recovery,
    );
    if (!update.changes) throw new MonitorError(401, "invalid_credentials");
    audit(this.store, user.id, "recovery_code_used", user.id);
  }
  /** `lane` is where the check queues in the password pool (see `Lane`). */
  async verifyPassword(user: User | undefined, password: string, lane?: Lane) {
    // Same-cost verifier on nonexistent accounts; never disclose account existence.
    if (
      !(await passwordMatches(password, user?.password ?? noVerifier, lane)) ||
      !user?.enabled
    )
      throw new MonitorError(401, "invalid_credentials");
    const current = this.store.one<User>(
      "SELECT * FROM console_users WHERE id=?",
      user.id,
    );
    // Every change of a password, role or access raises the auth version.
    // `upgradeVerifier` does not: it stores the same password.
    if (!current?.enabled || current.auth_version !== user.auth_version)
      throw new MonitorError(401, "invalid_credentials");
    return current;
  }
  /**
   * Replaces a verifier from an older release, once its password is known to
   * be right. Never fails the sign-in: if the password pool is busy, the next
   * sign-in tries again.
   */
  async upgradeVerifier(user: User, password: string) {
    if (!outdated(user.password)) return;
    try {
      this.store.run(
        "UPDATE console_users SET password=? WHERE id=? AND password=?",
        await passwordHash(password),
        user.id,
        user.password,
      );
    } catch {
      /* Optional; see above. */
    }
  }
}
export async function createUser(
  store: Store,
  username: string,
  password: string,
  role: Role,
  scopes: { app: string; environment: string }[],
  temporary = false,
  authorize?: () => void,
  actor = "local-operator",
) {
  usernameSchema.parse(username);
  passwordSchema.parse(password);
  scopeList.parse(scopes);
  const verifier = await passwordHash(password),
    now = Date.now(),
    id = randomUUID();
  store.transaction(() => {
    authorize?.();
    if (store.one("SELECT id FROM console_users WHERE username=?", username))
      throw new MonitorError(409, "username_unavailable");
    if (
      (store.one<{ n: number }>("SELECT count(*) AS n FROM console_users")?.n ??
        0) >= 100
    )
      throw new MonitorError(409, "user_limit");
    store.run(
      "INSERT INTO console_users(id,username,password,role,scopes,must_change,created,changed) VALUES(?,?,?,?,?,?,?,?)",
      id,
      username,
      verifier,
      role,
      JSON.stringify(scopes),
      Number(temporary),
      now,
      now,
    );
    audit(store, actor, "user_created", id, { role, scopes });
  });
  return store.one<User>("SELECT * FROM console_users WHERE id=?", id)!;
}
