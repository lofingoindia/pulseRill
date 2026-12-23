import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { parseTraceparent } from "./trace.js";

export type TraceIdentity = {
  app: string;
  environment: string;
  service: string;
};
declare const verifiedIngress: unique symbol;
/** Only TraceTrust can mint this capability; structural casts do not pass the runtime check. */
export type VerifiedIngress = { readonly [verifiedIngress]: true };
type Verified = TraceIdentity & {
  traceId: string;
  spanId: string;
  sampled: boolean;
  expires: number;
};
const verified = new WeakMap<VerifiedIngress, Verified>();
const code = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
/** Proof age limit and clock lead, in milliseconds. */
const maxAge = 30000;
const maxLead = 5000;
/**
 * A nonce is held in the bucket of its proof's `at` second until no proof of
 * that second can pass the age check: 30 s plus the second itself, plus up to
 * 5 s of clock lead, so 36 s of proofs at most.
 */
const heldSeconds = 36;
/** `base` is an origin, with the path prefix a proxy removed, if any. */
const binding = (url: URL, method: string, base = url.origin, path = url.pathname) =>
  createHash("sha256")
    .update(`${method.toUpperCase()}\n${base}${path}${url.search}`)
    .digest("hex");
function origin(value: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !["http:", "https:"].includes(url.protocol) ||
    (url.protocol === "http:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("Trace peers require HTTPS or loopback HTTP");
  return url;
}

/** Operator-owned, per-edge provenance keys. This authenticates trace provenance, never business permissions. */
export class TraceTrust {
  private peers: Map<string, string>;
  private destinations: { service: string; origin: string; key: string }[];
  /** Consumed nonces by the second of their proof's `at`; `floor` is the newest second dropped. */
  private nonces = new Map<number, Set<string>>();
  private held = 0;
  private floor = -Infinity;
  private readonly rate: number;
  private warned = false;
  /** Bases callers sign for; `undefined`: the URL the server sees. */
  private readonly publicUrls: readonly string[] | undefined;
  private warnedUrl = false;
  constructor(
    readonly identity: Readonly<TraceIdentity>,
    options: {
      peers?: { service: string; key: string }[];
      destinations?: { service: string; origin: string; key: string }[];
      /** Sustained verified proofs per second kept with full replay protection, 1-10000, default 1000. */
      maxProofsPerSecond?: number;
      /**
       * The URL (or at most 20) callers reach this service at, when a proxy
       * terminates TLS, changes the host or removes a path prefix:
       * `https://api.example.com` or `https://api.example.com/orders`. Proofs
       * must then be signed for one of these, whatever `Host` or
       * `X-Forwarded-*` headers say.
       */
      publicUrl?: string | readonly string[];
    } = {},
  ) {
    for (const key of ["app", "environment", "service"] as const)
      if (typeof identity[key] !== "string" || !code.test(identity[key]))
        throw new Error(
          `Invalid trace identity: ${key} must be 1-96 characters of letters, digits, ".", "_", ":" or "-", starting with a letter or digit`,
        );
    if (
      (options.peers?.length ?? 0) > 20 ||
      (options.destinations?.length ?? 0) > 20
    )
      throw new Error("Too many trace peers");
    const validKey = (option: string, service: string, key: string) => {
      if (!code.test(service))
        throw new Error(
          `Invalid trace peer: ${option}.service must be 1-96 characters of letters, digits, ".", "_", ":" or "-", starting with a letter or digit`,
        );
      if (Buffer.byteLength(key) < 32 || Buffer.byteLength(key) > 512)
        throw new Error(
          `Invalid trace peer: ${option}.key must be 32 to 512 bytes`,
        );
    };
    this.rate = options.maxProofsPerSecond ?? 1000;
    if (!Number.isSafeInteger(this.rate) || this.rate < 1 || this.rate > 10000)
      throw new Error(
        "Invalid trace trust option: maxProofsPerSecond must be an integer from 1 to 10000",
      );
    if (options.publicUrl !== undefined) {
      const urls: readonly unknown[] = Array.isArray(options.publicUrl)
        ? options.publicUrl
        : [options.publicUrl];
      try {
        if (!urls.length || urls.length > 20) throw new Error();
        this.publicUrls = urls.map((value) => {
          if (typeof value !== "string") throw new Error();
          const url = origin(value);
          return url.origin + url.pathname.replace(/\/+$/, "");
        });
      } catch {
        throw new Error(
          "Invalid trace trust option: publicUrl must be 1 to 20 https:// URLs (or http:// on a loopback host) without credentials, query or fragment",
        );
      }
    }
    this.identity = Object.freeze({
      app: identity.app,
      environment: identity.environment,
      service: identity.service,
    });
    this.peers = new Map(
      (options.peers ?? []).map((peer, index) => {
        validKey(`peers[${index}]`, peer.service, peer.key);
        return [peer.service, peer.key];
      }),
    );
    this.destinations = (options.destinations ?? []).map((peer, index) => {
      validKey(`destinations[${index}]`, peer.service, peer.key);
      const url = origin(peer.origin);
      if (url.pathname !== "/")
        throw new Error("Trace destination must be an origin");
      return { ...peer, origin: url.origin };
    });
  }
  get propagates() {
    return this.destinations.length > 0;
  }
  /** HMAC mode: with peers configured, only a verified proof continues an incoming trace. */
  get verifies() {
    return this.peers.size > 0;
  }
  signHttp(
    input: string | URL,
    method: string,
    service: string,
    parent: string | undefined,
  ) {
    if (!parent || !parseTraceparent(parent)) return undefined;
    const url = new URL(input);
    if (url.username || url.password || url.hash) return undefined;
    const peer = this.destinations.find(
      (candidate) =>
        candidate.origin === url.origin && candidate.service === service,
    );
    if (!peer) return undefined;
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        ...this.identity,
        to: service,
        at: Date.now(),
        nonce: randomBytes(16).toString("hex"),
        parent,
        binding: binding(url, method),
      }),
    ).toString("base64url");
    const signature = createHmac("sha256", peer.key)
      .update(payload)
      .digest("base64url");
    return {
      traceparent: parent,
      "x-monitor-trace-proof": `${payload}.${signature}`,
    };
  }
  verifyHttp(
    request: Pick<Request, "url" | "method" | "headers">,
  ): VerifiedIngress | undefined {
    try {
      const proof = request.headers.get("x-monitor-trace-proof");
      if (!proof || proof.length > 2048) return undefined;
      const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(proof);
      if (!match) return undefined;
      const data = JSON.parse(
        Buffer.from(match[1], "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      const now = Date.now();
      if (
        Object.keys(data).sort().join(",") !==
          "app,at,binding,environment,nonce,parent,service,to,v" ||
        data.v !== 1 ||
        data.app !== this.identity.app ||
        data.environment !== this.identity.environment ||
        data.to !== this.identity.service ||
        typeof data.service !== "string" ||
        !Number.isSafeInteger(data.at) ||
        now - Number(data.at) > maxAge ||
        Number(data.at) - now > maxLead ||
        typeof data.nonce !== "string" ||
        !/^[a-f0-9]{32}$/.test(data.nonce) ||
        data.parent !== request.headers.get("traceparent")
      )
        return undefined;
      const parent = parseTraceparent(
        typeof data.parent === "string" ? data.parent : undefined,
      );
      const key = this.peers.get(data.service);
      if (!parent || !key) return undefined;
      const expected = createHmac("sha256", key).update(match[1]).digest();
      const actual = Buffer.from(match[2], "base64url");
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        return undefined;
      const url = new URL(request.url);
      if (
        !(this.publicUrls ?? [url.origin]).some(
          (base) =>
            data.binding === binding(url, request.method, base) ||
            // The bare prefix (`https://api.example.com/orders`) arrives as "/".
            (url.pathname === "/" && data.binding === binding(url, request.method, base, "")),
        )
      ) {
        this.wrongUrl();
        return undefined;
      }
      // Keyed by nonce alone: 16 random bytes from any peer never repeat, and
      // a clash only refuses the second proof. This keeps each entry small.
      if (!this.consume(Number(data.at), data.nonce, now)) return undefined;
      const expires = Number(data.at) + 35000;
      const capability = Object.freeze({}) as VerifiedIngress;
      verified.set(capability, { ...this.identity, ...parent, expires });
      return capability;
    } catch {
      return undefined;
    }
  }
  /** A known peer signed for another URL: most likely a proxy changed it. */
  private wrongUrl() {
    if (this.warnedUrl) return;
    this.warnedUrl = true;
    process.emitWarning(
      "A valid trace proof was signed for another URL or method than this service received, so the request is linked instead of continued. " +
        (this.publicUrls
          ? "Check that publicUrl is the URL callers use, with any path prefix the proxy removes."
          : "Behind a proxy that terminates TLS, changes the host or removes a path prefix, set the TraceTrust option publicUrl to the URL callers use."),
      { code: "PULSERILL_SDK_TRACE_PROOF_URL" },
    );
  }
  /**
   * Records a nonce once. Every nonce consumed in a second above `floor` is
   * still held, so a proof at or below `floor` is refused: it may be a replay
   * of a dropped nonce. Expired seconds are dropped first; when the bound is
   * reached anyway, the oldest held second goes, which refuses only proofs
   * that old (they are linked, not continued) and keeps fresh ones joining.
   */
  private consume(at: number, nonce: string, now: number) {
    const second = Math.floor(at / 1000);
    if (this.nonces.get(second)?.has(nonce)) return false;
    for (const [held, set] of this.nonces)
      if (held * 1000 + 999 + maxAge < now) this.drop(held, set);
    while (this.held >= this.rate * heldSeconds) {
      let oldest = Infinity;
      for (const held of this.nonces.keys()) oldest = Math.min(oldest, held);
      this.drop(oldest, this.nonces.get(oldest)!);
      if (!this.warned) {
        this.warned = true;
        process.emitWarning(
          `Trace proofs arrive faster than maxProofsPerSecond (${this.rate}); late proofs are linked instead of continued`,
          { code: "PULSERILL_SDK_TRACE_PROOF_LIMIT" },
        );
      }
    }
    if (second <= this.floor) return false;
    let set = this.nonces.get(second);
    if (!set) this.nonces.set(second, (set = new Set()));
    set.add(nonce);
    this.held++;
    return true;
  }
  private drop(second: number, set: Set<string>) {
    this.nonces.delete(second);
    this.held -= set.size;
    this.floor = Math.max(this.floor, second);
  }
}

/** Consume once and check the receiving scope; callers cannot forge verified objects. */
export function takeVerifiedIngress(
  capability: VerifiedIngress | undefined,
  identity: TraceIdentity,
) {
  if (!capability) return undefined;
  const value = verified.get(capability);
  verified.delete(capability);
  return value &&
    value.expires >= Date.now() &&
    value.app === identity.app &&
    value.environment === identity.environment &&
    value.service === identity.service
    ? value
    : undefined;
}
