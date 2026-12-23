import { test } from "node:test";
import assert from "node:assert/strict";
import { harness, holdMinute, testPassword } from "./harness.js";
import {
  noVerifier,
  passwordMatches,
  totp,
  unseal,
} from "../server/auth/crypto.js";
import {
  Identity,
  accountKey,
  accountPressure,
  attemptKey,
  cleanGroupFailures,
  cleanTurns,
  loginThrottle,
  networkShaping,
  type User,
} from "../server/auth/identity.js";
import { recoverOperator } from "../server/bootstrap/service.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Store } from "../../src/store.js";
import { MonitorError } from "../../src/protocol.js";
import { migrateConsole } from "../server/integration/schema.js";

type Harness = Awaited<ReturnType<typeof harness>>;

const login = (
  h: Harness,
  username: string,
  password: string,
  remoteAddress = "127.0.0.1",
  cookie?: string,
) =>
  h.app.inject({
    method: "POST",
    url: "/console/auth/login",
    remoteAddress,
    headers: { origin: h.origin, ...(cookie ? { cookie } : {}) },
    payload: { username, password },
  });
const status = async (...args: Parameters<typeof login>) =>
  (await login(...args)).statusCode;
const row = (h: Harness, ...parts: string[]) =>
  h.store.one<{ failures: number; window: number }>(
    "SELECT failures, window FROM console_attempts WHERE key=?",
    attemptKey(...parts),
  );
const pair = (h: Harness, username: string, address: string) =>
  row(h, accountKey(username), "ip:" + address)?.failures;
const rows = (h: Harness) =>
  h.store.one<{ n: number }>("SELECT count(*) AS n FROM console_attempts")!.n;
/** The device id when `cookie` is a current known-device cookie of `userId` (the Owner by default). */
const knownDevice = (h: Harness, cookie: string, userId = h.owner.id) =>
  new Identity(
    h.store,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    h.origin,
  ).knownDevice(
    { headers: { cookie } } as FastifyRequest,
    h.store.one<User>("SELECT * FROM console_users WHERE id=?", userId)!,
  );
/** A new valid known-device cookie of `userId`, as a verified login would set. */
const mintDevice = (h: Harness, userId: string) => {
  let cookie = "";
  new Identity(
    h.store,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    h.origin,
  ).rememberDevice(
    {
      header: (_: string, value: string) => (cookie = value.split(";")[0]),
    } as unknown as FastifyReply,
    h.store.one<User>("SELECT * FROM console_users WHERE id=?", userId)!,
  );
  return cookie;
};
/** Rows that still hold someone back (never evicted). */
const held = (h: Harness) =>
  h.store.one<{ n: number }>(
    "SELECT count(*) AS n FROM console_attempts WHERE hold>?",
    Date.now(),
  )!.n;
/** Moves every recorded failure, and every hold against eviction, this far into the past. */
const elapse = (h: Harness, ms: number) =>
  h.store.run(
    "UPDATE console_attempts SET window=window-?, hold=hold-?",
    ms,
    ms,
  );
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Tallies responses by status and error code. */
const tally = (
  seen: Record<string, number>,
  statusCode: number,
  body: string,
) => {
  const key =
    statusCode === 200
      ? "200"
      : `${statusCode}:${(JSON.parse(body) as { error: string }).error}`;
  seen[key] = (seen[key] ?? 0) + 1;
  return key;
};
/**
 * A flood of wrong logins with random usernames: `workers` loops, each
 * sending its next guess as soon as the previous one is answered, from
 * rotating addresses of one network. Runs until `stop()` is called.
 */
function flood(h: Harness, address: (i: number) => string, workers: number) {
  let stopped = false,
    next = 0;
  const seen: Record<string, number> = {};
  const done = Promise.all(
    Array.from({ length: workers }, async () => {
      while (!stopped) {
        const i = next++;
        const response = await login(h, `spray${i}`, "wrong", address(i));
        // A refused attacker retries at once (after a breath for the test).
        if (
          tally(seen, response.statusCode, response.body) !==
          "401:invalid_credentials"
        )
          await sleep(10);
      }
    }),
  );
  return {
    seen,
    checked: () => seen["401:invalid_credentials"] ?? 0,
    stop: async () => {
      stopped = true;
      await done;
      return seen;
    },
  };
}

test("successful logins never count toward the throttle", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 15; i++)
    assert.equal(await status(h, "owner", testPassword), 200);
  assert.equal(rows(h), 0);
});

test("failures from one address never lock out a correct password from a clean address, in any letter case (#64)", async (t) => {
  const h = await harness(t);
  const attacker = "203.0.113.1";
  const codes = [];
  for (let i = 0; i < 10; i++)
    codes.push(await status(h, i % 2 ? "OWNER" : "owner", "wrong", attacker));
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
  // Case variants are one account: the attacker's address stays throttled,
  // and refuses even the correct password, so it is no password oracle.
  assert.equal(pair(h, "owner", attacker), 5);
  const refused = await login(h, "Owner", testPassword, attacker);
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.json().error, "auth_rate_limit");
  // The owner, from anywhere else, signs in in any letter case.
  assert.equal(await status(h, "owner", testPassword, "198.51.100.7"), 200);
  assert.equal(await status(h, "OWNER", testPassword, "198.51.100.8"), 200);
  // Unknown accounts throttle the same way, so the throttle does not reveal
  // which accounts exist.
  const unknown = [];
  for (let i = 0; i < 10; i++)
    unknown.push(
      await status(h, i % 2 ? "NOBODY" : "nobody", "wrong", attacker),
    );
  assert.deepEqual(unknown, codes);
});

test("each failure past the free ones doubles the wait; refused attempts never extend it and quiet time forgets", async (t) => {
  const h = await harness(t);
  const address = "10.0.5.1";
  for (let i = 0; i < 5; i++)
    assert.equal(await status(h, "owner", "wrong", address), 401);
  assert.equal(await status(h, "owner", "wrong", address), 429);
  elapse(h, 29000);
  // Blocked attempts are not failures and do not move the window.
  const before = row(h, accountKey("owner"), "ip:" + address)!;
  for (let i = 0; i < 5; i++)
    assert.equal(await status(h, "owner", testPassword, address), 429);
  assert.deepEqual(row(h, accountKey("owner"), "ip:" + address), before);
  elapse(h, 1001);
  // 30 s after the fifth failure one more check is admitted.
  assert.equal(await status(h, "owner", "wrong", address), 401);
  assert.equal(pair(h, "owner", address), 6);
  // The sixth failure waits 60 s.
  elapse(h, 30001);
  assert.equal(await status(h, "owner", testPassword, address), 429);
  elapse(h, 30000);
  assert.equal(await status(h, "owner", "wrong", address), 401);
  // After 15 quiet minutes the failures are forgotten.
  elapse(h, 900001);
  assert.equal(await status(h, "owner", testPassword, address), 200);
  assert.equal(pair(h, "owner", address), undefined);
});

test("one address spraying many accounts is throttled; other addresses are not", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 20; i++)
    assert.equal(await status(h, `sprayed${i}`, "wrong", "10.0.4.1"), 401);
  assert.equal(await status(h, "owner", testPassword, "10.0.4.1"), 429);
  assert.equal(await status(h, "owner", testPassword, "10.0.4.2"), 200);
});

test("addresses in one IPv6 /64, and IPv4-mapped IPv6, are one client", async (t) => {
  const h = await harness(t);
  for (let i = 1; i <= 5; i++)
    assert.equal(await status(h, "owner", "wrong", `2001:db8:1:1::${i}`), 401);
  assert.equal(
    await status(h, "owner", testPassword, "2001:db8:1:1:ffff::99"),
    429,
  );
  assert.equal(await status(h, "owner", testPassword, "2001:db8:1:2::1"), 200);
  for (let i = 0; i < 5; i++)
    assert.equal(await status(h, "owner", "wrong", "::ffff:10.0.6.1"), 401);
  assert.equal(await status(h, "owner", testPassword, "10.0.6.1"), 429);
});

test("an account under distributed guessing still admits a correct password from a clean address; addresses that failed wait from their first failure", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < accountPressure; i++)
    assert.equal(await status(h, "owner", "wrong", `10.1.${i}.1`), 401);
  assert.equal(row(h, accountKey("owner"))?.failures, accountPressure);
  // A clean address is always checked.
  assert.equal(await status(h, "owner", testPassword, "10.9.9.9"), 200);
  // An address with one failure on this account now waits 30 s, even with
  // the correct password; a new address gets one guess, then waits.
  assert.equal(await status(h, "owner", testPassword, "10.1.0.1"), 429);
  assert.equal(await status(h, "owner", "wrong", "10.1.200.1"), 401);
  assert.equal(await status(h, "owner", "wrong", "10.1.200.1"), 429);
  elapse(h, 30001);
  assert.equal(await status(h, "owner", testPassword, "10.1.0.1"), 200);
  // Successes do not relieve the pressure for the guessers.
  assert.equal(row(h, accountKey("owner"))?.failures, accountPressure + 1);
});

test("while an account is under pressure, an address that failed on it waits from its first failure; its network is slowed, never refused", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < accountPressure; i++)
    assert.equal(await status(h, "owner", "wrong", `10.4.${i}.1`), 401);
  // Each /64 gets one guess, then waits.
  assert.equal(await status(h, "owner", "wrong", "2001:db8:aa:1::1"), 401);
  assert.equal(await status(h, "owner", "wrong", "2001:db8:aa:1::2"), 429);
  assert.equal(await status(h, "owner", "wrong", "2001:db8:aa:2::1"), 401);
  // A correct password from an address that has not failed on the account
  // is checked, inside a guessing /48 or /24 too (IPv4 /24s are only shaped).
  assert.equal(
    await status(h, "owner", testPassword, "2001:db8:aa:ffff::1"),
    200,
  );
  assert.equal(await status(h, "owner", testPassword, "10.4.0.99"), 200);
  // The address that failed waits 30 s, even with the correct password.
  assert.equal(await status(h, "owner", testPassword, "10.4.0.1"), 429);
  elapse(h, 30001);
  assert.equal(await status(h, "owner", testPassword, "10.4.0.1"), 200);
});

test("a flood of wrong guesses from many addresses delays a correct login instead of refusing it", async (t) => {
  const h = await harness(t);
  const flood = Array.from({ length: 24 }, (_, i) =>
    login(h, `flood${i}`, "wrong", `10.20.${i}.1`),
  );
  const correct = login(h, "owner", testPassword, "198.51.100.30");
  assert.equal((await correct).statusCode, 200);
  assert.deepEqual(
    (await Promise.all(flood)).map((response) => response.statusCode),
    Array(24).fill(401),
  );
});

test("one network cannot crowd the password pool: it queues at most four checks and other networks take turns", async (t) => {
  const h = await harness(t);
  const flood = Array.from({ length: 12 }, (_, i) =>
    login(h, `pool${i}`, "wrong", `10.21.0.${i + 1}`),
  );
  // Let the flood reach the pool before the correct login arrives.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const correct = login(h, "owner", testPassword, "198.51.100.31");
  assert.equal((await correct).statusCode, 200);
  const codes = (await Promise.all(flood)).map(
    (response) => response.json().error as string,
  );
  const checked = codes.filter((code) => code === "invalid_credentials").length;
  // Alone, the network may run in all four slots (the pool is
  // work-conserving) and queue four more; its other checks are refused at
  // once and, being refusals, are not recorded as failures.
  assert.equal(checked, 8, codes.join());
  assert.equal(
    codes.filter((code) => code === "auth_capacity").length,
    12 - checked,
  );
  assert.equal(row(h, "net:10.21.0.0/24")?.failures, checked);
});

test("a /48 spraying random usernames from distinct /64s never refuses the Owner's correct password from another network (fair pool)", async (t) => {
  const h = await harness(t);
  // The reviewer's repro: 120 concurrent wrong logins, one per /64.
  const flood = Array.from({ length: 120 }, (_, i) =>
    login(h, `spray${i}`, "wrong", `2001:db8:aa:${i}::1`),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const [v6, v4] = await Promise.all([
    login(h, "owner", testPassword, "2001:db8:bb:1::1"),
    login(h, "owner", testPassword, "198.51.100.50"),
  ]);
  assert.equal(v6.statusCode, 200, v6.body);
  assert.equal(v4.statusCode, 200, v4.body);
  const seen: Record<string, number> = {};
  for (const response of await Promise.all(flood)) {
    const key = `${response.statusCode}:${response.json().error}`;
    seen[key] = (seen[key] ?? 0) + 1;
  }
  // The rest of the flood is refused without a derivation, past its four
  // queue places in the pool, never by a throttle. Only checks are recorded:
  // at most eight in the network's lane, and two clean turns per /56 (the
  // /64s 0-99 and 100-119 make two /56s) in its clean lane.
  const checked = seen["401:invalid_credentials"] ?? 0;
  assert(checked >= 1 && checked <= 12, JSON.stringify(seen));
  assert.equal(
    checked + (seen["429:auth_capacity"] ?? 0),
    120,
    JSON.stringify(seen),
  );
  assert.equal(row(h, "net:2001:db8:aa::/48")?.failures, checked);
});

test("a distributed flood from many IPv4 networks is checked in turn and a correct login from a clean network still gets a turn within the wait", async (t) => {
  const h = await harness(t);
  // About seventy hosts in distinct /24s, one guess each: no throttle gate
  // applies, so every guess is a real check. Each network has one turn per
  // round, so the Owner waits behind at most one check per network.
  const flood = Array.from({ length: 70 }, (_, i) =>
    login(h, `spray${i}`, "wrong", `10.30.${i}.1`),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const correct = await login(h, "owner", testPassword, "198.51.100.51");
  assert.equal(correct.statusCode, 200, correct.body);
  assert.deepEqual(
    (await Promise.all(flood)).map((response) => response.json().error),
    Array(70).fill("invalid_credentials"),
  );
});

test("a known device signs in promptly however many networks wait for a check", async (t) => {
  const h = await harness(t);
  let answered = 0;
  const flood = Array.from({ length: 124 }, (_, i) =>
    login(h, `spray${i}`, "wrong", `10.31.${i}.1`).then((response) => {
      answered++;
      return response;
    }),
  );
  await sleep(20);
  for (let i = 0; i < 3; i++) {
    const before = answered,
      response = await login(
        h,
        "owner",
        testPassword,
        `198.51.${i}.52`,
        mintDevice(h, h.owner.id),
      );
    assert.equal(response.statusCode, 200, response.body);
    // The checks that ran before it, and one or two turns of the others.
    assert(answered - before <= 12, `behind ${answered - before} checks`);
  }
  await Promise.all(flood);
});

test("known devices take at most every other turn while others wait", async () => {
  const order: string[] = [];
  const check = (key: string, known: boolean) =>
    passwordMatches("wrong", noVerifier, { key, known }).then(() =>
      order.push(known ? "known" : "other"),
    );
  // Every slot is taken; then six users' devices fill their lanes, and only
  // after them three networks ask.
  const running = Array.from({ length: 4 }, (_, i) => check(`run${i}`, false));
  const checks = [
    ...Array.from({ length: 24 }, (_, i) => check(`device${i % 6}`, true)),
    ...Array.from({ length: 12 }, (_, i) => check(`net${i % 3}`, false)),
  ];
  await Promise.all(running);
  order.length = 0;
  await Promise.all(checks);
  // All twelve others are through within 24 turns, give or take the checks
  // that run side by side.
  const last = order.lastIndexOf("other") + 1;
  assert(last <= 28, `the others finished in turn ${last}: ${order.join()}`);
  assert.equal(order.length, 36);
});

test("a network with many recent failures is shaped to one check at a time, never refused by a throttle; other networks keep the whole pool", async (t) => {
  const h = await harness(t);
  const address = (i: number) => `2001:db8:cc:${i.toString(16)}::1`;
  let next = 0;
  // Distinct /64s and usernames, four at a time, so no gate applies.
  for (let done = 0; done < networkShaping; done += 4)
    for (const response of await Promise.all(
      Array.from({ length: 4 }, () => {
        const i = next++;
        return login(h, `sprayer${i}`, "wrong", address(i));
      }),
    ))
      assert.equal(response.statusCode, 401);
  assert.equal(row(h, "net:2001:db8:cc::/48")?.failures, networkShaping);
  // Eight at once from the shaped /48: one runs, four queue (and are all
  // checked, one after another), three find its queue full. A network that
  // is not shaped runs four and queues four (see the pool test above).
  const burst = await Promise.all(
    Array.from({ length: 8 }, () => {
      const i = next++;
      return login(h, `sprayer${i}`, "wrong", address(i));
    }),
  );
  const seen: Record<string, number> = {};
  for (const response of burst) tally(seen, response.statusCode, response.body);
  assert.deepEqual(
    seen,
    { "401:invalid_credentials": 5, "429:auth_capacity": 3 },
    JSON.stringify(seen),
  );
  // A correct password from the shaped network is checked, and a success
  // does not relieve the shaping.
  assert.equal(await status(h, "owner", testPassword, address(next++)), 200);
  assert.equal(row(h, "net:2001:db8:cc::/48")?.failures, networkShaping + 5);
  // Other networks are not affected.
  assert.equal(await status(h, "owner", testPassword, "2001:db8:dd:1::1"), 200);
  assert.equal(await status(h, "owner", testPassword, "198.51.100.52"), 200);
});

for (const [family, attacker, owner] of [
  ["IPv4 /24", (i: number) => `10.40.7.${(i % 200) + 1}`, "10.40.7.250"],
  [
    "IPv6 /48",
    (i: number) => `2001:db8:ab:${(i % 4000).toString(16)}::1`,
    "2001:db8:ab:ffff::1",
  ],
] as const)
  test(`a flood from the Owner's own ${family} never refuses the Owner by a throttle; a known device logs in promptly`, async (t) => {
    const h = await harness(t);
    // The Owner signed in from this browser before: it holds a device cookie.
    const { device } = await h.login();
    assert(device);
    // Four attacker loops, each sending its next wrong guess as soon as the
    // last is answered, from rotating addresses in the Owner's range. Past
    // `networkShaping` failures the range is shaped to one check at a time.
    const steady = flood(h, attacker, 4);
    while (steady.checked() < networkShaping + 5) await sleep(20);
    // Without a device cookie the Owner queues behind the range's checks
    // (at most four) and is checked within the pool's 10-second wait.
    let start = performance.now();
    const plain = await login(h, "owner", testPassword, owner);
    const plainMs = performance.now() - start;
    assert.equal(plain.statusCode, 200, plain.body);
    assert(plainMs < 10000, `plain login took ${plainMs} ms`);
    // With the device cookie the Owner has a lane of their own.
    start = performance.now();
    const known = await login(h, "owner", testPassword, owner, device);
    const knownMs = performance.now() - start;
    assert.equal(known.statusCode, 200, known.body);
    const steadySeen = await steady.stop();
    // A heavier flood (sixteen loops) keeps the range's lane full and, while
    // its fresh addresses spend their first failures, the range's clean lane
    // too, so a login without the cookie can find it full (auth_capacity)
    // and must try again (once those are spent it gets through; see the next
    // test), but no throttle ever refuses it; the known device still gets in
    // at once.
    const heavy = flood(h, attacker, 16);
    await sleep(500);
    const tries: Record<string, number> = {};
    for (let i = 0; i < 8; i++) {
      const response = await login(h, "owner", testPassword, owner);
      tally(tries, response.statusCode, response.body);
      await sleep(100);
    }
    start = performance.now();
    const busy = await login(h, "owner", testPassword, owner, device);
    const busyMs = performance.now() - start;
    assert.equal(busy.statusCode, 200, busy.body);
    const heavySeen = await heavy.stop();
    assert.deepEqual(
      Object.keys(tries).filter(
        (key) => key !== "200" && key !== "429:auth_capacity",
      ),
      [],
      JSON.stringify(tries),
    );
    for (const seen of [steadySeen, heavySeen])
      assert.equal(
        seen["429:auth_rate_limit"],
        undefined,
        JSON.stringify(seen),
      );
    assert(knownMs < 2000 && busyMs < 2000, `${knownMs} / ${busyMs} ms`);
    t.diagnostic(
      `plain ${Math.round(plainMs)} ms, known device ${Math.round(knownMs)} ms (steady flood ${JSON.stringify(steadySeen)}); heavy flood: plain tries ${JSON.stringify(tries)}, known device ${Math.round(busyMs)} ms (${JSON.stringify(heavySeen)})`,
    );
  });

for (const [family, attacker, groups, owner] of [
  [
    "IPv4 /24",
    (i: number) => `10.40.8.${(i % 200) + 1}`,
    Array.from({ length: 200 }, (_, k) => `10.40.8.${k + 1}`),
    (i: number) => `10.40.8.${230 + i}`,
  ],
  [
    "IPv6 /48",
    // A new /64 for every guess, spread over sixteen /56s. The Owner signs in
    // from /56s the flood never fails in: a /56 with four failed /64s sends
    // its never-failed /64s to the network lane too (see the next test).
    (i: number) =>
      `2001:db8:ac:${(((i % 16) << 8) | ((i >> 4) & 255)).toString(16)}::1`,
    Array.from(
      { length: 16 },
      (_, k) => `2001:db8:ac:${(k << 8).toString(16)}::/56`,
    ),
    (i: number) => `2001:db8:ac:${(0xf012 + (i << 8)).toString(16)}::1`,
  ],
] as const)
  test(`a sustained flood from the Owner's own ${family} never keeps the Owner's correct password from a clean address out, without a device cookie`, async (t) => {
    const h = await harness(t);
    // Sixteen loops of wrong guesses from rotating addresses in the range
    // keep the range's lane full: its other guesses get auth_capacity.
    const steady = flood(h, attacker, 16);
    // Each address (IPv4) passes the range's clean lane once: its first
    // failure marks it. Each IPv6 /56 passes it twice in six minutes, from
    // two /64s. Wait until the flood has spent all of those turns: from then
    // on every guess of the flood queues in the range's shaped lane.
    const turns = family === "IPv4 /24" ? 1 : cleanTurns.per;
    const unspent = () =>
      groups.filter(
        (group) => (row(h, "failed:" + group)?.failures ?? 0) < turns,
      ).length;
    while (
      (unspent() || steady.checked() < networkShaping) &&
      steady.checked() < 600
    )
      await sleep(20);
    const checked = steady.checked();
    if (unspent()) {
      await steady.stop();
      assert.fail(`clean turns left unspent after ${checked} guesses`);
    }
    const tries: Record<string, number> = {};
    let slowest = 0,
      overtaken = 0;
    // Each try is the Owner's sign-in from another clean address of the
    // range (one address has two clean turns in six minutes; see the lane
    // test below).
    for (let i = 0; i < 12; i++) {
      const start = performance.now(),
        before = steady.checked();
      const response = await login(h, "owner", testPassword, owner(i));
      overtaken = Math.max(overtaken, steady.checked() - before);
      slowest = Math.max(slowest, performance.now() - start);
      tally(tries, response.statusCode, response.body);
      await sleep(100);
    }
    const busy = steady.seen["429:auth_capacity"] ?? 0;
    await sleep(300);
    const seen = await steady.stop();
    assert.deepEqual(tries, { "200": 12 }, JSON.stringify({ tries, seen }));
    // The Owner never waits behind the flood's queue. Counted in checks of
    // the flood that finished meanwhile, not in time, so a busy machine does
    // not change the result.
    assert(overtaken <= 3, `${overtaken} guesses went before the Owner`);
    // The flood went on, still filling its shaped lane, while the Owner
    // signed in.
    assert(steady.checked() > checked, JSON.stringify(seen));
    assert((seen["429:auth_capacity"] ?? 0) > busy, JSON.stringify(seen));
    assert(
      (row(
        h,
        "net:" + (family === "IPv4 /24" ? "10.40.8.0/24" : "2001:db8:ac::/48"),
      )?.failures ?? 0) >= networkShaping,
    );
    t.diagnostic(
      `Owner 12/12 in at most ${Math.round(slowest)} ms during ${JSON.stringify(seen)}`,
    );
  });

test("a flood failing in every /56 of a /48 keeps its never-failed /64s out of the clean lane until 15 quiet minutes pass; a known device still signs in (#210)", async (t) => {
  const h = await harness(t);
  const { device } = await h.login();
  assert(device);
  // Clean turns and marks are timed by Date.now.
  const realNow = Date.now.bind(Date);
  let shift = 0;
  t.mock.method(Date, "now", () => realNow() + shift);
  // Four wrong guesses from fresh /64s in each of the 256 /56s, two rounds
  // of two (a /56 has two clean turns in six minutes), eight at a time.
  const address = (i: number) =>
    `2001:db8:a2:${(((i >> 2) << 8) | (i & 3)).toString(16)}::1`;
  for (const round of [0, 2]) {
    const guesses = Array.from({ length: 256 }, (_, k) => [
      k * 4 + round,
      k * 4 + round + 1,
    ]).flat();
    for (let i = 0; i < guesses.length; i += 8)
      for (const response of await Promise.all(
        guesses
          .slice(i, i + 8)
          .map((guess) => login(h, `spray${guess}`, "wrong", address(guess))),
      ))
        assert.equal(response.statusCode, 401, response.body);
    shift += cleanTurns.everyMs + 1;
  }
  for (let k = 0; k < 256; k += 51)
    assert.equal(
      row(h, `failed:2001:db8:a2:${(k << 8).toString(16)}::/56`)?.failures,
      cleanGroupFailures,
    );
  const identity = new Identity(
    h.store,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    h.origin,
  );
  const owner = h.store.one<User>(
    "SELECT * FROM console_users WHERE id=?",
    h.owner.id,
  )!;
  const lane = (ip: string, cookie?: string) =>
    loginThrottle(
      identity,
      { ip, headers: cookie ? { cookie } : {} } as FastifyRequest,
      "owner",
      owner,
    ).lane;
  // A /64 that never failed, without a device cookie, queues in the shaped
  // network lane (where a running flood answers auth_capacity).
  assert.deepEqual(
    { ...lane("2001:db8:a2:7f99::1"), refused: undefined },
    { key: "net:2001:db8:a2::/48", shaped: true, refused: undefined },
  );
  // It is slowed, not shut out: with the flood over, that queue is empty and
  // the Owner signs in at once, long before the /56s are clean again.
  const waited = await login(h, "owner", testPassword, "2001:db8:a2:7f97::1");
  assert.equal(waited.statusCode, 200, waited.body);
  assert.equal(
    lane("2001:db8:a2:7f99::1").key,
    "net:2001:db8:a2::/48",
    "the /56 is still marked",
  );
  // A known device of the Owner in the same /48 has its own lane and signs in.
  assert.equal(lane("2001:db8:a2:7f98::1", device).key, "device:" + owner.id);
  const known = await login(
    h,
    "owner",
    testPassword,
    "2001:db8:a2:7f98::1",
    device,
  );
  assert.equal(known.statusCode, 200, known.body);
  // 15 quiet minutes later the /56s are clean again.
  elapse(h, 900001);
  assert.equal(lane("2001:db8:a2:7f99::1").key, "clean:net:2001:db8:a2::/48");
});

test("a check uses its network's clean lane only from an address (IPv4) or /64 (IPv6) with no recent failure, while its address or /56 has a clean turn left", async (t) => {
  const h = await harness(t);
  // Clean turns and marks are timed by Date.now.
  const realNow = Date.now.bind(Date);
  let shift = 0;
  t.mock.method(Date, "now", () => realNow() + shift);
  const identity = new Identity(
    h.store,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    h.origin,
  );
  const owner = h.store.one<User>(
    "SELECT * FROM console_users WHERE id=?",
    h.owner.id,
  )!;
  const request = (ip: string) => ({ ip, headers: {} }) as FastifyRequest;
  const lane = (ip: string) =>
    loginThrottle(identity, request(ip), "owner", owner).lane;
  const key = (ip: string) => {
    const { key, shaped } = lane(ip);
    return shaped ? key + " (shaped)" : key;
  };
  const v4 = "clean:net:10.60.0.0/24",
    v6 = "clean:net:2001:db8:61::/48",
    net4 = "net:10.60.0.0/24",
    net6 = "net:2001:db8:61::/48";
  // Two clean turns per address (IPv4) or /56 (IPv6) in any six minutes,
  // whatever the outcome; then the network's lane.
  assert.deepEqual(
    ["10.60.0.1", "10.60.0.1", "10.60.0.1", "10.60.0.2"].map(key),
    [v4, v4, net4, v4],
  );
  assert.deepEqual(
    [
      "2001:db8:61:1234::1",
      "2001:db8:61:12ff::1",
      "2001:db8:61:1201::1",
      "2001:db8:61:1300::1",
    ].map(key),
    [v6, v6, net6, v6],
  );
  // A check the pool refuses as busy gives its turn back.
  const refused = lane("10.60.0.3");
  assert.equal(key("10.60.0.3"), v4);
  assert.equal(key("10.60.0.3"), net4);
  refused.refused!();
  assert.equal(key("10.60.0.3"), v4);
  shift += cleanTurns.everyMs + 1;
  assert.deepEqual(["10.60.0.1", "2001:db8:61:1201::1"].map(key), [v4, v6]);
  // One failure marks its address (IPv4) or /64 (IPv6) for 15 quiet
  // minutes, held against eviction from that first failure; the /56's other
  // /64s stay clean.
  assert.equal(await status(h, "nobody", "wrong", "10.60.1.1"), 401);
  assert.equal(await status(h, "nobody", "wrong", "2001:db8:62:1200::1"), 401);
  assert.deepEqual(
    [
      "10.60.1.1",
      "10.60.1.2",
      "2001:db8:62:1200::1",
      "2001:db8:62:1201::1",
    ].map(key),
    [
      "net:10.60.1.0/24",
      "clean:net:10.60.1.0/24",
      "net:2001:db8:62::/48",
      "clean:net:2001:db8:62::/48",
    ],
  );
  // The address's or /64's mark and the /56's count of clean-lane failures.
  assert.equal(held(h), 3);
  // A /56 with four /64s that failed from the clean lane sends its other
  // /64s to the network's lane too. (The server's /56 has two clean turns in
  // six minutes, so the four failures take two rounds.)
  assert.equal(await status(h, "nobody", "wrong", "2001:db8:62:1202::1"), 401);
  shift += cleanTurns.everyMs + 1;
  for (const address of ["2001:db8:62:1203::1", "2001:db8:62:1204::1"])
    assert.equal(await status(h, "nobody", "wrong", address), 401);
  assert.equal(
    row(h, "failed:2001:db8:62:1200::/56")?.failures,
    cleanGroupFailures,
  );
  assert.deepEqual(["2001:db8:62:1205::1", "2001:db8:62:1300::1"].map(key), [
    "net:2001:db8:62::/48",
    "clean:net:2001:db8:62::/48",
  ]);
  elapse(h, 900001);
  shift += cleanTurns.everyMs + 1;
  assert.deepEqual(
    ["10.60.1.1", "2001:db8:62:1200::1", "2001:db8:62:1205::1"].map(key),
    [
      "clean:net:10.60.1.0/24",
      "clean:net:2001:db8:62::/48",
      "clean:net:2001:db8:62::/48",
    ],
  );
});

test("a second check from an address (IPv4) or /64 (IPv6) whose first is still running does not get a clean turn", async (t) => {
  const h = await harness(t);
  const identity = new Identity(
    h.store,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    h.origin,
  );
  const request = (ip: string) => ({ ip, headers: {} }) as FastifyRequest;
  for (const [first, second, other, clean, network] of [
    [
      "10.61.0.1",
      "10.61.0.1",
      "10.61.0.2",
      "clean:net:10.61.0.0/24",
      "net:10.61.0.0/24",
    ],
    [
      "2001:db8:63:1200::1",
      "2001:db8:63:1200::2",
      "2001:db8:63:1201::1",
      "clean:net:2001:db8:63::/48",
      "net:2001:db8:63::/48",
    ],
  ]) {
    // The first wrong password takes a clean turn and is still running.
    // (Its mark lands only when it fails.)
    const throttle = loginThrottle(
      identity,
      request(first),
      "nobody",
      undefined,
    );
    assert.equal(throttle.lane.key, clean, first);
    let finish!: () => void;
    const running = identity.guard(
      throttle.gates,
      () =>
        new Promise<never>((_, reject) => {
          finish = () => reject(new MonitorError(401, "invalid_credentials"));
        }),
      throttle.reset,
      throttle.counted,
    );
    await new Promise((resolve) => setImmediate(resolve));
    // Its address (or /64) has no mark yet, but its second concurrent check
    // waits in the network's lane; another address (or /64) is still clean.
    assert.equal(
      loginThrottle(identity, request(second), "nobody", undefined).lane.key,
      network,
      second,
    );
    assert.equal(
      loginThrottle(identity, request(other), "nobody", undefined).lane.key,
      clean,
      other,
    );
    finish();
    await running.catch(() => undefined);
  }
});

for (const [family, attacker, owner] of [
  [
    "IPv4 /24",
    (k: number) => `10.40.9.${k + 1}`,
    (i: number) => `10.40.9.${200 + i}`,
  ],
  [
    "IPv6 /48",
    // Eight /56s of the Owner's /48.
    (k: number) => `2001:db8:ad:${(k << 8).toString(16)}::1`,
    (i: number) => `2001:db8:ad:${(0xf000 + (i << 8)).toString(16)}::1`,
  ],
] as const)
  test(`a valid password signing in over and over from eight addresses of the Owner's ${family} cannot keep its clean lane full`, async (t) => {
    const h = await harness(t);
    await h.operator("Viewer");
    // Eight loops of correct logins, each sending the next as soon as the
    // last is answered. They never fail, so no address is ever marked, but
    // each address or /56 gets two clean turns in six minutes; every other
    // check of theirs queues in the range's network lane.
    let stopped = false;
    const seen: Record<string, number> = {};
    const loops = Promise.all(
      Array.from({ length: 8 }, async (_, k) => {
        while (!stopped) {
          const response = await login(h, "viewer", testPassword, attacker(k));
          if (tally(seen, response.statusCode, response.body) !== "200")
            await sleep(1);
        }
      }),
    );
    // Until the loops have spent their clean turns, sixteen at most, many
    // times over; counted, since a check takes longer on a busy machine.
    while ((seen["200"] ?? 0) < 40) await sleep(20);
    const tries: Record<string, number> = {};
    let slowest = 0;
    for (let i = 0; i < 12; i++) {
      const start = performance.now();
      // The Owner's sign-in from another clean address of the range.
      const response = await login(h, "owner", testPassword, owner(i));
      slowest = Math.max(slowest, performance.now() - start);
      tally(tries, response.statusCode, response.body);
      await sleep(250);
    }
    stopped = true;
    await loops;
    assert.deepEqual(tries, { "200": 12 }, JSON.stringify({ tries, seen }));
    assert(slowest < 2000, `slowest login took ${slowest} ms`);
    // The loops kept signing in all along.
    assert((seen["200"] ?? 0) > 50, JSON.stringify(seen));
    t.diagnostic(
      `Owner 12/12 in at most ${Math.round(slowest)} ms during ${JSON.stringify(seen)}`,
    );
  });

test("one failure from another /64 of the Owner's /56 no longer sends the Owner's correct password to the flooded lane", async (t) => {
  const h = await harness(t);
  // A neighbour /64 in the Owner's /56 fails once.
  assert.equal(await status(h, "someone", "wrong", "2001:db8:ae:ff02::1"), 401);
  // Sixteen loops of wrong guesses from fresh /64s of the /48 keep its
  // network lane full and shaped.
  const steady = flood(
    h,
    (i: number) => `2001:db8:ae:${(i % 60000).toString(16)}::1`,
    16,
  );
  // Wait until the shaped lane is full: the flood's further guesses are
  // refused as busy.
  while (
    steady.checked() < networkShaping + 5 ||
    (steady.seen["429:auth_capacity"] ?? 0) < 200
  )
    await sleep(20);
  const response = await login(h, "owner", testPassword, "2001:db8:ae:ff01::1");
  const seen = await steady.stop();
  assert.equal(
    response.statusCode,
    200,
    JSON.stringify({ body: response.body, seen }),
  );
});

test("all of one user's known devices share one lane, so collecting device cookies does not buy more of the password pool", async (t) => {
  const h = await harness(t);
  const viewer = await h.operator("Viewer");
  const cookies = Array.from({ length: 8 }, () => mintDevice(h, viewer.id));
  const identity = new Identity(
    h.store,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    h.origin,
  );
  const lanes = new Set(
    cookies.map(
      (cookie, i) =>
        loginThrottle(
          identity,
          { ip: `10.61.${i}.1`, headers: { cookie } } as FastifyRequest,
          "viewer",
          h.store.one<User>(
            "SELECT * FROM console_users WHERE id=?",
            viewer.id,
          )!,
        ).lane.key,
    ),
  );
  assert.deepEqual([...lanes], ["device:" + viewer.id]);
  // Forty correct logins at once, five per cookie, from distinct networks:
  // the one lane runs four and queues four, the rest are refused at once.
  const burst = Array.from({ length: 40 }, (_, i) =>
    login(h, "viewer", testPassword, `10.62.${i}.1`, cookies[i % 8]),
  );
  await sleep(20);
  const other = login(h, "owner", testPassword, "198.51.100.80");
  const seen: Record<string, number> = {};
  for (const response of await Promise.all(burst))
    tally(seen, response.statusCode, response.body);
  // (Eight, unless a check finishes before the burst has all arrived.)
  assert(seen["200"] >= 8 && seen["200"] <= 12, JSON.stringify(seen));
  assert.equal(
    seen["200"] + seen["429:auth_capacity"],
    40,
    JSON.stringify(seen),
  );
  assert.equal((await other).statusCode, 200);
});

test("concurrent guesses cannot skip the backoff, and queued checks are not refused", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 4; i++) await login(h, "owner", "wrong", "10.0.7.1");
  const burst = await Promise.all(
    [0, 1, 2, 3].map(() => login(h, "owner", "wrong", "10.0.7.1")),
  );
  assert.deepEqual(
    burst.map((response) => response.statusCode).sort(),
    [401, 429, 429, 429],
  );
  assert.equal(pair(h, "owner", "10.0.7.1"), 5);
  // Six parallel checks against a fresh account from six addresses: the
  // scrypt pool runs four and queues two, so all six are checked.
  const flood = await Promise.all(
    [0, 1, 2, 3, 4, 5].map((i) => login(h, "fresh", "wrong", `10.0.9.${i}`)),
  );
  assert.deepEqual(
    flood.map((response) => response.json().error),
    Array(6).fill("invalid_credentials"),
  );
  assert.equal(row(h, accountKey("fresh"))?.failures, 6);
});

test("a success racing a parallel failure clears only earlier failures", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 3; i++) await login(h, "owner", "wrong", "10.0.10.1");
  const [success, wrong] = await Promise.all([
    login(h, "owner", testPassword, "10.0.10.1"),
    login(h, "owner", "wrong", "10.0.10.1"),
  ]);
  assert.equal(success.statusCode, 200);
  assert.equal(wrong.statusCode, 401);
  // The three earlier failures are gone; a failure that finished after the
  // reset is still recorded, so the race never hides guesses made after it.
  const after = pair(h, "owner", "10.0.10.1") ?? 0;
  assert(after <= 1, `expected at most 1 failure, got ${after}`);
  for (let i = after; i < 5; i++)
    assert.equal(await status(h, "owner", "wrong", "10.0.10.1"), 401);
  assert.equal(await status(h, "owner", testPassword, "10.0.10.1"), 429);
});

test("an attacker sharing the legitimate user's address cannot make their logins count until the address itself is throttled", async (t) => {
  const h = await harness(t);
  const shared = "203.0.113.7";
  for (let i = 0; i < 19; i++)
    assert.equal(await status(h, `victim${i}`, "wrong", shared), 401);
  for (let i = 0; i < 12; i++)
    assert.equal(await status(h, "owner", testPassword, shared), 200);
  // Twenty failures from one address throttle that address for everyone on it
  // (a NAT or an untrusted proxy), with the same bounded backoff.
  assert.equal(await status(h, "victim", "wrong", shared), 401);
  assert.equal(await status(h, "owner", testPassword, shared), 429);
  elapse(h, 30001);
  assert.equal(await status(h, "owner", testPassword, shared), 200);
});

test("many addresses filling the attempts table never block a correct login; the table stays bounded (#65)", async (t) => {
  const capacity = 60;
  const h = await harness(t, { attemptCapacity: capacity });
  // The issue's shape scaled down: many addresses, each guessing random
  // usernames, four at a time.
  const jobs = Array.from({ length: 4 }, (_, guess) =>
    Array.from({ length: 40 }, (_, address) => ({ address, guess })),
  ).flat();
  const seen: Record<string, number> = {};
  for (let i = 0; i < jobs.length; i += 4) {
    const results = await Promise.all(
      jobs
        .slice(i, i + 4)
        .map(({ address, guess }) =>
          login(h, `random${address}x${guess}`, "wrong", `10.2.${address}.1`),
        ),
    );
    for (const result of results) {
      const key = `${result.statusCode}:${result.json().error}`;
      seen[key] = (seen[key] ?? 0) + 1;
    }
    // Rows that hold nobody back stay within the capacity and a tenth; the
    // held ones are the addresses' failed rows, one per address.
    assert(
      rows(h) - held(h) <= capacity + capacity / 10,
      `${rows(h) - held(h)} rows that hold nobody back`,
    );
    assert(held(h) <= 40, `${held(h)} held rows`);
  }
  assert(seen["401:invalid_credentials"] >= 100, JSON.stringify(seen));
  assert.equal(
    Object.keys(seen).some(
      (key) => key.includes("capacity") && !key.includes("auth_capacity"),
    ),
    false,
    JSON.stringify(seen),
  );
  assert.equal(await status(h, "owner", testPassword, "198.51.100.20"), 200);
  // Even an address that took part signs in with the right password.
  assert.equal(await status(h, "owner", testPassword, "10.2.0.1"), 200);
});

test("restricted recovery clears every throttle row, so the Owner signs in again from a throttled address (#64)", async (t) => {
  const h = await harness(t);
  const { device } = await h.login();
  for (let i = 0; i < 20; i++)
    await login(h, `other${i}`, "wrong", "203.0.113.9");
  for (let i = 0; i < accountPressure; i++)
    await login(h, "OWNER", "wrong", `10.3.0.${i}`);
  h.store.run(
    "INSERT INTO console_attempts(key,window,failures) VALUES(?,?,7)",
    attemptKey("mfa:" + h.owner.id),
    Date.now(),
  );
  // The address is throttled across accounts, even for the Owner.
  assert.equal(await status(h, "owner", testPassword, "203.0.113.9"), 429);
  assert.equal(await status(h, "owner", testPassword, "10.3.0.1"), 429);
  assert(rows(h) > 0);
  const config = h.store.config;
  await h.stop();
  const offline = new Store(config);
  try {
    await recoverOperator(offline, "owner", "New-permanent-password-2026");
  } finally {
    offline.close();
  }
  await h.restart();
  assert.equal(rows(h), 0);
  assert.equal(
    await status(h, "owner", "New-permanent-password-2026", "203.0.113.9"),
    200,
  );
  assert.equal(
    await status(h, "owner", "New-permanent-password-2026", "10.3.0.1"),
    200,
  );
  // The new auth version also retires the Owner's known devices.
  assert(device);
  assert.equal(knownDevice(h, device), undefined);
});

test("only wrong MFA codes count; enrollment and logout do not, and a valid code resets the counter", async (t) => {
  const h = await harness(t);
  const pending = async () => {
    const response = await login(h, "owner", testPassword);
    assert.equal(response.statusCode, 200);
    return {
      origin: h.origin,
      cookie: String(response.headers["set-cookie"]).split(";")[0],
      "x-csrf-token": response.json().csrf as string,
    };
  };
  const verify = (headers: Record<string, string>, code: string) =>
    h.app.inject({
      method: "POST",
      url: "/console/auth/verify",
      headers,
      payload: { code },
    });
  let headers = await pending();
  for (let i = 0; i < 15; i++)
    assert.equal(
      (
        await h.app.inject({
          method: "POST",
          url: "/console/auth/enrollment",
          headers,
          payload: {},
        })
      ).statusCode,
      200,
    );
  const secret = (
    await h.app.inject({
      method: "POST",
      url: "/console/auth/enrollment",
      headers,
      payload: {},
    })
  ).json().secret as string;
  assert.equal((await verify(headers, totp(secret))).statusCode, 200);
  assert.equal(row(h, "mfa:" + h.owner.id), undefined);

  const enrolled = h.store.one<{ totp: string }>(
    "SELECT totp FROM console_users WHERE id=?",
    h.owner.id,
  )!;
  const key = Buffer.from(h.secrets.encryptionKey, "base64url");
  const next = () =>
    totp(
      unseal(enrolled.totp, key, h.owner.id),
      Math.floor(Date.now() / 30000) + 1,
    );
  const wrongCode = () => (next() === "000000" ? "111111" : "000000");
  headers = await pending();
  for (let i = 0; i < 15; i++)
    assert.equal(
      (
        await h.app.inject({
          method: "POST",
          url: "/console/auth/logout",
          headers: await pending(),
          payload: {},
        })
      ).statusCode,
      200,
    );
  for (let i = 0; i < 4; i++)
    assert.equal((await verify(headers, wrongCode())).statusCode, 401);
  assert.equal(row(h, "mfa:" + h.owner.id)?.failures, 4);
  assert.equal((await verify(headers, next())).statusCode, 200);
  assert.equal(row(h, "mfa:" + h.owner.id), undefined);

  headers = await pending();
  for (let i = 0; i < 5; i++)
    assert.equal((await verify(headers, wrongCode())).statusCode, 401);
  assert.equal((await verify(headers, next())).statusCode, 429);
});

test("wrong six-digit codes cannot lock the owner out of their recovery codes", async (t) => {
  const h = await harness(t);
  const { session } = await h.login();
  const [first, second] = session.recoveryCodes!;
  const pending = async (remoteAddress: string) => {
    const response = await login(h, "owner", testPassword, remoteAddress);
    assert.equal(response.statusCode, 200);
    return {
      origin: h.origin,
      cookie: String(response.headers["set-cookie"]).split(";")[0],
      "x-csrf-token": response.json().csrf as string,
    };
  };
  const verify = (
    headers: Record<string, string>,
    code: string,
    remoteAddress: string,
  ) =>
    h.app.inject({
      method: "POST",
      url: "/console/auth/verify",
      remoteAddress,
      headers,
      payload: { code },
    });
  const attacker = "203.0.113.50",
    owner = "198.51.100.60";
  const stolen = await pending(attacker);
  for (let i = 0; i < 5; i++)
    assert.equal((await verify(stolen, "000000", attacker)).statusCode, 401);
  assert.equal((await verify(stolen, "000000", attacker)).statusCode, 429);
  // Six-digit codes stay throttled per account, for the owner too...
  const own = await pending(owner);
  assert.equal((await verify(own, "000000", owner)).statusCode, 429);
  // ...but a recovery code is still checked.
  assert.equal((await verify(own, first, owner)).statusCode, 200);
  // Wrong recovery codes only throttle the address that sends them.
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await verify(stolen, "f".repeat(20), attacker)).statusCode,
      401,
    );
  assert.equal(
    (await verify(stolen, "f".repeat(20), attacker)).statusCode,
    429,
  );
  assert.equal(
    (await verify(await pending(owner), second, owner)).statusCode,
    200,
  );
});

test("every wait expires: a gate's waits run 30 s, 1, 2, 4, 8 minutes, then at most 15 minutes, the documented worst case", async (t) => {
  const h = await harness(t);
  const address = "10.0.11.1";
  for (let i = 0; i < 5; i++)
    assert.equal(await status(h, "owner", "wrong", address), 401);
  const minute = 60000;
  for (const wait of [
    0.5 * minute,
    minute,
    2 * minute,
    4 * minute,
    8 * minute,
  ]) {
    // Just before the wait ends even the correct password is refused...
    elapse(h, wait - 1000);
    assert.equal(await status(h, "owner", testPassword, address), 429);
    // ...and once it ends one more check is admitted.
    elapse(h, 1001);
    assert.equal(await status(h, "owner", "wrong", address), 401);
  }
  // The next wait would be 16 minutes but is capped at 15, the quiet period
  // after which the gate's failures are forgotten anyway: the worst case.
  assert.equal(pair(h, "owner", address), 10);
  elapse(h, 15 * minute - 1000);
  assert.equal(await status(h, "owner", testPassword, address), 429);
  elapse(h, 1001);
  assert.equal(await status(h, "owner", testPassword, address), 200);
  // The address gate (twenty failures across accounts) expires the same way.
  for (let i = 0; i < 20; i++)
    assert.equal(await status(h, `spread${i}`, "wrong", "10.0.12.1"), 401);
  assert.equal(await status(h, "owner", testPassword, "10.0.12.1"), 429);
  elapse(h, 30001);
  assert.equal(await status(h, "owner", testPassword, "10.0.12.1"), 200);
});

test("a flood of random-username failures cannot evict a throttled address or an account under pressure (eviction keeps rows that hold someone back)", async (t) => {
  const capacity = 60;
  // The clock stands still: the flood takes longer than an address's wait.
  holdMinute(t);
  const h = await harness(t, { attemptCapacity: capacity });
  // An address throttled across accounts...
  const throttled = "203.0.113.70";
  for (let i = 0; i < 20; i++)
    assert.equal(await status(h, `target${i}`, "wrong", throttled), 401);
  assert.equal(await status(h, "owner", testPassword, throttled), 429);
  // ...and an account under pressure.
  for (let i = 0; i < accountPressure; i++)
    assert.equal(await status(h, "owner", "wrong", `10.5.${i}.1`), 401);
  // Two hundred random usernames from fresh addresses in fresh networks,
  // four at a time: every one adds rows, far past the capacity.
  for (let i = 0; i < 200; i += 4)
    for (const response of await Promise.all(
      Array.from({ length: 4 }, (_, j) =>
        login(
          h,
          `random${i + j}`,
          "wrong",
          `10.${6 + ((i + j) >> 8)}.${(i + j) & 255}.1`,
        ),
      ),
    ))
      assert.equal(response.statusCode, 401);
  // Each fresh address left a failed row, held for 15 quiet minutes, so the
  // table holds more than its capacity, but only by held rows.
  assert(
    rows(h) - held(h) <= capacity + capacity / 10,
    `${rows(h) - held(h)} rows that hold nobody back`,
  );
  assert(held(h) > capacity, `${held(h)} held rows`);
  // The throttled address still waits and the account is still under pressure.
  assert.equal(row(h, "ip:" + throttled)?.failures, 20);
  assert.equal(await status(h, "owner", testPassword, throttled), 429);
  assert(
    (row(h, accountKey("owner"))?.failures ?? 0) >= accountPressure,
    JSON.stringify(row(h, accountKey("owner"))),
  );
  // Once the address's wait ends its row holds nobody back and may be
  // evicted, but fewest failures and oldest go first, so the busiest rows
  // are evicted last.
  elapse(h, 30001);
  for (let i = 0; i < 40; i += 4)
    await Promise.all(
      Array.from({ length: 4 }, (_, j) =>
        login(h, `later${i + j}`, "wrong", `10.9.${i + j}.1`),
      ),
    );
  assert.equal(row(h, "ip:" + throttled)?.failures, 20);
  // Held rows past the capacity do not crowd out rows that are still
  // counting: a fresh address still reaches its gate's twenty failures, one
  // at a time, while the table is over capacity.
  assert(held(h) > capacity, `${held(h)} held rows`);
  const spray = "203.0.113.71";
  for (let i = 0; i < 20; i++) {
    assert.equal(await status(h, `sprayed${i}`, "wrong", spray), 401);
    assert.equal(row(h, "ip:" + spray)?.failures, i + 1);
  }
  assert.equal(await status(h, "owner", testPassword, spray), 429);
});

test("one password-only (MFA-pending) session gets ten recovery-code tries in all, whatever addresses send them", async (t) => {
  const h = await harness(t);
  const { session } = await h.login();
  const [code] = session.recoveryCodes!;
  const pending = async () => {
    const response = await login(h, "owner", testPassword, "198.51.100.70");
    assert.equal(response.statusCode, 200);
    return {
      origin: h.origin,
      cookie: String(response.headers["set-cookie"]).split(";")[0],
      "x-csrf-token": response.json().csrf as string,
    };
  };
  const verify = (
    headers: Record<string, string>,
    code: string,
    remoteAddress: string,
  ) =>
    h.app.inject({
      method: "POST",
      url: "/console/auth/verify",
      remoteAddress,
      headers,
      payload: { code },
    });
  const stolen = await pending();
  // Each wrong recovery code from a fresh /64, so no address gate applies.
  for (let i = 0; i < 10; i++)
    assert.equal(
      (await verify(stolen, "f".repeat(20), `2001:db8:ee:${i}::1`)).statusCode,
      401,
    );
  const refused = await verify(stolen, "f".repeat(20), "2001:db8:ee:ff::1");
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.json().error, "auth_rate_limit");
  // Even the right code waits on that session; a new session (which needs
  // the password again) can use it.
  assert.equal(
    (await verify(stolen, code, "2001:db8:ee:fe::1")).statusCode,
    429,
  );
  assert.equal(
    (await verify(await pending(), code, "198.51.100.70")).statusCode,
    200,
  );
});

test("an attempt table from before eviction holds gains the hold column and its indexes on upgrade, and the session table its device column", async (t) => {
  const h = await harness(t);
  const config = h.store.config;
  await h.stop();
  const offline = new Store(config);
  try {
    offline.run("DROP INDEX console_attempts_hold");
    offline.run("DROP INDEX console_attempts_window");
    offline.run("ALTER TABLE console_attempts DROP COLUMN hold");
    offline.run("ALTER TABLE console_sessions DROP COLUMN device");
    migrateConsole(offline);
    for (const [table, column] of [
      ["console_attempts", "hold"],
      ["console_sessions", "device"],
    ])
      assert(
        offline
          .all<{ name: string }>(`PRAGMA table_info(${table})`)
          .some(({ name }) => name === column),
      );
    // Expiry, the held/free split and eviction read an index, never the
    // whole table.
    const plan = (sql: string, ...params: number[]) =>
      offline
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
        .map((step) => step.detail)
        .join("; ");
    assert.match(
      plan("DELETE FROM console_attempts WHERE window<?", 0),
      /USING (COVERING )?INDEX console_attempts_window/,
    );
    assert.match(
      plan("SELECT count(*) FROM console_attempts WHERE hold<=?", 0),
      /USING COVERING INDEX console_attempts_hold/,
    );
    assert.match(
      plan(
        "SELECT key FROM console_attempts WHERE hold<=? ORDER BY failures, window LIMIT ?",
        0,
        1,
      ),
      /USING INDEX console_attempts_hold/,
    );
  } finally {
    offline.close();
  }
  await h.restart();
  assert.equal(await status(h, "owner", "wrong", "10.0.13.1"), 401);
  assert.equal(await status(h, "owner", testPassword, "10.0.13.2"), 200);
});

test("an older install missing another Console object gains the hold column before its index, and a failed index build never stops sign-in", async (t) => {
  const h = await harness(t);
  const config = h.store.config;
  await h.stop();
  const offline = new Store(config);
  try {
    offline.run("DROP INDEX console_attempts_hold");
    offline.run("DROP INDEX console_attempts_window");
    offline.run("ALTER TABLE console_attempts DROP COLUMN hold");
    offline.run(
      "INSERT INTO console_attempts(key,window,failures) VALUES('k',?,3)",
      Date.now(),
    );
    // Another object is missing, so the whole schema block runs again.
    offline.run("DROP INDEX console_sessions_user");
    migrateConsole(offline);
    const names = offline
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'console_%'",
      )
      .map(({ name }) => name);
    for (const name of [
      "console_sessions_user",
      "console_attempts_window",
      "console_attempts_hold",
    ])
      assert(names.includes(name), names.join());
    assert.equal(
      offline.one<{ hold: number }>(
        "SELECT hold FROM console_attempts WHERE key='k'",
      )?.hold,
      0,
    );
    // On a complete install the indexes are optional growth: a build that
    // fails (here a view in the way) leaves sign-in working without them.
    offline.run("DROP INDEX console_attempts_hold");
    offline.run("CREATE VIEW console_attempts_hold AS SELECT 1");
    migrateConsole(offline);
  } finally {
    offline.close();
  }
  await h.restart();
  assert.equal(await status(h, "owner", "wrong", "10.0.14.1"), 401);
  assert.equal(await status(h, "owner", testPassword, "10.0.14.2"), 200);
});
