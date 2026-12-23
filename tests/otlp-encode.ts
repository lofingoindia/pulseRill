// Test-side OTLP builders: requests are written once in the OTLP JSON shape
// (lowerCamelCase, hex ids, nanosecond strings) and encoded as JSON or as
// binary protobuf with the field numbers of opentelemetry-proto, so every case
// can run in both encodings.
import { randomBytes } from "node:crypto";

type Json = Record<string, any>;
const varint = (value: bigint | number) => {
  let n = BigInt.asUintN(64, BigInt(value));
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
};
const key = (field: number, wire: number) => varint(field * 8 + wire);
const bytes = (field: number, payload: Buffer) =>
  Buffer.concat([key(field, 2), varint(payload.length), payload]);
const text = (field: number, value: string | undefined) =>
  value === undefined ? Buffer.alloc(0) : bytes(field, Buffer.from(value));
const number = (field: number, value: number | string | undefined) =>
  value === undefined ? Buffer.alloc(0) : Buffer.concat([key(field, 0), varint(BigInt(value))]);
const fixed64 = (field: number, value: string | number | undefined) => {
  if (value === undefined) return Buffer.alloc(0);
  const payload = Buffer.alloc(8);
  payload.writeBigUInt64LE(BigInt(value));
  return Buffer.concat([key(field, 1), payload]);
};
const hex = (field: number, value: string | undefined) =>
  value === undefined ? Buffer.alloc(0) : bytes(field, Buffer.from(value, "hex"));
const many = (field: number, values: Json[] | undefined, encode: (value: Json) => Buffer) =>
  Buffer.concat((values ?? []).map((value) => bytes(field, encode(value))));

function anyValue(value: Json): Buffer {
  if ("stringValue" in value) return text(1, value.stringValue);
  if ("boolValue" in value) return number(2, value.boolValue ? 1 : 0);
  if ("intValue" in value) return number(3, value.intValue);
  if ("doubleValue" in value) {
    const payload = Buffer.alloc(8);
    payload.writeDoubleLE(Number(value.doubleValue));
    return Buffer.concat([key(4, 1), payload]);
  }
  if ("arrayValue" in value) return bytes(5, many(1, value.arrayValue.values, anyValue));
  if ("kvlistValue" in value) return bytes(6, many(1, value.kvlistValue.values, keyValue));
  if ("bytesValue" in value) return bytes(7, Buffer.from(value.bytesValue, "base64"));
  return Buffer.alloc(0);
}
function keyValue(kv: Json) {
  return Buffer.concat([text(1, kv.key), kv.value ? bytes(2, anyValue(kv.value)) : Buffer.alloc(0)]);
}
const attributes = (field: number, list: Json[] | undefined) => many(field, list, keyValue);
function span(s: Json) {
  return Buffer.concat([
    hex(1, s.traceId),
    hex(2, s.spanId),
    text(3, s.traceState),
    hex(4, s.parentSpanId),
    text(5, s.name),
    number(6, s.kind),
    fixed64(7, s.startTimeUnixNano),
    fixed64(8, s.endTimeUnixNano),
    attributes(9, s.attributes),
    number(10, s.droppedAttributesCount),
    many(11, s.events, (e) =>
      Buffer.concat([
        fixed64(1, e.timeUnixNano),
        text(2, e.name),
        attributes(3, e.attributes),
        number(4, e.droppedAttributesCount),
      ]),
    ),
    number(12, s.droppedEventsCount),
    many(13, s.links, (l) =>
      Buffer.concat([
        hex(1, l.traceId),
        hex(2, l.spanId),
        text(3, l.traceState),
        attributes(4, l.attributes),
        number(5, l.droppedAttributesCount),
      ]),
    ),
    number(14, s.droppedLinksCount),
    s.status
      ? bytes(15, Buffer.concat([text(2, s.status.message), number(3, s.status.code)]))
      : Buffer.alloc(0),
  ]);
}
/** The binary protobuf encoding of an OTLP JSON ExportTraceServiceRequest. */
export function toProtobuf(request: Json) {
  return many(1, request.resourceSpans, (rs) =>
    Buffer.concat([
      rs.resource
        ? bytes(
            1,
            Buffer.concat([
              attributes(1, rs.resource.attributes),
              number(2, rs.resource.droppedAttributesCount),
            ]),
          )
        : Buffer.alloc(0),
      many(2, rs.scopeSpans, (ss) =>
        Buffer.concat([
          ss.scope
            ? bytes(1, Buffer.concat([text(1, ss.scope.name), text(2, ss.scope.version)]))
            : Buffer.alloc(0),
          many(2, ss.spans, span),
        ]),
      ),
    ]),
  );
}
export const encodings = ["protobuf", "json"] as const;
export type Encoding = (typeof encodings)[number];
export const contentType = (encoding: Encoding) =>
  encoding === "json" ? "application/json" : "application/x-protobuf";
export function encode(request: Json, encoding: Encoding) {
  return encoding === "json" ? Buffer.from(JSON.stringify(request)) : toProtobuf(request);
}

/** An OTLP attribute list from plain values. */
export function attrs(values: Record<string, unknown>): Json[] {
  const value = (v: unknown): Json =>
    typeof v === "string"
      ? { stringValue: v }
      : typeof v === "boolean"
        ? { boolValue: v }
        : Number.isInteger(v)
          ? { intValue: String(v) }
          : typeof v === "number"
            ? { doubleValue: v }
            : Array.isArray(v)
              ? { arrayValue: { values: v.map(value) } }
              : {};
  return Object.entries(values).map(([k, v]) => ({ key: k, value: value(v) }));
}
export const nanos = (ms: number) => String(BigInt(Math.round(ms * 1000)) * 1000n);
export const traceId = () => randomBytes(16).toString("hex");
export const spanId = () => randomBytes(8).toString("hex");
/** A valid OTLP span that ended just before `now`. */
export function otlpSpan(now: number, fields: Json = {}): Json {
  return {
    traceId: traceId(),
    spanId: spanId(),
    name: "GET /orders/:id",
    kind: 2,
    startTimeUnixNano: nanos(now - 50),
    endTimeUnixNano: nanos(now - 10),
    attributes: attrs({ "http.route": "/orders/:id" }),
    status: {},
    ...fields,
  };
}
/** One ResourceSpans per resource attribute set. */
export function otlpRequest(
  groups: { resource: Record<string, unknown>; spans: Json[]; scope?: Json }[],
): Json {
  return {
    resourceSpans: groups.map((group) => ({
      resource: { attributes: attrs(group.resource) },
      scopeSpans: [{ scope: group.scope ?? { name: "tests", version: "1.0.0" }, spans: group.spans }],
    })),
  };
}
