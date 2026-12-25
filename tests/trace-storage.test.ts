// Span storage for protocol v2 (schema 12): migration, per-span rejects,
// trace summaries, retention, limits and the trace list. Most checks compare
// the stored state with an independent reference: summaries and missing-
// parent heights recomputed from the spans, a whole-trace model of the old
// validation walk, and a brute-force trace list over every stored span.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { fixture, metricBatch } from "./fixture.js";
import { assertLedger } from "./trace-ledger.js";
import { attrs, encode, nanos, otlpRequest, otlpSpan } from "./otlp-encode.js";
import {
  revertSchema12,
  revertSchema13,
  revertSchema14,
  revertSchema15,
  revertSchema16,
  revertSchema17,
  revertSchema18,
  revertSchema19,
} from "./schema-history.js";
import { cutSpansPerPacket, Store } from "../src/store.js";
import { migrations } from "../src/migrations.js";
import { createMonitor } from "../src/server.js";
import { createStorageRuntime } from "../src/storage-runtime.js";
import { changeDiagnostics, diagnosticView } from "../src/diagnostics.js";
import {
  gapHeights,
  otelKindOf,
  parentsFirst,
  summarize,
  summaryToRow,
  traceList,
  traceSpans,
  type SummaryRow,
  type TraceListQuery,
} from "../src/traces.js";
import { backfillTraceStorage } from "../src/storage-capacity.js";
import {
  labelsFromAttributes,
  tracesPacketSchema,
  tracesSchema,
  tracesV2Schema,
  type Span,
  type SpanV2,
  type TracesBatch,
  type TracesBatchV2,
} from "../src/protocol.js";

type Fixture = ReturnType<typeof fixture>;
const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: "test",
  // Many packets per source and minute; the limits under test are explicit.
  HM_REQUESTS_PER_MINUTE: "1000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
  ...extra,
});
const tid = (n: number) => (n + 1).toString(16).padStart(32, "0");
const sid = (n: number) => (n + 1).toString(16).padStart(16, "0");
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)],
  };
}
type Source = { service?: string; instance?: string; boot?: string };
function identity(now: number, sequence: number, source: Source = {}) {
  const { metrics: _metrics, ...base } = metricBatch(now);
  void _metrics;
  return {
    ...base,
    service: source.service ?? "api",
    instance: source.instance ?? "node-1",
    boot: source.boot ?? randomUUID(),
    sequence,
  };
}
function v2(
  spans: SpanV2[],
  now: number,
  sequence = 1,
  source: Source = {},
  resource: Record<string, string | number> = {},
): TracesBatchV2 {
  return {
    ...identity(now, sequence, source),
    version: 2,
    resource: {
      attributes: { "service.name": source.service ?? "api", ...resource },
    },
    spans,
  };
}
function v1(
  spans: Span[],
  now: number,
  sequence = 1,
  source: Source = {},
): TracesBatch {
  return { ...identity(now, sequence, source), spans };
}
const v2Span = (
  trace: number,
  id: number,
  parent: number | null,
  now: number,
  extra: Partial<SpanV2> = {},
): SpanV2 => ({
  traceId: tid(trace),
  spanId: sid(id),
  ...(parent === null ? {} : { parentId: sid(parent) }),
  name: `op ${id}`,
  kind: "internal",
  start: now - 1000,
  durationMs: 1,
  ...extra,
});
const v1Span = (
  trace: number,
  id: number,
  parent: number | null,
  now: number,
  extra: Partial<Span> = {},
): Span => ({
  traceId: tid(trace),
  spanId: sid(id),
  ...(parent === null ? {} : { parentId: sid(parent) }),
  name: "internal.operation",
  kind: "internal",
  start: now - 1000,
  durationMs: 1,
  attributes: {},
  ...extra,
});
/** Ingest through the wire schema, as the HTTP route does. */
function ingest(
  f: Fixture,
  packet: unknown,
  now: number,
  credential = f.credential,
) {
  return f.store.ingestTraces(
    tracesPacketSchema.parse(packet),
    credential,
    now,
  );
}
function code(work: () => unknown) {
  try {
    work();
  } catch (error) {
    return `${(error as { statusCode?: number }).statusCode} ${(error as { code?: string }).code}`;
  }
  return "ok";
}

/**
 * The stored state is self-consistent: every trace with spans has exactly the
 * summary its spans give (a trace waiting in trace_refresh after a cut: the
 * exact span and error counts and root, and a summary that covers its spans,
 * #203), no summary or gap row outlives its spans, missing-parent heights
 * match a recomputation, the summary's mark count is its height-0 rows, no
 * stored chain is deeper than HM_MAX_TRACE_DEPTH, no stored span has a cut id
 * or hangs below one (height 0 rows), every referenced resource exists, and
 * the trace storage ledger matches the stored rows (#213). Spans a cut has
 * yet to delete (below a trace_cuts frame, #222) count in the summary and
 * the ledger as stored rows, and are left out of the cut, depth and height
 * checks, which hold for the trace without them.
 */
function assertConsistent(store: Store) {
  const traces = store.all<{ app: string; environment: string; trace: string }>(
    "SELECT DISTINCT app,environment,trace FROM spans ORDER BY app,environment,trace",
  );
  const summaries = store.all<
    {
      app: string;
      environment: string;
      trace: string;
      marks: number;
      kept: number;
    } & SummaryRow
  >("SELECT * FROM trace_summaries ORDER BY app,environment,trace");
  const refresh = new Set(
    store
      .all<{ app: string; environment: string; trace: string }>(
        "SELECT app,environment,trace FROM trace_refresh",
      )
      .map((row) => JSON.stringify([row.app, row.environment, row.trace])),
  );
  assert.deepEqual(
    summaries.map(({ app, environment, trace }) => ({
      app,
      environment,
      trace,
    })),
    traces.map(({ app, environment, trace }) => ({ app, environment, trace })),
    "one summary per stored trace",
  );
  for (const row of summaries) {
    // assertLedger checks `kept`.
    const { app: _a, environment: _e, trace: _t, kept: _k, marks, ...stored } = row;
    void [_a, _e, _t, _k];
    const all = traceSpans(store, row, row.trace);
    const exact = summaryToRow(summarize(all));
    const pending = pendingCut(store, row, all);
    const spans = all.filter((span) => !pending.has(span.id));
    if (refresh.delete(JSON.stringify([row.app, row.environment, row.trace])))
      assertCovers(stored, exact, row.trace);
    else assert.deepEqual(stored, exact, `summary of ${row.trace}`);
    assert.equal(
      marks,
      store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND height=0",
        row.app,
        row.environment,
        row.trace,
      )!.count,
      `cut-mark count of ${row.trace}`,
    );
    const expected = [
      ...gapHeights(new Map(spans.map((s) => [s.id, s.parent]))),
    ]
      .map(([parent, height]) => ({ parent, height }))
      .sort((a, b) => (a.parent < b.parent ? -1 : 1));
    assert.deepEqual(
      store.all(
        "SELECT parent,height FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND height>0 ORDER BY parent",
        row.app,
        row.environment,
        row.trace,
      ),
      expected,
      `missing-parent heights of ${row.trace}`,
    );
    const cut = new Set(
      store
        .all<{ parent: string }>(
          "SELECT parent FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND height=0",
          row.app,
          row.environment,
          row.trace,
        )
        .map((gap) => gap.parent),
    );
    const parents = new Map(spans.map((s) => [s.id, s.parent]));
    for (const span of spans) {
      assert.ok(!cut.has(span.id), `cut span ${span.id} is stored`);
      let chain = 0;
      for (let id: string | null | undefined = span.id; id; id = parents.get(id)) {
        assert.ok(!cut.has(id), `${span.id} hangs below cut span ${id}`);
        if (!parents.has(id)) break;
        chain++;
      }
      assert.ok(
        chain <= store.config.maxTraceDepth,
        `${span.id} is ${chain} deep in ${row.trace}`,
      );
    }
  }
  assert.equal(
    store.one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM trace_gaps g WHERE NOT EXISTS(SELECT 1 FROM trace_summaries s WHERE s.app=g.app AND s.environment=g.environment AND s.trace=g.trace)",
    )!.count,
    0,
    "no gap row without its trace",
  );
  assert.deepEqual([...refresh], [], "no summary refresh without its trace");
  assert.equal(
    store.one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM trace_cuts c WHERE NOT EXISTS(SELECT 1 FROM trace_summaries s WHERE s.app=c.app AND s.environment=c.environment AND s.trace=c.trace)",
    )!.count,
    0,
    "no unfinished cut without its trace",
  );
  assert.equal(
    store.one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM spans s WHERE s.resource IS NOT NULL AND NOT EXISTS(SELECT 1 FROM span_resources r WHERE r.id=s.resource AND r.app=s.app AND r.environment=s.environment)",
    )!.count,
    0,
    "every referenced resource exists in the span's scope",
  );
  assertLedger(store);
}

/** The ids of a trace's stored spans that a cut has yet to delete (#222). */
function pendingCut(
  store: Store,
  scope: { app: string; environment: string; trace: string },
  spans: { id: string; parent: string | null }[],
) {
  const children = new Map<string, string[]>();
  for (const span of spans)
    if (span.parent !== null)
      children.set(span.parent, [...(children.get(span.parent) ?? []), span.id]);
  const pending = new Set<string>();
  for (const frame of store.all<{ parent: string; keep: number }>(
    "SELECT parent,keep FROM trace_cuts WHERE app=? AND environment=? AND trace=?",
    scope.app,
    scope.environment,
    scope.trace,
  ))
    for (
      let level = 1, below = children.get(frame.parent) ?? [];
      below.length;
      level++
    ) {
      if (level > frame.keep) for (const id of below) pending.add(id);
      below = below.flatMap((id) => children.get(id) ?? []);
    }
  return pending;
}

/**
 * A summary a cut left wider than its trace (#203): counts and root exact,
 * the time range, services, flags and facets covering the spans'.
 */
function assertCovers(stored: SummaryRow, exact: SummaryRow, trace: string) {
  const pick = (row: SummaryRow) => [
    row.spans,
    row.errors,
    row.root,
    row.root_start,
    row.root_name,
    row.root_service,
  ];
  assert.deepEqual(pick(stored), pick(exact), `counts and root of ${trace}`);
  assert.ok(
    stored.start <= exact.start &&
      stored.finish >= exact.finish &&
      stored.received >= exact.received,
    `time range of ${trace}`,
  );
  const items = (value: string, separator: string) =>
    value.split(separator).filter(Boolean);
  const covers = (wide: string, narrow: string, separator: string) =>
    items(narrow, separator).every((item) =>
      items(wide, separator).includes(item),
    );
  assert.ok(covers(stored.services, exact.services, ","), `services of ${trace}`);
  assert.equal(stored.flags & exact.flags, exact.flags, `flags of ${trace}`);
  assert.ok(
    stored.facets === null ||
      (exact.facets !== null && covers(stored.facets, exact.facets, "\x1f")),
    `facets of ${trace}`,
  );
}

/**
 * Reference for the per-span trace checks, computed over whole traces: every
 * stored span's chain (itself and its stored ancestors) is walked from
 * scratch. `cuts` holds each trace's cut span ids for its lifetime. A span
 * whose id was cut, whose chain is a cycle, deeper than the limit or ends at a
 * cut id is dropped (v2: it is cut with every stored span below it). v1
 * checks only (a packet is atomic, the caller keeps a copy) and also drops a
 * span that would make any stored chain too deep; v2 stores it and cuts the
 * stored spans that are now too deep. Returns the reason, or null.
 */
function referenceCheck(
  model: Map<string, Map<string, string | null>>,
  trace: string,
  id: string,
  parent: string | null,
  limits: { spans: number; depth: number },
  cuts: Map<string, Set<string>>,
  version: 1 | 2,
) {
  const relations = model.get(trace) ?? new Map<string, string | null>();
  const cut = cuts.get(trace) ?? new Set<string>();
  // The chain of `node` in `graph`: its length, or null for a cycle or a
  // chain that ends at a cut id.
  const chainOf = (graph: Map<string, string | null>, node: string) => {
    const visited = new Set<string>();
    let current: string | null | undefined = node;
    while (current && graph.has(current)) {
      if (visited.has(current)) return null;
      visited.add(current);
      current = graph.get(current);
    }
    return current && cut.has(current) ? null : visited.size;
  };
  // Stored spans whose chain passes through `top`.
  const below = (top: string) =>
    [...relations.keys()].filter((node) => {
      for (
        let current = relations.get(node);
        current;
        current = relations.get(current)
      )
        if (current === top) return true;
      return false;
    });
  // A trace keeps at most `limits.spans` cut ids; a trace with that many
  // takes no further span, so a cut made then records nothing.
  const drop = (nodes: string[]) => {
    for (const node of nodes) {
      relations.delete(node);
      if (cut.size < limits.spans) cut.add(node);
    }
    if (cut.size) cuts.set(trace, cut);
  };
  if (parent === id) {
    if (version === 2 && !relations.has(id)) drop([id, ...below(id)]);
    return "trace_cycle_or_depth";
  }
  if (relations.has(id)) return "span_conflict";
  if (relations.size >= limits.spans || cut.size >= limits.spans)
    return "trace_span_limit";
  const next = new Map(relations).set(id, parent);
  const own = chainOf(next, id);
  const tooDeep = [...next.keys()].filter((node) => {
    const chain = chainOf(next, node);
    return chain !== null && chain > limits.depth;
  });
  if (
    cut.has(id) ||
    own === null ||
    own > limits.depth ||
    (version === 1 && tooDeep.length)
  ) {
    if (version === 2) drop([id, ...below(id)]);
    return "trace_cycle_or_depth";
  }
  if (version === 2) {
    if (!model.has(trace)) model.set(trace, relations);
    relations.set(id, parent);
    drop(tooDeep);
  }
  return null;
}
const v1Codes: Record<string, string> = {
  span_conflict: "409 span_conflict",
  trace_span_limit: "413 trace_span_limit",
  trace_cycle_or_depth: "422 trace_cycle_or_depth",
};

function schemaOf(db: Database.Database) {
  const objects = db
    .prepare(
      "SELECT type,name,tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .all() as { type: string; name: string; tbl_name: string }[];
  return objects.map((object) =>
    object.type === "table"
      ? { ...object, columns: db.pragma(`table_xinfo(${object.name})`) }
      : object.type === "index"
        ? {
            ...object,
            columns: db.pragma(`index_xinfo(${object.name})`),
            partial:
              (
                db
                  .prepare("SELECT sql FROM sqlite_master WHERE name=?")
                  .get(object.name) as {
                  sql: string | null;
                }
              ).sql?.includes(" WHERE ") ?? false,
          }
        : object,
  );
}

test("a populated schema-11 database migrates to schema 12 in place and reads back unchanged", () => {
  const f = fixture(env({ HM_MAX_TRACE_DEPTH: "16" }));
  const now = Date.now(),
    boot = randomUUID();
  try {
    // v1 data: every kind, an error, labels and boundaries.
    const v1Packet = v1(
      [
        v1Span(0, 0, null, now, {
          name: "http.request",
          kind: "server",
          attributes: { route: "/orders/:id" },
          boundary: "public",
          captureReason: "sampled",
          durationMs: 40,
        }),
        v1Span(0, 1, 0, now, {
          name: "db.query",
          kind: "database",
          error: "timeout",
          attributes: {},
          start: now - 990,
          durationMs: 5,
        }),
        v1Span(0, 2, 0, now, {
          name: "redis.command",
          kind: "database",
          start: now - 980,
        }),
        v1Span(0, 3, 0, now, {
          name: "http.client",
          kind: "client",
          link: tid(9),
        }),
        v1Span(0, 4, 0, now, {
          name: "worker.run",
          kind: "worker",
          start: now - 970,
        }),
      ],
      now,
      1,
      { boot },
    );
    ingest(f, v1Packet, now);
    // A chain of 14 spans waiting on a parent that has not arrived.
    ingest(
      f,
      v1(
        Array.from({ length: 14 }, (_, i) => v1Span(1, 100 + i, 99 + i, now)),
        now,
        2,
        { boot },
      ),
      now,
    );
    // A v2 packet as the previous release stored it (v1 columns only).
    ingest(
      f,
      v2(
        [
          v2Span(2, 0, null, now, {
            kind: "server",
            name: "GET /",
            status: { code: "error", message: "x" },
          }),
          v2Span(2, 1, 0, now, {
            kind: "client",
            attributes: { "db.system.name": "postgresql" },
          }),
          v2Span(2, 2, 0, now, { kind: "producer" }),
        ],
        now,
        3,
        { boot },
      ),
      now,
    );
    const v1Traces = [tid(0), tid(1)].map((id) => f.store.traces(f.scope, id));
    const listQuery: TraceListQuery = {
      ...f.scope,
      from: now - 3600000,
      to: now + 1,
      limit: 100,
    };
    const list = traceList(f.store, listQuery);
    f.store.close();

    // Turn the database back into what the previous release wrote, and add
    // a queue-job span as that release's INSERT stores it.
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13 + revertSchema12);
    old
      .prepare(
        "INSERT INTO spans(app,environment,service,instance,trace,id,parent,link,name,kind,start,duration,error,attributes,received,boundary,capture_reason,producer,job) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "restaurant",
        "test",
        "api",
        "node-1",
        tid(3),
        sid(0),
        null,
        tid(4),
        "worker.run",
        "worker",
        now - 500,
        7,
        "failed",
        "{}",
        now,
        "internal",
        "error",
        JSON.stringify({ traceId: tid(4), spanId: sid(5), service: "api" }),
        JSON.stringify({ attempt: 2, queueWaitMs: 30 }),
      );
    assert.equal(old.pragma("user_version", { simple: true }), 11);
    // The reverted database has exactly the schema migrations 1 to 11 build.
    const fresh = new Database(":memory:");
    for (const migration of migrations.filter((m) => m.version <= 11))
      fresh.exec(migration.sql);
    assert.deepEqual(schemaOf(old), schemaOf(fresh));
    fresh.close();
    old.close();

    const store = new Store(f.config);
    try {
      assert.equal(
        store.db.pragma("user_version", { simple: true }),
        migrations.at(-1)!.version,
      );
      assert.equal(store.db.pragma("quick_check", { simple: true }), "ok");
      // v1 traces read back exactly as before, OpenTelemetry view included.
      assert.deepEqual(
        [tid(0), tid(1)].map((id) => store.traces(f.scope, id)),
        v1Traces,
      );
      // The previous release's v2 rows are v1 rows now: same v1 fields, and
      // an OpenTelemetry view derived from them.
      const migratedV2 = store.traces(f.scope, tid(2));
      assert.deepEqual(
        migratedV2.spans.map((s) => [
          s.kind,
          s.error,
          s.otel.kind,
          s.otel.status,
          s.otel.resource,
        ]),
        [
          [
            "server",
            "failed",
            "server",
            { code: "error", message: "failed" },
            null,
          ],
          ["database", null, "client", { code: "unset" }, null],
          // The previous release stored a producer as a v1 client.
          ["client", null, "client", { code: "unset" }, null],
        ],
      );
      // The queue-job row keeps every v1 detail field.
      const job = store.traces(f.scope, tid(3)).spans[0];
      assert.deepEqual(job.job, { attempt: 2, queueWaitMs: 30 });
      assert.deepEqual(job.producerLink, {
        traceId: tid(4),
        spanId: sid(5),
        service: "api",
        evidence: "source_reported",
        retained: false,
      });
      assert.equal(job.linkState, "source_reported");
      assert.equal(job.otel.kind, "consumer");
      assert.deepEqual(job.otel.links, [
        {
          traceId: tid(4),
          spanId: sid(5),
          attributes: { "service.name": "api" },
          droppedAttributesCount: 0,
        },
      ]);
      // Summaries were backfilled: the list is the same plus the raw row.
      const after = traceList(store, listQuery);
      assert.deepEqual(
        after.data.filter((row) => row.id !== tid(3)),
        list.data,
      );
      assert.deepEqual(
        after.data.find((row) => row.id === tid(3)),
        {
          id: tid(3),
          start: now - 500,
          spans: 1,
          duration: 7,
          errors: 1,
          rootName: "worker.run",
          rootService: "api",
          services: ["api"],
          partial: false,
        },
      );
      assertConsistent(store);
      assert.deepEqual(
        store.all("SELECT parent,height FROM trace_gaps WHERE trace=?", tid(1)),
        [{ parent: sid(99), height: 14 }],
      );
      // An identical v1 replay is still a duplicate after the migration.
      const replay = store.ingestTraces(
        tracesPacketSchema.parse(v1Packet),
        f.credential,
        now + 1000,
      );
      assert.equal(replay.duplicate, true);
      assert.equal(replay.rejectedSpans, 0);
      assert.equal(store.traces(f.scope, tid(0)).spans.length, 5);
      // The backfilled heights bound late parents: 14 waiting + 1 + 1 fit a
      // depth of 16. One more ancestor rejects a v1 packet; a v2 one is
      // stored and the waiting leaf, now 17 deep, is cut.
      const later = now + 2000;
      const late = (id: number, parent: number, sequence: number) =>
        store.ingestTraces(
          tracesPacketSchema.parse(
            v2([v2Span(1, id, parent, later)], later, sequence, { boot }),
          ),
          f.credential,
          later,
        );
      assert.equal(late(99, 98, 10).rejectedSpans, 0);
      assert.equal(late(98, 97, 11).rejectedSpans, 0);
      assert.equal(
        code(() =>
          store.ingestTraces(
            tracesPacketSchema.parse(
              v1([v1Span(1, 97, 96, later)], later, 12, { boot }),
            ),
            f.credential,
            later,
          ),
        ),
        "422 trace_cycle_or_depth",
      );
      assert.deepEqual(late(97, 96, 13).rejectReasons, {});
      assert.deepEqual(
        store.all("SELECT parent,height FROM trace_gaps WHERE trace=?", tid(1)),
        [
          { parent: sid(113), height: 0 },
          { parent: sid(96), height: 16 },
        ].sort((a, b) => (a.parent < b.parent ? -1 : 1)),
      );
      assert.equal(store.traces(f.scope, tid(1)).spans.length, 16);
      assertConsistent(store);
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

test("a database from a newer collector is refused before anything changes", () => {
  const f = fixture(env());
  try {
    ingest(f, v2([v2Span(0, 0, null, Date.now())], Date.now()), Date.now());
    f.store.close();
    const db = new Database(f.store.filename);
    db.pragma(`user_version = ${migrations.at(-1)!.version + 1}`);
    db.close();
    const digest = () =>
      createHash("sha256").update(readFileSync(f.store.filename)).digest("hex");
    const before = digest();
    const latest = migrations.at(-1)!.version;
    assert.throws(
      () => new Store(f.config),
      new RegExp(
        `Database schema is newer than this collector: schema ${latest + 1}, this release supports up to ${latest}\\. .*the database was not changed`,
      ),
    );
    assert.equal(digest(), before);
    const check = new Database(f.store.filename, { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), latest + 1);
    check.close();
  } finally {
    f.destroy();
  }
});

test("schema 12 refuses to migrate without disk for the summaries and leaves schema 11 intact (#127)", () => {
  // The step's own disk check, without the one for the copy made before it.
  const f = fixture(env({ HM_PRE_MIGRATION_SNAPSHOT: "0" }));
  try {
    const now = Date.now();
    ingest(f, v2([v2Span(0, 0, null, now), v2Span(0, 1, 0, now)], now), now);
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13 + revertSchema12);
    old.close();
    // No volume has this much headroom. The whole backfill is checked before
    // schema 12 commits, so nothing is written and an older release can still
    // open the database. The message says how much to free, never to lower
    // the headroom.
    let message = "";
    assert.throws(
      () => new Store({ ...f.config, diskHeadroomBytes: 2 ** 52 }),
      (error: Error) => ((message = error.message), true),
    );
    const check = new Database(f.store.filename, { readonly: true });
    try {
      assert.equal(check.pragma("user_version", { simple: true }), 11);
      assert.equal(
        (check.pragma("table_info(spans)") as { name: string }[]).some(
          (c) => c.name === "otel_kind",
        ),
        false,
      );
      assert.equal(
        check
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='trace_summaries'",
          )
          .get(),
        undefined,
      );
      assert.equal(
        check.prepare("SELECT 1 FROM metadata WHERE key='trace_summary_backfill'").get(),
        undefined,
      );
      assert.equal(
        (
          check.prepare("SELECT COUNT(*) AS n FROM spans").get() as {
            n: number;
          }
        ).n,
        2,
      );
    } finally {
      check.close();
    }
    assert.match(
      message,
      /^Schema migration 12 needs about \d+ MiB of free disk for the trace summaries and the span parent index \(schema 13\), keeping HM_DISK_HEADROOM_MB \(\d+ MiB\) free; free at least \d+ MiB and start again \(this migration wrote nothing\)$/,
    );
    assert.doesNotMatch(message, /lower HM_DISK_HEADROOM_MB/);
    // With room, the same database migrates.
    const store = new Store(f.config);
    try {
      assert.equal(
        store.db.pragma("user_version", { simple: true }),
        migrations.at(-1)!.version,
      );
      assertConsistent(store);
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

test("schema 13 migrates a database that is over its storage budget and refuses only without physical disk (#199)", () => {
  const f = fixture(env({ HM_PRE_MIGRATION_SNAPSHOT: "0" }));
  try {
    const now = Date.now();
    ingest(f, v2([v2Span(0, 0, null, now), v2Span(0, 1, 0, now)], now), now);
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13);
    old.close();
    // Without physical disk the migration refuses with a clear message
    // (how much to free, never to lower the headroom) and leaves schema 12
    // intact.
    assert.throws(
      () => new Store({ ...f.config, diskHeadroomBytes: 2 ** 52 }),
      (error: Error) => {
        assert.match(
          error.message,
          /^Schema migration 13 needs about \d+ MiB of free disk for the span parent index, keeping HM_DISK_HEADROOM_MB \(\d+ MiB\) free; free at least \d+ MiB and start again \(this migration wrote nothing\)$/,
        );
        assert.doesNotMatch(error.message, /lower HM_DISK_HEADROOM_MB/);
        return true;
      },
    );
    const check = new Database(f.store.filename, { readonly: true });
    try {
      assert.equal(check.pragma("user_version", { simple: true }), 12);
    } finally {
      check.close();
    }
    // A database past both the soft and hard budgets (the steady state of an
    // install that has filled its share) still migrates: those budgets limit
    // ingest, not a required index; the later schemas follow.
    const store = new Store({ ...f.config, softBytes: 1, hardBytes: 2 });
    try {
      assert.equal(
        store.db.pragma("user_version", { simple: true }),
        migrations.at(-1)!.version,
      );
      assertConsistent(store);
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

test("a v2 packet keeps valid spans, drops invalid ones by reason, and an identical replay returns the same result", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const ingestHeaders = { authorization: "Bearer " + f.ingest.token };
  const readHeaders = { authorization: "Bearer " + f.read.token };
  try {
    const now = Date.now(),
      boot = randomUUID();
    const first = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: ingestHeaders,
      payload: v2([v2Span(0, 0, null, now)], now, 1, { boot }),
    });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(
      [
        first.json().data.rejectedSpans,
        first.json().data.rejectReasons,
        first.json().data.traceProtocolVersions,
      ],
      [0, {}, [1, 2]],
    );
    const packet = v2(
      [
        v2Span(0, 1, 0, now),
        v2Span(0, 0, null, now), // repeats a stored span id
        v2Span(0, 2, 1, now, { start: now + 59000, durationMs: 5000 }), // ends 64 s ahead
        v2Span(0, 3, 1, now, { start: now - 400000, durationMs: 50000 }), // ended 350 s ago
        v2Span(0, 4, 4, now), // its own parent
        v2Span(0, 5, 1, now),
        v2Span(0, 5, 1, now), // repeats a span id of this packet
        v2Span(1, 0, null, now, { kind: "server", name: "GET /x" }),
        v2Span(1, 1, 0, now, { start: now - 600000, durationMs: 599500 }), // long, ends in the window
      ],
      now,
      2,
      { boot },
    );
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: ingestHeaders,
      payload: packet,
    });
    assert.equal(response.statusCode, 200, response.body);
    const expected = {
      rejectedSpans: 5,
      rejectReasons: {
        clock_skew: 1,
        span_conflict: 2,
        too_old: 1,
        trace_cycle_or_depth: 1,
      },
    };
    assert.deepEqual(
      {
        rejectedSpans: response.json().data.rejectedSpans,
        rejectReasons: response.json().data.rejectReasons,
      },
      expected,
    );
    assert.equal(response.json().data.duplicate, false);
    const stored = () =>
      f.store.all<{ trace: string; id: string }>(
        "SELECT trace,id FROM spans ORDER BY trace,id",
      );
    const afterFirst = stored();
    assert.deepEqual(afterFirst, [
      { trace: tid(0), id: sid(0) },
      { trace: tid(0), id: sid(1) },
      { trace: tid(0), id: sid(5) },
      { trace: tid(1), id: sid(0) },
      { trace: tid(1), id: sid(1) },
    ]);
    // An identical replay stores nothing and reports the recorded result.
    const replay = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: ingestHeaders,
      payload: packet,
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().data.duplicate, true);
    assert.deepEqual(
      {
        rejectedSpans: replay.json().data.rejectedSpans,
        rejectReasons: replay.json().data.rejectReasons,
      },
      expected,
    );
    assert.deepEqual(stored(), afterFirst);
    // The same sequence with other content is still a conflict.
    const changed = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: ingestHeaders,
      payload: { ...packet, spans: packet.spans.slice(1) },
    });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error, "batch_conflict");
    // Discards are counted per source and reason, once (not for the replay).
    const diagnostics = await monitor.app.inject({
      method: "GET",
      url: `/v1/diagnostics?${new URLSearchParams({ ...f.scope, service: "api" })}`,
      headers: readHeaders,
    });
    assert.equal(diagnostics.statusCode, 200, diagnostics.body);
    assert.deepEqual(diagnostics.json().data.spanRejects, {
      windowHours: 24,
      total: 5,
      reasons: expected.rejectReasons,
    });
    // The trace API shows the stored spans only, with whole-trace stats.
    const list = await monitor.app.inject({
      method: "GET",
      url: `/v1/traces?${new URLSearchParams(f.scope)}`,
      headers: readHeaders,
    });
    assert.deepEqual(
      list
        .json()
        .data.map((row: { id: string; spans: number; rootName: string }) => [
          row.id,
          row.spans,
          row.rootName,
        ]),
      [
        [tid(0), 3, "op 0"],
        [tid(1), 2, "GET /x"],
      ],
    );
    // Every other ingest ack advertises the trace versions and no rejects.
    const metrics = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/metrics",
      headers: ingestHeaders,
      payload: { ...metricBatch(now), boot },
    });
    assert.equal(metrics.statusCode, 200, metrics.body);
    assert.deepEqual(metrics.json().data.traceProtocolVersions, [1, 2]);
    assert.equal(metrics.json().data.traceMetadataVersion, 1);
    assert.equal("rejectedSpans" in metrics.json().data, false);
    assertConsistent(f.store);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("the per-trace span cap holds exactly at the boundary across packets; v1 stays atomic", () => {
  const f = fixture(env({ HM_MAX_SPANS: "10" }));
  try {
    const now = Date.now(),
      boot = randomUUID();
    let sequence = 0;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now);
    const count = (trace: number) =>
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM spans WHERE trace=?",
        tid(trace),
      )!.n;
    assert.equal(
      send(Array.from({ length: 9 }, (_, i) => v2Span(0, i, i ? 0 : null, now)))
        .rejectedSpans,
      0,
    );
    const second = send([
      v2Span(0, 9, 0, now),
      v2Span(0, 10, 0, now),
      ...Array.from({ length: 3 }, (_, i) => v2Span(1, i, null, now)),
    ]);
    assert.deepEqual(second.rejectReasons, { trace_span_limit: 1 });
    assert.equal(count(0), 10);
    assert.equal(count(1), 3);
    assert.deepEqual(send([v2Span(0, 11, 0, now)]).rejectReasons, {
      trace_span_limit: 1,
    });
    assert.equal(count(0), 10);
    // A rejected span id may be sent again once there is room: there is none.
    assert.deepEqual(send([v2Span(0, 10, 0, now)]).rejectReasons, {
      trace_span_limit: 1,
    });
    // v1: the eleventh span of a trace rejects the whole packet, including
    // the valid span of another trace.
    assert.equal(
      code(() =>
        ingest(
          f,
          v1(
            Array.from({ length: 10 }, (_, i) => v1Span(2, i, null, now)),
            now,
            ++sequence,
            { boot },
          ),
          now,
        ),
      ),
      "ok",
    );
    assert.equal(
      code(() =>
        ingest(
          f,
          v1(
            [v1Span(3, 0, null, now), v1Span(2, 10, null, now)],
            now,
            ++sequence,
            { boot },
          ),
          now,
        ),
      ),
      "413 trace_span_limit",
    );
    assert.equal(count(3), 0);
    assert.equal(count(2), 10);
    // v1 keeps its packet-wide limit too.
    assert.equal(
      code(() =>
        ingest(
          f,
          v1(
            Array.from({ length: 11 }, (_, i) => v1Span(4, i, null, now)),
            now,
            ++sequence,
            { boot },
          ),
          now,
        ),
      ),
      "413 span_limit",
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("parent cycles and depth are judged across packets and with late parents", () => {
  const f = fixture(env({ HM_MAX_TRACE_DEPTH: "4" }));
  try {
    const now = Date.now(),
      boot = randomUUID();
    let sequence = 0;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now).rejectReasons;
    const stored = (trace: number) =>
      f.store
        .all<{ id: string; parent: string | null }>(
          "SELECT id,parent FROM spans WHERE trace=? ORDER BY id",
          tid(trace),
        )
        .map((row) => [row.id, row.parent]);
    const edge = (id: number, parent: number | null) => [
      sid(id),
      parent === null ? null : sid(parent),
    ];
    // Two-span cycle across two packets: the span that closes it is cut with
    // the span below it, and the trace is empty.
    assert.deepEqual(send([v2Span(0, 0, 1, now)]), {});
    assert.deepEqual(send([v2Span(0, 1, 0, now)]), { trace_cycle_or_depth: 1 });
    assert.deepEqual(stored(0), []);
    // Three-span cycle across three packets, below a stored root.
    assert.deepEqual(
      send([v2Span(1, 9, null, now), v2Span(1, 0, 1, now)]),
      {},
    );
    assert.deepEqual(send([v2Span(1, 1, 2, now)]), {});
    assert.deepEqual(send([v2Span(1, 2, 0, now)]), { trace_cycle_or_depth: 1 });
    assert.deepEqual(stored(1), [edge(9, null)]);
    // The cut ids stay cut in later packets, as an id or as a parent.
    assert.deepEqual(send([v2Span(1, 0, 9, now)]), { trace_cycle_or_depth: 1 });
    assert.deepEqual(send([v2Span(1, 3, 1, now)]), { trace_cycle_or_depth: 1 });
    assert.deepEqual(stored(1), [edge(9, null)]);
    // v1: a span that closes a cycle rejects the packet and cuts nothing.
    assert.deepEqual(send([v2Span(5, 0, 1, now)]), {});
    assert.equal(
      code(() =>
        ingest(f, v1([v1Span(5, 1, 0, now)], now, ++sequence, { boot }), now),
      ),
      "422 trace_cycle_or_depth",
    );
    assert.deepEqual(stored(5), [edge(0, 1)]);
    // Depth with every parent late: leaf first, then each ancestor. The root
    // is stored and the leaf, now five deep, is cut.
    assert.deepEqual(send([v2Span(2, 3, 2, now)]), {});
    assert.deepEqual(send([v2Span(2, 2, 1, now)]), {});
    assert.deepEqual(send([v2Span(2, 1, 0, now)]), {});
    assert.deepEqual(send([v2Span(2, 0, 9, now)]), {});
    assert.deepEqual(send([v2Span(2, 9, null, now)]), {});
    assert.deepEqual(stored(2), [
      edge(0, 9),
      edge(1, 0),
      edge(2, 1),
      edge(9, null),
    ]);
    // Later spans below the cut leaf, at its depth, or with its id are cut;
    // a span within the limit is stored.
    assert.deepEqual(
      send([
        v2Span(2, 4, 3, now),
        v2Span(2, 5, 2, now),
        v2Span(2, 3, 2, now),
        v2Span(2, 6, 1, now),
      ]),
      { trace_cycle_or_depth: 3 },
    );
    assert.deepEqual(stored(2), [
      edge(0, 9),
      edge(1, 0),
      edge(2, 1),
      edge(6, 1),
      edge(9, null),
    ]);
    // v1 still rejects a span that would make a stored chain too deep.
    assert.deepEqual(send([v2Span(6, 3, 2, now), v2Span(6, 2, 1, now)]), {});
    assert.deepEqual(send([v2Span(6, 1, 0, now), v2Span(6, 0, 9, now)]), {});
    assert.equal(
      code(() =>
        ingest(
          f,
          v1([v1Span(6, 9, null, now)], now, ++sequence, { boot }),
          now,
        ),
      ),
      "422 trace_cycle_or_depth",
    );
    assert.equal(stored(6).length, 4);
    // A late parent that joins two waiting chains: the longer one loses
    // only its span past the limit.
    assert.deepEqual(
      send([v2Span(3, 1, 0, now), v2Span(3, 2, 1, now), v2Span(3, 5, 0, now)]),
      {},
    );
    assert.deepEqual(send([v2Span(3, 0, 7, now)]), {});
    assert.deepEqual(send([v2Span(3, 7, 8, now)]), {});
    // 2-1-0-7-8 is five deep; 5-0-7-8 fits.
    assert.deepEqual(send([v2Span(3, 8, null, now)]), {});
    assert.deepEqual(stored(3), [
      edge(0, 7),
      edge(1, 0),
      edge(5, 0),
      edge(7, 8),
      edge(8, null),
    ]);
    // Children before parents in one packet, and a cycle within the packet:
    // the cycle's spans go, the root stays.
    assert.deepEqual(
      send([
        v2Span(4, 3, 2, now),
        v2Span(4, 2, 1, now),
        v2Span(4, 1, 3, now),
        v2Span(4, 0, null, now),
      ]),
      { trace_cycle_or_depth: 1 },
    );
    assert.deepEqual(stored(4), [edge(0, null)]);
    // Diagnostics count the 8 spans dropped from v2 packets and the 7 stored
    // spans cut later (traces 0: 1, 1: 2, 2: 1, 3: 1, 4: 2).
    assert.equal(
      f.store.one<{ spans: number }>(
        "SELECT SUM(spans) AS spans FROM span_rejects WHERE reason='trace_cycle_or_depth'",
      )!.spans,
      15,
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("parentsFirst puts every span after its parents in the packet and keeps unrelated spans in packet order", () => {
  const rng = random(20261212);
  for (let round = 0; round < 300; round++) {
    const spans = Array.from({ length: 1 + rng.int(30) }, (_, index) => {
      const id = rng.int(12),
        roll = rng.next();
      return {
        index,
        traceId: tid(rng.int(3)),
        spanId: sid(id),
        ...(roll < 0.2 ? {} : { parentId: sid(roll < 0.25 ? id : rng.int(12)) }),
      };
    });
    const order = parentsFirst(spans);
    // A permutation of the packet.
    assert.deepEqual(
      order.map((s) => s.index).sort((a, b) => a - b),
      spans.map((s) => s.index),
    );
    const position = new Map(order.map((s, i) => [s, i]));
    // Parents (every span of the packet with the parent's trace and id)
    // come first unless the span and the parent are in one cycle.
    const reaches = (from: (typeof spans)[number], to: (typeof spans)[number]) => {
      const seen = new Set<(typeof spans)[number]>();
      const stack = [from];
      while (stack.length) {
        const span = stack.pop()!;
        if (span === to) return true;
        if (seen.has(span)) continue;
        seen.add(span);
        stack.push(
          ...spans.filter(
            (p) => p.traceId === span.traceId && p.spanId === span.parentId,
          ),
        );
      }
      return false;
    };
    for (const span of spans)
      for (const parent of spans)
        if (
          parent.traceId === span.traceId &&
          parent.spanId === span.parentId &&
          !reaches(parent, span)
        )
          assert.ok(
            position.get(parent)! < position.get(span)!,
            `round ${round}: ${parent.index} before ${span.index}`,
          );
    // Spans with no parent or child in the packet keep their packet order.
    const free = spans.filter(
      (span) =>
        !spans.some(
          (other) =>
            other.traceId === span.traceId &&
            (other.spanId === span.parentId || other.parentId === span.spanId),
        ),
    );
    assert.deepEqual(
      order.filter((s) => free.includes(s)),
      free,
    );
  }
});

function randomizedRun(limits: { spans: number; depth: number }, seed: number) {
  const f = fixture(
    env({
      HM_MAX_SPANS: String(limits.spans),
      HM_MAX_TRACE_DEPTH: String(limits.depth),
    }),
  );
  try {
    const rng = random(seed),
      now = Date.now(),
      boot = randomUUID();
    const model = new Map<string, Map<string, string | null>>();
    const cuts = new Map<string, Set<string>>();
    let pruned = 0,
      sealed = 0,
      sequence = 0,
      v1Packets = 0,
      v1Rejected = 0;
    const totals = new Map<string, number>();
    for (let packet = 0; packet < 160; packet++) {
      const size = 1 + rng.int(40);
      const spans = Array.from({ length: size }, () => {
        const trace = rng.int(60),
          id = rng.int(30),
          roll = rng.next();
        const parent =
          roll < 0.2
            ? null
            : roll < 0.3
              ? id
              : roll < 0.35
                ? 1000 + rng.int(5)
                : rng.int(30);
        return { trace, id, parent };
      });
      if (rng.next() < 0.2) {
        // v1: atomic. The reference applies spans to a copy and keeps it only
        // when every span passes; the code is the first failing span's.
        v1Packets++;
        const batch = spans.slice(0, 1 + rng.int(4));
        const copy = new Map([...model].map(([k, v]) => [k, new Map(v)]));
        let expected = "ok";
        for (const span of batch) {
          if (span.parent === span.id) {
            expected = "422 invalid_span";
            break;
          }
          const reason = referenceCheck(
            copy,
            tid(span.trace),
            sid(span.id),
            span.parent === null ? null : sid(span.parent),
            limits,
            cuts,
            1,
          );
          if (reason) {
            expected = v1Codes[reason];
            break;
          }
          if (!copy.has(tid(span.trace))) copy.set(tid(span.trace), new Map());
          copy
            .get(tid(span.trace))!
            .set(sid(span.id), span.parent === null ? null : sid(span.parent));
        }
        const actual = code(() =>
          ingest(
            f,
            v1(
              batch.map((s) => v1Span(s.trace, s.id, s.parent, now)),
              now,
              ++sequence,
              { boot },
            ),
            now,
          ),
        );
        assert.equal(actual, expected, `v1 packet ${packet}`);
        if (expected === "ok") {
          model.clear();
          for (const [k, v] of copy) model.set(k, v);
        } else v1Rejected++;
      } else {
        const expected = new Map<string, number>();
        const before = [...model.values()].reduce(
          (n, trace) => n + trace.size,
          0,
        );
        // v2 spans are checked parents first within the packet.
        for (const span of parentsFirst(
          spans.map((s) => ({
            traceId: tid(s.trace),
            spanId: sid(s.id),
            ...(s.parent === null ? {} : { parentId: sid(s.parent) }),
          })),
        )) {
          const reason = referenceCheck(
            model,
            span.traceId,
            span.spanId,
            span.parentId ?? null,
            limits,
            cuts,
            2,
          );
          if (reason) expected.set(reason, (expected.get(reason) ?? 0) + 1);
        }
        // A trace left with no stored span keeps no cut ids.
        for (const trace of new Set([...model.keys(), ...cuts.keys()]))
          if (!model.get(trace)?.size) {
            model.delete(trace);
            cuts.delete(trace);
          }
        const result = ingest(
          f,
          v2(
            spans.map((s) => v2Span(s.trace, s.id, s.parent, now)),
            now,
            ++sequence,
            { boot },
          ),
          now,
        );
        assert.deepEqual(
          result.rejectReasons,
          Object.fromEntries([...expected].sort()),
          `v2 packet ${packet}`,
        );
        for (const [reason, count] of expected)
          totals.set(reason, (totals.get(reason) ?? 0) + count);
        pruned +=
          before +
          spans.length -
          result.rejectedSpans -
          [...model.values()].reduce((n, trace) => n + trace.size, 0);
      }
      // The stored spans and cut ids are exactly the model's.
      const stored = new Map<string, Map<string, string | null>>();
      for (const row of f.store.all<{
        trace: string;
        id: string;
        parent: string | null;
      }>("SELECT trace,id,parent FROM spans")) {
        if (!stored.has(row.trace)) stored.set(row.trace, new Map());
        stored.get(row.trace)!.set(row.id, row.parent);
      }
      assert.deepEqual(stored, model, `spans after packet ${packet}`);
      const cut = new Map<string, Set<string>>();
      for (const row of f.store.all<{ trace: string; parent: string }>(
        "SELECT trace,parent FROM trace_gaps WHERE height=0",
      )) {
        if (!cut.has(row.trace)) cut.set(row.trace, new Set());
        cut.get(row.trace)!.add(row.parent);
      }
      // A trace that reached the cut-id cap may have recorded different ids
      // (the cut that reached it records them in walk order); it takes no
      // further span either way.
      for (const [trace, ids] of cuts)
        if (ids.size >= limits.spans) {
          sealed++;
          assert.equal(cut.get(trace)?.size, ids.size, `cut ids of ${trace}`);
          cut.set(trace, ids);
        }
      assert.deepEqual(cut, cuts, `cut ids after packet ${packet}`);
    }
    assertConsistent(f.store);
    // The run exercised every reason, both v1 outcomes, and stored spans
    // cut later when their late ancestors made them too deep.
    for (const reason of [
      "span_conflict",
      "trace_span_limit",
      "trace_cycle_or_depth",
    ])
      assert.ok((totals.get(reason) ?? 0) > 0, reason);
    assert.ok(v1Packets > 10 && v1Rejected > 0 && v1Rejected < v1Packets);
    assert.ok(pruned > 0, "no stored span was cut");
    return sealed;
  } finally {
    f.destroy();
  }
}
test("randomized v1 and v2 packets match the whole-trace reference model span by span", () => {
  randomizedRun({ spans: 24, depth: 5 }, 20261211);
  // A low span cap: traces reach the cut-id cap too.
  assert.ok(randomizedRun({ spans: 6, depth: 3 }, 20261213) > 0);
});

test("v2 clock-skew and age boundaries are exact and configurable; v1 windows are unchanged", () => {
  const f = fixture(env());
  const g = fixture(env({ HM_TRACE_CLOCK_SKEW_MS: "5000" }));
  try {
    const now = Date.now(),
      boot = randomUUID();
    const result = ingest(
      f,
      v2(
        [
          v2Span(0, 0, null, now, { start: now + 59000, durationMs: 1000 }), // ends +60000
          v2Span(0, 1, null, now, { start: now + 59000, durationMs: 1001 }), // ends +60001
          v2Span(0, 2, null, now, { start: now - 300001, durationMs: 1 }), // ends -300000
          v2Span(0, 3, null, now, { start: now - 300002, durationMs: 1 }), // ends -300001
          v2Span(0, 4, null, now, {
            start: now - 3600000,
            durationMs: 3600000,
          }), // an hour long
          v2Span(0, 5, null, now, { start: now + 120000, durationMs: 1 }),
        ],
        now,
        1,
        { boot },
      ),
      now,
    );
    assert.deepEqual(result.rejectReasons, { clock_skew: 2, too_old: 1 });
    assert.deepEqual(
      f.store
        .all<{ id: string }>("SELECT id FROM spans ORDER BY id")
        .map((r) => r.id),
      [sid(0), sid(2), sid(4)],
    );
    // durationMs is bounded by the wire schema: one hour for v2, 300 s for v1.
    const long = v2(
      [v2Span(1, 0, null, now, { durationMs: 3600001 })],
      now,
      2,
      { boot },
    );
    assert.equal(tracesV2Schema.safeParse(long).success, false);
    assert.equal(
      tracesV2Schema.safeParse({
        ...long,
        spans: [{ ...long.spans[0], durationMs: 3600000 }],
      }).success,
      true,
    );
    assert.equal(
      tracesSchema.safeParse(
        v1([v1Span(1, 0, null, now, { durationMs: 300001 })], now, 3, { boot }),
      ).success,
      false,
    );
    // A smaller configured skew.
    assert.deepEqual(
      ingest(
        g,
        v2(
          [
            v2Span(0, 0, null, now, { start: now + 4000, durationMs: 1000 }),
            v2Span(0, 1, null, now, { start: now + 4000, durationMs: 1001 }),
          ],
          now,
        ),
        now,
        g.credential,
      ).rejectReasons,
      { clock_skew: 1 },
    );
    // v1 is unchanged: 5 s ahead, 300 s back, whole packet.
    const v1Code = (span: Partial<Span>, sequence: number) =>
      code(() =>
        ingest(
          f,
          v1([v1Span(2, sequence, null, now, span)], now, sequence, { boot }),
          now,
        ),
      );
    assert.equal(v1Code({ start: now + 4000, durationMs: 1000 }, 10), "ok");
    assert.equal(
      v1Code({ start: now + 4000, durationMs: 1001 }, 11),
      "422 invalid_span",
    );
    assert.equal(
      v1Code({ start: now + 5001, durationMs: 0 }, 12),
      "422 invalid_span",
    );
    assert.equal(v1Code({ start: now - 300000, durationMs: 1 }, 13), "ok");
    assert.equal(
      v1Code({ start: now - 300001, durationMs: 1 }, 14),
      "422 invalid_span",
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
    g.destroy();
  }
});

test("retention deletes whole traces with their summaries, gaps and unused resources, leaving no orphans", () => {
  const f = fixture(env());
  try {
    const hour = 3600000,
      now = Date.now(),
      old = now - 72 * hour,
      recent = now - hour;
    const boot = randomUUID();
    let sequence = 0;
    const send = (
      spans: SpanV2[],
      at: number,
      resource: Record<string, string>,
    ) => ingest(f, v2(spans, at, ++sequence, { boot }, resource), at);
    // 700 expired single-span traces (more than one 500-row pass), an expired
    // trace with a missing parent, and an expired resource used by nothing else.
    for (let packet = 0; packet < 7; packet++)
      send(
        Array.from({ length: 100 }, (_, i) =>
          v2Span(packet * 100 + i, 0, null, old),
        ),
        old,
        { "deployment.name": "old" },
      );
    send([v2Span(800, 1, 0, old), v2Span(800, 2, 1, old)], old, {
      "deployment.name": "gone",
    });
    // A shared resource: used by an expired and a retained trace.
    send([v2Span(801, 0, null, old)], old, { "deployment.name": "shared" });
    send([v2Span(802, 0, null, recent)], recent, {
      "deployment.name": "shared",
    });
    // A trace that received spans in both periods is retained whole.
    send([v2Span(803, 0, null, old)], old, { "deployment.name": "old" });
    send([v2Span(803, 1, 0, recent)], recent, { "deployment.name": "fresh" });
    send([v2Span(804, 5, 4, recent)], recent, { "deployment.name": "fresh" });
    ingest(f, v1([v1Span(805, 0, null, old)], old, ++sequence, { boot }), old);
    assertConsistent(f.store);
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM span_resources")!.n,
      4,
    );
    let passes = 0;
    while (
      f.store.one(
        "SELECT 1 FROM trace_summaries WHERE received<? LIMIT 1",
        now - 48 * hour,
      ) ||
      f.store.one(
        "SELECT 1 FROM span_resources WHERE last_used<? AND id NOT IN (SELECT resource FROM spans WHERE resource IS NOT NULL) LIMIT 1",
        now - 48 * hour,
      )
    ) {
      assert.ok(++passes < 100, "retention makes progress");
      f.store.cleanup(now);
      // Every pass leaves a consistent store: no partial trace, no orphan.
      assertConsistent(f.store);
    }
    assert.ok(passes >= 2, "expired traces needed more than one pass");
    assert.deepEqual(
      f.store.all<{ trace: string; n: number }>(
        "SELECT trace,COUNT(*) AS n FROM spans GROUP BY trace ORDER BY trace",
      ),
      [
        { trace: tid(802), n: 1 },
        { trace: tid(803), n: 2 },
        { trace: tid(804), n: 1 },
      ],
    );
    assert.deepEqual(
      f.store
        .all<{ attributes: string }>(
          "SELECT attributes FROM span_resources ORDER BY attributes",
        )
        .map((r) => JSON.parse(r.attributes)["deployment.name"]),
      ["fresh", "old", "shared"],
      "gone is deleted; old stays while the retained trace 803 references it",
    );
    assert.deepEqual(f.store.all("SELECT trace,parent FROM trace_gaps"), [
      { trace: tid(804), parent: sid(4) },
    ]);
  } finally {
    f.destroy();
  }
});

test("trace list filters and pagination match a brute-force query over every stored span", async () => {
  // Random parents can build deep chains; depth is not under test here.
  const f = fixture(env({ HM_MAX_TRACE_DEPTH: "32" }));
  const routes = Array.from({ length: 80 }, (_, i) => `/r/${i}`);
  f.store.register({
    ...f.scope,
    service: "web",
    type: "api",
    displayName: "Web",
    metricNames: ["http.requests"],
    labels: {
      route: routes,
      method: ["GET", "POST"],
      outcome: ["success", "server_error"],
    },
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const web = f.store.issue({
    role: "ingest",
    owner: "tests",
    scopes: [f.scope],
    service: "web",
  });
  const webCredential = f.store.authenticate("Bearer " + web.token);
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const rng = random(424242),
      now = Date.now();
    const boots = new Map<string, string>();
    let sequence = 0;
    const source = (service: string, instance: string) => {
      const key = service + "/" + instance;
      if (!boots.has(key)) boots.set(key, randomUUID());
      return { service, instance, boot: boots.get(key)! };
    };
    const names = [
      "http.request",
      "db.query",
      "worker.run",
      "internal.operation",
    ] as const;
    const v1Kinds = {
      "http.request": "server",
      "db.query": "database",
      "worker.run": "worker",
      "internal.operation": "internal",
    } as const;
    for (let trace = 0; trace < 260; trace++) {
      const base = now - 30000 - rng.int(240000);
      const parts = 1 + rng.int(3);
      let id = 0;
      for (let part = 0; part < parts; part++) {
        const instance = rng.pick(["node-1", "node-2", "node-3"]);
        // Every 37th trace starts with 70 distinct routes: more label values
        // than its summary indexes, so its filters probe the spans.
        const wide = trace % 37 === 0 && part === 0;
        const count = wide ? 70 : 1 + rng.int(6);
        const parentOf = () =>
          id === 0 ? (rng.next() < 0.1 ? 500 : null) : rng.int(id);
        if (wide || rng.next() < 0.5) {
          const service = wide ? "web" : rng.pick(["api", "web"]);
          const spans: Span[] = [];
          for (let i = 0; i < count && spans.length < 70; i++) {
            const name = rng.pick(names);
            const attributes: Span["attributes"] =
              service === "web"
                ? {
                    route: wide ? routes[i] : rng.pick(routes.slice(0, 4)),
                    ...(rng.next() < 0.5
                      ? { method: rng.pick(["GET", "POST"] as const) }
                      : {}),
                    ...(rng.next() < 0.3
                      ? {
                          outcome: rng.pick([
                            "success",
                            "server_error",
                          ] as const),
                        }
                      : {}),
                  }
                : rng.next() < 0.5
                  ? { route: rng.pick(["/orders/:id", "/health"]) }
                  : {};
            spans.push(
              v1Span(trace, id, parentOf(), now, {
                name,
                kind: v1Kinds[name],
                start: base + rng.int(5000),
                durationMs: rng.int(4000) / 4,
                attributes,
                ...(rng.next() < 0.15
                  ? {
                      error: rng.pick([
                        "timeout",
                        "failed",
                        "server_error",
                      ] as const),
                    }
                  : {}),
                ...(rng.next() < 0.5
                  ? {
                      boundary: rng.pick([
                        "public",
                        "internal",
                        "local",
                      ] as const),
                    }
                  : {}),
                ...(rng.next() < 0.5
                  ? {
                      captureReason: rng.pick([
                        "sampled",
                        "error",
                        "slow",
                      ] as const),
                    }
                  : {}),
              }),
            );
            id++;
          }
          ingest(
            f,
            v1(spans, now, ++sequence, source(service, instance)),
            now,
            service === "web" ? webCredential : f.credential,
          );
        } else {
          const spans: SpanV2[] = [];
          for (let i = 0; i < count; i++) {
            spans.push(
              v2Span(trace, id, parentOf(), now, {
                name: rng.pick(["GET /a", "GET /b", "SELECT", "consume"]),
                kind: rng.pick([
                  "internal",
                  "server",
                  "client",
                  "producer",
                  "consumer",
                ] as const),
                start: base + rng.int(5000),
                durationMs: rng.int(4000) / 4,
                ...(rng.next() < 0.15
                  ? { status: { code: "error" as const, message: "boom" } }
                  : {}),
                ...(rng.next() < 0.3
                  ? { attributes: { "db.system.name": "mysql" } }
                  : {}),
              }),
            );
            id++;
          }
          ingest(f, v2(spans, now, ++sequence, source("api", instance)), now);
        }
      }
    }
    assertConsistent(f.store);
    assert.ok(
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM trace_summaries WHERE facets IS NULL",
      )!.n > 0,
      "some traces have more label values than the summary indexes",
    );

    // Brute force: group every stored span by trace.
    type Row = {
      trace: string;
      id: string;
      parent: string | null;
      service: string;
      instance: string;
      name: string;
      kind: string;
      start: number;
      duration: number;
      error: string | null;
      attributes: string;
      boundary: string;
      capture_reason: string;
      otel_kind: string | null;
    };
    const all = f.store.all<Row>(
      "SELECT trace,id,parent,service,instance,name,kind,start,duration,error,attributes,boundary,capture_reason,otel_kind FROM spans",
    );
    const byTrace = new Map<string, Row[]>();
    for (const row of all)
      byTrace.set(row.trace, [...(byTrace.get(row.trace) ?? []), row]);
    const cutTraces = new Set(
      f.store
        .all<{ trace: string }>("SELECT trace FROM trace_gaps WHERE height=0")
        .map((row) => row.trace),
    );
    type Filters = Omit<
      TraceListQuery,
      "app" | "environment" | "from" | "to" | "limit" | "cursor" | "cursorId"
    >;
    const spanMatches = (s: Row, q: Filters) => {
      const labels = JSON.parse(s.attributes) as Record<string, string>;
      return (
        (q.service === undefined || s.service === q.service) &&
        (q.instance === undefined || s.instance === q.instance) &&
        (["route", "method", "outcome"] as const).every(
          (key) => q[key] === undefined || labels[key] === q[key],
        ) &&
        (q.kind === undefined || s.kind === q.kind) &&
        (q.error === undefined || s.error === q.error) &&
        (q.boundary === undefined || s.boundary === q.boundary) &&
        (q.captureReason === undefined ||
          s.capture_reason === q.captureReason) &&
        (q.spanKind === undefined || otelKindOf(s) === q.spanKind)
      );
    };
    const brute = (from: number, to: number, q: Filters) =>
      [...byTrace]
        .map(([trace, spans]) => {
          const start = Math.min(...spans.map((s) => s.start));
          const finish = Math.max(...spans.map((s) => s.start + s.duration));
          const root = spans
            .filter((s) => s.parent === null)
            .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1))
            .at(0);
          return {
            spans,
            row: {
              id: trace,
              start,
              spans: spans.length,
              duration: finish - start,
              errors: spans.filter((s) => s.error !== null).length,
              rootName: root?.name ?? null,
              rootService: root?.service ?? null,
              services: [...new Set(spans.map((s) => s.service))].sort(),
              partial:
                cutTraces.has(trace) ||
                spans.some(
                  (s) =>
                    s.parent !== null && !spans.some((p) => p.id === s.parent),
                ),
            },
          };
        })
        .filter(
          ({ spans, row }) =>
            row.start >= from &&
            row.start < to &&
            (q.rootName === undefined || row.rootName === q.rootName) &&
            (q.minDurationMs === undefined ||
              row.duration >= q.minDurationMs) &&
            (q.status !== "error" || row.errors > 0) &&
            spans.some((s) => spanMatches(s, q)),
        )
        .map(({ row }) => row)
        .sort((a, b) => b.start - a.start || (a.id < b.id ? -1 : 1));
    const filters: Filters[] = [
      {},
      { service: "api" },
      { service: "web" },
      { instance: "node-2" },
      { route: "/r/1" },
      { route: "/r/50" },
      { route: "/orders/:id" },
      { method: "POST" },
      { outcome: "server_error" },
      { kind: "database" },
      { kind: "worker" },
      { error: "timeout" },
      { boundary: "local" },
      { captureReason: "slow" },
      { spanKind: "client" },
      { spanKind: "consumer" },
      { spanKind: "producer" },
      { rootName: "http.request" },
      { rootName: "GET /a" },
      { minDurationMs: 900 },
      { status: "error" },
      { service: "web", route: "/r/2" },
      { service: "api", kind: "database" },
      { instance: "node-1", error: "failed" },
      { route: "/r/0", method: "GET" },
      { route: "/r/60", instance: "node-3" },
      { kind: "server", boundary: "public", captureReason: "sampled" },
      { spanKind: "client", service: "api" },
      { service: "web", method: "POST", outcome: "success" },
      { status: "error", rootName: "GET /b", minDurationMs: 200 },
      { service: "web", status: "error", kind: "worker" },
    ];
    const windows = [
      [now - 3600000, now + 1],
      [now - 150000, now - 60000],
    ];
    let nonEmpty = 0;
    for (const q of filters)
      for (const [from, to] of windows) {
        const expected = brute(from, to, q);
        if (expected.length) nonEmpty++;
        // Whole result in one page, then the same result page by page.
        const page = traceList(f.store, {
          ...f.scope,
          ...q,
          from,
          to,
          limit: 1000,
        });
        assert.deepEqual(page.data, expected, JSON.stringify(q));
        assert.equal(page.nextCursor, null);
        const paged: typeof expected = [];
        let cursor: number | undefined, cursorId: string | undefined;
        for (let guard = 0; guard < 200; guard++) {
          const next = traceList(f.store, {
            ...f.scope,
            ...q,
            from,
            to,
            limit: 7,
            cursor,
            cursorId,
          });
          paged.push(...next.data);
          if (!next.nextCursor) break;
          const [at, id] = next.nextCursor.split(":");
          cursor = Number(at);
          cursorId = id;
        }
        assert.deepEqual(paged, expected, "paged " + JSON.stringify(q));
        // Examining a few traces a request, pages come short or empty, and
        // following the cursor still finds the same traces (#132).
        for (const examined of [1, 9]) {
          const found: typeof expected = [];
          let at: number | undefined, id: string | undefined;
          for (let requests = 1; ; requests++) {
            assert.ok(requests <= 2 + byTrace.size, "the cursor advances");
            const next = traceList(
              f.store,
              { ...f.scope, ...q, from, to, limit: 7, cursor: at, cursorId: id },
              examined,
            );
            found.push(...next.data);
            if (!next.nextCursor) break;
            const [start, trace] = next.nextCursor.split(":");
            at = Number(start);
            id = trace;
          }
          assert.deepEqual(found, expected, `${examined} ${JSON.stringify(q)}`);
        }
      }
    assert.ok(nonEmpty > 30, `filters selected data (${nonEmpty})`);
    // Failed traces are read from their own index, from the cursor on.
    const plans: string[] = [];
    const readAll = f.store.all.bind(f.store);
    f.store.all = ((sql: string, ...params: never[]) => {
      plans.push(
        readAll<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, ...params)
          .map((row) => row.detail)
          .join("; "),
      );
      return readAll(sql, ...params);
    }) as typeof f.store.all;
    traceList(f.store, { ...f.scope, from: 0, to: now, limit: 5, status: "error", cursor: now - 1000, cursorId: "" });
    f.store.all = readAll;
    assert.match(plans[0], /trace_summaries_failed \(app=\? AND environment=\? AND start>\? AND start<\?\)/);
    assert.doesNotMatch(plans[0], /TEMP B-TREE/);
    // The HTTP route parses the new parameters and returns the same rows.
    for (const q of [
      { status: "error" },
      { rootName: "GET /a", minDurationMs: "300" },
      { spanKind: "producer", instance: "node-1" },
      { route: "/r/3", service: "web" },
    ] as Record<string, string>[]) {
      const response = await monitor.app.inject({
        method: "GET",
        url: `/v1/traces?${new URLSearchParams({ ...f.scope, from: String(now - 3600000), to: String(now + 1), limit: "100", ...q })}`,
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(response.statusCode, 200, response.body);
      const typed = {
        ...q,
        ...("minDurationMs" in q
          ? { minDurationMs: Number(q.minDurationMs) }
          : {}),
      } as Filters;
      assert.deepEqual(
        response.json().data,
        brute(now - 3600000, now + 1, typed).slice(0, 100),
        JSON.stringify(q),
      );
    }
    for (const bad of [
      { minDurationMs: "-1" },
      { spanKind: "database" },
      { status: "broken" },
    ] as Record<string, string>[]) {
      const response = await monitor.app.inject({
        method: "GET",
        url: `/v1/traces?${new URLSearchParams({ ...f.scope, ...bad })}`,
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.ok(
        response.statusCode >= 400 && response.statusCode < 500,
        JSON.stringify(bad),
      );
    }
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("concurrent large v2 packets through the storage runtime commit consistently and replay identically", async () => {
  const f = fixture(env());
  f.store.close();
  const runtime = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
  });
  const now = Date.now(),
    boot = randomUUID();
  // Eight 1000-span packets: 100 traces of 10 spans each, the second half of
  // every packet's traces shared with the next packet (same span ids, so one
  // copy is stored and the other is a conflict), and 5 spans too far ahead.
  const packets = Array.from({ length: 8 }, (_, p) =>
    v2(
      Array.from({ length: 1000 }, (_, i) => {
        const trace = p * 50 + Math.floor(i / 10),
          id = i % 10;
        return v2Span(trace, id, id ? 0 : null, now, {
          ...(i % 200 === 7 ? { start: now + 120000 } : {}),
          attributes: { "app.packet": p, "app.pad": "x".repeat(64) },
        });
      }),
      now,
      p + 1,
      { boot },
    ),
  );
  let stored = 0;
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const post = (body: unknown) =>
      fetch(endpoint + "/v1/ingest/traces", {
        method: "POST",
        headers: {
          authorization: "Bearer " + f.ingest.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }).then(async (response) => ({
        status: response.status,
        body: await response.json(),
      }));
    const results = await Promise.all(packets.map(post));
    for (const result of results)
      assert.equal(result.status, 200, JSON.stringify(result.body));
    const rejected = results.reduce(
      (total, r) => total + r.body.data.rejectedSpans,
      0,
    );
    for (const result of results)
      assert.equal(result.body.data.rejectReasons.clock_skew, 5);
    // Exactly one copy of every shared span, whichever packet committed first.
    const unique = new Set(
      packets.flatMap((packet) =>
        packet.spans
          .filter((s) => s.start < now + 60000)
          .map((s) => s.traceId + s.spanId),
      ),
    ).size;
    stored = unique;
    assert.equal(rejected, 8000 - unique);
    const replays = await Promise.all(packets.map(post));
    replays.forEach((replay, i) => {
      assert.equal(replay.body.data.duplicate, true);
      assert.equal(
        replay.body.data.rejectedSpans,
        results[i].body.data.rejectedSpans,
      );
      assert.deepEqual(
        replay.body.data.rejectReasons,
        results[i].body.data.rejectReasons,
      );
    });
  } finally {
    await runtime.close();
  }
  const store = new Store(f.config);
  try {
    assert.equal(
      store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spans")!.n,
      stored,
    );
    assert.equal(
      store.one<{ n: number }>("SELECT COUNT(*) AS n FROM span_resources")!.n,
      1,
    );
    assertConsistent(store);
  } finally {
    store.close();
    f.destroy();
  }
});

test("the span quota counts v2 spans per app and environment in 10-second windows, refuses new traces whole (200, not 429), and is separate from metric points", async () => {
  const f = fixture(
    env({
      HM_MAX_SPANS_PER_SECOND: "100",
      HM_MAX_APP_POINTS_PER_MINUTE: "500",
    }),
  );
  try {
    const window = Math.floor(Date.now() / 10000) * 10000,
      now = window + 1000,
      boot = randomUUID();
    const many = (trace: number, n: number, at: number) =>
      Array.from({ length: n }, (_, i) => v2Span(trace, i, null, at));
    // 600 v2 spans fit; they cost no metric points (the app has 500).
    assert.equal(
      ingest(f, v2(many(0, 600, now), now, 1, { boot }), now).rejectedSpans,
      0,
    );
    // Trace 1 starts with room in the window, so it is admitted whole: an
    // admitted trace keeps its spans past the window, up to twice it (#181).
    assert.equal(
      ingest(f, v2(many(1, 500, now), now, 2, { boot }), now).rejectedSpans,
      0,
    );
    // The window is full: a new trace is refused whole, answered 200 (a 429
    // would make the SDK replay it, #181), and an identical replay returns
    // the same answer.
    const second = v2(many(50, 50, now), now, 3, { boot });
    assert.deepEqual(ingest(f, second, now).rejectReasons, { span_quota: 50 });
    assert.deepEqual(ingest(f, second, now + 1).rejectReasons, {
      span_quota: 50,
    });
    assert.equal(
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM spans WHERE trace=?",
        tid(50),
      )!.n,
      0,
    );
    // v1 packets are not counted and never refused for it: with the window
    // over its limit, five more 100-span v1 packets are stored, and the
    // window's count is unchanged.
    const v1Packet = (n: number) =>
      v1(
        Array.from({ length: 100 }, (_, i) => v1Span(2 + n, i, null, now)),
        now,
        4 + n,
        { boot },
      );
    for (let n = 0; n < 5; n++)
      assert.equal(
        code(() => ingest(f, v1Packet(n), now + 1000 * n)),
        "ok",
      );
    assert.deepEqual(f.store.all("SELECT environment,spans FROM span_quota"), [
      { environment: "test", spans: 1100 },
    ]);
    // In the next window a new trace fits again; the refused trace stays
    // refused, so it is never stored as a fragment.
    const later = window + 10000;
    assert.deepEqual(
      ingest(f, v2([...many(50, 1, later), ...many(60, 3, later)], later, 9, { boot }), later)
        .rejectReasons,
      { span_quota: 1 },
    );
    // Over HTTP a full window answers 200 with the refused spans, no 429.
    const monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
    try {
      const at = Date.now();
      const headers = { authorization: "Bearer " + f.ingest.token };
      let refused;
      for (let sequence = 10; sequence < 14 && !refused; sequence++) {
        const response = await monitor.app.inject({
          method: "POST",
          url: "/v1/ingest/traces",
          headers,
          payload: v2(many(10 + sequence, 900, at), at, sequence, { boot }),
        });
        assert.equal(response.statusCode, 200, response.body);
        if (response.json().data.rejectedSpans) refused = response;
      }
      assert.ok(refused, "a 900-span trace is refused within two windows");
      assert.deepEqual(refused.json().data.rejectReasons, { span_quota: 900 });
      assert.equal(refused.headers["retry-after"], undefined);
    } finally {
      await monitor.close();
    }
  } finally {
    f.destroy();
  }
});

test("span and trace quotas are charged only for the spans and traces a packet stores (#131)", () => {
  const f = fixture(
    env({ HM_MAX_SPANS_PER_SECOND: "100", HM_MAX_TRACES_PER_MINUTE: "3" }),
  );
  try {
    // A 10-second window that is not the last of its minute, so the next
    // window (used at the end) shares the per-minute trace quota.
    const minute = Math.floor(Date.now() / 60000) * 60000,
      window =
        minute + 10000 * Math.min(4, Math.floor((Date.now() - minute) / 10000)),
      now = window + 1000,
      boot = randomUUID();
    let sequence = 0;
    // The reasons the packet's spans were dropped for, or the refusal.
    const send = (spans: SpanV2[], at = now) => {
      let reasons: Record<string, number> = {};
      const refusal = code(() => {
        reasons = ingest(f, v2(spans, at, ++sequence, { boot }), at)
          .rejectReasons;
      });
      return refusal === "ok" ? reasons : refusal;
    };
    const windowSpans = () =>
      f.store.one<{ spans: number }>(
        "SELECT spans FROM span_quota WHERE bucket=?",
        window,
      )?.spans ?? 0;
    const traces = () =>
      f.store
        .all<{ trace: string }>("SELECT trace FROM trace_quota ORDER BY trace")
        .map((row) => row.trace);
    // The issue's repro: 600 spans that are all too old cost nothing, so 500
    // valid spans of one trace are then stored.
    assert.deepEqual(
      send(Array.from({ length: 600 }, (_, i) => v2Span(0, i, null, now - 600000))),
      { too_old: 600 },
    );
    assert.equal(windowSpans(), 0);
    assert.deepEqual(traces(), []);
    const valid = Array.from({ length: 500 }, (_, i) =>
      v2Span(1, i, i ? 0 : null, now),
    );
    assert.deepEqual(send(valid), {});
    assert.equal(windowSpans(), 500);
    // A retry of the same spans in a new packet is refused span by span and
    // costs nothing either.
    assert.deepEqual(send(valid), { span_conflict: 500 });
    assert.equal(windowSpans(), 500);
    // Spans dropped after their trace was read charge neither quota: a
    // two-span cycle (the span checked first is stored, then cut with the
    // span that closes the cycle, so the ack counts one) and a self-parent.
    assert.deepEqual(
      send([v2Span(2, 0, 1, now), v2Span(2, 1, 0, now), v2Span(3, 0, 0, now)]),
      { trace_cycle_or_depth: 2 },
    );
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spans WHERE trace=?", tid(2))!.n,
      0,
    );
    assert.equal(windowSpans(), 500);
    assert.deepEqual(traces(), [tid(1)]);
    // So two more traces still fit in the minute, and the window takes
    // exactly 500 more spans.
    assert.deepEqual(
      send([
        ...Array.from({ length: 499 }, (_, i) => v2Span(4, i, i ? 0 : null, now)),
        v2Span(5, 0, null, now),
      ]),
      {},
    );
    assert.equal(windowSpans(), 1000);
    assert.deepEqual(traces(), [tid(1), tid(4), tid(5)]);
    // Full: an admitted trace keeps its later spans (charged as spans, not
    // again as a trace), a new trace is refused whole, and in the next
    // window of the minute a new trace meets the full minute (#181).
    assert.deepEqual(send([v2Span(1, 900, 0, now)]), {});
    assert.equal(windowSpans(), 1001);
    assert.deepEqual(send([v2Span(1, 0, null, now)]), { span_conflict: 1 });
    assert.deepEqual(send([v2Span(6, 0, null, now)]), { span_quota: 1 });
    assert.deepEqual(
      send([v2Span(7, 0, null, window + 10000)], window + 10000),
      { trace_quota: 1 },
    );
    assert.deepEqual(traces(), [tid(1), tid(4), tid(5)]);
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("a full span quota window in one environment refuses neither v1 packets nor another environment", () => {
  // The reviewed repro: HM_MAX_SPANS_PER_SECOND=100, a staging v2 packet of
  // 1000 spans fills the window; a prod v1 packet of one span must still be
  // stored (the shipped SDK backs off everything on any 429 but trace_quota).
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100" }));
  try {
    const window = Math.floor(Date.now() / 10000) * 10000,
      now = window + 1000;
    const credentials = new Map<string, ReturnType<Store["authenticate"]>>();
    for (const environment of ["staging", "prod"]) {
      f.store.register({
        app: f.scope.app,
        environment,
        service: "api",
        type: "api",
        displayName: "Orders",
        metricNames: [],
        labels: {},
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
      const issued = f.store.issue({
        role: "ingest",
        owner: "tests",
        scopes: [{ app: f.scope.app, environment }],
        service: "api",
      });
      credentials.set(
        environment,
        f.store.authenticate("Bearer " + issued.token),
      );
    }
    const at = <T extends object>(environment: string, packet: T) => ({
      ...packet,
      environment,
    });
    const full = at(
      "staging",
      v2(
        Array.from({ length: 1000 }, (_, i) => v2Span(0, i, null, now)),
        now,
        1,
      ),
    );
    assert.equal(
      ingest(f, full, now, credentials.get("staging")).rejectedSpans,
      0,
    );
    const more = at("staging", v2([v2Span(1, 0, null, now)], now, 2, full));
    assert.deepEqual(
      ingest(f, more, now, credentials.get("staging")).rejectReasons,
      { span_quota: 1 },
    );
    // A v1 packet in the other environment, and in the full one.
    assert.equal(
      code(() =>
        ingest(
          f,
          at("prod", v1([v1Span(2, 0, null, now)], now, 1)),
          now,
          credentials.get("prod"),
        ),
      ),
      "ok",
    );
    assert.equal(
      code(() =>
        ingest(
          f,
          at("staging", v1([v1Span(3, 0, null, now)], now, 3, full)),
          now,
          credentials.get("staging"),
        ),
      ),
      "ok",
    );
    // A v2 packet in the other environment has its own window.
    assert.equal(
      ingest(
        f,
        at(
          "prod",
          v2(
            Array.from({ length: 1000 }, (_, i) => v2Span(4, i, null, now)),
            now,
            2,
          ),
        ),
        now,
        credentials.get("prod"),
      ).rejectedSpans,
      0,
    );
    assert.deepEqual(
      f.store.all(
        "SELECT environment,spans FROM span_quota ORDER BY environment",
      ),
      [
        { environment: "prod", spans: 1000 },
        { environment: "staging", spans: 1000 },
      ],
    );
  } finally {
    f.destroy();
  }
});

test("diagnostics bound the trace payload estimate by the request budget and storage headroom", () => {
  // Storage headroom larger than a minute of packets, so the request budget
  // is the binding term. Diagnostics raise sampling above the ordinary rate,
  // so ordinary sampling is low here (the collector default is 100%).
  const f = fixture(
    env({
      HM_STORAGE_SOFT_MB: "8192",
      HM_STORAGE_HARD_MB: "16384",
      HM_MAX_SAMPLE_RATE: "0.01",
      HM_MAX_DIAGNOSTIC_SAMPLE_RATE: "0.05",
    }),
  );
  try {
    const now = Date.now(),
      source = { ...f.scope, service: "api" };
    assert.equal(
      diagnosticView(f.store, source, now).budget.payloadBytesUpperEstimate,
      0,
    );
    changeDiagnostics(
      f.store,
      {
        ...f.scope,
        service: "api",
        action: "start",
        revision: 0,
        reason: "Investigate span estimate bound",
        rate: 0.05,
        durationSeconds: 600,
      },
      { actor: "operator", nonce: randomBytes(16).toString("hex") },
      now,
    );
    const view = diagnosticView(f.store, source, now);
    const storage = f.store.storage();
    const estimate = view.budget.payloadBytesUpperEstimate;
    assert.ok(estimate > 0);
    // Never more than the storage headroom plus one admitted packet...
    assert.ok(
      estimate <=
        Math.max(0, f.config.softBytes - storage.bytes) +
          f.config.traceBodyBytes,
    );
    // ...nor more than the packets the request budget admits.
    assert.ok(
      estimate <=
        10 *
          f.store.ingestionBudget().appBatchesPerMinute *
          f.config.traceBodyBytes,
    );
    // The previous formula, for scale: traces per minute x spans x 2 KiB.
    assert.ok(
      estimate < 10 * f.config.maxTracesPerMinute * f.config.maxSpans * 2048,
    );
    assert.equal(view.bounds.maxSpansPerSecond, f.config.maxSpansPerSecond);
    // The span quota counts v2 spans only (v1 packets are not counted), so it
    // bounds nothing: one second before expiry the estimate is still a whole
    // minute of the request budget (v1 packets may use all of it).
    assert.equal(
      diagnosticView(
        f.store,
        source,
        view.desired.effectiveExpiresAt! - 1000,
      ).budget.payloadBytesUpperEstimate,
      Math.min(
        f.store.ingestionBudget().appBatchesPerMinute * f.config.traceBodyBytes,
        Math.max(0, f.config.softBytes - storage.bytes) +
          f.config.traceBodyBytes,
      ),
    );
    assert.deepEqual(view.spanRejects, {
      windowHours: 24,
      total: 0,
      reasons: {},
    });
  } finally {
    f.destroy();
  }
});

test("the trace detail gives every span an OpenTelemetry view and stores each resource once", () => {
  const f = fixture(env());
  try {
    const now = Date.now(),
      boot = randomUUID();
    const full: SpanV2 = v2Span(0, 1, 0, now, {
      kind: "producer",
      traceState: "vendor=1",
      status: { code: "error", message: "broker down" },
      attributes: {
        "messaging.system": "rabbitmq",
        retries: 2,
        flags: [true, false],
      },
      events: [
        {
          name: "exception",
          time: now - 999,
          attributes: { "exception.type": "Error" },
        },
      ],
      links: [
        {
          traceId: tid(7),
          spanId: sid(7),
          traceState: "a=b",
          attributes: { why: "batch" },
        },
      ],
    });
    ingest(
      f,
      v2(
        [v2Span(0, 0, null, now, { kind: "server" })],
        now,
        1,
        { boot },
        { "service.version": "1" },
      ),
      now,
    );
    ingest(f, v2([full], now, 2, { boot }, { "service.version": "1" }), now);
    ingest(
      f,
      v2([v2Span(0, 2, 0, now)], now, 3, { boot }, { "service.version": "2" }),
      now,
    );
    ingest(
      f,
      v1(
        [
          v1Span(0, 3, 0, now, {
            name: "db.query",
            kind: "database",
            error: "timeout",
            attributes: { route: "/health" },
          }),
        ],
        now,
        4,
        { boot },
      ),
      now,
    );
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM span_resources")!.n,
      2,
    );
    const detail = f.store.traces(f.scope, tid(0));
    assert.deepEqual(
      detail.resources.map((r) => r.attributes),
      [
        { "service.name": "api", "service.version": "1" },
        { "service.name": "api", "service.version": "2" },
      ],
    );
    const [root, producer, other, database] = detail.spans.sort((a, b) =>
      a.id < b.id ? -1 : 1,
    );
    assert.equal(root.otel.resource, producer.otel.resource);
    assert.notEqual(other.otel.resource, root.otel.resource);
    assert.equal(database.otel.resource, null);
    assert.deepEqual(producer.otel, {
      kind: "producer",
      status: { code: "error", message: "broker down" },
      traceState: "vendor=1",
      attributes: {
        "messaging.system": "rabbitmq",
        retries: 2,
        flags: [true, false],
      },
      events: [
        {
          name: "exception",
          time: now - 999,
          attributes: { "exception.type": "Error" },
          droppedAttributesCount: 0,
        },
      ],
      links: [
        {
          traceId: tid(7),
          spanId: sid(7),
          traceState: "a=b",
          attributes: { why: "batch" },
          droppedAttributesCount: 0,
        },
      ],
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
      resource: root.otel.resource,
    });
    // v1 columns of a v2 span keep the v1 vocabulary; the label column holds
    // only the labels the attributes give (messaging.system is the engine),
    // other free-form attributes stay out of it.
    assert.deepEqual(
      [producer.kind, producer.error, producer.attributes],
      ["client", "failed", { engine: "rabbitmq" }],
    );
    // A v1 span's view is derived with the v1 to v2 rules.
    assert.deepEqual(
      [database.otel.kind, database.otel.status, database.otel.attributes],
      ["client", { code: "error", message: "timeout" }, { route: "/health" }],
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

/**
 * One bad trace in a v2 packet must not drop the unrelated traces packed with
 * it: the old collector rejected the whole packet (413 trace_span_limit, 422
 * trace_cycle_or_depth, 409 span_conflict). Over HTTP, with default limits.
 */
async function isolationMonitor(extra: Record<string, string> = {}) {
  const f = fixture(env(extra));
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const boot = randomUUID();
  let sequence = 0;
  const send = async (spans: SpanV2[], now: number) => {
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: v2(spans, now, ++sequence, { boot }),
    });
    assert.equal(response.statusCode, 200, response.body);
    const data = response.json().data;
    return {
      rejectedSpans: data.rejectedSpans as number,
      rejectReasons: data.rejectReasons as Record<string, number>,
    };
  };
  const trace = async (trace: number) => {
    const response = await monitor.app.inject({
      method: "GET",
      url: `/v1/traces/${tid(trace)}?${new URLSearchParams(f.scope)}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, 200, `trace ${trace}: ${response.body}`);
    return response.json().data as {
      partial: boolean;
      spans: { id: string; parent: string | null; missingParent: boolean }[];
    };
  };
  const detail = async (id: number) => (await trace(id)).spans;
  const count = (trace: number) =>
    f.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM spans WHERE trace=?",
      tid(trace),
    )!.n;
  return {
    f,
    monitor,
    send,
    trace,
    detail,
    count,
    close: async () => {
      await monitor.close();
      f.destroy();
    },
  };
}

test("v2: a chain deeper than HM_MAX_TRACE_DEPTH drops only its spans past the limit, not 30 unrelated traces in the packet", async () => {
  const t = await isolationMonitor();
  try {
    const depth = t.f.config.maxTraceDepth;
    assert.equal(depth, 128); // the default
    const hops = depth + 4;
    const now = Date.now();
    // Trace 0: a legitimate chain, each span the child of the previous one.
    const chain = Array.from({ length: hops }, (_, i) =>
      v2Span(0, i, i ? i - 1 : null, now),
    );
    // Traces 1..30: one root span each.
    const unrelated = Array.from({ length: 30 }, (_, i) =>
      v2Span(i + 1, 0, null, now, { kind: "server", name: `GET /u${i}` }),
    );
    const ack = await t.send([...chain, ...unrelated], now);
    assert.deepEqual(ack, {
      rejectedSpans: hops - depth,
      rejectReasons: { trace_cycle_or_depth: hops - depth },
    });
    // The chain keeps exactly its first HM_MAX_TRACE_DEPTH spans.
    assert.deepEqual(
      t.f.store
        .all<{ id: string }>(
          "SELECT id FROM spans WHERE trace=? ORDER BY id",
          tid(0),
        )
        .map((row) => row.id),
      Array.from({ length: depth }, (_, i) => sid(i)),
    );
    for (let i = 1; i <= 30; i++) {
      assert.equal(t.count(i), 1);
      assert.equal((await t.detail(i)).length, 1);
    }
    assert.equal((await t.detail(0)).length, depth);
    // Stored plus rejected is the packet.
    assert.equal(
      t.f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spans")!.n +
        ack.rejectedSpans,
      hops + 30,
    );
    assertConsistent(t.f.store);
  } finally {
    await t.close();
  }
});

test("v2: a 20-hop W3C chain exported child first across packets is whole at the default depth and cut cleanly at a low one (#124)", async () => {
  // Hop i is one SDK process: its server span 2i continues client span
  // 2i-1 of hop i-1, and its client span 2i+1 calls hop i+1; the last hop
  // has no client span: 39 spans, 39 deep. Each process exports its spans
  // when they end, so the packets come leaf first: [hop 19], [client 18,
  // server 18], ..., [client 0, server 0]. 30 independent roots ride along.
  const hops = 20;
  for (const limit of [undefined, 8]) {
    const t = await isolationMonitor(
      limit ? { HM_MAX_TRACE_DEPTH: String(limit) } : {},
    );
    try {
      const depth = t.f.config.maxTraceDepth;
      assert.equal(depth, limit ?? 128);
      const now = Date.now();
      const server = (i: number) =>
        v2Span(0, 2 * i, i ? 2 * i - 1 : null, now, {
          kind: "server",
          name: `GET /hop${i}`,
        });
      const client = (i: number) =>
        v2Span(0, 2 * i + 1, 2 * i, now, { kind: "client", name: "GET" });
      const packets = [[server(hops - 1)]];
      for (let i = hops - 2; i >= 0; i--) packets.push([client(i), server(i)]);
      for (let i = 0; i < 30; i++)
        packets[i % 3].push(
          v2Span(i + 1, 0, null, now, { kind: "server", name: `GET /u${i}` }),
        );
      for (const packet of packets)
        assert.deepEqual(await t.send(packet, now), {
          rejectedSpans: 0,
          rejectReasons: {},
        });
      const spans = 2 * hops - 1;
      const kept = Math.min(spans, depth);
      const stored = await t.trace(0);
      // The first `kept` levels from the root, and nothing below them; a
      // cut trace is partial.
      assert.equal(stored.partial, kept < spans);
      assert.deepEqual(
        stored.spans.map((s) => s.id).sort(),
        Array.from({ length: kept }, (_, i) => sid(i)),
      );
      assert.ok(stored.spans.every((s) => !s.missingParent));
      for (let i = 1; i <= 30; i++) assert.equal((await t.detail(i)).length, 1);
      // The spans cut after they were stored are counted in diagnostics.
      const rejects = () =>
        t.f.store.one<{ spans: number | null }>(
          "SELECT SUM(spans) AS spans FROM span_rejects WHERE reason='trace_cycle_or_depth'",
        )!.spans ?? 0;
      assert.equal(rejects(), spans - kept);
      if (limit) {
        // Later packets stay cut: a child of a cut span, a cut span sent
        // again, and a child of the deepest kept span are dropped; a span
        // within the limit is stored.
        assert.deepEqual(
          await t.send(
            [
              v2Span(0, 100, 20, now),
              server(hops - 1),
              v2Span(0, 101, depth - 1, now),
              v2Span(0, 102, depth - 2, now),
            ],
            now,
          ),
          { rejectedSpans: 3, rejectReasons: { trace_cycle_or_depth: 3 } },
        );
        const after = await t.trace(0);
        assert.equal(after.partial, true);
        assert.equal(after.spans.length, kept + 1);
        assert.equal(rejects(), spans - kept + 3);
      }
      assertConsistent(t.f.store);
    } finally {
      await t.close();
    }
  }
});

test("v2: cutting spans walks only the spans below the cut and recomputes the summary once per packet (#184)", () => {
  // The #184 repro: 2000 stored spans each wait on a distinct missing
  // parent; one packet of 1000 spans has spanId = parentId = those parents,
  // so each cuts its id and the stored span below it.
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "1000" }));
  try {
    const now = Date.now(),
      boot = randomUUID();
    let sequence = 0;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now);
    for (const start of [0, 1000])
      assert.equal(
        send(
          Array.from({ length: 1000 }, (_, i) =>
            v2Span(0, 10000 + start + i, start + i, now),
          ),
        ).rejectedSpans,
        0,
      );
    // Count the reads of a whole trace (every span row of it).
    const all = f.store.all.bind(f.store);
    let wholeTraceReads = 0;
    f.store.all = ((sql, ...params) => {
      if (/FROM spans WHERE app=\? AND environment=\? AND trace=\?$/.test(sql))
        wholeTraceReads++;
      return all(sql, ...params);
    }) as typeof f.store.all;
    const started = performance.now();
    const result = send(
      Array.from({ length: 1000 }, (_, i) => v2Span(0, i, i, now)),
    );
    const elapsed = performance.now() - started;
    f.store.all = all;
    assert.deepEqual(result, {
      duplicate: false,
      sequence: result.sequence,
      rejectedSpans: 1000,
      rejectReasons: { trace_cycle_or_depth: 1000 },
    });
    assert.equal(wholeTraceReads, 1, "one summary recompute for the trace");
    // Before the fix this packet took about 3 s here (22 s at
    // HM_MAX_SPANS=10000); now about 25 ms.
    assert.ok(elapsed < 500, `${elapsed.toFixed(0)} ms`);
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spans")!.n,
      1000,
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("v2: a trace keeps at most HM_MAX_SPANS cut marks and then takes no further span (#184)", () => {
  const f = fixture(env({ HM_MAX_SPANS: "3" }));
  try {
    const now = Date.now(),
      boot = randomUUID();
    let sequence = 0;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now).rejectReasons;
    assert.deepEqual(send([v2Span(0, 0, null, now)]), {});
    // 3000 self-parent spans: each is cut, but only three marks are kept
    // (before the fix: 3000 rows until the trace expired).
    for (let p = 0; p < 3; p++)
      assert.deepEqual(
        send(
          Array.from({ length: 1000 }, (_, i) =>
            v2Span(0, 1 + p * 1000 + i, 1 + p * 1000 + i, now),
          ),
        ),
        { trace_cycle_or_depth: 1000 },
      );
    assert.deepEqual(
      f.store.all("SELECT parent,height FROM trace_gaps ORDER BY parent"),
      [1, 2, 3].map((id) => ({ parent: sid(id), height: 0 })),
    );
    // The trace now refuses every new span, so no span is stored below a
    // cut id it did not record; another trace is unaffected.
    assert.deepEqual(send([v2Span(0, 5000, 0, now), v2Span(1, 0, null, now)]), {
      trace_span_limit: 1,
    });
    assert.deepEqual(send([v2Span(0, 3000, null, now)]), {
      trace_span_limit: 1,
    });
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("a trace cut for depth or a cycle is partial in the list and the detail; a complete trace is not", async () => {
  const t = await isolationMonitor({ HM_MAX_TRACE_DEPTH: "3" });
  try {
    const now = Date.now();
    // Trace 0: a 5-deep chain, cut at 3. Trace 1: complete. Trace 2: a
    // child whose parent never arrives. Trace 3: a root and a self-parent
    // span (a cycle) with nothing below it.
    assert.deepEqual(
      await t.send(
        [
          ...[0, 1, 2, 3, 4].map((i) => v2Span(0, i, i ? i - 1 : null, now)),
          v2Span(1, 0, null, now),
          v2Span(1, 1, 0, now),
          v2Span(2, 1, 0, now),
          v2Span(3, 0, null, now),
          v2Span(3, 1, 1, now),
        ],
        now,
      ),
      { rejectedSpans: 3, rejectReasons: { trace_cycle_or_depth: 3 } },
    );
    const expected = [true, false, true, true];
    for (const [trace, partial] of expected.entries())
      assert.equal((await t.trace(trace)).partial, partial, `trace ${trace}`);
    const response = await t.monitor.app.inject({
      method: "GET",
      url: `/v1/traces?${new URLSearchParams({ ...t.f.scope, from: String(now - 60000), to: String(now) })}`,
      headers: { authorization: "Bearer " + t.f.read.token },
    });
    assert.equal(response.statusCode, 200, response.body);
    const rows = response.json().data as { id: string; partial: boolean }[];
    assert.deepEqual(
      Object.fromEntries(rows.map((row) => [row.id, row.partial])),
      Object.fromEntries(expected.map((partial, trace) => [tid(trace), partial])),
    );
    assertConsistent(t.f.store);
  } finally {
    await t.close();
  }
});

test("v2: a shared trace at HM_MAX_SPANS drops only its over-cap spans, not 300 unrelated traces in the packet", async () => {
  const t = await isolationMonitor();
  try {
    const cap = t.f.config.maxSpans;
    assert.equal(cap, 2000); // the default
    const now = Date.now();
    // Trace 0 (one traceparent shared by many services) fills to the cap.
    for (let start = 0; start < cap; start += 1000)
      assert.deepEqual(
        await t.send(
          Array.from({ length: Math.min(1000, cap - start) }, (_, i) =>
            v2Span(0, start + i, start + i ? 0 : null, now),
          ),
          now,
        ),
        { rejectedSpans: 0, rejectReasons: {} },
      );
    assert.equal(t.count(0), cap);
    const over = 25;
    const ack = await t.send(
      [
        ...Array.from({ length: over }, (_, i) => v2Span(0, cap + i, 0, now)),
        ...Array.from({ length: 300 }, (_, i) =>
          v2Span(i + 1, 0, null, now, { kind: "server" }),
        ),
      ],
      now,
    );
    assert.deepEqual(ack, {
      rejectedSpans: over,
      rejectReasons: { trace_span_limit: over },
    });
    assert.equal(t.count(0), cap);
    for (let i = 1; i <= 300; i++) {
      assert.equal(t.count(i), 1);
      assert.equal((await t.detail(i)).length, 1);
    }
    assert.equal(
      t.f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spans")!.n,
      cap + 300,
    );
    assertConsistent(t.f.store);
  } finally {
    await t.close();
  }
});

test("v2: a span_conflict drops only the conflicting span, not unrelated traces in the packet", async () => {
  const t = await isolationMonitor();
  try {
    const now = Date.now();
    assert.deepEqual(await t.send([v2Span(0, 0, null, now)], now), {
      rejectedSpans: 0,
      rejectReasons: {},
    });
    const ack = await t.send(
      [
        // Same span id as the stored span, different content.
        v2Span(0, 0, null, now, { name: "something else", durationMs: 7 }),
        v2Span(0, 1, 0, now),
        ...Array.from({ length: 20 }, (_, i) => v2Span(i + 1, 0, null, now)),
      ],
      now,
    );
    assert.deepEqual(ack, {
      rejectedSpans: 1,
      rejectReasons: { span_conflict: 1 },
    });
    assert.deepEqual(
      t.f.store.all(
        "SELECT id,name FROM spans WHERE trace=? ORDER BY id",
        tid(0),
      ),
      [
        { id: sid(0), name: "op 0" },
        { id: sid(1), name: "op 1" },
      ],
    );
    for (let i = 1; i <= 20; i++) {
      assert.equal(t.count(i), 1);
      assert.equal((await t.detail(i)).length, 1);
    }
    assertConsistent(t.f.store);
  } finally {
    await t.close();
  }
});

test("v1 label filters match v2 spans through the semantic-convention aliases", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const now = Date.now(),
      route = "/orders/:id";
    const at = (n: number) => ({ start: now - 1000 + n });
    // The same route from OpenTelemetry semantic conventions (what the SDK
    // sends), from the older keys plain OpenTelemetry and Next.js emit, and
    // from a v1 span; and another route.
    const semconv = {
      "http.route": route,
      "http.request.method": "GET",
      "url.path": "/orders/7",
      "url.scheme": "https",
      "http.response.status_code": 200,
    };
    const nextjs = {
      "next.route": route,
      "http.method": "GET",
      "http.target": "/orders/7?expand=1",
      "http.url": "https://shop.example/orders/7?expand=1",
      "http.status_code": 200,
    };
    ingest(
      f,
      v2(
        [
          v2Span(0, 0, null, now, {
            name: "GET " + route,
            kind: "server",
            attributes: semconv,
            ...at(0),
          }),
          v2Span(1, 0, null, now, {
            name: "GET " + route,
            kind: "server",
            attributes: nextjs,
            ...at(1),
          }),
          v2Span(3, 0, null, now, {
            name: "GET /health",
            kind: "server",
            attributes: { "http.route": "/health", "http.method": "GET" },
            ...at(3),
          }),
          // A concrete path is not a route.
          v2Span(4, 0, null, now, {
            name: "GET",
            kind: "server",
            attributes: { "http.target": route, "url.path": route },
            ...at(4),
          }),
        ],
        now,
      ),
      now,
    );
    ingest(
      f,
      v1(
        [
          v1Span(2, 0, null, now, {
            name: "http.request",
            kind: "server",
            attributes: { route },
            ...at(2),
          }),
        ],
        now,
      ),
      now,
    );
    // The same keys over OTLP, and database engines under their synonyms.
    const otlp = (n: number, kind: number, attributes: Record<string, unknown>) =>
      otlpSpan(now, {
        traceId: tid(n),
        spanId: (n + 1).toString(16).padStart(16, "0"),
        kind,
        startTimeUnixNano: nanos(at(n).start),
        endTimeUnixNano: nanos(at(n).start + 5),
        attributes: attrs(attributes),
      });
    const exported = await monitor.app.inject({
      method: "POST",
      url: "/v1/traces",
      headers: {
        authorization: "Bearer " + f.ingest.token,
        "content-type": "application/x-protobuf",
      },
      payload: encode(
        otlpRequest([
          {
            resource: { "service.name": "api" },
            spans: [
              otlp(5, 2, semconv),
              otlp(6, 2, nextjs),
              otlp(7, 3, { "db.system.name": "postgres", "db.operation.name": "SELECT" }),
            ],
          },
        ]),
        "protobuf",
      ),
    });
    assert.equal(exported.statusCode, 200);
    assert.equal(exported.rawPayload.length, 0, "no partial success");
    ingest(
      f,
      v2(
        [
          v2Span(8, 0, null, now, {
            name: "SELECT",
            kind: "client",
            attributes: { "db.system": "microsoft.sql_server" },
            ...at(8),
          }),
        ],
        now,
        2,
      ),
      now,
    );
    const list = async (filters: Record<string, string>) => {
      const response = await monitor.app.inject({
        url: `/v1/traces?${new URLSearchParams({ ...f.scope, ...filters })}`,
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(response.statusCode, 200, response.body);
      return (response.json().data as { id: string }[]).map((t) => t.id);
    };
    assert.deepEqual(await list({ route }), [tid(6), tid(5), tid(2), tid(1), tid(0)]);
    // Two filters check the spans themselves, not only the summary facets.
    assert.deepEqual(await list({ route, method: "GET" }), [tid(6), tid(5), tid(1), tid(0)]);
    assert.deepEqual(await list({ route, kind: "server" }), [
      tid(6),
      tid(5),
      tid(2),
      tid(1),
      tid(0),
    ]);
    assert.deepEqual(await list({ engine: "postgresql" }), [tid(7)]);
    assert.deepEqual(await list({ engine: "mssql", kind: "database" }), [tid(8)]);
    // A filter matches the engine under any synonym (#102).
    assert.deepEqual(await list({ engine: "postgres" }), [tid(7)]);
    assert.deepEqual(await list({ engine: "pg", kind: "database" }), [tid(7)]);
    assert.deepEqual(await list({ engine: "sqlserver" }), [tid(8)]);
    const database = f.store.traces(f.scope, tid(7)).spans[0];
    assert.deepEqual(database.attributes, { engine: "postgresql", operation: "SELECT" });
    assert.equal(database.otel.attributes["db.system.name"], "postgres", "attribute unchanged");
    assert.deepEqual(await list({ route: "/health" }), [tid(3)]);
    const detail = f.store.traces(f.scope, tid(0)).spans[0];
    assert.deepEqual(detail.attributes, { method: "GET", route });
    assert.deepEqual(detail.otel.attributes, semconv, "attributes unchanged");
    for (const n of [1, 5, 6])
      assert.deepEqual(f.store.traces(f.scope, tid(n)).spans[0].attributes, {
        method: "GET",
        route,
      });
    // Older keys are stored under the current conventions.
    for (const n of [1, 6])
      assert.deepEqual(f.store.traces(f.scope, tid(n)).spans[0].otel.attributes, {
        "next.route": route,
        "http.request.method": "GET",
        "url.path": "/orders/7",
        "url.query": "expand=1",
        "url.full": "https://shop.example/orders/7?expand=1",
        "http.response.status_code": 200,
        "http.route": route,
        ...(n === 6
          ? { "otel.scope.name": "tests", "otel.scope.version": "1.0.0" }
          : {}),
      });
    assert.deepEqual(f.store.traces(f.scope, tid(4)).spans[0].attributes, {});
    assertConsistent(f.store);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("labelsFromAttributes prefers the convention, then the old key, then pulserill.*, and skips values a label refuses", () => {
  assert.deepEqual(
    labelsFromAttributes({
      "http.route": "/a",
      "next.route": "/b",
      "http.request.method": "_OTHER",
      "http.method": "POST",
      "db.system.name": "postgresql",
      "db.operation.name": "SELECT",
      "pulserill.operation": "ignored",
      "pulserill.stage": "charge",
      "pulserill.dependency": "payments",
      "pulserill.outcome": "failed",
      "pulserill.vhost": "has space",
      "error.type": "TimeoutError",
    }),
    {
      route: "/a",
      method: "POST",
      engine: "postgresql",
      operation: "SELECT",
      stage: "charge",
      dependency: "payments",
      outcome: "failed",
    },
  );
  // The current key (messaging.system.name) wins over the deprecated one.
  assert.deepEqual(
    labelsFromAttributes({
      "messaging.system.name": "rabbitmq",
      "messaging.system": "bullmq",
      "messaging.destination.name": "orders",
    }),
    { engine: "rabbitmq", queue: "orders" },
  );
  // Old messaging keys; an error status alone sets no outcome (as in v1).
  assert.deepEqual(
    labelsFromAttributes({
      "messaging.system": "bullmq",
      "messaging.destination": "emails",
      "db.operation": 7,
    }),
    { engine: "bullmq", queue: "emails" },
  );
  assert.deepEqual(labelsFromAttributes({ "pulserill.route": "/c" }), {
    route: "/c",
  });
});

test("v2 consumer spans give the job, producer link and queue filters v1 worker spans give", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const now = Date.now(),
      boot = randomUUID();
    const producerTrace = tid(10),
      producerSpan = sid(10);
    // The shapes the SDK sends for a RabbitMQ publish
    // and the verified consumer in a new trace.
    const producer = v2Span(10, 10, null, now, {
      name: "publish orders",
      kind: "producer",
      attributes: {
        "messaging.system.name": "rabbitmq",
        "messaging.operation.type": "send",
        "messaging.operation.name": "publish",
        "messaging.destination.name": "orders",
        "pulserill.vhost": "main",
        "pulserill.boundary": "local",
      },
    });
    const consumer = v2Span(11, 0, null, now, {
      name: "process orders",
      kind: "consumer",
      attributes: {
        "messaging.system.name": "rabbitmq",
        "messaging.operation.type": "process",
        "messaging.operation.name": "process",
        "messaging.destination.name": "orders",
        "pulserill.vhost": "main",
        "pulserill.boundary": "internal",
        "pulserill.capture_reason": "sampled",
        "pulserill.job.attempt": 2,
        "pulserill.job.retry_delay_ms": 40,
        "pulserill.job.queue_wait_ms": 30,
      },
      links: [
        {
          traceId: producerTrace,
          spanId: producerSpan,
          attributes: { "service.name": "api" },
        },
      ],
    });
    ingest(f, v2([consumer], now, 1, { boot }), now);
    const span = () => f.store.traces(f.scope, tid(11)).spans[0];
    let detail = span();
    assert.equal(detail.kind, "worker");
    assert.deepEqual(detail.attributes, {
      engine: "rabbitmq",
      queue: "orders",
      vhost: "main",
    });
    assert.deepEqual(detail.job, {
      attempt: 2,
      queueWaitMs: 30,
      retryDelayMs: 40,
    });
    assert.equal(detail.link, producerTrace);
    assert.equal(detail.linkState, "source_reported");
    assert.deepEqual(detail.producerLink, {
      traceId: producerTrace,
      spanId: producerSpan,
      service: "api",
      evidence: "source_reported",
      retained: false,
    });
    assert.deepEqual(detail.otel.links, [
      {
        traceId: producerTrace,
        spanId: producerSpan,
        attributes: { "service.name": "api" },
        droppedAttributesCount: 0,
      },
    ]);
    // The producer span arrives: the link resolves, as for v1.
    ingest(f, v2([producer], now, 2, { boot }), now);
    detail = span();
    assert.equal(detail.producerLink?.retained, true);
    const producerDetail = f.store.traces(f.scope, producerTrace).spans[0];
    assert.equal(producerDetail.kind, "client");
    assert.equal(producerDetail.producerLink, null);
    assert.equal(producerDetail.job, null);
    assert.equal(producerDetail.linkState, "none");
    // The documented example finds the v2 consumer and not the producer.
    const list = async (filters: Record<string, string>) => {
      const response = await monitor.app.inject({
        url: `/v1/traces?${new URLSearchParams({ ...f.scope, ...filters })}`,
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(response.statusCode, 200, response.body);
      return (response.json().data as { id: string }[]).map((t) => t.id);
    };
    assert.deepEqual(
      await list({ queue: "orders", engine: "rabbitmq", kind: "worker" }),
      [tid(11)],
    );
    // Same start: newest first, then by trace id.
    assert.deepEqual(await list({ queue: "orders" }), [producerTrace, tid(11)]);
    assert.deepEqual(await list({ queue: "orders", engine: "bullmq" }), []);
    assert.deepEqual(await list({ vhost: "main", kind: "worker" }), [tid(11)]);
    assertConsistent(f.store);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("only a consumer's link to another trace that names its service is a producer; a legacy trace link stays unverified", () => {
  const f = fixture(env());
  try {
    const now = Date.now(),
      boot = randomUUID();
    const link = (trace: number, attributes = { "service.name": "api" }) => ({
      traceId: tid(trace),
      spanId: sid(trace),
      attributes,
    });
    ingest(
      f,
      v2(
        [
          // Not a consumer.
          v2Span(20, 0, null, now, {
            kind: "internal",
            links: [link(30)],
            attributes: { "pulserill.job.attempt": 3 },
          }),
          // A link in its own trace.
          v2Span(21, 0, null, now, { kind: "consumer", links: [link(21)] }),
          // No service name; an invalid job value.
          v2Span(22, 0, null, now, {
            kind: "consumer",
            links: [link(30, {} as { "service.name": string })],
            attributes: { "pulserill.job.attempt": 0 },
          }),
          // The SDK's legacy trace-only link.
          v2Span(23, 0, null, now, {
            kind: "consumer",
            attributes: { "pulserill.link.trace_id": tid(31) },
          }),
        ],
        now,
        1,
        { boot },
      ),
      now,
    );
    const view = (trace: number) => {
      const span = f.store.traces(f.scope, tid(trace)).spans[0];
      return {
        link: span.link,
        linkState: span.linkState,
        producerLink: span.producerLink,
        job: span.job,
      };
    };
    const none = { link: null, linkState: "none", producerLink: null, job: null };
    assert.deepEqual(view(20), none);
    assert.deepEqual(view(21), none);
    assert.deepEqual(view(22), none);
    assert.deepEqual(view(23), {
      ...none,
      link: tid(31),
      linkState: "legacy_unverified",
    });
  } finally {
    f.destroy();
  }
});

/** One OTLP resource group of the fixture's api source (Store.ingestOtlpTraces). */
function otlpGroup(f: Fixture, spans: SpanV2[], now: number) {
  const {
    version: _v,
    boot: _b,
    sequence: _s,
    start: _start,
    end: _end,
    ...source
  } = identity(now, 1) as ReturnType<typeof identity> & { version?: number };
  return {
    ...source,
    resource: { attributes: { "service.name": "api" } },
    spans,
  };
}
const otlpRequestState = () => ({
  charged: new Set<string>(),
  stored: 0,
  inserted: new Set<string>(),
});

test("OTLP: spans an earlier chunk stored and a later chunk's cut deletes are reported as trace_cycle_or_depth", () => {
  const f = fixture(env({ HM_MAX_TRACE_DEPTH: "4" }));
  try {
    const now = Date.now();
    const request = otlpRequestState();
    // Chunk 1: two spans below span 3, which has not arrived yet.
    const first = f.store.ingestOtlpTraces(
      otlpGroup(f, [v2Span(0, 10, 3, now), v2Span(0, 11, 10, now)], now),
      f.credential,
      request,
      now,
    );
    assert.equal(first.rejectedSpans, 0);
    // Chunk 2 of the same request: 0 -> 1 -> 2 -> 3 puts span 3 at the
    // depth limit, so the cut deletes 10 and 11 (levels 5 and 6).
    const second = f.store.ingestOtlpTraces(
      otlpGroup(
        f,
        [0, 1, 2, 3].map((id) => v2Span(0, id, id ? id - 1 : null, now)),
        now,
      ),
      f.credential,
      request,
      now,
    );
    assert.deepEqual(
      { rejectedSpans: second.rejectedSpans, rejectReasons: second.rejectReasons },
      { rejectedSpans: 2, rejectReasons: { trace_cycle_or_depth: 2 } },
    );
    assert.equal(request.stored, 4);
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count,
      4,
    );
    // Diagnostics count the cut once.
    assert.equal(
      f.store.one<{ spans: number }>(
        "SELECT SUM(spans) AS spans FROM span_rejects WHERE reason='trace_cycle_or_depth'",
      )!.spans,
      2,
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("OTLP: a span dropped for span_quota cuts nothing below it", () => {
  // A 1000-span window and a depth of 2.
  const f = fixture(
    env({ HM_MAX_SPANS_PER_SECOND: "100", HM_MAX_TRACE_DEPTH: "2" }),
  );
  try {
    const now = Date.now();
    // 999 spans of the window: span 10 waits on span 1 of trace 0, and 998
    // roots of trace 1.
    const filler = Array.from({ length: 998 }, (_, index) =>
      v2Span(1, 100 + index, null, now),
    );
    const first = f.store.ingestOtlpTraces(
      otlpGroup(f, [v2Span(0, 10, 1, now), ...filler], now),
      f.credential,
      otlpRequestState(),
      now,
    );
    assert.equal(first.rejectedSpans, 0);
    // Trace 0 is admitted, so its spans may fill twice the window: the
    // window holds 1999 spans, root 0 takes the last place; span 1, which
    // would put span 10 at level 3, does not fit and must leave span 10
    // stored.
    f.store.run("UPDATE span_quota SET spans=1999");
    const second = f.store.ingestOtlpTraces(
      otlpGroup(f, [v2Span(0, 0, null, now), v2Span(0, 1, 0, now)], now),
      f.credential,
      otlpRequestState(),
      now,
    );
    assert.deepEqual(second.rejectReasons, { span_quota: 1 });
    assert.ok(
      f.store.one(
        "SELECT id FROM spans WHERE trace=? AND id=?",
        tid(0),
        sid(10),
      ),
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("v2: one self-parent packet after orphans in 500 large traces reads at most HM_MAX_SPANS stored spans; maintenance makes the summaries exact (#203)", (t) => {
  // The #203 repro: 500 traces of 2000 spans (a root and 1998 children from
  // node-1, one orphan from node-2 waiting on a missing parent), then one
  // packet of 500 self-parent spans whose ids are those missing parents.
  // Each cuts its id and the orphan below it.
  const f = fixture(
    env({
      HM_MAX_SPANS_PER_SECOND: "100000",
      HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
    }),
  );
  try {
    const traces = 500,
      boot = randomUUID(),
      nodeBoot = randomUUID();
    let sequence = 0,
      nodeSequence = 0,
      now = Date.now() - 200000;
    const missing = (trace: number) => 900000 + trace;
    // 1010 packets 100 ms apart, under the per-source packet rate.
    for (let first = 0; first < traces; first += 50) {
      const spans: SpanV2[] = [];
      for (let trace = first; trace < first + 50; trace++) {
        spans.push(v2Span(trace, 0, null, now));
        for (let i = 1; i < 1999; i++) spans.push(v2Span(trace, i, 0, now));
      }
      for (let i = 0; i < spans.length; i += 1000) {
        now += 100;
        const packet = spans
          .slice(i, i + 1000)
          .map((span) => ({ ...span, start: now - 1000 }));
        assert.equal(
          ingest(f, v2(packet, now, ++sequence, { boot }), now).rejectedSpans,
          0,
        );
      }
      // The orphans end later than their trace and failed.
      now += 100;
      const orphans = Array.from({ length: 50 }, (_, i) =>
        v2Span(first + i, 5000, missing(first + i), now, {
          start: now - 500,
          durationMs: 400,
          status: { code: "error", message: "x" },
        }),
      );
      assert.equal(
        ingest(
          f,
          v2(orphans, now, ++nodeSequence, { boot: nodeBoot, instance: "node-2" }),
          now,
        ).rejectedSpans,
        0,
      );
    }
    now += 1000;
    const attack = Array.from({ length: traces }, (_, trace) =>
      v2Span(trace, missing(trace), missing(trace), now),
    );
    const wallClock = workClock(t, f.store);
    const result = ingest(f, v2(attack, now, ++sequence, { boot }), now);
    const elapsed = performance.now();
    wallClock();
    assert.deepEqual(result.rejectReasons, { trace_cycle_or_depth: traces });
    // Before the fix this packet recomputed every trace from its 2000
    // stored spans: about 1.9 s here, over 10,000 on the work clock. Now
    // about 20 ms, and about 790 for the statements of 500 traces.
    assert.ok(elapsed < 1500, `${elapsed.toFixed(0)} ms`);
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spans")!.n,
      traces * 1999,
    );
    // One trace was recomputed in the packet; the others wait for
    // maintenance with exact counts and a summary that still covers the
    // cut orphan's instance, error flag and end.
    const waiting = () =>
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM trace_refresh")!.n;
    const wide = () =>
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM trace_summaries WHERE instr(facets,'instance=node-2')>0",
      )!.n;
    assert.equal(waiting(), traces - 1);
    assert.equal(wide(), traces - 1);
    assertConsistent(f.store);
    const realClock = workClock(t, f.store);
    let passes = 0;
    while (waiting()) {
      const report = f.store.cleanup(now);
      assert.ok(report.transactionMs < 100, `${report.transactionMs} ms`);
      assert.ok(++passes < 2000, "maintenance drains the refreshes");
    }
    realClock();
    // Exact again (assertConsistent compares every summary with its spans).
    assert.equal(wide(), 0);
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("v2: a packet reads each touched trace's cut-mark count from its summary, not by counting its marks (#203)", () => {
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "1000" }));
  try {
    const now = Date.now(),
      boot = randomUUID();
    let sequence = 0;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now).rejectReasons;
    // Two traces, each a root and 500 cut marks.
    for (const trace of [0, 1]) {
      assert.deepEqual(send([v2Span(trace, 0, null, now)]), {});
      assert.deepEqual(
        send(Array.from({ length: 500 }, (_, i) => v2Span(trace, 1 + i, 1 + i, now))),
        { trace_cycle_or_depth: 500 },
      );
    }
    const one = f.store.one.bind(f.store);
    let counts = 0;
    f.store.one = ((sql, ...params) => {
      if (/COUNT\(\*\).*FROM trace_gaps/.test(sql)) counts++;
      return one(sql, ...params);
    }) as typeof f.store.one;
    // A duplicate of each root, and one new span on each trace.
    assert.deepEqual(
      send([
        v2Span(0, 0, null, now),
        v2Span(1, 0, null, now),
        v2Span(0, 600, 0, now),
        v2Span(1, 600, 0, now),
      ]),
      { span_conflict: 2 },
    );
    f.store.one = one;
    assert.equal(counts, 0);
    assert.deepEqual(
      f.store.all("SELECT marks FROM trace_summaries ORDER BY trace"),
      [{ marks: 500 }, { marks: 500 }],
    );
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("v2: a trace whose last span is cut at the cut-mark cap keeps no mark, and its id takes a new root (#203)", () => {
  // The #203 repro: at HM_MAX_SPANS=3 the cut at the cap wrote no mark, so
  // the trace's three earlier marks stayed with no span or summary (9 rows
  // for three traces), never expired, and refused a new root on that trace
  // id with trace_span_limit.
  const f = fixture(env({ HM_MAX_SPANS: "3" }));
  try {
    const now = Date.now(),
      boot = randomUUID();
    let sequence = 0;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now).rejectReasons;
    for (const trace of [0, 1, 2]) {
      // An orphan waiting on span 99, then three cut marks.
      assert.deepEqual(send([v2Span(trace, 10, 99, now)]), {});
      assert.deepEqual(
        send([1, 2, 3].map((id) => v2Span(trace, id, id, now))),
        { trace_cycle_or_depth: 3 },
      );
      // Span 99 is its own parent: cut at the cap, with the orphan below.
      assert.deepEqual(send([v2Span(trace, 99, 99, now)]), {
        trace_cycle_or_depth: 1,
      });
    }
    for (const table of ["spans", "trace_summaries", "trace_gaps"])
      assert.equal(
        f.store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n,
        0,
        table,
      );
    assertConsistent(f.store);
    assert.deepEqual(send([0, 1, 2].map((trace) => v2Span(trace, 0, null, now))), {});
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("schema 15 counts each trace's cut marks and deletes marks left without their trace by earlier releases (#203)", () => {
  const f = fixture(env());
  try {
    const now = Date.now(),
      boot = randomUUID();
    let sequence = 0;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now).rejectReasons;
    assert.deepEqual(send([v2Span(0, 0, null, now), v2Span(0, 1, 0, now)]), {});
    assert.deepEqual(
      send([2, 3].map((id) => v2Span(0, id, id, now))),
      { trace_cycle_or_depth: 2 },
    );
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15);
    // Marks of a trace that has no span any more, as schema 14 left them.
    for (const id of [1, 2, 3])
      old
        .prepare("INSERT INTO trace_gaps VALUES(?,?,?,?,0)")
        .run(f.scope.app, f.scope.environment, tid(7), sid(id));
    old.close();
    const store = new Store(f.config);
    try {
      assert.deepEqual(
        store.all("SELECT trace,parent FROM trace_gaps ORDER BY parent"),
        [2, 3].map((id) => ({ trace: tid(0), parent: sid(id) })),
      );
      assert.deepEqual(store.all("SELECT trace,marks FROM trace_summaries"), [
        { trace: tid(0), marks: 2 },
      ]);
      assertConsistent(store);
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

/**
 * The #222 shape: `traces` traces, each an orphan (span 5000, failed)
 * waiting on a missing parent with `children` children, every tenth failed;
 * traces with an even number also have a root (span 9000) that no cut
 * touches. Stored 1000 spans a packet, 100 ms apart. Returns the clock and
 * the missing parent of each trace.
 */
function seedWaitingSubtrees(f: Fixture, traces: number, children: number) {
  const boot = randomUUID(),
    failed = { status: { code: "error" as const, message: "x" } };
  let sequence = 0,
    now = Date.now() - 200000;
  const spans: SpanV2[] = [];
  for (let trace = 0; trace < traces; trace++) {
    if (trace % 2 === 0) spans.push(v2Span(trace, 9000, null, now));
    spans.push(v2Span(trace, 5000, 900000 + trace, now, failed));
    for (let i = 0; i < children; i++)
      spans.push(v2Span(trace, i, 5000, now, i % 10 ? {} : failed));
  }
  for (let i = 0; i < spans.length; i += 1000) {
    now += 100;
    const packet = spans
      .slice(i, i + 1000)
      .map((span) => ({ ...span, start: now - 1000 }));
    assert.equal(
      ingest(f, v2(packet, now, ++sequence, { boot }), now).rejectedSpans,
      0,
    );
  }
  return {
    now: now + 1000,
    missing: (trace: number) => 900000 + trace,
    send: (spans: SpanV2[], at: number) =>
      ingest(f, v2(spans, at, ++sequence, { boot }), at),
  };
}
/**
 * Replaces performance.now() with a clock that only the store's statements
 * move: 0.1 ms each and 1 ms per 100 rows read or changed. A pass then takes
 * the same time on any machine, and one that ignores its deadline does not
 * stop. Returns what restores the real clock.
 */
function workClock(t: TestContext, store: Store) {
  let now = 0;
  const cost = (rows: number) => void (now += 0.1 + rows / 100);
  const { all, one, run } = store;
  const mocks = [
    t.mock.method(performance, "now", () => now),
    t.mock.method(store, "all", (...args: Parameters<Store["all"]>) => {
      const rows = all.apply(store, args);
      cost(rows.length);
      return rows;
    }),
    t.mock.method(store, "one", (...args: Parameters<Store["one"]>) => {
      cost(1);
      return one.apply(store, args);
    }),
    t.mock.method(store, "run", (...args: Parameters<Store["run"]>) => {
      const result = run.apply(store, args);
      cost(result.changes);
      return result;
    }),
  ];
  return () => mocks.forEach((mock) => mock.mock.restore());
}
test("a maintenance pass stops after 20 ms of work, and the next ones go on where it stopped", (t) => {
  const f = fixture(env({ HM_MAX_ENVIRONMENTS_PER_APP: "50" }));
  try {
    // Every scope has its own steps, so one pass over 50 takes far longer.
    for (let i = 1; i < 50; i++)
      f.store.register({
        ...f.scope,
        environment: "e" + i,
        service: "api",
        type: "api",
        displayName: "Orders",
        metricNames: ["http.requests"],
        labels: {},
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
    // Expired rows of the last steps: only a pass that goes on reaches them.
    const now = Date.now();
    f.store.run("INSERT INTO actor_nonces VALUES('old',?)", now - 1);
    const realClock = workClock(t, f.store);
    const passes: number[] = [];
    while (count(f.store, "SELECT COUNT(*) AS n FROM actor_nonces")) {
      const { pending, transactionMs } = f.store.cleanup(now);
      passes.push(transactionMs);
      assert.ok(pending, "more steps are left");
      assert.ok(passes.length < 100, "maintenance reaches every step");
    }
    realClock();
    assert.ok(passes.length > 2, String(passes.length));
    // The step under way still ends. All steps in one pass take several times this.
    assert.ok(Math.max(...passes) < 40, String(Math.max(...passes)));
  } finally {
    f.destroy();
  }
});

const count = (store: Store, sql: string) =>
  store.one<{ n: number }>(sql)!.n;

test("v2: a packet that cuts 100k waiting spans deletes at most cutSpansPerPacket of them, and maintenance finishes the cut exactly (#222)", (t) => {
  // The #222 repro, scaled from 500 traces to 50: one packet of self-parent
  // spans whose ids are the missing parents cuts every orphan and its 1990
  // children, 99,550 spans.
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100000" }));
  try {
    const traces = 50,
      children = 1990;
    const seeded = seedWaitingSubtrees(f, traces, children);
    let now = seeded.now;
    const stored = count(f.store, "SELECT COUNT(*) AS n FROM spans");
    const wallClock = workClock(t, f.store);
    const result = seeded.send(
      Array.from({ length: traces }, (_, trace) =>
        v2Span(trace, seeded.missing(trace), seeded.missing(trace), now),
      ),
      now,
    );
    const elapsed = performance.now();
    wallClock();
    assert.deepEqual(result.rejectReasons, { trace_cycle_or_depth: traces });
    // Before the fix this packet deleted all 99,550 spans and wrote their
    // marks in one transaction: about 1.9 s here (19.5 s at the issue's 500
    // traces), over 1000 on the work clock. Now about 15 ms, and about 80.
    assert.ok(elapsed < 250, `${elapsed.toFixed(0)} ms`);
    assert.equal(
      stored - count(f.store, "SELECT COUNT(*) AS n FROM spans"),
      cutSpansPerPacket,
      "spans deleted by the packet",
    );
    assert.ok(count(f.store, "SELECT COUNT(*) AS n FROM trace_cuts") > 0);
    assertConsistent(f.store);
    // While the cut is pending: a span below a span it has yet to delete is
    // cut too, a span repeating such a span's id conflicts, and a span
    // below a root no cut touches is stored.
    assert.deepEqual(
      seeded.send(
        [
          v2Span(traces - 1, 7000, 0, now),
          v2Span(traces - 1, 3, 5000, now),
          v2Span(traces - 2, 9001, 9000, now),
        ],
        now,
      ).rejectReasons,
      { span_conflict: 1, trace_cycle_or_depth: 1 },
    );
    // Retention takes a trace whole with its pending cut: trace 0, the
    // oldest, is the one the packet cut partly.
    f.store.expireTraces(f.scope, now + 1, 1);
    for (const table of ["spans", "trace_summaries", "trace_gaps", "trace_cuts"])
      assert.equal(
        count(f.store, `SELECT COUNT(*) AS n FROM ${table} WHERE trace='${tid(0)}'`),
        0,
        table,
      );
    assertConsistent(f.store);
    const realClock = workClock(t, f.store);
    let passes = 0;
    while (
      count(f.store, "SELECT COUNT(*) AS n FROM trace_cuts") ||
      count(f.store, "SELECT COUNT(*) AS n FROM trace_refresh")
    ) {
      now += 100;
      const report = f.store.cleanup(now);
      assert.ok(report.transactionMs < 100, `${report.transactionMs} ms`);
      assert.ok(++passes < 500, "maintenance finishes the cut");
    }
    realClock();
    // Nothing of the cut is left: the even traces keep their root (one
    // also its new child) and a mark for every cut span, the odd ones are
    // gone, and the ledger is exact (assertConsistent).
    assertConsistent(f.store);
    assert.equal(
      count(f.store, "SELECT COUNT(*) AS n FROM spans"),
      traces / 2 - 1 + 1,
    );
    assert.equal(
      count(f.store, "SELECT COUNT(*) AS n FROM trace_summaries"),
      traces / 2 - 1,
    );
    assert.equal(
      count(f.store, "SELECT COUNT(*) AS n FROM trace_gaps"),
      (traces / 2 - 1) * (children + 2),
    );
    // Every cut span is counted once: the packet's own 50 and the refused
    // one, the packet's 1000 deletions and maintenance's 49 subtrees.
    assert.deepEqual(
      f.store.all(
        "SELECT reason,SUM(spans) AS spans FROM span_rejects GROUP BY reason ORDER BY reason",
      ),
      [
        { reason: "span_conflict", spans: 1 },
        {
          reason: "trace_cycle_or_depth",
          spans: traces + 1 + cutSpansPerPacket + (traces - 1) * (children + 1),
        },
      ],
    );
  } finally {
    f.destroy();
  }
});

test("v2: a packet that empties many traces full of cut marks deletes the marks of one; maintenance the rest (#225)", (t) => {
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100000" }));
  try {
    const traces = 200,
      marks = 1999,
      boot = randomUUID();
    let sequence = 0,
      now = Date.now() - 100000;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now).rejectReasons;
    // Each trace: one orphan waiting on span 9999, and the marks of 1999
    // spans cut before. Written as those cuts leave them, instead of sending
    // 400k refused spans.
    assert.deepEqual(send(Array.from({ length: traces }, (_, trace) => v2Span(trace, 5000, 9999, now))), {});
    f.store.transaction(() => {
      for (let trace = 0; trace < traces; trace++)
        for (let id = 0; id < marks; id++)
          f.store.run("INSERT INTO trace_gaps VALUES(?,?,?,?,0)", f.scope.app, f.scope.environment, tid(trace), sid(id));
      f.store.run("UPDATE trace_summaries SET marks=?", marks);
      f.store.run("DELETE FROM trace_storage");
      backfillTraceStorage(f.store);
    });
    assertConsistent(f.store);
    now += 1000;
    assert.deepEqual(
      send(Array.from({ length: traces }, (_, trace) => v2Span(trace, 9999, 9999, now))),
      { trace_cycle_or_depth: traces },
    );
    assert.equal(count(f.store, "SELECT COUNT(DISTINCT trace) AS n FROM trace_cuts"), traces - 1);
    assert.equal(count(f.store, "SELECT COUNT(DISTINCT trace) AS n FROM trace_gaps"), traces - 1);
    assertConsistent(f.store);
    let passes = 0;
    const realClock = workClock(t, f.store);
    while (count(f.store, "SELECT COUNT(*) AS n FROM trace_cuts")) {
      now += 100;
      const report = f.store.cleanup(now);
      assert.ok(report.transactionMs < 100, `${report.transactionMs} ms`);
      assert.ok(++passes < 3000, "maintenance finishes the cuts");
    }
    realClock();
    for (const table of ["spans", "trace_summaries", "trace_gaps", "trace_refresh"])
      assert.equal(count(f.store, `SELECT COUNT(*) AS n FROM ${table}`), 0, table);
    assertConsistent(f.store);
  } finally {
    f.destroy();
  }
});

test("v2: a cut below kept levels stops at the packet's budget and maintenance finishes it level by level (#222)", (t) => {
  // Depth 4. Ten traces: an orphan waiting on span 99 with 150 children,
  // each with a child, each with a child. Span 99 then arrives as a root:
  // the fifth level is too deep and cut, the four above it stay. The walk
  // reads 451 spans a trace (cutSpansPerPacket is 1000), so the packet
  // finishes two traces and stops in the third.
  const f = fixture(
    env({ HM_MAX_TRACE_DEPTH: "4", HM_MAX_SPANS_PER_SECOND: "100000" }),
  );
  try {
    const traces = 10,
      width = 150,
      boot = randomUUID();
    let sequence = 0,
      now = Date.now() - 100000;
    const send = (spans: SpanV2[]) =>
      ingest(f, v2(spans, now, ++sequence, { boot }), now).rejectReasons;
    for (let trace = 0; trace < traces; trace++) {
      now += 100;
      assert.deepEqual(
        send([
          v2Span(trace, 5000, 99, now),
          ...Array.from({ length: width }, (_, i) => [
            v2Span(trace, 1000 + i, 5000, now),
            v2Span(trace, 2000 + i, 1000 + i, now),
            v2Span(trace, 3000 + i, 2000 + i, now),
          ]).flat(),
        ]),
        {},
      );
    }
    now += 100;
    assert.deepEqual(
      send(Array.from({ length: traces }, (_, trace) => v2Span(trace, 99, null, now))),
      {},
    );
    const deep = () =>
      count(
        f.store,
        `SELECT COUNT(*) AS n FROM spans WHERE id BETWEEN '${sid(3000)}' AND '${sid(3000 + width - 1)}'`,
      );
    assert.equal(deep(), (traces - 2) * width);
    assert.ok(
      count(f.store, "SELECT COUNT(*) AS n FROM trace_cuts WHERE keep>0") > 0,
      "the walk stopped above the limit",
    );
    assertConsistent(f.store);
    // A trace still being cut shows its spans past the limit, as partial.
    const pending = f.store.traces(f.scope, tid(5));
    assert.equal(pending.spans.length, 2 + 3 * width);
    assert.equal(pending.partial, true);
    // Too deep while pending, as after: below a span the cut has yet to
    // delete, and below a kept span at the limit. Below a kept span above
    // it, stored.
    assert.deepEqual(
      send([
        v2Span(traces - 1, 4000, 3000, now),
        v2Span(traces - 1, 4001, 2000, now),
        v2Span(traces - 1, 4002, 1000, now),
      ]),
      { trace_cycle_or_depth: 2 },
    );
    const realClock = workClock(t, f.store);
    let passes = 0;
    while (
      count(f.store, "SELECT COUNT(*) AS n FROM trace_cuts") ||
      count(f.store, "SELECT COUNT(*) AS n FROM trace_refresh")
    ) {
      now += 100;
      const report = f.store.cleanup(now);
      assert.ok(report.transactionMs < 100, `${report.transactionMs} ms`);
      assert.ok(++passes < 500, "maintenance finishes the cut");
    }
    realClock();
    assertConsistent(f.store);
    assert.equal(deep(), 0);
    assert.equal(f.store.traces(f.scope, tid(5)).spans.length, 2 + 2 * width);
    assert.equal(
      count(f.store, "SELECT COUNT(*) AS n FROM spans"),
      traces * (2 + 2 * width) + 1,
    );
    // Each cut span keeps its id from being stored again.
    assert.equal(
      count(f.store, "SELECT COUNT(*) AS n FROM trace_gaps WHERE height=0"),
      traces * width + 2,
    );
  } finally {
    f.destroy();
  }
});

test("OTLP: the resource groups of one request share one cut budget, so the request deletes at most cutSpansPerPacket spans (#222)", async () => {
  // The review's repro, scaled from 20 services to 10: a services:"*" key
  // sends one request with a group per (service, instance), 80 groups, each
  // carrying the self-parent span that cuts one waiting orphan and its 1100
  // children. The groups commit in one transaction.
  const services = 10,
    instances = 8,
    traces = services * instances,
    children = 1100;
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100000" }));
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    for (let s = 0; s < services; s++)
      f.store.register({
        ...f.scope,
        service: `svc${s}`,
        type: "api",
        displayName: `svc${s}`,
        metricNames: ["http.requests"],
        labels: {},
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
    const token = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [f.scope],
      services: "*",
    }).token;
    const seeded = seedWaitingSubtrees(f, traces, children);
    let now = seeded.now;
    const stored = count(f.store, "SELECT COUNT(*) AS n FROM spans");
    const started = performance.now();
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/traces",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/x-protobuf",
      },
      payload: encode(
        otlpRequest(
          Array.from({ length: traces }, (_, trace) => ({
            resource: {
              "service.name": `svc${Math.floor(trace / instances)}`,
              "service.instance.id": `i${trace % instances}`,
            },
            spans: [
              otlpSpan(now, {
                traceId: tid(trace),
                spanId: sid(seeded.missing(trace)),
                parentSpanId: sid(seeded.missing(trace)),
              }),
            ],
          })),
        ),
        "protobuf",
      ),
    });
    const elapsed = performance.now() - started;
    assert.equal(response.statusCode, 200);
    // Before the fix each group had its own budget: the request deleted
    // 80,000 spans in about 0.5 s here (160 groups: 1.0 s, 320: 2.0 s).
    // Now about 40 ms (320 groups: about 100 ms).
    assert.equal(
      stored - count(f.store, "SELECT COUNT(*) AS n FROM spans"),
      cutSpansPerPacket,
      "spans deleted by the request",
    );
    assert.ok(elapsed < 250, `${elapsed.toFixed(0)} ms`);
    assertConsistent(f.store);
    let passes = 0;
    while (
      count(f.store, "SELECT COUNT(*) AS n FROM trace_cuts") ||
      count(f.store, "SELECT COUNT(*) AS n FROM trace_refresh")
    ) {
      now += 100;
      f.store.cleanup(now);
      assert.ok(++passes < 1000, "maintenance finishes the cuts");
    }
    // The odd traces are gone, the even ones keep their root and a mark for
    // every cut span, every cut span is counted once, and the ledger is
    // exact (assertConsistent).
    assertConsistent(f.store);
    assert.equal(count(f.store, "SELECT COUNT(*) AS n FROM spans"), traces / 2);
    assert.equal(
      count(f.store, "SELECT COUNT(*) AS n FROM trace_summaries"),
      traces / 2,
    );
    assert.equal(
      count(f.store, "SELECT COUNT(*) AS n FROM trace_gaps"),
      (traces / 2) * (children + 2),
    );
    assert.deepEqual(
      f.store.all(
        "SELECT reason,SUM(spans) AS spans FROM span_rejects GROUP BY reason",
      ),
      [{ reason: "trace_cycle_or_depth", spans: traces * (children + 2) }],
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("v2: packets committed in one transaction, as a group commit runs them, share one cut budget (#222)", () => {
  // Four orphans waiting on missing parents, each with 600 children. One
  // transaction runs two packets, each cutting two subtrees: the first
  // spends the budget (601 + 399 spans), so the second only records its
  // cuts for maintenance.
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100000" }));
  try {
    const children = 600;
    const seeded = seedWaitingSubtrees(f, 4, children);
    let now = seeded.now;
    const stored = count(f.store, "SELECT COUNT(*) AS n FROM spans");
    const cut = (trace: number) =>
      v2Span(trace, seeded.missing(trace), seeded.missing(trace), now);
    const results = f.store.transaction(() => [
      seeded.send([cut(0), cut(1)], now),
      seeded.send([cut(2), cut(3)], now),
    ]);
    for (const result of results)
      assert.deepEqual(result.rejectReasons, { trace_cycle_or_depth: 2 });
    assert.equal(
      stored - count(f.store, "SELECT COUNT(*) AS n FROM spans"),
      cutSpansPerPacket,
      "spans deleted by the transaction",
    );
    assert.deepEqual(
      f.store.all("SELECT DISTINCT trace FROM trace_cuts ORDER BY trace"),
      [1, 2, 3].map((trace) => ({ trace: tid(trace) })),
    );
    for (const trace of [2, 3])
      assert.equal(
        count(f.store, `SELECT COUNT(*) AS n FROM spans WHERE trace='${tid(trace)}'`),
        children + 1 + (trace % 2 ? 0 : 1),
        `trace ${trace} waits for maintenance`,
      );
    assertConsistent(f.store);
    let passes = 0;
    while (
      count(f.store, "SELECT COUNT(*) AS n FROM trace_cuts") ||
      count(f.store, "SELECT COUNT(*) AS n FROM trace_refresh")
    ) {
      now += 100;
      f.store.cleanup(now);
      assert.ok(++passes < 100, "maintenance finishes the cuts");
    }
    assertConsistent(f.store);
    assert.equal(count(f.store, "SELECT COUNT(*) AS n FROM spans"), 2);
  } finally {
    f.destroy();
  }
});

test("a cut still pending survives a killed maintenance pass and a restart, and then finishes exactly (#222)", async () => {
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100000" }));
  let recovered: Store | undefined;
  try {
    const traces = 30;
    const seeded = seedWaitingSubtrees(f, traces, 1990);
    let now = seeded.now;
    seeded.send(
      Array.from({ length: traces }, (_, trace) =>
        v2Span(trace, seeded.missing(trace), seeded.missing(trace), now),
      ),
      now,
    );
    f.store.close();
    // Another process finishes the cut in back-to-back maintenance passes
    // and is killed after its first one.
    const child = fork(
      new URL("./cut-crash-fixture.js", import.meta.url),
      [f.directory],
      { stdio: ["ignore", "ignore", "pipe", "ipc"] },
    );
    let diagnostic = "";
    child.stderr?.on("data", (value) => {
      diagnostic += String(value);
    });
    try {
      const [message] = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(() => {
          throw new Error(diagnostic || "cut crash fixture exited early");
        }),
      ]);
      assert.equal(message, "pass");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    } finally {
      child.kill();
    }
    recovered = new Store(f.config);
    assert.ok(
      count(recovered, "SELECT COUNT(*) AS n FROM trace_cuts") > 0,
      "the cut was still pending",
    );
    assertConsistent(recovered);
    let passes = 0;
    while (
      count(recovered, "SELECT COUNT(*) AS n FROM trace_cuts") ||
      count(recovered, "SELECT COUNT(*) AS n FROM trace_refresh")
    ) {
      now += 100;
      recovered.cleanup(now);
      assert.ok(++passes < 500, "maintenance finishes the cut");
    }
    assertConsistent(recovered);
    assert.equal(
      count(recovered, "SELECT COUNT(*) AS n FROM spans"),
      traces / 2,
    );
  } finally {
    recovered?.close();
    f.destroy();
  }
});
