// Size-based trace retention (#213): the trace storage ledger, its dbstat
// calibration, and oldest-first eviction per app share in maintenance.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import {
  metricStorageBudget,
  sharedFraction,
  traceStorageBudget,
} from "../src/storage-capacity.js";
import { assertLedger } from "./trace-ledger.js";
import {
  tracesPacketSchema,
  type SpanV2,
  type TracesBatchV2,
} from "../src/protocol.js";
import type { Store } from "../src/store.js";

type Fixture = ReturnType<typeof fixture>;
const hour = 3600000;
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: "test",
  HM_MAX_SPANS_PER_SECOND: "100000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
  HM_MAX_TRACES_PER_MINUTE: "60000",
  ...extra,
});

/** One SDK-like trace: an HTTP server span and `children` database spans. */
function sdkTrace(now: number, children = 1, big = false): SpanV2[] {
  const traceId = hex(16),
    root = hex(8);
  const extra: Record<string, string> = big ? { "app.note": "x".repeat(400) } : {};
  return [
    {
      traceId,
      spanId: root,
      name: "GET /orders/:id",
      kind: "server",
      start: now - 50,
      durationMs: 12.5,
      attributes: {
        "http.request.method": "GET",
        "http.route": "/orders/:id",
        "url.path": "/orders/" + Math.floor(Math.random() * 1e6),
        "url.scheme": "https",
        "http.response.status_code": 200,
        "server.address": "api.example.test",
        ...extra,
      },
      ...(big
        ? {
            events: [
              {
                name: "exception",
                time: now - 40,
                attributes: {
                  "exception.type": "Error",
                  "exception.message": "y".repeat(200),
                },
              },
            ],
          }
        : {}),
    },
    ...Array.from(
      { length: children },
      (): SpanV2 => ({
        traceId,
        spanId: hex(8),
        parentId: root,
        name: "SELECT orders",
        kind: "client",
        start: now - 45,
        durationMs: 3.2,
        attributes: {
          "db.system.name": "postgresql",
          "db.operation.name": "SELECT",
          "db.collection.name": "orders",
          ...extra,
        },
      }),
    ),
  ];
}
function source(
  f: Fixture,
  app: string,
  credential: Fixture["credential"],
) {
  const boot = randomUUID();
  let sequence = 0;
  return (spans: SpanV2[], now: number) => {
    const { metrics: _metrics, ...base } = metricBatch(now);
    void _metrics;
    const packet: TracesBatchV2 = {
      ...base,
      app,
      service: "api",
      instance: "node-1",
      boot,
      sequence: ++sequence,
      version: 2,
      resource: {
        attributes: {
          "service.name": "api",
          "service.version": "1.4.2",
          "telemetry.sdk.name": "pulserill",
        },
      },
      spans,
    };
    return f.store.ingestTraces(
      tracesPacketSchema.parse(packet) as TracesBatchV2,
      credential,
      now,
    );
  };
}
/** Bytes of the trace tables and their indexes, from dbstat. */
function physicalTraceBytes(store: Store) {
  return store.one<{ bytes: number }>(
    "SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name IN ('spans','trace_summaries','trace_gaps','span_resources'))",
  )!.bytes;
}

test("the trace ledger is an upper bound of the stored trace bytes, close enough not to evict early", () => {
  // Measured: SDK-like traces 1.26x, 400-byte attributes and an exception
  // event on every span 1.08x, 20-span traces 1.25x, traces with 20 cut
  // marks 1.24x; under eviction churn 1.22x and 1.07x.
  for (const big of [false, true]) {
    const f = fixture(env({ HM_STORAGE_SOFT_MB: "4096", HM_STORAGE_HARD_MB: "8192" }));
    try {
      const send = source(f, f.scope.app, f.credential);
      let now = Date.now() - hour;
      for (let packet = 0; packet < 20; packet++, now += 2000)
        assert.equal(
          send(
            Array.from({ length: 250 }, () => sdkTrace(now, 1, big)).flat(),
            now,
          ).rejectedSpans,
          0,
        );
      assertLedger(f.store);
      const ledger = f.store.one<{ bytes: number }>(
        "SELECT SUM(bytes) AS bytes FROM trace_storage",
      )!.bytes;
      const ratio = ledger / physicalTraceBytes(f.store);
      assert.ok(ratio >= 1 && ratio < 1.5, `big=${big}: ${ratio.toFixed(3)}`);
    } finally {
      f.destroy();
    }
  }
});

test("past an app's trace share new traces are stored, its oldest traces are evicted first and another app keeps all of its traces (#213)", async () => {
  // An 8 MiB soft budget, HM_MAX_APPS=2 and two registered apps: each app's
  // trace share is 0.9 x 8 MiB / 2 less its metric share of 0.7 x 8 MiB / 2,
  // 838,861 bytes, about 220 of these traces. The busy app
  // sends 5 traces every 2 simulated minutes for 18 hours (2,700 traces,
  // more than the whole soft budget), the quiet app one trace an hour.
  // Before #213 the busy app's packets were refused with 503
  // storage_pressure after about 15 hours, and so were the quiet app's.
  const f = fixture(
    env({ HM_STORAGE_SOFT_MB: "8", HM_STORAGE_HARD_MB: "32", HM_MAX_APPS: "2" }),
  );
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  try {
    const quiet = { app: "hotel", environment: "test" };
    f.store.register({
      ...f.store.service({ ...f.scope, service: "api" })!,
      ...quiet,
    });
    const quietRead = f.store.issue({
      role: "read",
      owner: "tests",
      scopes: [quiet],
    });
    const quietCredential = f.store.authenticate(
      "Bearer " +
        f.store.issue({
          role: "ingest",
          owner: "tests",
          scopes: [quiet],
          service: "api",
        }).token,
    );
    const busy = source(f, f.scope.app, f.credential),
      calm = source(f, quiet.app, quietCredential);
    const start = Math.floor(Date.now() / hour) * hour - 18 * hour;
    const sent: { trace: string; received: number }[] = [],
      quietTraces: string[] = [];
    let now = start,
      longestPass = 0;
    for (let minute = 0; minute < 18 * 60; minute += 2) {
      now = start + minute * 60000 + 1000;
      const traces = Array.from({ length: 5 }, () => sdkTrace(now, 1, true));
      const result = busy(traces.flat(), now);
      assert.equal(result.rejectedSpans, 0, `minute ${minute}`);
      for (const trace of traces)
        sent.push({ trace: trace[0].traceId, received: now });
      if (minute % 60 === 0) {
        const trace = sdkTrace(now);
        assert.equal(calm(trace, now).rejectedSpans, 0);
        quietTraces.push(trace[0].traceId);
      }
      // Maintenance runs every second, every 100 ms while work is pending.
      for (let pass = 0; pass < 20; pass++) {
        const started = performance.now();
        const report = f.store.cleanup(now + pass * 100);
        longestPass = Math.max(longestPass, performance.now() - started);
        if (!report.pending) break;
      }
    }
    assert.equal(f.store.storage().pressure, "normal");
    const share = traceStorageBudget(f.store, f.scope.app).budget;
    assert.equal(
      share,
      Math.floor((8 * 1048576 * sharedFraction) / 2) -
        metricStorageBudget(f.store, f.scope.app).budget,
    );
    assert.equal(share, 838861);
    // The busy app is back within its share (or holds only its last hour).
    const busyUsage = traceStorageBudget(f.store, f.scope.app).committed;
    assert.ok(busyUsage <= share, `${busyUsage} > ${share}`);
    // Its retained traces are exactly its newest ones.
    const kept = f.store
      .all<{ trace: string }>(
        "SELECT trace FROM trace_summaries WHERE app=? ORDER BY received,trace",
        f.scope.app,
      )
      .map((row) => row.trace);
    assert.ok(kept.length > 100 && kept.length < sent.length / 4, `${kept.length}`);
    const oldestKept = sent.findIndex((row) => kept.includes(row.trace));
    const newest = sent.slice(oldestKept).map((row) => row.trace);
    // Traces received at the same time are evicted in any order.
    const sameMoment = sent.filter(
      (row) => row.received === sent[oldestKept].received,
    ).length;
    assert.ok(newest.length - kept.length < sameMoment, `${newest.length} ${kept.length}`);
    assert.deepEqual(
      new Set(kept),
      new Set(newest.filter((trace) => kept.includes(trace))),
    );
    for (const trace of newest.slice(sameMoment))
      assert.ok(kept.includes(trace), `newer trace ${trace} was evicted`);
    // Spans, summaries and marks go together: no span without its summary.
    assert.equal(
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM spans s WHERE NOT EXISTS(SELECT 1 FROM trace_summaries t WHERE t.app=s.app AND t.environment=s.environment AND t.trace=s.trace)",
      )!.n,
      0,
    );
    // The quiet app lost nothing.
    assert.deepEqual(
      f.store
        .all<{ trace: string }>(
          "SELECT trace FROM trace_summaries WHERE app=? ORDER BY received",
          quiet.app,
        )
        .map((row) => row.trace),
      quietTraces,
    );
    assertLedger(f.store);
    // The capacity API says that the busy app's trace retention is shorter.
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
    const capacity = async (scope: typeof quiet, token: string) => {
      const response = await monitor!.app.inject({
        method: "GET",
        url: `/v1/capacity?${new URLSearchParams(scope)}`,
        headers: { authorization: "Bearer " + token },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data.traces;
    };
    const shortened = await capacity(f.scope, f.read.token);
    const oldest = sent[oldestKept].received;
    assert.equal(shortened.oldestRetainedAt, oldest);
    assert.equal(shortened.configuredHours, 48);
    assert.ok(shortened.effectiveHours > 1 && shortened.effectiveHours < 4);
    assert.equal(shortened.evictedTraces, sent.length - kept.length);
    assert.ok(shortened.lastEvictedAt > start);
    assert.equal(shortened.bytesPerApp, share);
    assert.equal(shortened.retainedTraces, kept.length);
    const full = await capacity(quiet, quietRead.token);
    assert.deepEqual(
      {
        evictedTraces: full.evictedTraces,
        lastEvictedAt: full.lastEvictedAt,
        effectiveHours: full.effectiveHours,
        retainedTraces: full.retainedTraces,
      },
      {
        evictedTraces: 0,
        lastEvictedAt: null,
        effectiveHours: 48,
        retainedTraces: quietTraces.length,
      },
    );
    console.log(
      `trace fill: ${sent.length} traces sent, ${kept.length} kept, longest maintenance pass ${longestPass.toFixed(1)} ms`,
    );
  } finally {
    await monitor?.close();
    f.destroy();
  }
});
