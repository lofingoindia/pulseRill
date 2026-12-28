import { visibleSpans } from "./trace-tree.js";
import type { Scope, Span } from "./protocol.js";
import type { Store } from "./store.js";
import { ClickHouseError } from "./clickhouse.js";
import { traceReader, traceTable } from "./trace-read.js";
import { spanRow, type TraceResource, type TraceRow } from "./trace-row.js";
import { otelView } from "./traces.js";

type Producer = NonNullable<Span["producer"]>;
const producerKey = (trace: string, span: string, service: string) =>
  trace + "/" + span + "/" + service;

// Both readers supply distinct spans in (start, id) order, with one extra row.
function detail(store: Store, id: string, rows: TraceRow[], retained: Set<string>) {
  const { maxSpans, maxTraceDepth } = store.config;
  const page = rows.slice(0, maxSpans);
  const visible = visibleSpans(page, maxTraceDepth);
  const resources = new Map<string, TraceResource>();
  const spans = page.filter(row => visible.has(row.s)).map(row => {
    const s = spanRow(row, resources);
    const producer = s.producer ? JSON.parse(s.producer) as Producer : null;
    return {
      app: s.app, environment: s.environment, service: s.service, instance: s.instance,
      trace: s.trace, id: s.id, parent: s.parent, link: s.link,
      name: s.name, kind: s.kind, start: s.start, duration: s.duration, error: s.error,
      attributes: JSON.parse(s.attributes), received: s.received,
      boundary: s.boundary, captureReason: s.capture_reason,
      job: s.job ? JSON.parse(s.job) as NonNullable<Span["job"]> : null,
      producerLink: producer ? {
        ...producer,
        evidence: "source_reported" as const,
        retained: retained.has(producerKey(producer.traceId, producer.spanId, producer.service)),
      } : null,
      linkState: producer
        ? ("source_reported" as const)
        : s.link ? ("legacy_unverified" as const) : ("none" as const),
      missingParent: !!s.parent && !visible.has(s.parent),
      otel: otelView(s),
    };
  });
  return {
    id,
    partial: rows.length > spans.length || spans.some(span => span.missingParent),
    coverage: "retained_only" as const,
    spans,
    resources: [...resources.values()],
  };
}

export function memoryDetail(store: Store, scope: Scope, id: string) {
  const scoped = store.memoryTraces!.rows.filter(
    row => row.app === scope.app && row.environment === scope.environment,
  );
  const retained = new Set(scoped.map(row => producerKey(row.t, row.s, row.service)));
  const ordered = scoped.filter(row => row.t === id).sort((a, b) =>
    Number(a.start) - Number(b.start) || a.s.localeCompare(b.s) ||
    Number(a.received) - Number(b.received) || a.service.localeCompare(b.service) ||
    a.instance.localeCompare(b.instance) || a.name.localeCompare(b.name),
  );
  const unique = new Map<string, TraceRow>();
  for (const row of ordered) {
    if (!unique.has(row.s)) unique.set(row.s, row);
    if (unique.size > store.config.maxSpans) break;
  }
  return detail(store, id, [...unique.values()], retained);
}

export async function traceDetail(store: Store, scope: Scope, id: string) {
  if (store.memoryTraces) return memoryDetail(store, scope, id);
  const reader = traceReader();
  const params = { app: scope.app, env: scope.environment, trace: id };
  const [range] = await reader.query<{ lo: number; hi: number }>(
    `SELECT toUnixTimestamp64Micro(min(start)) AS lo, toUnixTimestamp64Micro(max(finish)) AS hi
     FROM ${traceTable("trace_index")}
     WHERE app = {app:String} AND environment = {env:String} AND trace_id = unhex({trace:String})
     GROUP BY trace_id`,
    params,
  );
  const retained = new Set<string>();
  if (!range) return detail(store, id, [], retained);

  const table = traceTable("spans");
  const slice = `FROM ${table} AS x
    WHERE x.app = {app:String} AND x.environment = {env:String} AND x.trace_id = unhex({trace:String})
      AND x.start >= fromUnixTimestamp64Micro({lo:Int64})
      AND x.start <= fromUnixTimestamp64Micro({hi:Int64})
    ORDER BY x.start, x.span_id, x.received, x.service, x.instance, x.name
    LIMIT 1 BY x.span_id LIMIT {rows:UInt32}`;
  const args = { ...params, lo: range.lo, hi: range.hi, rows: store.config.maxSpans + 1 };
  const rows = await reader.query<TraceRow>(
    `SELECT lower(hex(x.trace_id)) AS t, lower(hex(x.span_id)) AS s, lower(hex(x.parent_id)) AS p,
       app, environment, service, instance, name, kind, status, status_message,
       toString(x.start, 'UTC') AS start, duration_us, toString(x.received, 'UTC') AS received,
       http_method, http_route, http_status, db_system, request_method, request_outcome,
       operation, error, labels, resource, attributes, attribute_types, resource_types,
       events, links, trace_state, retention_days, v1_kind, boundary, capture_reason, link,
       producer, job, wire_version, dropped_attributes, dropped_events, dropped_links,
       dropped_resource_attributes
     ${slice}`,
    args,
  );
  if (rows.some(row => row.producer)) {
    // Resolve the bounded producer set together, even across shards. The
    // references stay on the server, so 10,000 links cannot overflow a URL.
    const producers = await reader.query<Producer>(
      `WITH linked AS (
         SELECT toFixedString(unhex(JSONExtractString(producer, 'traceId')), 16) AS trace,
                toFixedString(unhex(JSONExtractString(producer, 'spanId')), 8) AS span,
                JSONExtractString(producer, 'service') AS name
         FROM (SELECT x.producer AS producer ${slice}) WHERE producer != ''
       ), bounds AS (
         SELECT min(start) AS lo, max(finish) AS hi FROM ${traceTable("trace_index")}
         WHERE app = {app:String} AND environment = {env:String}
           AND trace_id GLOBAL IN (SELECT trace FROM linked)
       )
       SELECT DISTINCT lower(hex(trace_id)) AS traceId, lower(hex(span_id)) AS spanId, service
       FROM ${table}
       WHERE app = {app:String} AND environment = {env:String}
         AND start >= (SELECT lo FROM bounds) AND start <= (SELECT hi FROM bounds)
         AND (trace_id, span_id, service) GLOBAL IN (SELECT trace, span, name FROM linked)`,
      args,
    ).catch((error: unknown) => {
      // The trace itself is more use than this one mark on its links.
      if (error instanceof ClickHouseError && error.limit) return [];
      throw error;
    });
    for (const producer of producers)
      retained.add(producerKey(producer.traceId, producer.spanId, producer.service));
  }
  return detail(store, id, rows, retained);
}
