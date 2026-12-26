// Size-based trace retention (#213): the trace storage ledger, its dbstat
// calibration, and oldest-first eviction per app share in maintenance, which
// keeps failed traces for longer.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import {
  evictTraceStorage,
  metricStorageBudget,
  sharedFraction,
  storageCapacity,
  traceStorageBudget,
} from "../src/storage-capacity.js";
import { assertLedger } from "./trace-ledger.js";
import {
  tracesPacketSchema,
  type SpanV2,
  type TracesBatchV2,
} from "../src/protocol.js";
import { cutSpansPerPacket, Store } from "../src/store.js";
import { revertSchema19 } from "./schema-history.js";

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

/**
 * One app with an 8 MiB soft budget: its trace share is 1,677,721 bytes, about
 * 510 of the traces below (four times that with 32 MiB). `run` sends traces
 * two minutes apart, runs the maintenance after each packet and returns them
 * with the time they arrived.
 */
function singleApp(softMb = 8) {
  const f = fixture(
    env({ HM_STORAGE_SOFT_MB: `${softMb}`, HM_STORAGE_HARD_MB: "64", HM_MAX_APPS: "1" }),
  );
  const send = source(f, f.scope.app, f.credential);
  const maintain = (now: number) => {
    for (let pass = 0; pass < 50; pass++)
      if (!f.store.cleanup(now + pass * 100).pending) return;
    assert.fail("maintenance does not come to rest");
  };
  const fail = (spans: SpanV2[]) => {
    spans[0].status = { code: "error", message: "failed" };
    return spans;
  };
  return {
    ...f,
    send,
    fail,
    maintain,
    share: () => traceStorageBudget(f.store, f.scope.app),
    /** `perPacket` traces every two minutes from `from` to `to`; `failed(n)` fails the nth. */
    run(
      from: number,
      to: number,
      perPacket: number,
      failed: (index: number) => boolean,
    ) {
      const sent: { trace: string; received: number; failed: boolean }[] = [];
      for (let now = from; now < to; now += 120000) {
        const traces = Array.from({ length: perPacket }, (_, i) => {
          const spans = sdkTrace(now, 1, true);
          return failed(sent.length + i) ? fail(spans) : spans;
        });
        assert.equal(send(traces.flat(), now).rejectedSpans, 0);
        for (const spans of traces)
          sent.push({
            trace: spans[0].traceId,
            received: now,
            failed: !!spans[0].status,
          });
        maintain(now);
        const { committed, budget } = traceStorageBudget(f.store, f.scope.app);
        assert.ok(committed <= budget, `${committed} > ${budget}`);
      }
      return sent;
    },
    stored: () =>
      new Set(
        f.store
          .all<{ trace: string }>("SELECT trace FROM trace_summaries")
          .map((row) => row.trace),
      ),
  };
}

test("a failed trace outlasts the healthy ones of an app that fills its trace share", () => {
  const f = singleApp();
  try {
    const end = Date.now(),
      start = end - 20 * hour;
    // 1,200 traces, more than twice the share; every 25th fails.
    const sent = f.run(start, end, 2, (index) => index % 25 === 0);
    const stored = f.stored(),
      failed = sent.filter((row) => row.failed),
      healthy = sent.filter((row) => !row.failed);
    assert.deepEqual(
      failed.filter((row) => !stored.has(row.trace)),
      [],
      "every failed trace of the 20 hours is kept",
    );
    // The healthy ones are the newest, without a gap.
    const kept = healthy.filter((row) => stored.has(row.trace)),
      oldest = kept[0].received;
    assert.ok(kept.length > 400 && kept.length < 500, `${kept.length}`);
    for (const row of healthy)
      if (row.received > oldest) assert.ok(stored.has(row.trace));
    // A kept trace is whole.
    assert.equal(
      f.store.traces(f.scope, failed[0].trace)?.spans.length,
      2,
    );
    assertLedger(f.store);
    const capacity = storageCapacity(f.store, f.scope, end).traces;
    assert.equal(capacity.evictedTraces, healthy.length - kept.length);
    assert.equal(capacity.oldestRetainedAt, oldest);
    assert.equal(capacity.effectiveHours, (end - oldest) / hour);
    assert.equal(capacity.failedEffectiveHours, 20);
    // The configured trace hours still end the history of both.
    f.maintain(oldest + 48 * hour);
    const left = f.stored();
    assert.deepEqual(
      sent.filter((row) => left.has(row.trace)),
      sent.filter((row) => row.received >= oldest && stored.has(row.trace)),
    );
    assertLedger(f.store);
  } finally {
    f.destroy();
  }
});

test("failed traces beyond a fifth of the share go oldest first, during an outage and after it", () => {
  const f = singleApp();
  try {
    const end = Date.now(),
      recovery = end - 12 * hour;
    // Every trace fails for 16 hours, 960 of them: almost twice the share.
    const outage = f.run(recovery - 16 * hour, recovery, 2, () => true);
    const during = f.stored();
    assert.deepEqual(
      outage.filter((row) => during.has(row.trace)),
      outage.slice(-during.size),
      "the newest failed traces are kept, without a gap",
    );
    const { committed, budget } = f.share();
    assert.ok(committed > budget * 0.98, "the outage uses the whole share");
    assertLedger(f.store);
    // Then none fails: the healthy ones take the share but for a fifth, which
    // holds the end of the outage.
    const healthy = f.run(recovery, end, 2, () => false);
    const stored = f.stored(),
      left = outage.filter((row) => stored.has(row.trace));
    assert.deepEqual(left, outage.slice(-left.length));
    const bytes = f.store.one<{ failed: number }>(
      "SELECT kept_bytes AS failed FROM trace_storage",
    )!.failed;
    assert.ok(bytes > budget * 0.18 && bytes <= budget * 0.2, `${bytes}`);
    assert.deepEqual(
      healthy.filter((row) => stored.has(row.trace)),
      healthy.slice(-(stored.size - left.length)),
    );
    assertLedger(f.store);
  } finally {
    f.destroy();
  }
});

test("a trace that fails late is kept, and a kept trace that gets a span is recent again", () => {
  const f = singleApp();
  try {
    const end = Date.now(),
      start = end - 20 * hour;
    const [late, early, orphan] = [
      sdkTrace(start, 1, true),
      f.fail(sdkTrace(start, 1, true)),
      f.fail(sdkTrace(start, 0)),
    ];
    orphan[0].parentId = hex(8);
    assert.equal(
      f.send([...late, ...early, ...orphan], start).rejectedSpans,
      0,
    );
    const child = (of: SpanV2[], now: number): SpanV2 => ({
      traceId: of[0].traceId,
      spanId: hex(8),
      parentId: of[0].spanId,
      name: "late",
      kind: "internal",
      start: now - 10,
      durationMs: 1,
      attributes: {},
    });
    // It was healthy when stored; its failed span comes four minutes later.
    assert.equal(
      f.send(
        [{ ...child(late, start + 240000), status: { code: "error" } }],
        start + 240000,
      ).rejectedSpans,
      0,
    );
    f.run(start + 300000, end, 2, () => false);
    const kept = () =>
      f.store
        .all<{ trace: string }>("SELECT trace FROM trace_summaries WHERE kept>0")
        .map((row) => row.trace)
        .sort();
    assert.deepEqual(
      kept(),
      [late, early, orphan].map((spans) => spans[0].traceId).sort(),
    );
    assertLedger(f.store);
    // A span that arrives now: the trace is in the last hour's history, and
    // what it took of the kept part is given back.
    assert.equal(f.send([child(early, end)], end).rejectedSpans, 0);
    assert.deepEqual(kept(), [late[0].traceId, orphan[0].traceId].sort());
    assert.equal(f.store.traces(f.scope, early[0].traceId)?.spans.length, 3);
    assertLedger(f.store);
    // The missing parent is its own parent: the cut deletes the kept trace.
    f.send(
      [{ ...child(orphan, end), spanId: orphan[0].parentId, parentId: orphan[0].parentId }],
      end,
    );
    assert.deepEqual(kept(), [late[0].traceId]);
    assertLedger(f.store);
  } finally {
    f.destroy();
  }
});

test("a pass that keeps failed traces is bounded, and the last hour is never evicted for them", () => {
  const f = singleApp();
  try {
    const now = Date.now(),
      old = now - 3 * hour;
    // Without maintenance in between: old failed traces of 41 spans each,
    // then more than the whole share within the last hour.
    for (let packet = 0; packet < 5; packet++)
      assert.equal(
        f.send(
          Array.from({ length: 10 }, () => f.fail(sdkTrace(old, 40))).flat(),
          old + packet,
        ).rejectedSpans,
        0,
      );
    const recent = Array.from({ length: 6 }, (_, packet) => {
      const traces = Array.from({ length: 100 }, () =>
        sdkTrace(now - 1000, 1, true),
      );
      assert.equal(f.send(traces.flat(), now - 1000 + packet).rejectedSpans, 0);
      return traces.map((spans) => spans[0].traceId);
    }).flat();
    assertLedger(f.store);
    // The spans handled so far: a trace's once when it is kept and once more
    // when it is deleted.
    const work = () =>
      f.store.one<{ n: number }>(
        "SELECT 2*(5*10*41+6*100*2)-SUM(spans*(2-(kept>0))) AS n FROM trace_summaries",
      )!.n;
    let pending = true;
    for (let pass = 0; pending; pass++) {
      assert.ok(pass < 100, "eviction comes to rest");
      const before = work();
      pending = f.store.transaction(() =>
        evictTraceStorage(f.store, [f.scope], now, 500),
      ).pending;
      // The allowance and the rest of the trace that used it up.
      const done = work() - before;
      assert.ok(done < 500 + 41, `${done} spans in a pass`);
      assertLedger(f.store);
    }
    // The last hour alone is more than the share, so nothing older is left.
    const { committed, budget } = f.share();
    assert.ok(committed > budget);
    assert.deepEqual(f.stored(), new Set(recent));
  } finally {
    f.destroy();
  }
});

test("a pass that keeps many failed traces looks for unused resources once, not once per trace", () => {
  const f = singleApp();
  try {
    const end = Date.now(),
      old = end - 10 * hour;
    // The end of an outage: 200 small failed traces, the oldest of the app.
    assert.equal(
      f.send(
        Array.from({ length: 200 }, () => f.fail(sdkTrace(old, 0))).flat(),
        old,
      ).rejectedSpans,
      0,
    );
    // Healthy ones until the share is exceeded by the last of them: each
    // batch of the pass is then one trace or two.
    let sent = 0;
    for (;;) {
      const { committed, budget } = f.share();
      if (committed > budget) break;
      // At less than 4,000 bytes each, these fit; the last ones go singly.
      const traces = Math.min(200, Math.ceil((budget - committed + 1) / 4000));
      f.send(
        Array.from({ length: traces }, () =>
          sdkTrace(end - 2 * hour, 1, true),
        ).flat(),
        end - 2 * hour + sent,
      );
      sent += traces;
    }
    let scans = 0;
    const run = f.store.run.bind(f.store);
    f.store.run = (sql, ...params) => {
      if (sql.startsWith("DELETE FROM span_resources")) scans++;
      return run(sql, ...params);
    };
    f.store.transaction(() => evictTraceStorage(f.store, [f.scope], end, 500));
    const { committed, budget } = f.share();
    assert.ok(committed <= budget, "one pass brings the app within its share");
    assert.deepEqual(
      f.store.one(
        "SELECT SUM(kept>0) AS kept,SUM(kept=0)<? AS evicted FROM trace_summaries",
        sent,
      ),
      { kept: 200, evicted: 1 },
    );
    assert.equal(scans, 1);
    assertLedger(f.store);
  } finally {
    f.destroy();
  }
});

test("a kept trace whose last spans maintenance cuts gives back what it took of the kept part", () => {
  const f = singleApp(32);
  try {
    const end = Date.now(),
      old = end - 10 * hour;
    // Two failed traces of spans that wait for a parent, together more than
    // one packet may cut.
    const waiting = Array.from({ length: 2 }, () => {
      const [span] = f.fail(sdkTrace(old, 0));
      return { ...span, attributes: {}, parentId: hex(8) };
    });
    const orphans = cutSpansPerPacket / 2 + 100;
    for (const span of waiting)
      assert.equal(
        f.send(
          Array.from({ length: orphans }, () => ({ ...span, spanId: hex(8) })),
          old,
        ).rejectedSpans,
        0,
      );
    for (let packet = 0; f.share().committed <= f.share().budget; packet++)
      f.send(
        Array.from({ length: 100 }, () =>
          sdkTrace(end - 2 * hour, 1, true),
        ).flat(),
        end - 2 * hour + packet,
      );
    f.maintain(end);
    const kept = () =>
      f.store.one<{ traces: number; spans: number; charged: number }>(
        "SELECT COUNT(*) AS traces,COALESCE(SUM(spans),0) AS spans,(SELECT kept_bytes FROM trace_storage) AS charged FROM trace_summaries WHERE kept>0",
      )!;
    assert.equal(kept().spans, 2 * orphans);
    assertLedger(f.store);
    // Each missing parent arrives as its own parent.
    f.send(
      waiting.map((span) => ({
        ...span,
        spanId: span.parentId,
        start: end - 10,
      })),
      end,
    );
    assert.equal(kept().traces, 1, "the packet leaves one to maintenance");
    f.maintain(end + 1000);
    assert.deepEqual(kept(), { traces: 0, spans: 0, charged: 0 });
    assertLedger(f.store);
  } finally {
    f.destroy();
  }
});

test("schema 19 keeps the failed traces that an existing schema 18 database holds", () => {
  const f = singleApp();
  try {
    const end = Date.now(),
      start = end - 20 * hour;
    const failed = f.fail(sdkTrace(start, 1, true));
    f.send([...failed, ...sdkTrace(start, 1, true)], start);
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19);
    old.close();
    const store = new Store(f.config);
    try {
      assertLedger(store);
      const send = source({ ...f, store }, f.scope.app, f.credential),
        at = end - 2 * hour;
      for (let packet = 0; packet < 6; packet++)
        assert.equal(
          send(
            Array.from({ length: 100 }, () => sdkTrace(at, 1, true)).flat(),
            at + packet,
          ).rejectedSpans,
          0,
        );
      for (let pass = 0; store.cleanup(end + pass * 100).pending; pass++)
        assert.ok(pass < 100, "maintenance comes to rest");
      assert.ok(storageCapacity(store, f.scope, end).traces.evictedTraces > 1);
      assert.equal(store.traces(f.scope, failed[0].traceId)?.spans.length, 2);
      assertLedger(store);
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});
