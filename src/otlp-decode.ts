// Decodes an OTLP ExportTraceServiceRequest (binary protobuf or OTLP JSON)
// into protocol v2 wire spans grouped by resource and instrumentation scope.
//
// Two steps, so a large request never exists as decoded spans at once:
// scanOtlpTraces frames the request (resources and scopes decoded, each span
// kept as its undecoded protobuf message or parsed JSON value), and
// decodeOtlpSpan converts one span when its chunk is stored. Only the first
// `maxSpans` spans are kept; the rest are counted, since one request can
// never store more than the span window holds.
//
// The decoder only frames and converts; spanV2Schema validates each span
// afterwards, so both encodings share one span contract. It applies the v2
// normal limits while reading, so data past a limit is skipped without being
// materialized: the first 128 attributes per map, events and links per span
// are kept and the rest are added to the matching dropped count. A value the
// v2 model cannot hold (an empty value, an array longer than 1024 or nested
// deeper than 4, a key longer than 128 characters) drops that attribute and
// counts it. A span, scope or resource whose own bytes are malformed is
// invalid so its spans can be rejected one by one; only a request whose
// framing is broken throws OtlpDecodeError (HTTP 400).
import {
  redactText,
  storedValue,
  traceLimitsV2,
  traceSafetyCapsV2,
  truncate,
  type AttributeValue,
  type Attributes,
} from "./protocol.js";
import { OtlpDecodeError, ProtoReader, type OtlpEncoding } from "./otlp-wire.js";

export const otlpDecodeLimits = Object.freeze({
  /** Nesting of array and key-value list values inside one attribute. */
  depth: 4,
});

/** A span in the v2 wire shape, not yet validated; null when undecodable. */
export type OtlpWireSpan = Record<string, unknown> | null;
/**
 * The spans of one instrumentation scope, undecoded: protobuf Span messages
 * (ProtoReader) or OTLP JSON span values. `valid` is false when the scope
 * itself could not be decoded; then every span of it is rejected.
 */
export type OtlpScope = {
  /** Name and version, at most as long as the attributes they become. */
  name?: string;
  version?: string;
  valid: boolean;
  spans: unknown[];
};
export type OtlpResource = {
  /** false when the resource could not be decoded. */
  valid: boolean;
  attributes: Attributes;
  droppedAttributesCount: number;
  scopes: OtlpScope[];
};
export type OtlpScan = {
  encoding: OtlpEncoding;
  resources: OtlpResource[];
  /** Every span of the request, kept or not. */
  spans: number;
  /** Spans past `maxSpans`: counted, never decoded. */
  excess: number;
};

const spanKinds = ["internal", "internal", "server", "client", "producer", "consumer"];
const statusCodes = ["unset", "ok", "error"];
const kindName = (value: number) => spanKinds[value] ?? "invalid";
const statusName = (value: number) => statusCodes[value] ?? "invalid";
const maxCount = 4294967295;

/**
 * A text over `cap`, the most the span schema takes, cut to `length`. Its
 * secrets are redacted first: one across the cut would lose the part that
 * identifies it. Any other text is left whole and is redacted, then cut, once:
 * when the span is stored (normalizeSpanV2).
 */
const shorten = (text: string, length: number, cap = length) =>
  text.length > cap ? truncate(redactText(text), length) : text;

/**
 * Collects one attribute map under the v2 limits. A string value over
 * `valueLength` is redacted and cut here; any other is left to the storage step.
 */
class AttributeMap {
  readonly entries = new Map<string, AttributeValue>();
  dropped = 0;
  constructor(readonly valueLength: number = traceSafetyCapsV2.attributeValueLength) {}
  full() {
    return this.entries.size >= traceLimitsV2.attributes;
  }
  add(key: string, value: AttributeValue | undefined) {
    if (
      value === undefined ||
      key.length < 1 ||
      // The span schema (a zod record) would drop it without counting it.
      key === "__proto__" ||
      key.length > traceSafetyCapsV2.attributeKeyLength ||
      (this.full() && !this.entries.has(key))
    )
      this.dropped++;
    else this.entries.set(key, value);
  }
  object(): Attributes {
    return Object.fromEntries(this.entries);
  }
}

/**
 * A resource's attributes. Its values are cut to their stored length here: the
 * storage step redacts a resource again for every chunk of its spans.
 */
const resourceMap = () => new AttributeMap(traceLimitsV2.attributeValueLength);

/** A decoded AnyValue before it becomes an attribute value. */
type Plain = string | number | boolean | Plain[] | { [key: string]: Plain };
const drop: unique symbol = Symbol("drop");
type Decoded = Plain | typeof drop;
function int64Value(value: bigint): Plain {
  // Exact as a number when it fits; otherwise the decimal string, never a rounded number.
  return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value.toString();
}
function doubleValue(value: number): Plain {
  return Number.isFinite(value) ? value : String(value);
}
/**
 * The JSON text of a list. Its strings are redacted and cut first: escaped
 * quotes hide a credential from redactText, and escapes make a long string up
 * to six times longer, more than one match of redactText may cover.
 */
const jsonText = (value: Plain) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === "string"
      ? truncate(redactText(item), traceLimitsV2.attributeValueLength)
      : item,
  );
/**
 * The v2 attribute value of a decoded AnyValue: primitives and homogeneous
 * primitive arrays as they are; any other array, a key-value list or bytes
 * (already base64) as their JSON text. A value over `length` is redacted and
 * cut like normalizeAttributes does, for the same reason as in `shorten`.
 */
function attributeValue(
  key: string,
  value: Decoded,
  length: number,
): AttributeValue | undefined {
  if (value === drop) return undefined;
  const list = Array.isArray(value),
    type = list ? typeof value[0] : "object";
  const kept =
    typeof value !== "object" ||
    (list && type !== "object" && value.every((item) => typeof item === type))
      ? (value as AttributeValue)
      : jsonText(value);
  const isLong = (item: Plain) => typeof item === "string" && item.length > length;
  return (Array.isArray(kept) ? kept.some(isLong) : isLong(kept))
    ? storedValue(key, kept)
    : kept;
}

// ---------------------------------------------------------------------------
// Binary protobuf
// ---------------------------------------------------------------------------

function protoAnyValue(r: ProtoReader, depth: number): Decoded {
  let value: Decoded = drop;
  while (!r.done()) {
    const { field, wire } = r.tag();
    switch (field) {
      case 1:
        r.expect(wire, 2);
        value = r.string();
        break;
      case 2:
        r.expect(wire, 0);
        value = r.varint64() !== 0n;
        break;
      case 3:
        r.expect(wire, 0);
        value = int64Value(r.varint64());
        break;
      case 4:
        r.expect(wire, 1);
        value = doubleValue(r.double());
        break;
      case 5:
      case 6: {
        r.expect(wire, 2);
        const inner = r.message();
        value = depth >= otlpDecodeLimits.depth ? drop : protoList(inner, field === 6, depth + 1);
        break;
      }
      case 7: {
        r.expect(wire, 2);
        const { start, end } = r.bytes();
        // No more than is kept: base64 has no secret to find past the cut.
        value = r.buf.toString(
          "base64",
          start,
          Math.min(end, start + traceLimitsV2.attributeValueLength),
        );
        break;
      }
      default:
        // string_value_strindex (8) is for profiles only: treated as absent.
        r.skip(wire);
    }
  }
  return value;
}
/** ArrayValue (keyed = false) or KeyValueList (keyed = true). */
function protoList(r: ProtoReader, keyed: boolean, depth: number): Decoded {
  const items: Plain[] = [];
  const entries: [string, Plain][] = [];
  let count = 0;
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field !== 1) {
      r.skip(wire);
      continue;
    }
    r.expect(wire, 2);
    const inner = r.message();
    if (++count > traceSafetyCapsV2.arrayValues) return drop;
    if (keyed) {
      const { key, value } = protoKeyValue(inner, depth);
      if (value === drop) return drop;
      entries.push([key, value]);
    } else {
      const value = protoAnyValue(inner, depth);
      if (value === drop) return drop;
      items.push(value);
    }
  }
  return keyed ? Object.fromEntries(entries) : items;
}
function protoKeyValue(r: ProtoReader, depth: number): { key: string; value: Decoded } {
  let key = "",
    value: Decoded = drop;
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1) {
      r.expect(wire, 2);
      key = r.string();
    } else if (field === 2) {
      r.expect(wire, 2);
      value = protoAnyValue(r.message(), depth);
    } else r.skip(wire); // key_strindex (3): profiles only.
  }
  return { key, value };
}
function protoAttribute(r: ProtoReader, map: AttributeMap) {
  if (map.full()) {
    map.dropped++;
    return;
  }
  const { key, value } = protoKeyValue(r, 0);
  map.add(key, attributeValue(key, value, map.valueLength));
}
const hex = (r: ProtoReader) => {
  const { start, end } = r.bytes();
  return r.buf.toString("hex", start, end);
};
const count = (r: ProtoReader, wire: number) => {
  r.expect(wire, 0);
  return Math.min(maxCount, r.varint());
};
/** Epoch milliseconds (fractional) of a Unix-nanosecond timestamp. */
const millis = (nanos: bigint) => Number(nanos / 1000n) / 1000;

function protoEvent(r: ProtoReader) {
  const attributes = new AttributeMap();
  let name = "",
    time = 0n,
    dropped = 0;
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1) {
      r.expect(wire, 1);
      time = r.fixed64();
    } else if (field === 2) {
      r.expect(wire, 2);
      name = r.string();
    } else if (field === 3) {
      r.expect(wire, 2);
      protoAttribute(r.message(), attributes);
    } else if (field === 4) dropped = count(r, wire);
    else r.skip(wire);
  }
  return {
    name: shorten(name, traceSafetyCapsV2.eventNameLength),
    time: millis(time),
    attributes: attributes.object(),
    droppedAttributesCount: Math.min(maxCount, dropped + attributes.dropped),
  };
}
function protoLink(r: ProtoReader) {
  const attributes = new AttributeMap();
  let traceId = "",
    spanId = "",
    traceState = "",
    dropped = 0;
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1 || field === 2) {
      r.expect(wire, 2);
      if (field === 1) traceId = hex(r);
      else spanId = hex(r);
    } else if (field === 3) {
      r.expect(wire, 2);
      traceState = r.string();
    } else if (field === 4) {
      r.expect(wire, 2);
      protoAttribute(r.message(), attributes);
    } else if (field === 5) dropped = count(r, wire);
    else r.skip(wire); // flags (6)
  }
  return {
    traceId,
    spanId,
    ...(traceState ? { traceState } : {}),
    attributes: attributes.object(),
    droppedAttributesCount: Math.min(maxCount, dropped + attributes.dropped),
  };
}
function protoSpan(r: ProtoReader): Record<string, unknown> {
  const attributes = new AttributeMap();
  const events: unknown[] = [],
    links: unknown[] = [];
  let traceId = "",
    spanId = "",
    parentId = "",
    traceState = "",
    name = "",
    kind = 0,
    start = 0n,
    end = 0n,
    status: { code: number; message: string } | undefined,
    droppedAttributes = 0,
    droppedEvents = 0,
    droppedLinks = 0;
  while (!r.done()) {
    const { field, wire } = r.tag();
    switch (field) {
      case 1:
      case 2:
      case 4: {
        r.expect(wire, 2);
        const id = hex(r);
        if (field === 1) traceId = id;
        else if (field === 2) spanId = id;
        else parentId = id;
        break;
      }
      case 3:
        r.expect(wire, 2);
        traceState = r.string();
        break;
      case 5:
        r.expect(wire, 2);
        name = r.string();
        break;
      case 6:
        r.expect(wire, 0);
        kind = r.varint();
        break;
      case 7:
      case 8:
        r.expect(wire, 1);
        if (field === 7) start = r.fixed64();
        else end = r.fixed64();
        break;
      case 9:
        r.expect(wire, 2);
        protoAttribute(r.message(), attributes);
        break;
      case 10:
        droppedAttributes = count(r, wire);
        break;
      case 11:
      case 13: {
        r.expect(wire, 2);
        const inner = r.message();
        const list = field === 11 ? events : links;
        if (list.length >= traceLimitsV2.events) {
          if (field === 11) droppedEvents++;
          else droppedLinks++;
        } else list.push(field === 11 ? protoEvent(inner) : protoLink(inner));
        break;
      }
      case 12:
        droppedEvents += count(r, wire);
        break;
      case 14:
        droppedLinks += count(r, wire);
        break;
      case 15: {
        r.expect(wire, 2);
        const inner = r.message();
        status = { code: 0, message: "" };
        while (!inner.done()) {
          const tag = inner.tag();
          if (tag.field === 2) {
            inner.expect(tag.wire, 2);
            status.message = inner.string();
          } else if (tag.field === 3) {
            inner.expect(tag.wire, 0);
            status.code = inner.varint();
          } else inner.skip(tag.wire);
        }
        break;
      }
      default:
        r.skip(wire); // flags (16), type (17) and unknown fields
    }
  }
  return wireSpan({
    traceId,
    spanId,
    parentId,
    traceState,
    name,
    kind,
    start,
    end,
    status,
    attributes,
    droppedAttributes,
    events,
    droppedEvents,
    links,
    droppedLinks,
  });
}
/** The v2 wire span of decoded fields (same for both encodings). */
function wireSpan(s: {
  traceId: string;
  spanId: string;
  parentId: string;
  traceState: string;
  name: string;
  kind: number;
  start: bigint;
  end: bigint;
  status: { code: number; message: string } | undefined;
  attributes: AttributeMap;
  droppedAttributes: number;
  events: unknown[];
  droppedEvents: number;
  links: unknown[];
  droppedLinks: number;
}): Record<string, unknown> {
  const code = s.status ? statusName(s.status.code) : "unset";
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    // An empty parent span id means a root span.
    ...(s.parentId ? { parentId: s.parentId } : {}),
    ...(s.traceState ? { traceState: s.traceState } : {}),
    // Over-long names and messages are cut (like attribute values), not rejected.
    name: shorten(s.name, traceSafetyCapsV2.nameLength),
    kind: kindName(s.kind),
    start: millis(s.start),
    // Exact nanosecond difference; negative (end before start) fails the schema.
    durationMs: Number(s.end - s.start) / 1e6,
    status:
      s.status?.message && code === "error"
        ? {
            code,
            message: shorten(
              s.status.message,
              traceLimitsV2.statusMessageLength,
              traceSafetyCapsV2.statusMessageLength,
            ),
          }
        : { code },
    attributes: s.attributes.object(),
    events: s.events,
    links: s.links,
    droppedAttributesCount: Math.min(maxCount, s.droppedAttributes + s.attributes.dropped),
    droppedEventsCount: Math.min(maxCount, s.droppedEvents),
    droppedLinksCount: Math.min(maxCount, s.droppedLinks),
  };
}
function protoScopeSpans(r: ProtoReader, scan: OtlpScan, maxSpans: number): OtlpScope {
  const scope: OtlpScope = { valid: true, spans: [] };
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1) {
      r.expect(wire, 2);
      const inner = r.message();
      try {
        while (!inner.done()) {
          const tag = inner.tag();
          if (tag.field === 1 || tag.field === 2) {
            inner.expect(tag.wire, 2);
            const text = shorten(inner.string(), traceLimitsV2.attributeValueLength);
            if (tag.field === 1) scope.name = text;
            else scope.version = text;
          } else inner.skip(tag.wire); // scope attributes are not stored
        }
      } catch (error) {
        if (!(error instanceof OtlpDecodeError)) throw error;
        scope.valid = false;
      }
    } else if (field === 2) {
      r.expect(wire, 2);
      // Framed here (a length past the end is a broken request); decoded later.
      const span = r.message();
      if (++scan.spans > maxSpans) scan.excess++;
      else scope.spans.push(span);
    } else r.skip(wire);
  }
  return scope;
}
function protoResourceSpans(r: ProtoReader, scan: OtlpScan, maxSpans: number): OtlpResource {
  const attributes = resourceMap();
  const resource: OtlpResource = {
    valid: true,
    attributes: {},
    droppedAttributesCount: 0,
    scopes: [],
  };
  let dropped = 0;
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1) {
      r.expect(wire, 2);
      const inner = r.message();
      try {
        while (!inner.done()) {
          const tag = inner.tag();
          if (tag.field === 1) {
            inner.expect(tag.wire, 2);
            protoAttribute(inner.message(), attributes);
          } else if (tag.field === 2) dropped = count(inner, tag.wire);
          else inner.skip(tag.wire); // entity_refs (3)
        }
      } catch (error) {
        if (!(error instanceof OtlpDecodeError)) throw error;
        resource.valid = false;
      }
    } else if (field === 2) {
      r.expect(wire, 2);
      const scope = protoScopeSpans(r.message(), scan, maxSpans);
      // Empty envelopes are ignored (OTLP: receivers MAY drop them).
      if (scope.spans.length) resource.scopes.push(scope);
    } else r.skip(wire); // schema_url (3)
  }
  resource.attributes = attributes.object();
  resource.droppedAttributesCount = Math.min(maxCount, dropped + attributes.dropped);
  return resource;
}
function scanProtobuf(body: Buffer, maxSpans: number): OtlpScan {
  const scan: OtlpScan = { encoding: "protobuf", resources: [], spans: 0, excess: 0 };
  const r = new ProtoReader(body);
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1) {
      r.expect(wire, 2);
      const resource = protoResourceSpans(r.message(), scan, maxSpans);
      if (resource.scopes.length) scan.resources.push(resource);
    } else r.skip(wire);
  }
  return scan;
}

// ---------------------------------------------------------------------------
// OTLP JSON: the protobuf JSON mapping with lowerCamelCase keys only, hex
// trace and span ids, integer enums and int64 as a decimal string or number.
// Unknown keys are ignored. A null field is an absent one (its default); null
// has no such meaning as a list element or as the whole request. A value of
// the wrong JSON type is malformed.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function malformed(): never {
  throw new OtlpDecodeError("malformed OTLP JSON");
}
const isUnset = (value: unknown) => value === undefined || value === null;
/** The request or an element of a list. */
const jsonElement = (value: unknown) => (isObject(value) ? value : malformed());
/** An object field; the functions below read the other field types. */
function jsonObject(value: unknown): Json {
  return isUnset(value) ? {} : jsonElement(value);
}
function jsonArray(value: unknown): unknown[] {
  if (isUnset(value)) return [];
  return Array.isArray(value) ? value : malformed();
}
function jsonString(value: unknown) {
  if (isUnset(value)) return "";
  return typeof value === "string" ? value : malformed();
}
function jsonId(value: unknown) {
  // Hex ids are case-insensitive in OTLP JSON.
  return jsonString(value).toLowerCase();
}
/** A quoted number ("1.5", "1e3") as the number it stands for. */
const jsonNumber = (value: unknown) =>
  typeof value === "string" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)
    ? Number(value)
    : value;
function jsonInteger(value: unknown) {
  if (isUnset(value)) return 0;
  const number = jsonNumber(value);
  return typeof number === "number" && Number.isSafeInteger(number) ? number : malformed();
}
function jsonCount(value: unknown) {
  const number = jsonInteger(value);
  return number < 0 ? malformed() : Math.min(maxCount, number);
}
/** An integer of the protobuf JSON mapping (string or number) in [min, max]. */
function jsonInteger64(value: unknown, min: bigint, max: bigint) {
  if (isUnset(value)) return 0n;
  // Plain digits are read exactly, also past 2^53.
  const exact = typeof value === "string" && /^-?\d{1,20}$/.test(value);
  const number = exact ? value : jsonNumber(value);
  const integer =
    exact || Number.isInteger(number)
      ? BigInt(number as string | number)
      : malformed();
  // Out of range is malformed, never wrapped (#168).
  return integer < min || integer > max ? malformed() : integer;
}
const jsonInt64 = (value: unknown) =>
  jsonInteger64(value, -(2n ** 63n), 2n ** 63n - 1n);
/** fixed64 Unix nanoseconds. */
const jsonNanos = (value: unknown) => jsonInteger64(value, 0n, 2n ** 64n - 1n);
function jsonAnyValue(value: unknown, depth: number): Decoded {
  const v = jsonObject(value);
  if (!isUnset(v.stringValue)) return jsonString(v.stringValue);
  if (!isUnset(v.boolValue))
    return typeof v.boolValue === "boolean" ? v.boolValue : malformed();
  if (!isUnset(v.intValue)) return int64Value(jsonInt64(v.intValue));
  if (!isUnset(v.doubleValue)) {
    const d = jsonNumber(v.doubleValue);
    if (typeof d === "number") return d;
    return ["NaN", "Infinity", "-Infinity"].includes(d as string) ? (d as string) : malformed();
  }
  if (!isUnset(v.arrayValue) || !isUnset(v.kvlistValue)) {
    const keyed = !isUnset(v.kvlistValue);
    const values = jsonArray(jsonObject(keyed ? v.kvlistValue : v.arrayValue).values);
    if (depth >= otlpDecodeLimits.depth || values.length > traceSafetyCapsV2.arrayValues)
      return drop;
    const items: Plain[] = [],
      entries: [string, Plain][] = [];
    for (const item of values) {
      if (keyed) {
        const kv = jsonElement(item);
        const inner = jsonAnyValue(kv.value, depth + 1);
        if (inner === drop) return drop;
        entries.push([jsonString(kv.key), inner]);
      } else {
        const inner = jsonAnyValue(jsonElement(item), depth + 1);
        if (inner === drop) return drop;
        items.push(inner);
      }
    }
    return keyed ? Object.fromEntries(entries) : items;
  }
  if (!isUnset(v.bytesValue)) {
    const text = jsonString(v.bytesValue);
    return /^[A-Za-z0-9+/_-]*={0,2}$/.test(text) ? text : malformed();
  }
  return drop; // an empty AnyValue
}
function jsonAttributes(value: unknown, map: AttributeMap) {
  for (const item of jsonArray(value)) {
    if (map.full()) {
      map.dropped++;
      continue;
    }
    const kv = jsonElement(item);
    const key = jsonString(kv.key);
    map.add(key, attributeValue(key, jsonAnyValue(kv.value, 0), map.valueLength));
  }
}
function jsonSpan(value: unknown): Record<string, unknown> {
  const s = jsonElement(value);
  const attributes = new AttributeMap();
  jsonAttributes(s.attributes, attributes);
  const events: unknown[] = [],
    links: unknown[] = [];
  const allEvents = jsonArray(s.events),
    allLinks = jsonArray(s.links);
  for (const item of allEvents.slice(0, traceLimitsV2.events)) {
    const e = jsonElement(item);
    const map = new AttributeMap();
    jsonAttributes(e.attributes, map);
    events.push({
      name: shorten(jsonString(e.name), traceSafetyCapsV2.eventNameLength),
      time: millis(jsonNanos(e.timeUnixNano)),
      attributes: map.object(),
      droppedAttributesCount: Math.min(maxCount, jsonCount(e.droppedAttributesCount) + map.dropped),
    });
  }
  for (const item of allLinks.slice(0, traceLimitsV2.links)) {
    const l = jsonElement(item);
    const map = new AttributeMap();
    jsonAttributes(l.attributes, map);
    const traceState = jsonString(l.traceState);
    links.push({
      traceId: jsonId(l.traceId),
      spanId: jsonId(l.spanId),
      ...(traceState ? { traceState } : {}),
      attributes: map.object(),
      droppedAttributesCount: Math.min(maxCount, jsonCount(l.droppedAttributesCount) + map.dropped),
    });
  }
  const status = isUnset(s.status) ? undefined : jsonObject(s.status);
  return wireSpan({
    traceId: jsonId(s.traceId),
    spanId: jsonId(s.spanId),
    parentId: jsonId(s.parentSpanId),
    traceState: jsonString(s.traceState),
    name: jsonString(s.name),
    kind: jsonInteger(s.kind),
    start: jsonNanos(s.startTimeUnixNano),
    end: jsonNanos(s.endTimeUnixNano),
    status: status && {
      code: jsonInteger(status.code),
      message: jsonString(status.message),
    },
    attributes,
    droppedAttributes: jsonCount(s.droppedAttributesCount),
    events,
    droppedEvents: jsonCount(s.droppedEventsCount) + allEvents.length - events.length,
    links,
    droppedLinks: jsonCount(s.droppedLinksCount) + allLinks.length - links.length,
  });
}
function scanJson(body: Buffer, maxSpans: number): OtlpScan {
  let root: unknown;
  try {
    root = JSON.parse(body.toString("utf8"));
  } catch {
    throw new OtlpDecodeError("invalid JSON");
  }
  const scan: OtlpScan = { encoding: "json", resources: [], spans: 0, excess: 0 };
  for (const item of jsonArray(jsonElement(root).resourceSpans)) {
    const rs = jsonElement(item);
    const resource: OtlpResource = {
      valid: true,
      attributes: {},
      droppedAttributesCount: 0,
      scopes: [],
    };
    try {
      const r = jsonObject(rs.resource);
      const map = resourceMap();
      jsonAttributes(r.attributes, map);
      resource.attributes = map.object();
      resource.droppedAttributesCount = Math.min(
        maxCount,
        jsonCount(r.droppedAttributesCount) + map.dropped,
      );
    } catch (error) {
      if (!(error instanceof OtlpDecodeError)) throw error;
      resource.valid = false;
    }
    for (const scopeItem of jsonArray(rs.scopeSpans)) {
      const ss = jsonElement(scopeItem);
      const spans = jsonArray(ss.spans);
      const kept = Math.max(0, Math.min(spans.length, maxSpans - scan.spans));
      scan.spans += spans.length;
      scan.excess += spans.length - kept;
      if (!kept) continue;
      const scope: OtlpScope = { valid: true, spans: spans.slice(0, kept) };
      try {
        const sc = jsonObject(ss.scope);
        scope.name = shorten(jsonString(sc.name), traceLimitsV2.attributeValueLength);
        scope.version = shorten(jsonString(sc.version), traceLimitsV2.attributeValueLength);
      } catch (error) {
        if (!(error instanceof OtlpDecodeError)) throw error;
        scope.valid = false;
      }
      resource.scopes.push(scope);
    }
    if (resource.scopes.length) scan.resources.push(resource);
  }
  return scan;
}

/**
 * Frames a whole (already decompressed) request: resources and scopes are
 * decoded, spans kept undecoded (at most `maxSpans`; the rest counted as
 * excess). Throws OtlpDecodeError when the request itself is malformed.
 */
export function scanOtlpTraces(
  body: Buffer,
  encoding: OtlpEncoding,
  maxSpans: number,
): OtlpScan {
  return encoding === "json" ? scanJson(body, maxSpans) : scanProtobuf(body, maxSpans);
}
/** One span of a scan as a v2 wire span; null when its own content is malformed. */
export function decodeOtlpSpan(encoding: OtlpEncoding, source: unknown): OtlpWireSpan {
  try {
    return encoding === "json" ? jsonSpan(source) : protoSpan(source as ProtoReader);
  } catch (error) {
    if (error instanceof OtlpDecodeError) return null;
    throw error;
  }
}
