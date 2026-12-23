import { createHmac, timingSafeEqual } from "node:crypto";
import { parseTraceparent, traceparent } from "./trace.js";
import type { TraceIdentity } from "./trust.js";

export type QueueIdentity = {
  engine: string;
  /** Operator-reviewed alias, never a message, customer or job identifier. */
  queue: string;
  vhost?: string;
};
declare const verifiedMessage: unique symbol;
export type VerifiedMessage = { readonly [verifiedMessage]: true };
type MessageLink = TraceIdentity & {
  traceId: string;
  producerSpanId: string;
  producerService: string;
  sampled: boolean;
  created: number;
  expires: number;
};
const verified = new WeakMap<VerifiedMessage, MessageLink>();
const code = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
const purpose = "health-monitor-message-v1\n";
export const messageTraceHeader = "x-monitor-message-proof";
type Peer = QueueIdentity & { service: string; key: string };
const target = (peer: QueueIdentity & { service: string }) =>
  JSON.stringify([peer.service, peer.engine, peer.queue, peer.vhost ?? ""]);

/** Separate queue trust: an HTTP peer grant never authorizes message provenance. */
export class MessageTraceTrust {
  readonly identity: Readonly<TraceIdentity>;
  private peers: Map<string, string>;
  private destinations: Map<string, string>;
  private maxAgeMs: number;
  constructor(
    identity: TraceIdentity,
    options: {
      peers?: readonly Peer[];
      destinations?: readonly Peer[];
      /** Default one hour; delayed jobs may explicitly allow up to seven days. */
      maxAgeSeconds?: number;
    } = {},
  ) {
    if (
      [identity.app, identity.environment, identity.service].some(
        (value) => typeof value !== "string" || !code.test(value),
      )
    )
      throw Error("Invalid message trace identity");
    const age = options.maxAgeSeconds ?? 3600;
    if (!Number.isSafeInteger(age) || age < 60 || age > 604800)
      throw Error("Invalid message trace lifetime");
    this.maxAgeMs = age * 1000;
    this.identity = Object.freeze({
      app: identity.app,
      environment: identity.environment,
      service: identity.service,
    });
    const compile = (peers: readonly Peer[] = []) => {
      if (peers.length > 20) throw Error("Message trace peer limit");
      const entries = new Map<string, string>();
      for (const peer of peers) {
        if (
          !code.test(peer.engine) ||
          !code.test(peer.service) ||
          !code.test(peer.queue) ||
          (peer.vhost !== undefined && !code.test(peer.vhost)) ||
          typeof peer.key !== "string" ||
          Buffer.byteLength(peer.key) < 32 ||
          Buffer.byteLength(peer.key) > 512 ||
          entries.has(target(peer))
        )
          throw Error("Invalid message trace peer");
        entries.set(target(peer), peer.key);
      }
      return entries;
    };
    this.peers = compile(options.peers);
    this.destinations = compile(options.destinations);
  }
  sign(queue: QueueIdentity, service: string, parent = traceparent()) {
    const key = this.destinations.get(target({ ...queue, service }));
    if (!key || !parent || !parseTraceparent(parent)) return undefined;
    const at = Date.now();
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        ...this.identity,
        to: service,
        engine: queue.engine,
        queue: queue.queue,
        vhost: queue.vhost ?? "",
        at,
        expires: at + this.maxAgeMs,
        parent,
      }),
    ).toString("base64url");
    return {
      traceparent: parent,
      [messageTraceHeader]:
        payload +
        "." +
        createHmac("sha256", key)
          .update(purpose)
          .update(payload)
          .digest("base64url"),
    };
  }
  verify(queue: QueueIdentity, metadata: unknown): VerifiedMessage | undefined {
    try {
      if (!metadata || typeof metadata !== "object") return undefined;
      const headers = metadata as Record<string, unknown>;
      const proof = headers[messageTraceHeader];
      if (typeof proof !== "string" || proof.length > 2048) return undefined;
      const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(proof);
      if (!match) return undefined;
      const data = JSON.parse(
        Buffer.from(match[1], "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      const now = Date.now();
      if (
        Object.keys(data).sort().join(",") !==
          "app,at,engine,environment,expires,parent,queue,service,to,v,vhost" ||
        data.v !== 1 ||
        data.app !== this.identity.app ||
        data.environment !== this.identity.environment ||
        data.to !== this.identity.service ||
        data.engine !== queue.engine ||
        data.queue !== queue.queue ||
        data.vhost !== (queue.vhost ?? "") ||
        typeof data.service !== "string" ||
        !Number.isSafeInteger(data.at) ||
        !Number.isSafeInteger(data.expires) ||
        Number(data.at) - now > 5000 ||
        Number(data.expires) < now ||
        Number(data.expires) <= Number(data.at) ||
        Number(data.expires) - Number(data.at) > this.maxAgeMs ||
        now - Number(data.at) > this.maxAgeMs ||
        data.parent !== headers.traceparent
      )
        return undefined;
      const parent = parseTraceparent(
        typeof data.parent === "string" ? data.parent : undefined,
      );
      const key = this.peers.get(target({ ...queue, service: data.service }));
      if (!parent || !key) return undefined;
      const expected = createHmac("sha256", key)
        .update(purpose)
        .update(match[1])
        .digest();
      const actual = Buffer.from(match[2], "base64url");
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        return undefined;
      const capability = Object.freeze({}) as VerifiedMessage;
      verified.set(capability, {
        ...this.identity,
        traceId: parent.traceId,
        producerSpanId: parent.spanId,
        producerService: data.service,
        sampled: parent.sampled,
        created: Number(data.at),
        expires: Number(data.expires),
      });
      return capability;
    } catch {
      return undefined;
    }
  }
}

/** Consume each opaque capability once. Re-verifying a legitimate redelivery creates a new execution. */
export function takeVerifiedMessage(
  capability: VerifiedMessage | undefined,
  identity: TraceIdentity,
) {
  if (!capability) return undefined;
  const link = verified.get(capability);
  verified.delete(capability);
  return link &&
    link.expires >= Date.now() &&
    link.app === identity.app &&
    link.environment === identity.environment &&
    link.service === identity.service
    ? link
    : undefined;
}
export function verifiedMessageAge(
  capability: VerifiedMessage | undefined,
  identity: TraceIdentity,
) {
  const link = capability ? verified.get(capability) : undefined;
  return link &&
    link.expires >= Date.now() &&
    link.app === identity.app &&
    link.environment === identity.environment &&
    link.service === identity.service
    ? Math.max(0, Date.now() - link.created)
    : undefined;
}
