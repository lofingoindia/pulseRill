// Trace storage helpers: the per-trace summary (one row per app, environment
// and trace, maintained on ingest and read by the trace list), the missing-
// parent bookkeeping that bounds per-span depth checks, the OpenTelemetry view
// of a stored span row, and the trace list query.
//
// Everything here is pure or takes the Store as an argument; the ingest
// transaction itself lives in Store.ingestTraces.
import { existsSync, statSync, statfsSync } from "node:fs";
import type { Store } from "./store.js";
import {
  buckets,
  engineFilterValues,
  labelKeys,
  labelsSchema,
  spanFromV1,
  type Attributes,
  type InternalEvent,
  type InternalLink,
  type InternalSpan,
  type Metric,
  type MetricName,
  type Span,
} from "./protocol.js";
import type { Labels } from "../sdk/types.js";
import { ExpectedError } from "./expected-error.js";

const methods = new Set<unknown>(labelsSchema.shape.method.unwrap().options);
/**
 * The request a server span stands for, by the rules the SDK counts requests
 * with: a 5xx answer or a failed span is an error, a 4xx answer is not.
 */
export function spanRequest(span: InternalSpan, now: number) {
  const method = span.attributes["http.request.method"],
    // Some proxies send the status as text.
    status = Number(span.attributes["http.response.status_code"]);
  return {
    // It ended before its span arrived, whatever the sender's clock says.
    end: Math.min(Math.floor(span.start + span.durationMs), now),
    durationMs: span.durationMs,
    labels: (methods.has(method) ? { method } : {}) as Labels,
    outcome:
      status === 504
        ? "timeout"
        : status >= 500
          ? "server_error"
          : status >= 400
            ? "client_error"
            : span.status.code === "error"
              ? "server_error"
              : "success",
  } as const;
}
/**
 * The HTTP metrics of these requests, named and labelled like the SDK's but
 * without a route, which would cost several series each. One metrics packet's
 * times and entries for each minute in which a request ended.
 */
export function requestMetrics(requests: ReturnType<typeof spanRequest>[]) {
  const minutes = new Map<
    number,
    { start: number; end: number; metrics: Map<string, Metric> }
  >();
  for (const { end, durationMs, labels, outcome } of requests) {
    const start = Math.floor(end / 60000) * 60000;
    let minute = minutes.get(start);
    if (!minute)
      minutes.set(start, (minute = { start, end, metrics: new Map() }));
    minute.end = Math.max(minute.end, end);
    const { metrics } = minute;
    const entry = (name: MetricName, extra: Labels = {}) => {
      const key = `${name} ${labels.method} ${extra.outcome}`;
      let found = metrics.get(key);
      if (!found)
        metrics.set(key, (found = { name, labels: { ...labels, ...extra } }));
      return found;
    };
    const count = (name: MetricName, extra?: Labels) => {
      const counter = entry(name, extra);
      counter.value = (counter.value ?? 0) + 1;
    };
    count("http.requests", { outcome });
    if (outcome === "server_error" || outcome === "timeout")
      count("http.errors");
    if (outcome === "timeout") count("http.timeouts");
    const duration = entry("http.duration"),
      slot = buckets.findIndex((bound) => durationMs <= bound);
    duration.count = (duration.count ?? 0) + 1;
    duration.sum = (duration.sum ?? 0) + durationMs;
    duration.buckets ??= Array<number>(buckets.length + 1).fill(0);
    duration.buckets[slot < 0 ? buckets.length : slot]++;
  }
  return [...minutes.values()].map(({ metrics, ...times }) => ({
    ...times,
    metrics: [...metrics.values()],
  }));
}

/** One bit per value of every closed span filter, so a trace list filter on
 * any of them reads only the summary row. v1 vocabulary (the stored `kind`,
 * `error`, `boundary`, `capture_reason` columns) and the OpenTelemetry kind. */
const flagValues = {
  kind: ["server", "client", "database", "worker", "internal"],
  error: ["timeout", "unavailable", "server_error", "failed"],
  boundary: ["public", "internal", "local", "legacy"],
  captureReason: ["sampled", "diagnostic", "error", "slow", "legacy"],
  spanKind: ["internal", "server", "client", "producer", "consumer"],
} as const;
type FlagFilter = keyof typeof flagValues;
const flagBits = new Map<string, number>();
{
  let bit = 0;
  for (const [filter, values] of Object.entries(flagValues))
    for (const value of values) flagBits.set(`${filter}:${value}`, 1 << bit++);
}
function flagBit(filter: FlagFilter, value: string) {
  return flagBits.get(`${filter}:${value}`) ?? 0;
}
/** The OpenTelemetry kind of a stored row; v1 rows map like spanFromV1. */
export function otelKindOf(row: { kind: string; otel_kind: string | null }) {
  return (
    row.otel_kind ??
    (row.kind === "database"
      ? "client"
      : row.kind === "worker"
        ? "consumer"
        : row.kind)
  );
}
/** SQL for the same mapping, for span-level checks. */
const otelKindSql =
  "COALESCE(x.otel_kind,CASE x.kind WHEN 'database' THEN 'client' WHEN 'worker' THEN 'consumer' ELSE x.kind END)";

/**
 * Label and instance values a trace contains, as "key=value" tokens. Bounded:
 * past these limits (or for a value containing the delimiter) the trace's
 * facets are unknown (NULL) and list filters check its spans instead.
 */
export const facetLimits = Object.freeze({ tokens: 64, chars: 4096 });
const delimiter = "\x1f";
const facetNeedle = (key: string, value: string) =>
  delimiter + key + "=" + value + delimiter;

/** The span columns a summary is computed from. */
type SummarySpan = {
  id: string;
  parent: string | null;
  service: string;
  instance: string;
  name: string;
  kind: string;
  start: number;
  duration: number;
  error: string | null;
  /** v1 label JSON (canonical); for a v2 span, the labels its attributes give (labelsFromAttributes). */
  attributes: string;
  received: number;
  boundary: string;
  capture_reason: string;
  otel_kind: string | null;
};
export type Summary = {
  start: number;
  finish: number;
  spans: number;
  errors: number;
  received: number;
  root: string | null;
  rootStart: number | null;
  rootName: string | null;
  rootService: string | null;
  services: Set<string>;
  flags: number;
  /** null: more distinct values than facetLimits allows; filters probe spans. */
  facets: Set<string> | null;
};
export type SummaryRow = {
  start: number;
  finish: number;
  spans: number;
  errors: number;
  received: number;
  root: string | null;
  root_start: number | null;
  root_name: string | null;
  root_service: string | null;
  services: string;
  flags: number;
  facets: string | null;
};
export function emptySummary(): Summary {
  return {
    start: Number.POSITIVE_INFINITY,
    finish: Number.NEGATIVE_INFINITY,
    spans: 0,
    errors: 0,
    received: 0,
    root: null,
    rootStart: null,
    rootName: null,
    rootService: null,
    services: new Set(),
    flags: 0,
    facets: new Set(),
  };
}
const split = (value: string, separator: string) =>
  value.split(separator).filter(Boolean);
function summaryFromRow(row: SummaryRow): Summary {
  return {
    start: row.start,
    finish: row.finish,
    spans: row.spans,
    errors: row.errors,
    received: row.received,
    root: row.root,
    rootStart: row.root_start,
    rootName: row.root_name,
    rootService: row.root_service,
    services: new Set(split(row.services, ",")),
    flags: row.flags,
    facets: row.facets === null ? null : new Set(split(row.facets, delimiter)),
  };
}
/** Deterministic encoding: the same span set gives the same row in any order. */
export function summaryToRow(summary: Summary): SummaryRow {
  const facets = summary.facets ? [...summary.facets].sort() : null;
  return {
    start: summary.start,
    finish: summary.finish,
    spans: summary.spans,
    errors: summary.errors,
    received: summary.received,
    root: summary.root,
    root_start: summary.rootStart,
    root_name: summary.rootName,
    root_service: summary.rootService,
    services: "," + [...summary.services].sort().join(",") + ",",
    flags: summary.flags,
    facets: facets
      ? facets.length
        ? delimiter + facets.join(delimiter) + delimiter
        : ""
      : null,
  };
}
function spanTokens(span: SummarySpan) {
  const tokens = ["instance=" + span.instance];
  const labels = JSON.parse(span.attributes) as Record<string, unknown>;
  for (const key of labelKeys) {
    const value = labels[key];
    if (typeof value === "string") tokens.push(key + "=" + value);
  }
  return tokens;
}
function spanFlags(span: SummarySpan) {
  return (
    flagBit("kind", span.kind) |
    (span.error ? flagBit("error", span.error) : 0) |
    flagBit("boundary", span.boundary) |
    flagBit("captureReason", span.capture_reason) |
    flagBit("spanKind", otelKindOf(span))
  );
}
/** Fold one stored span into a summary. Order-independent. */
export function addToSummary(summary: Summary, span: SummarySpan) {
  summary.start = Math.min(summary.start, span.start);
  summary.finish = Math.max(summary.finish, span.start + span.duration);
  summary.spans++;
  if (span.error !== null) summary.errors++;
  summary.received = Math.max(summary.received, span.received);
  if (
    span.parent === null &&
    (summary.rootStart === null ||
      span.start < summary.rootStart ||
      (span.start === summary.rootStart && span.id < summary.root!))
  ) {
    summary.root = span.id;
    summary.rootStart = span.start;
    summary.rootName = span.name;
    summary.rootService = span.service;
  }
  summary.services.add(span.service);
  summary.flags |= spanFlags(span);
  if (summary.facets) {
    for (const token of spanTokens(span)) {
      if (token.includes(delimiter)) {
        summary.facets = null;
        return;
      }
      summary.facets.add(token);
    }
    let chars = 0;
    for (const token of summary.facets) chars += token.length + 1;
    if (summary.facets.size > facetLimits.tokens || chars > facetLimits.chars)
      summary.facets = null;
  }
}
export function summarize(spans: Iterable<SummarySpan>) {
  const summary = emptySummary();
  for (const span of spans) addToSummary(summary, span);
  return summary;
}

/**
 * Missing-parent heights of a stored trace. For every span, its chain is the
 * span and its stored ancestors (what the depth limit counts); a chain whose
 * top span has a parent id that is not stored waits on that id. The result
 * maps each such missing id to the longest chain waiting on it: when the
 * missing span arrives, those chains grow by the new span's own chain.
 * (Ingest also keeps a row with height 0 for a span id it cut for a cycle or
 * depth; this function computes only the heights.)
 */
export function gapHeights(relations: Map<string, string | null>) {
  const memo = new Map<string, { chain: number; missing: string | null }>();
  const gaps = new Map<string, number>();
  for (const start of relations.keys()) {
    const path: string[] = [];
    const onPath = new Set<string>();
    let node: string | null = start;
    let base: { chain: number; missing: string | null } = {
      chain: 0,
      missing: null,
    };
    while (node !== null) {
      const known = memo.get(node);
      if (known) {
        base = known;
        break;
      }
      if (!relations.has(node)) {
        base = { chain: 0, missing: node };
        break;
      }
      // Stored traces are acyclic; a cycle (never written by this collector)
      // is cut here instead of looping.
      if (onPath.has(node)) break;
      onPath.add(node);
      path.push(node);
      node = relations.get(node)!;
    }
    for (let i = path.length - 1; i >= 0; i--) {
      base = { chain: base.chain + 1, missing: base.missing };
      memo.set(path[i], base);
    }
  }
  for (const { chain, missing } of memo.values())
    if (missing !== null)
      gaps.set(missing, Math.max(gaps.get(missing) ?? 0, chain));
  return gaps;
}

/**
 * The order in which ingest checks a v2 packet's spans: each span after the
 * spans of the packet that are its parent (same trace and span id), and
 * otherwise in packet order; a parent cycle is broken at the span reached
 * first. The SDK exports a child before its parent, so without this a deep
 * chain in one packet would be stored leaf first and its spans past the depth
 * limit dropped only after they were stored.
 */
export function parentsFirst<
  T extends { traceId: string; spanId: string; parentId?: string },
>(spans: readonly T[]) {
  const byId = new Map<string, T[]>();
  for (const span of spans) {
    const key = span.traceId + "/" + span.spanId;
    const same = byId.get(key);
    if (same) same.push(span);
    else byId.set(key, [span]);
  }
  const order: T[] = [];
  const seen = new Set<T>();
  // Recursion is bounded by the packet's span count (at most 1000).
  const visit = (span: T) => {
    if (seen.has(span)) return;
    seen.add(span);
    if (span.parentId !== undefined)
      for (const parent of byId.get(span.traceId + "/" + span.parentId) ?? [])
        visit(parent);
    order.push(span);
  };
  for (const span of spans) visit(span);
  return order;
}

/**
 * Estimated stored bytes of trace rows (#213), as SQL over the row's own
 * columns, so ingest (RETURNING), cuts and deletion (one SUM per batch or
 * trace) and the schema 15 backfill (SUM) charge and refund exactly the same
 * amount. A span counts its
 * table row and its two index entries (primary key and parent), which repeat
 * the app, environment and trace, and room for one missing-parent row; a
 * summary its row and three index entries; a cut mark its row. The constants
 * and the 1.25 margin are calibrated with dbstat in
 * tests/trace-capacity.test.ts.
 */
const textBytes = (...columns: string[]) =>
  columns.map((column) => `IFNULL(length(CAST(${column} AS BLOB)),0)`).join("+");
const identityBytes = textBytes("app", "environment", "trace");
export const spanBytesSql = `CAST(1.25*(96+4*(${identityBytes})+2*(${textBytes("id", "parent")})+${textBytes(
  "service",
  "instance",
  "link",
  "name",
  "kind",
  "error",
  "attributes",
  "boundary",
  "capture_reason",
  "producer",
  "job",
  "otel_kind",
  "status_code",
  "status_message",
  "trace_state",
  "otel_attributes",
  "events",
  "links",
)}) AS INTEGER)`;
export const summaryBytesSql = `CAST(1.25*(96+4*(${identityBytes})+${textBytes(
  "root",
  "root_name",
  "root_service",
  "services",
  "facets",
)}) AS INTEGER)`;
/** A trace_gaps row; only cut marks (height 0) are charged. */
export const markBytesSql = `CASE WHEN height=0 THEN CAST(1.25*(24+${identityBytes}+${textBytes("parent")}) AS INTEGER) ELSE 0 END`;

const summaryColumns =
  "app,environment,trace,start,finish,spans,errors,received,root,root_start,root_name,root_service,services,flags,facets";
const summarySpanColumns =
  "id,parent,service,instance,name,kind,start,duration,error,attributes,received,boundary,capture_reason,otel_kind";
export function writeSummary(
  store: Store,
  scope: { app: string; environment: string },
  trace: string,
  summary: Summary,
) {
  const row = summaryToRow(summary);
  // The row's estimated bytes as written (summaryBytesSql).
  return store.one<{ bytes: number }>(
    `INSERT INTO trace_summaries(${summaryColumns}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(app,environment,trace) DO UPDATE SET start=excluded.start,finish=excluded.finish,spans=excluded.spans,errors=excluded.errors,received=excluded.received,root=excluded.root,root_start=excluded.root_start,root_name=excluded.root_name,root_service=excluded.root_service,services=excluded.services,flags=excluded.flags,facets=excluded.facets RETURNING ${summaryBytesSql} AS bytes`,
    scope.app,
    scope.environment,
    trace,
    row.start,
    row.finish,
    row.spans,
    row.errors,
    row.received,
    row.root,
    row.root_start,
    row.root_name,
    row.root_service,
    row.services,
    row.flags,
    row.facets,
  )!.bytes;
}
/** A stored summary, its estimated bytes (summaryBytesSql), the trace's cut-mark count and its kept bytes. */
export function readSummary(
  store: Store,
  scope: { app: string; environment: string },
  trace: string,
) {
  const row = store.one<
    SummaryRow & { bytes: number; marks: number; kept: number }
  >(
    `SELECT start,finish,spans,errors,received,root,root_start,root_name,root_service,services,flags,facets,marks,kept,${summaryBytesSql} AS bytes FROM trace_summaries WHERE app=? AND environment=? AND trace=?`,
    scope.app,
    scope.environment,
    trace,
  );
  return row
    ? {
        summary: summaryFromRow(row),
        bytes: row.bytes,
        marks: row.marks,
        kept: row.kept,
      }
    : undefined;
}
/** All spans of one stored trace, in the columns a summary reads. */
export function traceSpans(
  store: Store,
  scope: { app: string; environment: string },
  trace: string,
) {
  return store.all<SummarySpan>(
    `SELECT ${summarySpanColumns} FROM spans WHERE app=? AND environment=? AND trace=?`,
    scope.app,
    scope.environment,
    trace,
  );
}
/** Traces per schema 12 backfill transaction (#127). */
export const summaryBackfillBatch = 20000;
/**
 * The trace summary indexes schema 12 creates (src/migrations.ts). On a
 * database with stored spans the Store drops them with the schema change and
 * the backfill builds them once at the end: kept during the backfill, every
 * batch would insert into them in random order, rewriting most of their pages,
 * and its WAL would grow with the table instead of with the batch. Schema 19
 * replaces trace_summaries_expiry.
 */
export const summaryIndexes = {
  trace_summaries_list:
    "CREATE INDEX trace_summaries_list ON trace_summaries(app,environment,start DESC,trace)",
  trace_summaries_expiry:
    "CREATE INDEX trace_summaries_expiry ON trace_summaries(app,environment,received)",
};
const mib = (bytes: number) => Math.ceil(bytes / 1048576);
type TraceKey = { app: string; environment: string; trace: string };
const pageBytes = (store: Store, pragma: string) =>
  (store.db.pragma(pragma, { simple: true }) as number) * store.pageBytes;
const usedBytes = (store: Store) =>
  pageBytes(store, "page_count") - pageBytes(store, "freelist_count");
const summaryCount = (store: Store) =>
  store.one<{ count: number }>("SELECT COUNT(*) AS count FROM trace_summaries")!
    .count;
/** The last trace summarized: the backfill writes in key order. */
const lastSummarized = (store: Store) =>
  store.one<TraceKey>(
    "SELECT app,environment,trace FROM trace_summaries ORDER BY app DESC,environment DESC,trace DESC LIMIT 1",
  );
const summaryIndexesLeft = (store: Store) =>
  (Object.keys(summaryIndexes) as (keyof typeof summaryIndexes)[]).filter(
    (name) =>
      !store.one("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?", name),
  );
/** Writes the summary and missing-parent heights of each stored trace. */
function writeSummaries(store: Store, keys: TraceKey[]) {
  for (const key of keys) {
    const spans = traceSpans(store, key, key.trace);
    writeSummary(store, key, key.trace, summarize(spans));
    for (const [parent, height] of gapHeights(
      new Map(spans.map((span) => [span.id, span.parent])),
    ))
      store.run(
        "INSERT INTO trace_gaps VALUES(?,?,?,?,?)",
        key.app,
        key.environment,
        key.trace,
        parent,
        height,
      );
  }
}
/** Traces the schema 12 disk estimate writes and rolls back (#127). */
const summarySample = 1000;
const sampleWritten = new Error("trace summary sample written");
export type SummaryBackfillEstimate = {
  traces: number;
  /** Summary and missing-parent rows per trace not yet summarized. */
  rowBytes: number;
  indexBytes: Record<keyof typeof summaryIndexes, number>;
};
/**
 * What the schema 12 backfill writes, estimated before it writes (#127). The
 * rows: up to summarySample of the traces not yet summarized, spread evenly
 * over them in key order, are written in a transaction (a savepoint inside
 * the migration's) that is rolled back, and the pages they took count per
 * trace, times 1.25. The rows depend on the spans: a trace with many services
 * and filter values takes ten times or more what a single-span trace takes,
 * and a row of a few KiB fills a page of its own, so no per-trace constant
 * fits both, and the span bytes say nothing about it. An index entry counts
 * its key bytes plus 24, times 1.25.
 */
export function summaryBackfillEstimate(store: Store): SummaryBackfillEstimate {
  const keys = store.one<{
    traces: number;
    scope: number | null;
    trace: number | null;
  }>(
    "SELECT COUNT(*) AS traces,SUM(scope) AS scope,SUM(trace) AS trace FROM (SELECT length(CAST(app AS BLOB))+length(CAST(environment AS BLOB)) AS scope,length(CAST(trace AS BLOB)) AS trace FROM spans GROUP BY app,environment,trace)",
  )!;
  const last = lastSummarized(store);
  const sample = store.all<TraceKey>(
    "SELECT app,environment,trace FROM (SELECT app,environment,trace,row_number() OVER (ORDER BY app,environment,trace) AS n FROM spans WHERE (app,environment,trace)>(?,?,?) GROUP BY app,environment,trace) WHERE n%?=0",
    last?.app ?? "",
    last?.environment ?? "",
    last?.trace ?? "",
    Math.max(1, Math.ceil((keys.traces - summaryCount(store)) / summarySample)),
  );
  let grown = 0;
  try {
    store.transaction(() => {
      const before = usedBytes(store);
      writeSummaries(store, sample);
      grown = usedBytes(store) - before;
      throw sampleWritten;
    });
  } catch (error) {
    if (error !== sampleWritten) throw error;
  }
  const scope = keys.scope ?? 0;
  return {
    traces: keys.traces,
    rowBytes: sample.length ? (1.25 * grown) / sample.length : 0,
    indexBytes: {
      trace_summaries_list: 1.25 * (scope + (keys.trace ?? 0) + 24 * keys.traces),
      trace_summaries_expiry: 1.25 * (scope + 24 * keys.traces),
    },
  };
}
/**
 * Free disk the rest of the schema 12 backfill needs, with `done` traces
 * summarized: the rows of the next batch at nextRowBytes each (rowBytes
 * unless given), those of the traces after it at rowBytes and the indexes not
 * built yet, less the free pages SQLite reuses, plus the most that one step
 * holds beyond them at once: its WAL (a batch: the largest measured, at least
 * the next batch's rows, which is what a batch's WAL measures; an index
 * build: the index) or `after`, what a later step needs on top of the
 * finished backfill.
 */
export function summaryBackfillNeed(
  store: Store,
  estimate: SummaryBackfillEstimate,
  {
    done = 0,
    rowBytes = estimate.rowBytes,
    nextRowBytes,
    walBytes = 0,
    after = 0,
  }: {
    done?: number;
    rowBytes?: number;
    nextRowBytes?: number;
    walBytes?: number;
    after?: number;
  } = {},
) {
  const nextRow = nextRowBytes ?? rowBytes,
    left = estimate.traces - done,
    next = Math.min(summaryBackfillBatch, left),
    indexes = summaryIndexesLeft(store).map((name) => estimate.indexBytes[name]);
  return (
    Math.max(
      0,
      next * nextRow +
        (left - next) * rowBytes +
        indexes.reduce((sum, bytes) => sum + bytes, 0) -
        pageBytes(store, "freelist_count"),
    ) +
    Math.max(next ? Math.max(walBytes, next * nextRow) : 0, ...indexes, after)
  );
}
/**
 * Schema 12 backfill (#127): one summary row and the missing-parent heights
 * for every stored trace, computed with the same functions ingest uses, then
 * the summary indexes. It runs after the schema change has committed; the
 * Store checks, before that commit, that the free disk holds the whole
 * backfill and then the schema 13 index (summaryBackfillNeed). Traces are
 * written in key order, summaryBackfillBatch per transaction, so each batch
 * only appends pages; every transaction, and each index build, is followed
 * by a TRUNCATE checkpoint. The WAL never holds more than one step, so a full disk leaves
 * at most one step of committed WAL behind.
 *
 * Progress is the database itself. Nothing else writes trace_summaries until
 * the backfill ends (the Store constructor runs it under the directory lock,
 * before any ingest), so the greatest summary key is the last trace done and
 * a stopped backfill resumes after it; a step that did not commit left
 * nothing. The metadata row trace_summary_backfill marks the backfill
 * unfinished until all of it has committed.
 *
 * Before each step the free disk must again hold, above HM_DISK_HEADROOM_MB,
 * what the rest still adds (summaryBackfillNeed), the rows at the estimated
 * bytes per trace or, when higher, at those measured on this start's batches;
 * when that would stop it, the batches after the next one at a new sample of
 * the traces left if that asks for less (the next batch, its WAL and its
 * checkpoint copy, stays at the measured rate).
 * Otherwise it stops with what to free. The disk can still fill during a
 * step: another writer, or a batch that holds more than the estimate or the
 * measured rate predicts. The step then rolls back, its WAL is truncated and
 * it stops asking for at least the disk that was free before the step; the
 * finished work is kept and the next start resumes.
 */
export function backfillTraceSummaries(
  store: Store,
  estimate = summaryBackfillEstimate(store),
) {
  let done = summaryCount(store);
  const startUsed = usedBytes(store),
    startDone = done;
  let walBytes = 0;
  // Bytes per trace of the traces left, sampled again on this start.
  let resampled: number | undefined;
  // Bytes still to find beyond the free disk and the headroom (<= 0: enough).
  const shortfall = () => {
    const measured =
        done > startDone ? (usedBytes(store) - startUsed) / (done - startDone) : 0,
      rate = Math.max(estimate.rowBytes, measured),
      projection = (rowBytes: number) => {
        const need = summaryBackfillNeed(store, estimate, {
            done,
            rowBytes,
            nextRowBytes: rate,
            walBytes,
          }),
          fs = statfsSync(store.config.dataDir),
          free = fs.bavail * fs.bsize;
        return { need, free, missing: need + store.config.diskHeadroomBytes - free };
      };
    const atMeasured = projection(rate);
    if (
      atMeasured.missing <= 0 ||
      measured <= estimate.rowBytes ||
      done >= estimate.traces
    )
      return atMeasured;
    // The batches so far may hold a cluster of heavy traces that the
    // estimate's sample missed, which the measured rate projects onto every
    // trace left. Before stopping, sample the traces left the same way and
    // count the batches after the next one at that rate if lower. The next
    // batch stays at the measured rate: its WAL and, at the checkpoint, its
    // copy into the database file must fit whatever the sample missed.
    if (resampled === undefined) {
      // No room for the sample, or to give back the WAL it may have spilled:
      // stop at the measured rate (the next start checkpoints).
      let sampled: number | undefined;
      try {
        sampled = summaryBackfillEstimate(store).rowBytes;
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_FULL") throw error;
      }
      try {
        store.db.pragma("wal_checkpoint(TRUNCATE)");
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_FULL") throw error;
        sampled = undefined;
      }
      resampled = sampled ?? Infinity;
    }
    return resampled < rate ? projection(resampled) : atMeasured;
  };
  // The advice adds a tenth of the estimate: each start measures it again.
  const stop = (need: number, missing: number, cause?: unknown) =>
    new ExpectedError(
      `Schema migration 12 needs about ${mib(need)} MiB of free disk to finish the trace summaries (${done} of ${estimate.traces} traces done), keeping HM_DISK_HEADROOM_MB (${mib(store.config.diskHeadroomBytes)} MiB) free; free at least ${mib(missing + need / 10)} MiB and start again. The finished work is kept and the upgrade continues where it stopped`,
      { cause },
    );
  // One step: checked, committed, then its WAL truncated.
  const step = (work: () => number) => {
    const before = shortfall();
    if (before.missing > 0) throw stop(before.need, before.missing);
    let written = 0;
    try {
      written = store.transaction(work);
      // The WAL is at its largest for this step until the checkpoint.
      if (existsSync(store.filename + "-wal"))
        walBytes = Math.max(walBytes, statSync(store.filename + "-wal").size);
      store.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch (error) {
      if ((error as { code?: string }).code !== "SQLITE_FULL") throw error;
      // A step that failed rolled back; give its WAL back before stopping.
      try {
        store.db.pragma("wal_checkpoint(TRUNCATE)");
      } catch {
        // The next start checkpoints; the message below still applies.
      }
      done += written;
      // The step used up all the disk that was free before it, so it needs
      // at least that much more; the projection may not know why.
      const after = shortfall();
      throw stop(after.need, Math.max(after.missing, walBytes, before.free, 1048576), error);
    }
    done += written;
    return written;
  };
  for (;;) {
    const written = step(() => {
      const last = lastSummarized(store);
      const keys = store.all<TraceKey>(
        "SELECT DISTINCT app,environment,trace FROM spans WHERE (app,environment,trace)>(?,?,?) ORDER BY app,environment,trace LIMIT ?",
        last?.app ?? "",
        last?.environment ?? "",
        last?.trace ?? "",
        summaryBackfillBatch,
      );
      writeSummaries(store, keys);
      return keys.length;
    });
    if (written < summaryBackfillBatch) break;
  }
  for (const name of summaryIndexesLeft(store))
    step(() => {
      store.db.exec(summaryIndexes[name]);
      return 0;
    });
  store.run("DELETE FROM metadata WHERE key='trace_summary_backfill'");
}

/** A stored span row as the trace detail reads it. */
export type SpanRow = {
  app: string;
  environment: string;
  service: string;
  instance: string;
  trace: string;
  id: string;
  parent: string | null;
  link: string | null;
  name: string;
  kind: Span["kind"];
  start: number;
  duration: number;
  error: Span["error"] | null;
  attributes: string;
  received: number;
  boundary: "public" | "internal" | "local" | "legacy";
  capture_reason: "sampled" | "diagnostic" | "error" | "slow" | "legacy";
  producer: string | null;
  job: string | null;
  otel_kind: InternalSpan["kind"] | null;
  status_code: InternalSpan["status"]["code"] | null;
  status_message: string | null;
  trace_state: string | null;
  otel_attributes: string | null;
  events: string | null;
  links: string | null;
  dropped_attributes: number;
  dropped_events: number;
  dropped_links: number;
  resource: number | null;
};
export type OtelView = {
  kind: InternalSpan["kind"];
  status: InternalSpan["status"];
  traceState: string | null;
  attributes: Attributes;
  events: InternalEvent[];
  links: InternalLink[];
  droppedAttributesCount: number;
  droppedEventsCount: number;
  droppedLinksCount: number;
  resource: number | null;
};
/**
 * The OpenTelemetry (protocol v2) view of a stored span. v2 rows store it;
 * v1 rows (otel_kind NULL, including rows written before schema 12) derive it
 * from their v1 columns with spanFromV1, which is lossless for v1.
 */
export function otelView(row: SpanRow): OtelView {
  if (row.otel_kind === null) {
    const v1: Span = {
      traceId: row.trace,
      spanId: row.id,
      ...(row.parent ? { parentId: row.parent } : {}),
      ...(row.link ? { link: row.link } : {}),
      name: row.name,
      kind: row.kind,
      start: row.start,
      durationMs: row.duration,
      ...(row.error ? { error: row.error } : {}),
      attributes: JSON.parse(row.attributes),
      ...(row.boundary !== "legacy" ? { boundary: row.boundary } : {}),
      ...(row.capture_reason !== "legacy"
        ? { captureReason: row.capture_reason }
        : {}),
      ...(row.producer ? { producer: JSON.parse(row.producer) } : {}),
      ...(row.job ? { job: JSON.parse(row.job) } : {}),
    };
    const internal = spanFromV1(v1);
    return {
      kind: internal.kind,
      status: internal.status,
      traceState: null,
      attributes: internal.attributes,
      events: internal.events,
      links: internal.links,
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
      resource: null,
    };
  }
  return {
    kind: row.otel_kind,
    status:
      row.status_message !== null
        ? { code: row.status_code ?? "unset", message: row.status_message }
        : { code: row.status_code ?? "unset" },
    traceState: row.trace_state,
    attributes: row.otel_attributes ? JSON.parse(row.otel_attributes) : {},
    events: row.events ? JSON.parse(row.events) : [],
    links: row.links ? JSON.parse(row.links) : [],
    droppedAttributesCount: row.dropped_attributes,
    droppedEventsCount: row.dropped_events,
    droppedLinksCount: row.dropped_links,
    resource: row.resource,
  };
}

export type TraceListQuery = {
  app: string;
  environment: string;
  from: number;
  to: number;
  limit: number;
  cursor?: number;
  cursorId?: string;
  service?: string;
  instance?: string;
  kind?: string;
  error?: string;
  boundary?: string;
  captureReason?: string;
  spanKind?: string;
  rootName?: string;
  minDurationMs?: number;
  status?: string;
} & Partial<Record<(typeof labelKeys)[number], string>>;
type TraceListRow = {
  id: string;
  start: number;
  spans: number;
  duration: number;
  errors: number;
  rootName: string | null;
  rootService: string | null;
  services: string[];
  partial: boolean;
};
/** Traces a filtered trace list request examines at most (about 100 ms). */
const traceListExamined = 100000;
/**
 * The trace list reads trace_summaries only, newest first. Trace-level
 * filters (time range on the trace start, root name, minimum duration,
 * status=error) are summary columns. Span filters (service, instance, the
 * label filters, kind, error, boundary, captureReason, spanKind) keep their
 * meaning: one span of the trace matches all of them. A single span filter is
 * answered by the summary's services, flags or facets; two or more (or a
 * value the summary cannot index) also check the candidate trace's spans by
 * primary key, so only rows that already passed the summary are probed.
 *
 * No index answers most filters, so a filtered request examines at most
 * `examined` traces and then returns where it stopped as the cursor: its page
 * can be short or empty although older traces match.
 */
export function traceList(
  store: Store,
  q: TraceListQuery,
  examined = traceListExamined,
) {
  // One upper bound on start: SQLite seeks with one only, and reading from
  // the other down to the cursor would make every later page slower.
  const below: (string | number)[] = [q.app, q.environment, q.from];
  let range = "s.app=? AND s.environment=? AND s.start>=?";
  if (q.cursor !== undefined && q.cursor < q.to) {
    range += " AND s.start<=? AND (s.start<? OR s.trace>?)";
    below.push(q.cursor, q.cursor, q.cursorId ?? "");
  } else {
    range += " AND s.start<?";
    below.push(q.to);
  }
  // Failed traces have an index of their own.
  if (q.status === "error") range += " AND s.errors>0";
  const where = [range];
  const values = [...below];
  // index: how the summary answers this span filter on its own.
  const span: {
    sql: string;
    values: (string | number)[];
    index: "exact" | "facet" | "none";
  }[] = [];
  let mask = 0;
  if (q.service !== undefined) {
    where.push("instr(s.services,?)>0");
    values.push("," + q.service + ",");
    span.push({ sql: "x.service=?", values: [q.service], index: "exact" });
  }
  // A span filter on any of `options` (one value, or an engine's synonyms).
  const facet = (key: string, options: string[], column: string) => {
    where.push(
      `(s.facets IS NULL OR ${options.map(() => "instr(s.facets,?)>0").join(" OR ")})`,
    );
    values.push(...options.map((value) => facetNeedle(key, value)));
    // Exact from the summary only while the trace's facets are known.
    span.push({
      sql: `${column} IN (${options.map(() => "?").join(",")})`,
      values: options,
      index: "facet",
    });
  };
  if (q.instance !== undefined) facet("instance", [q.instance], "x.instance");
  for (const key of labelKeys) {
    const value = q[key];
    if (value === undefined) continue;
    if (key === "vhost" && value === "")
      span.push({
        sql: "json_extract(x.attributes,'$.vhost') IS NULL",
        values: [],
        index: "none",
      });
    else
      facet(
        key,
        key === "engine" ? engineFilterValues(value) : [value],
        `json_extract(x.attributes,'$.${key}')`,
      );
  }
  for (const [filter, column] of [
    ["kind", "x.kind"],
    ["error", "x.error"],
    ["boundary", "x.boundary"],
    ["captureReason", "x.capture_reason"],
    ["spanKind", otelKindSql],
  ] as const) {
    const value = q[filter];
    if (value === undefined) continue;
    mask |= flagBit(filter, value);
    span.push({ sql: `${column}=?`, values: [value], index: "exact" });
  }
  if (mask) {
    where.push("(s.flags&?)=?");
    values.push(mask, mask);
  }
  if (q.rootName !== undefined) {
    where.push("s.root_name=?");
    values.push(q.rootName);
  }
  if (q.minDurationMs !== undefined) {
    where.push("s.finish-s.start>=?");
    values.push(q.minDurationMs);
  }
  const probe = () => {
    values.push(...span.flatMap((item) => item.values));
    return `EXISTS(SELECT 1 FROM spans x WHERE x.app=s.app AND x.environment=s.environment AND x.trace=s.trace AND ${span.map((item) => item.sql).join(" AND ")})`;
  };
  if (span.length >= 2 || span.some((item) => item.index === "none"))
    where.push(probe());
  else if (span.length === 1 && span[0].index === "facet")
    where.push(`(s.facets IS NOT NULL OR ${probe()})`);
  // The last trace this request examines, unless the range ends before it.
  const last =
    where.length > 1
      ? store.one<{ start: number; trace: string }>(
          `SELECT s.start,s.trace FROM trace_summaries s WHERE ${range} ORDER BY s.start DESC,s.trace LIMIT 1 OFFSET ?`,
          ...below,
          examined - 1,
        )
      : undefined;
  if (last) {
    where.push("s.start>=? AND (s.start>? OR s.trace<=?)");
    values.push(last.start, last.start, last.trace);
  }
  values.push(q.limit + 1);
  const rows = store.all<{
    trace: string;
    start: number;
    finish: number;
    spans: number;
    errors: number;
    root_name: string | null;
    root_service: string | null;
    services: string;
    partial: number;
  }>(
    // A trace_gaps row is a missing parent or a span id cut for a cycle or
    // depth: either way the trace is partial (one primary-key probe a row).
    `SELECT s.trace,s.start,s.finish,s.spans,s.errors,s.root_name,s.root_service,s.services,EXISTS(SELECT 1 FROM trace_gaps g WHERE g.app=s.app AND g.environment=s.environment AND g.trace=s.trace) AS partial FROM trace_summaries s WHERE ${where.join(" AND ")} ORDER BY s.start DESC,s.trace LIMIT ?`,
    ...values,
  );
  const data: TraceListRow[] = rows.slice(0, q.limit).map((row) => ({
    id: row.trace,
    start: row.start,
    spans: row.spans,
    duration: row.finish - row.start,
    errors: row.errors,
    rootName: row.root_name,
    rootService: row.root_service,
    services: split(row.services, ","),
    partial: row.partial === 1,
  }));
  return {
    data,
    nextCursor:
      rows.length > q.limit
        ? `${data[q.limit - 1].start}:${data[q.limit - 1].id}`
        : last
          ? `${last.start}:${last.trace}`
          : null,
  };
}
