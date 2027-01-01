import {
  canonicalLabels,
  labelsFromAttributes,
  normalizeResource,
  normalizeSpanV2,
  spanFromV1,
  storedJobFields,
  storedSpanFields,
  type Attributes,
  type Scope,
  type Span,
  type SpanV2,
  type TracesBatchV2,
} from "./protocol.js";
import { spanRequest, type SpanRow } from "./traces.js";

type Strings = Record<string, string>;
type Resource = TracesBatchV2["resource"];
const root = "0000000000000000";

// Strings stay searchable without JSON quotes. Only typed values need a tag.
// Attribute keys such as "__proto__" are data, never prototype properties.
function encode(attributes: Attributes) {
  const values: Strings = Object.create(null);
  const types: Strings = Object.create(null);
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string") values[key] = value;
    else {
      values[key] = JSON.stringify(value);
      types[key] = Array.isArray(value) ? "array" : typeof value;
    }
  }
  return { values, types };
}

function decode(values: Strings, types: Strings): Attributes {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key, Object.hasOwn(types, key) ? JSON.parse(value) : value,
    ]),
  );
}

// Normalize once per packet or OTLP resource group, including redaction.
export function prepareResource(resource: Resource | undefined) {
  if (!resource) return;
  const normalized = normalizeResource(resource);
  return {
    ...encode(normalized.attributes),
    dropped: normalized.droppedAttributesCount,
  };
}

function seconds(ticks: number, precision: number) {
  const scale = 10 ** precision;
  return Math.floor(ticks / scale) + "." + String(ticks % scale).padStart(precision, "0");
}

function milliseconds(text: string) {
  const [whole, fraction = ""] = text.split(".");
  // UTC DateTime64 output, or the input's decimal epoch seconds.
  const ms = whole.includes("-")
    ? Date.parse(whole.replace(" ", "T") + "Z")
    : Number(whole) * 1000;
  return ms + Number(fraction.padEnd(6, "0")) / 1000;
}

// Non-nullable String columns still distinguish missing from explicitly empty.
function optional(value?: string) {
  return value === undefined ? "" : !value || value.startsWith("\0") ? "\0" + value : value;
}

function present(value: string) {
  return !value ? null : value.startsWith("\0") ? value.slice(1) : value;
}

/** The gateway has validated the source, resource identity and span schema. */
export function traceRow(
  source: Scope & { service: string; instance: string },
  item: Span | SpanV2,
  resource: Resource | undefined,
  now: number,
  retentionDays: number,
  otlp: boolean,
  prepared = prepareResource(resource),
) {
  const legacy = resource === undefined ? (item as Span) : undefined;
  const span = legacy ? spanFromV1(legacy) : normalizeSpanV2(item as SpanV2);
  const fields = legacy ?? storedSpanFields(span);
  const job = legacy ?? storedJobFields(span);
  const labels = legacy ? legacy.attributes : labelsFromAttributes(span.attributes);
  const attributes = encode(span.attributes);
  const request = otlp && !legacy && span.kind === "server" ? spanRequest(span, now) : undefined;
  const status = Number(span.attributes["http.response.status_code"]);
  const db = span.attributes["db.system.name"];
  return {
    t: span.traceId, s: span.spanId, p: span.parentId ?? root,
    app: source.app, environment: source.environment, service: source.service, instance: source.instance,
    name: span.name, kind: span.kind, status: span.status.code, status_message: optional(span.status.message),
    start: seconds(Math.round(span.start * 1000), 6),
    duration_us: Math.round(span.durationMs * 1000),
    received: seconds(Math.floor(now), 3),
    http_method: labels.method ?? "",
    http_route: labels.route ?? "",
    http_status: Number.isInteger(status) && status >= 0 && status <= 65535 ? status : 0,
    db_system: typeof db === "string" ? db : "",
    request_method: request?.labels.method ?? "",
    request_outcome: request?.outcome ?? "",
    operation: span.name,
    error: fields.error ?? "",
    labels,
    resource: prepared?.values ?? {},
    attributes: attributes.values,
    attribute_types: attributes.types,
    resource_types: prepared?.types ?? {},
    events: JSON.stringify(span.events),
    links: JSON.stringify(span.links),
    trace_state: optional(span.traceState),
    retention_days: retentionDays,
    v1_kind: fields.kind,
    boundary: fields.boundary ?? ("legacy" as const),
    capture_reason: fields.captureReason ?? ("legacy" as const),
    link: job.link ?? "",
    producer: job.producer ? JSON.stringify(job.producer) : "",
    job: job.job ? JSON.stringify(job.job) : "",
    wire_version: legacy ? 1 : 2,
    dropped_attributes: span.droppedAttributesCount,
    dropped_events: span.droppedEventsCount,
    dropped_links: span.droppedLinksCount,
    dropped_resource_attributes: prepared?.dropped ?? 0,
  };
}

export type TraceRow = ReturnType<typeof traceRow>;

// Count expanded JSONEachRow bytes, including the repeated resource and newline.
export function traceRowBytes(row: TraceRow) {
  return Buffer.byteLength(JSON.stringify(row)) + 1;
}

export type TraceResource = {
  id: number;
  attributes: Attributes;
  droppedAttributesCount: number;
};

/** Resource ids belong to one detail response. Equal maps share a single id. */
export function spanRow(
  row: TraceRow,
  resources = new Map<string, TraceResource>(),
): SpanRow {
  const v2 = row.wire_version === 2;
  let resource: number | null = null;
  if (v2) {
    const attributes = decode(row.resource, row.resource_types);
    const droppedAttributesCount = row.dropped_resource_attributes;
    const key = JSON.stringify([
      Object.keys(attributes).sort().map((name) => [name, attributes[name]]),
      droppedAttributesCount,
    ]);
    let entry = resources.get(key);
    if (!entry) {
      entry = { id: resources.size + 1, attributes, droppedAttributesCount };
      resources.set(key, entry);
    }
    resource = entry.id;
  }
  return {
    app: row.app, environment: row.environment, service: row.service, instance: row.instance,
    trace: row.t, id: row.s, parent: row.p === root ? null : row.p,
    link: row.link || null, name: row.name, kind: row.v1_kind,
    start: milliseconds(row.start), duration: row.duration_us / 1000,
    error: (row.error || null) as SpanRow["error"],
    attributes: canonicalLabels(row.labels),
    received: milliseconds(row.received),
    boundary: row.boundary, capture_reason: row.capture_reason,
    producer: row.producer || null, job: row.job || null,
    otel_kind: v2 ? row.kind : null,
    status_code: v2 ? row.status : null,
    status_message: v2 ? present(row.status_message) : null,
    trace_state: v2 ? present(row.trace_state) : null,
    otel_attributes: v2 ? JSON.stringify(decode(row.attributes, row.attribute_types)) : null,
    events: v2 ? row.events : null, links: v2 ? row.links : null,
    dropped_attributes: row.dropped_attributes,
    dropped_events: row.dropped_events,
    dropped_links: row.dropped_links,
    resource,
  };
}
