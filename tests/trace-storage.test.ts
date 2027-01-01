// Trace API behavior against the in-memory ClickHouse fixture. Legacy
// SQLite rows must remain available for rollback without entering new reads.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { fixture, metricBatch } from "./fixture.js";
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
import { Store } from "../src/store.js";
import { migrations } from "../src/migrations.js";
import { createStorageRuntime } from "../src/storage-runtime.js";
import { createMonitor } from "../src/server.js";
import { changeDiagnostics, diagnosticView } from "../src/diagnostics.js";
import { memoryDetail } from "../src/trace-detail.js";
import { traceList } from "../src/trace-read.js";
import type { TraceListQuery } from "../src/traces.js";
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

test("a populated schema-11 database upgrades in place and keeps old trace rows only for rollback", async () => {
  const f = fixture(env());
  const now = Date.now();
  try {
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
      assert.deepEqual(store.one("SELECT producer,job FROM spans WHERE trace=?", tid(3)), {
        producer: JSON.stringify({ traceId: tid(4), spanId: sid(5), service: "api" }),
        job: JSON.stringify({ attempt: 2, queueWaitMs: 30 }),
      });
      assert.equal(store.one("SELECT 1 FROM trace_summaries"), undefined);
      assert.deepEqual(memoryDetail(store, f.scope, tid(3)).spans, []);
      assert.deepEqual((await traceList(store, {
        ...f.scope, from: now - 60000, to: now + 1, limit: 10,
      })).data, []);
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

// Recreate an older release's rows directly. New writes bypass SQLite.
function legacyRows(db: Database.Database, now: number) {
  const insert = db.prepare(`INSERT INTO spans
    (app,environment,service,instance,trace,id,name,kind,start,duration,attributes,received)
    VALUES('restaurant','test','api','pod',?,?,'read','internal',?,1,'{}',?)`);
  for (let i = 0; i < 2; i++) insert.run(tid(0), sid(i), now - 10, now);
}

test("schema 13 refuses to migrate without space for its index and leaves schema 11 intact (#127)", () => {
  // The step's own disk check, without the one for the copy made before it.
  const f = fixture(env({ HM_PRE_MIGRATION_SNAPSHOT: "0" }));
  try {
    const now = Date.now();
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13 + revertSchema12);
    legacyRows(old, now);
    old.close();
    // The entire migration rolls back before an older release loses access.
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
      /^Schema migration 13 needs about \d+ MiB of free disk for the span parent index, keeping HM_DISK_HEADROOM_MB \(\d+ MiB\) free; free at least \d+ MiB and start again \(this migration wrote nothing\)$/,
    );
    assert.doesNotMatch(message, /lower HM_DISK_HEADROOM_MB/);
    // With room, the same database migrates.
    const store = new Store(f.config);
    try {
      assert.equal(
        store.db.pragma("user_version", { simple: true }),
        migrations.at(-1)!.version,
      );
      assert.deepEqual(store.one("SELECT COUNT(*) AS n FROM spans"), { n: 2 });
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
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13);
    legacyRows(old, now);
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
      assert.deepEqual(store.one("SELECT COUNT(*) AS n FROM spans"), { n: 2 });
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

test("schema 19 keeps the failed traces that an existing schema 18 database holds, for 7 days", () => {
  const f = fixture(env());
  try {
    const now = Date.now(), at = now - 6 * 86400000;
    f.store.close();
    const old = new Database(f.store.filename);
    try {
      old.exec(revertSchema19);
      legacyRows(old, at);
      old.prepare("UPDATE spans SET error='failed' WHERE trace=?").run(tid(0));
      old.prepare(
        "INSERT INTO trace_summaries(app,environment,trace,start,finish,spans,errors,received,services,flags) VALUES('restaurant','test',?,?,?,2,2,?,'api',0)",
      ).run(tid(0), at - 10, at - 9, at);
    } finally {
      old.close();
    }
    const store = new Store(f.config);
    try {
      for (let pass = 0; store.cleanup(now + pass * 100).pending; pass++)
        assert.ok(pass < 100, "maintenance comes to rest");
      assert.deepEqual(store.one("SELECT COUNT(*) AS n FROM spans WHERE error='failed'"), { n: 2 });
      assert.deepEqual(store.one("SELECT errors,kept FROM trace_summaries WHERE trace=?", tid(0)), {
        errors: 2, kept: 0,
      });
      assert.deepEqual(memoryDetail(store, f.scope, tid(0)).spans, []);
      // Nothing reads them: they go together with the copy made before the upgrade.
      const later = now + 2 * 86400000;
      for (let pass = 0; pass < 50; pass++) store.cleanup(later + pass * 100);
      for (const table of ["spans", "trace_summaries", "span_resources"])
        assert.deepEqual(store.one("SELECT COUNT(*) AS n FROM " + table), { n: 0 });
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
      rejectedSpans: 2,
      rejectReasons: { clock_skew: 1, too_old: 1 },
    };
    assert.deepEqual(
      {
        rejectedSpans: response.json().data.rejectedSpans,
        rejectReasons: response.json().data.rejectReasons,
      },
      expected,
    );
    assert.equal(response.json().data.duplicate, false);
    const stored = () => f.store.memoryTraces.rows.map(row => [row.t, row.s]);
    const afterFirst = stored();
    assert.deepEqual(afterFirst, [
      [tid(0), sid(0)], [tid(0), sid(1)], [tid(0), sid(0)], [tid(0), sid(4)],
      [tid(0), sid(5)], [tid(0), sid(5)], [tid(1), sid(0)], [tid(1), sid(1)],
    ]);
    const detail = memoryDetail(f.store, f.scope, tid(0));
    assert.equal(detail.partial, true);
    assert.deepEqual(detail.spans.map(span => span.id), [sid(0), sid(1), sid(5)]);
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
      total: 2,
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
        [tid(0), 6, "op 0"],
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
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("randomized v1 and v2 packets match an independent parent walk on detail reads", () => {
  const rng = random(4272);
  for (const [cap, depth] of [[5, 3], [40, 8], [40, 40]]) {
    const f = fixture(env({ HM_MAX_SPANS: String(cap), HM_MAX_TRACE_DEPTH: String(depth) }));
    try {
      const now = Date.now();
      for (let trace = 0; trace < 50; trace++) {
        // Every packet can contain roots, missing parents, cycles and
        // descendants of spans yet to arrive. All ids are distinct.
        const parents = Array.from({ length: 32 }, () => rng.next() < .15 ? null : rng.int(35));
        const odd: Span[] = [], even: SpanV2[] = [];
        parents.forEach((parent, i) => {
          if (i % 2) odd.push(v1Span(trace, i, parent, now));
          else even.push(v2Span(trace, i, parent, now));
        });
        assert.equal(ingest(f, v2(even, now), now).rejectedSpans, 0);
        assert.equal(ingest(f, v1(odd, now), now).rejectedSpans, 0);
        const page = parents.slice(0, cap);
        const visible = page.flatMap((parent, i) => {
          let next = parent;
          // A cycle never reaches a root or missing parent within depth. A
          // bounded per-span walk is independent of the reader's breadth-first pass.
          for (let steps = 1; steps <= depth; steps++) {
            if (next === null || next >= page.length)
              return [[sid(i), parent !== null && parent >= page.length]];
            next = page[next];
          }
          return [];
        });
        const detail = memoryDetail(f.store, f.scope, tid(trace));
        assert.deepEqual(detail.spans.map(s => [s.id, s.missingParent]), visible);
        assert.equal(detail.partial, visible.length < parents.length || visible.some(([, missing]) => missing));
      }
      assert.equal(f.store.memoryTraces.rows.length, 1600);
    } finally {
      f.destroy();
    }
  }
});

test("only new rows take a changed trace retention, equally for failed and healthy spans", () => {
  const f = fixture(env());
  try {
    const now = Date.now(), { policy, revision } = f.store.policy(f.scope);
    assert.equal(policy.traceHours, 168);
    const packet = (id: number) => v2([
      v2Span(id, 0, null, now),
      v2Span(id + 1, 0, null, now, { status: { code: "error" } }),
    ], now);
    ingest(f, packet(0), now);
    const change = (traceHours: number) => f.store.changeSettings(
      f.scope, revision, { ...policy, traceHours }, "Adjust trace retention",
      "operator", randomUUID(), now,
    );
    assert.equal(code(() => change(25)), "422 policy_bound");
    assert.equal(change(72).policy.traceHours, 72);
    ingest(f, packet(2), now);
    assert.deepEqual(f.store.memoryTraces.rows.map(row => row.retention_days), [7, 7, 3, 3]);
    assert.equal(f.store.one("SELECT 1 FROM spans"), undefined);
  } finally {
    f.destroy();
  }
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
      f.store.memoryTraces.rows.map(row => row.s),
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
  } finally {
    f.destroy();
    g.destroy();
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
        // Every 37th trace starts with 70 distinct routes.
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
    // Independently group every row, including high-cardinality routes.
    const all = f.store.memoryTraces.rows.map(row => ({
      trace: row.t, id: row.s, parent: row.p === "0".repeat(16) ? null : row.p,
      service: row.service, instance: row.instance, name: row.name,
      kind: row.v1_kind, otel_kind: row.kind, start: Math.round(Number(row.start) * 1000),
      duration: row.duration_us / 1000, error: row.error || null,
      status: row.status, labels: row.labels, boundary: row.boundary,
      capture_reason: row.capture_reason,
    }));
    type Row = (typeof all)[number];
    const byTrace = new Map<string, Row[]>();
    for (const row of all)
      byTrace.set(row.trace, [...(byTrace.get(row.trace) ?? []), row]);
    assert.equal(byTrace.size, 260);
    assert.ok([...byTrace.values()].some(rows =>
      new Set(rows.map(row => row.labels.route)).size >= 70));
    type Filters = Omit<
      TraceListQuery,
      "app" | "environment" | "from" | "to" | "limit" | "cursor" | "cursorId"
    >;
    const spanMatches = (s: Row, q: Filters) => {
      const labels = s.labels;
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
        (q.spanKind === undefined || s.otel_kind === q.spanKind)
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
              errors: spans.filter((s) => s.status === "error").length,
              rootName: root?.name ?? null,
              rootService: root?.service ?? null,
              services: [...new Set(spans.map((s) => s.service))].sort(),
              partial: !root,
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
        .sort((a, b) => b.start - a.start || (a.id < b.id ? 1 : -1));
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
        const page = await traceList(f.store, {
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
          const next = await traceList(f.store, {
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
        // A broad empty slice can give a short or empty page. Keep following
        // the cursor until every matching trace has been visited.
        for (const limit of [1, 9]) {
          const found: typeof expected = [];
          let at: number | undefined, id: string | undefined;
          for (let requests = 1; ; requests++) {
            assert.ok(requests <= 2 + byTrace.size, "the cursor advances");
            const next = await traceList(f.store, {
              ...f.scope, ...q, from: from - 3600000, to, limit, cursor: at, cursorId: id,
            });
            found.push(...next.data);
            if (!next.nextCursor) break;
            const [start, trace] = next.nextCursor.split(":");
            at = Number(start);
            id = trace;
          }
          assert.deepEqual(found, brute(from - 3600000, to, q), `${limit} ${JSON.stringify(q)}`);
        }
      }
    assert.ok(nonEmpty > 30, `filters selected data (${nonEmpty})`);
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
  // every packet's traces shared with the next, plus 5 spans too far ahead.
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
    assert.equal(rejected, 40);
    // The worker owns its own in-memory store. Count accepted rows via
    // summaries, which include duplicate span ids across different packets.
    const headers = { authorization: "Bearer " + f.read.token };
    const countStored = async () => {
      const query = new URLSearchParams({
        ...f.scope, from: String(now - 60000), to: String(now + 1), limit: "100",
      });
      const traces = new Map<string, number>();
      for (let page = 0; ; page++) {
        assert.ok(page < 10, "summary cursor makes progress");
        const response = await fetch(endpoint + "/v1/traces?" + query, { headers });
        assert.equal(response.status, 200);
        const result = await response.json();
        for (const row of result.data) {
          assert.ok(!traces.has(row.id));
          traces.set(row.id, row.spans);
        }
        if (!result.nextCursor) break;
        query.set("cursor", result.nextCursor);
      }
      assert.equal(traces.size, 450);
      return [...traces.values()].reduce((total, n) => total + n, 0);
    };
    assert.equal(await countStored(), 8000 - rejected);
    // Shared ids are collapsed on detail reads only.
    const detail = await fetch(endpoint + "/v1/traces/" + tid(50) + "?" + new URLSearchParams(f.scope), { headers });
    assert.equal(detail.status, 200);
    const { data } = await detail.json();
    assert.equal(data.spans.length, 10);
    assert.equal(data.resources.length, 1);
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
    assert.equal(await countStored(), 7960);
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test("the shared span quota rejects a whole trace with HTTP 200 and leaves metric points available", async t => {
  const now = Math.floor(Date.now() / 10000) * 10000 + 1000;
  t.mock.method(Date, "now", () => now);
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100", HM_MAX_APP_POINTS_PER_MINUTE: "500" }));
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const send = (trace: number, n: number) => monitor.app.inject({
      method: "POST", url: "/v1/ingest/traces",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: v2(Array.from({length: n}, (_, i) => v2Span(trace, i, null, now)), now),
    });
    const first = await send(0, 600);
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().data.rejectedSpans, 0);
    const next = await send(1, 500);
    assert.equal(next.statusCode, 200);
    assert.deepEqual(next.json().data.rejectReasons, { span_quota: 500 });
    assert.equal(next.headers["retry-after"], undefined);
    assert.equal(f.store.memoryTraces.rows.length, 600);
    assert.equal(f.store.ingestMetrics(metricBatch(now), f.credential, now).rejectedMetrics, 0);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("invalid spans cost no quota and v1 and v2 environments share the same app budget", () => {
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
    const stale = v2(Array.from({ length: 600 }, (_, i) => v2Span(7, i, null, now - 600000)), now);
    assert.deepEqual(ingest(f, stale, now).rejectReasons, { too_old: 600 });
    assert.equal(
      ingest(f, full, now, credentials.get("staging")).rejectedSpans,
      0,
    );
    const more = at("staging", v2([v2Span(1, 0, null, now)], now, 2, full));
    assert.deepEqual(
      ingest(f, more, now, credentials.get("staging")).rejectReasons,
      { span_quota: 1 },
    );
    const legacy = at("prod", v1([v1Span(2, 0, null, now)], now, 1));
    assert.deepEqual(
      ingest(f, legacy, now, credentials.get("prod")).rejectReasons,
      { span_quota: 1 },
    );
    assert.equal(f.store.memoryTraces.rows.length, 1000);
    assert.ok(f.store.memoryTraces.rows.every(row => row.environment === "staging"));
    const later = now + 20000;
    const packet = v1([v1Span(2, 1, null, later)], later, 2);
    assert.deepEqual(ingest(f, at("prod", packet), later, credentials.get("prod")).rejectReasons, {});
    assert.equal(f.store.memoryTraces.rows.at(-1)?.environment, "prod");
  } finally {
    f.destroy();
  }
});

test("diagnostics bound the payload estimate by the remaining time and the span burst", () => {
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
    const limit = f.config.maxSpansPerSecond;
    assert.equal(view.bounds.maxSpansPerSecond, limit);
    assert.equal(view.bounds.maxTracesPerMinute, limit * 60);
    assert.equal(view.budget.remainingTraceCeiling, limit * 610);
    assert.equal(view.budget.payloadBytesUpperEstimate, limit * 610 * f.config.otlpDecodedBytes);
    assert.equal(
      diagnosticView(
        f.store,
        source,
        view.desired.effectiveExpiresAt! - 1000,
      ).budget.payloadBytesUpperEstimate,
      limit * 11 * f.config.otlpDecodedBytes,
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

test("the trace detail gives every span an OpenTelemetry view and returns each resource once", () => {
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
    const detail = memoryDetail(f.store, f.scope, tid(0));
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
    f.store.memoryTraces.rows.filter(row => row.t === tid(trace)).length;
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

test("a chain deeper than HM_MAX_TRACE_DEPTH is clipped on read without affecting unrelated traces", async () => {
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
    assert.deepEqual(ack, { rejectedSpans: 0, rejectReasons: {} });
    assert.equal(t.count(0), hops);
    assert.deepEqual((await t.detail(0)).map(s => s.id),
      Array.from({ length: depth }, (_, i) => sid(i)));
    for (let i = 1; i <= 30; i++) {
      assert.equal(t.count(i), 1);
      assert.equal((await t.detail(i)).length, 1);
    }
    assert.equal((await t.detail(0)).length, depth);
    assert.equal(t.f.store.memoryTraces.rows.length, hops + 30);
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
      assert.equal(t.count(0), spans);
      if (limit) {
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
          { rejectedSpans: 0, rejectReasons: {} },
        );
        const after = await t.trace(0);
        assert.equal(after.partial, true);
        assert.equal(after.spans.length, kept + 1);
        assert.equal(t.count(0), spans + 4);
      }
    } finally {
      await t.close();
    }
  }
});

test("the list flags a missing root while detail detects cycles, depth and missing parents", async () => {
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
      { rejectedSpans: 0, rejectReasons: {} },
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
      { [tid(0)]: false, [tid(1)]: false, [tid(2)]: true, [tid(3)]: false },
    );
  } finally {
    await t.close();
  }
});

test("a shared trace stores all over-cap spans, displays the first HM_MAX_SPANS and leaves 300 unrelated traces intact", async () => {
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
    assert.deepEqual(ack, { rejectedSpans: 0, rejectReasons: {} });
    assert.equal(t.count(0), cap + over);
    const trace = await t.trace(0);
    assert.equal(trace.spans.length, cap);
    assert.equal(trace.partial, true);
    for (let i = 1; i <= 300; i++) {
      assert.equal(t.count(i), 1);
      assert.equal((await t.detail(i)).length, 1);
    }
    assert.equal(t.f.store.memoryTraces.rows.length, cap + over + 300);
  } finally {
    await t.close();
  }
});

test("duplicate span ids are collapsed in detail without affecting unrelated traces", async () => {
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
    assert.deepEqual(ack, { rejectedSpans: 0, rejectReasons: {} });
    assert.equal(t.count(0), 3);
    assert.deepEqual((await t.detail(0)).map(s => s.id), [sid(0), sid(1)]);
    for (let i = 1; i <= 20; i++) {
      assert.equal(t.count(i), 1);
      assert.equal((await t.detail(i)).length, 1);
    }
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
    // Two filters check the spans themselves, not only the root.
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
    const database = memoryDetail(f.store, f.scope, tid(7)).spans[0];
    assert.deepEqual(database.attributes, { engine: "postgresql", operation: "SELECT" });
    assert.equal(database.otel.attributes["db.system.name"], "postgres", "attribute unchanged");
    assert.deepEqual(await list({ route: "/health" }), [tid(3)]);
    const detail = memoryDetail(f.store, f.scope, tid(0)).spans[0];
    assert.deepEqual(detail.attributes, { method: "GET", route });
    assert.deepEqual(detail.otel.attributes, semconv, "attributes unchanged");
    for (const n of [1, 5, 6])
      assert.deepEqual(memoryDetail(f.store, f.scope, tid(n)).spans[0].attributes, {
        method: "GET",
        route,
      });
    // Older keys are stored under the current conventions.
    for (const n of [1, 6])
      assert.deepEqual(memoryDetail(f.store, f.scope, tid(n)).spans[0].otel.attributes, {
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
    assert.deepEqual(memoryDetail(f.store, f.scope, tid(4)).spans[0].attributes, {});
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
    const span = () => memoryDetail(f.store, f.scope, tid(11)).spans[0];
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
    const producerDetail = memoryDetail(f.store, f.scope, producerTrace).spans[0];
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
    // Equal starts are ordered by descending trace id.
    assert.deepEqual(await list({ queue: "orders" }), [tid(11), producerTrace]);
    assert.deepEqual(await list({ queue: "orders", engine: "bullmq" }), []);
    assert.deepEqual(await list({ vhost: "main", kind: "worker" }), [tid(11)]);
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
      const span = memoryDetail(f.store, f.scope, tid(trace)).spans[0];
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

test("OTLP: late parents across chunks clip depth only on detail reads", () => {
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
    // depth limit, so detail hides 10 and 11 (levels 5 and 6).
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
    assert.deepEqual(second.rejectReasons, {});
    assert.equal(f.store.memoryTraces.rows.length, 6);
    const detail = memoryDetail(f.store, f.scope, tid(0));
    assert.equal(detail.partial, true);
    assert.deepEqual(detail.spans.map(s => s.id), [sid(0), sid(1), sid(2), sid(3)]);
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
    // Only one free slot remains. Both spans in the next trace must be
    // dropped without deleting the orphan seen in the first packet.
    const second = f.store.ingestOtlpTraces(
      otlpGroup(f, [v2Span(0, 0, null, now), v2Span(0, 1, 0, now)], now),
      f.credential,
      otlpRequestState(),
      now,
    );
    assert.deepEqual(second.rejectReasons, { span_quota: 2 });
    assert.equal(f.store.memoryTraces.rows.length, 999);
    const detail = memoryDetail(f.store, f.scope, tid(0));
    assert.deepEqual(detail.spans.map(s => s.id), [sid(10)]);
    assert.equal(detail.partial, true);
  } finally {
    f.destroy();
  }
});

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
