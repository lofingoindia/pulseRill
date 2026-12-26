import { AsyncLocalStorage } from "node:async_hooks";
import { randomFillSync } from "node:crypto";
import type { TraceContext } from "./types.js";

export const traceStorage = new AsyncLocalStorage<TraceContext | undefined>();
/**
 * Contexts whose span has finished. Work that outlives its span (a timer,
 * listener or pool callback created inside it) still sees the context in
 * AsyncLocalStorage, but a finished context is never used as a parent again.
 */
const endedContexts = new WeakSet<TraceContext>();
/** @internal Marks a context's span as finished. */
export function endContext(context: TraceContext) {
  endedContexts.add(context);
}
/** The active context, unless its span has already finished. */
export function liveContext(context = traceStorage.getStore()) {
  return context && !endedContexts.has(context) ? context : undefined;
}
// One CSPRNG fill serves many IDs. randomBytes() per ID cost ~3.5 µs of per-call
// overhead, the largest single cost of a sampled span. Bytes are never reused.
const entropy = Buffer.allocUnsafe(4096);
let entropyOffset = entropy.length;
function randomHex(bytes: number): string {
  if (entropyOffset + bytes > entropy.length) {
    randomFillSync(entropy);
    entropyOffset = 0;
  }
  const start = entropyOffset;
  entropyOffset += bytes;
  const hex = entropy.toString("hex", start, entropyOffset);
  // W3C trace context forbids all-zero IDs, and parseTraceparent rejects them.
  return /^0+$/.test(hex) ? randomHex(bytes) : hex;
}
/**
 * Four bytes of epoch seconds, then 12 random bytes (the X-Ray id layout): ids
 * in time order let the collector append to its trace indexes instead of
 * writing pages all over them. Sampling reads only the random end.
 */
export const traceId = () =>
  (Math.floor(Date.now() / 1000) >>> 0).toString(16).padStart(8, "0") + randomHex(12);
export const spanId = () => randomHex(8);

/** W3C trace-flags: sampled (bit 0) and Level 2 random trace id (bit 1). */
export const sampledFlag = 0x01;
export const randomFlag = 0x02;
export type RemoteParent = {
  traceId: string;
  spanId: string;
  sampled: boolean;
  /** Raw trace-flags of the incoming header. */
  flags: number;
};
const hexId = /^[0-9a-f]+$/;
/**
 * W3C Trace Context `traceparent`. Version 00 must be exactly 55 characters.
 * A higher version is parsed best effort (Level 2 §"Versioning"): the first
 * four fields are read and anything after a following "-" is ignored.
 * Version ff, uppercase hex and all-zero ids are invalid.
 */
export function parseTraceparent(
  value: string | null | undefined,
): RemoteParent | null {
  if (typeof value !== "string" || value.length < 55 || value.length > 512)
    return null;
  value = value.trim();
  const version = value.slice(0, 2);
  if (!/^[0-9a-f]{2}$/.test(version) || version === "ff") return null;
  if (version === "00" ? value.length !== 55 : value.length > 55 && value[55] !== "-")
    return null;
  if (value[2] !== "-" || value[35] !== "-" || value[52] !== "-") return null;
  const id = value.slice(3, 35),
    parent = value.slice(36, 52),
    flags = value.slice(53, 55);
  if (
    !hexId.test(id) ||
    !hexId.test(parent) ||
    !/^[0-9a-f]{2}$/.test(flags) ||
    /^0+$/.test(id) ||
    /^0+$/.test(parent)
  )
    return null;
  const bits = parseInt(flags, 16);
  return {
    traceId: id,
    spanId: parent,
    sampled: (bits & sampledFlag) === sampledFlag,
    flags: bits,
  };
}
/** Version 00 header for a context; only the sampled and random flags are emitted. */
export function traceparent(context = liveContext()) {
  return context
    ? formatTraceparent(
        context.traceId,
        context.spanId,
        context.sampled,
        context.random !== false,
      )
    : undefined;
}
export function formatTraceparent(
  trace: string,
  span: string,
  sampled: boolean,
  random = true,
) {
  return `00-${trace}-${span}-0${(sampled ? sampledFlag : 0) | (random ? randomFlag : 0)}`;
}

/**
 * Deterministic root sampling on the 56 rightmost trace id bits (OpenTelemetry
 * ProbabilitySampler): sampled when R >= (1 - ratio) * 2^56. Every service
 * using the same ratio makes the same decision for a trace id.
 */
export function sampledByRatio(trace: string, ratio: number) {
  if (!(ratio > 0)) return false;
  if (ratio >= 1) return true;
  const high = parseInt(trace.slice(18, 25), 16),
    low = parseInt(trace.slice(25, 32), 16);
  // Compare in two 28-bit halves so the 56-bit value is never rounded.
  const threshold = (1 - ratio) * 2 ** 28;
  const thresholdHigh = Math.floor(threshold);
  if (high !== thresholdHigh) return high > thresholdHigh;
  return low >= Math.ceil((threshold - thresholdHigh) * 2 ** 28);
}

const tracestateKey =
  /^(?:[a-z][a-z0-9_\-*/]{0,255}|[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13})$/;
const tracestateValue = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;
/**
 * W3C `tracestate`: at most 32 valid, unique list members. An invalid header is
 * discarded as a whole (the spec allows that). A valid header is returned as
 * received apart from optional whitespace and empty members. Over 512
 * characters, members longer than 128 characters are removed first, then
 * members from the right, until it fits.
 */
export function parseTracestate(value: string | null | undefined) {
  if (typeof value !== "string" || !value || value.length > 8192)
    return undefined;
  const members: string[] = [];
  const keys = new Set<string>();
  for (const raw of value.split(",")) {
    const member = raw.trim();
    if (!member) continue;
    const equals = member.indexOf("=");
    if (equals < 1) return undefined;
    const key = member.slice(0, equals),
      item = member.slice(equals + 1);
    if (!tracestateKey.test(key) || !tracestateValue.test(item) || keys.has(key))
      return undefined;
    keys.add(key);
    members.push(member);
    if (members.length > 32) return undefined;
  }
  let length = members.join(",").length;
  if (length > 512) {
    for (let index = members.length - 1; index >= 0 && length > 512; index--)
      if (members[index].length > 128) {
        length -= members[index].length + 1;
        members.splice(index, 1);
      }
    while (members.length && members.join(",").length > 512) members.pop();
  }
  return members.length ? members.join(",") : undefined;
}

/** W3C optional whitespace is spaces and tabs only; other Unicode whitespace is not trimmed. */
const ows = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, "");
const baggageKey = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const baggageValue = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;
/**
 * W3C `baggage`, kept as opaque list members (values stay percent-encoded and
 * properties are kept). Invalid members are removed; at most 64 members and
 * 8192 bytes are kept: a member that would not fit in the 8192 bytes is
 * skipped whole and later members still fit if they can. Valid input is
 * returned as received apart from optional whitespace.
 */
export function parseBaggage(value: string | null | undefined) {
  if (typeof value !== "string" || !value || value.length > 65536)
    return undefined;
  const members: string[] = [];
  let bytes = 0;
  for (const raw of value.split(",")) {
    if (members.length >= 64) break;
    const parts = raw.split(";").map(ows);
    const pair = parts[0],
      equals = pair.indexOf("=");
    if (equals < 1) continue;
    const key = ows(pair.slice(0, equals)),
      item = ows(pair.slice(equals + 1));
    if (!baggageKey.test(key) || !baggageValue.test(item)) continue;
    // property = key [ "=" value ]; one invalid property drops the member, so
    // nothing outside the W3C grammar (CR/LF, NUL, non-ASCII) is ever forwarded.
    const properties: string[] = [];
    let valid = true;
    for (const property of parts.slice(1)) {
      if (!property) continue;
      const split = property.indexOf("="),
        name = ows(split < 0 ? property : property.slice(0, split)),
        text = split < 0 ? undefined : ows(property.slice(split + 1));
      if (
        !baggageKey.test(name) ||
        (text !== undefined && text !== "" && !baggageValue.test(text))
      ) {
        valid = false;
        break;
      }
      properties.push(text === undefined ? name : `${name}=${text}`);
    }
    if (!valid) continue;
    const member = [`${key}=${item}`, ...properties].join(";");
    const size = Buffer.byteLength(member) + (members.length ? 1 : 0);
    if (bytes + size > 8192) continue;
    bytes += size;
    members.push(member);
  }
  return members.length ? members.join(",") : undefined;
}

export function jobLink() {
  return liveContext()?.traceId;
}
