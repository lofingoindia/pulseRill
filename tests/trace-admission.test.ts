// Per-trace admission under the trace quotas (#181) and the visibility of
// what they drop (#224): a protocol v2 or OTLP trace is admitted or refused
// whole, a refused trace stays refused in later packets and minutes, an
// admitted trace keeps its late spans, and the drops are counted, logged and
// reported in /v1/capacity.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { fixture, metricBatch } from "./fixture.js";
import { revertSchema17, revertSchema18, revertSchema19 } from "./schema-history.js";
import { encode, otlpRequest, otlpSpan } from "./otlp-encode.js";
import {
  refusedTraceLimit,
  refusedTraceScopeLimit,
  Store,
} from "../src/store.js";
import { storageCapacity } from "../src/storage-capacity.js";
import { createMonitor } from "../src/server.js";
import {
  tracesPacketSchema,
  type Span,
  type SpanV2,
} from "../src/protocol.js";

type Fixture = ReturnType<typeof fixture>;
const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: "test",
  HM_REQUESTS_PER_MINUTE: "1000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
  ...extra,
});
const tid = (n: number) => (n + 1).toString(16).padStart(32, "0");
const sid = (n: number) => (n + 1).toString(16).padStart(16, "0");
const minuteMs = 60000,
  hourMs = 3600000;
/** A time 1 s into the minute before the current one, so every later minute used is not in the future. */
const startOfMinute = () =>
  Math.floor(Date.now() / minuteMs) * minuteMs - 10 * minuteMs + 1000;
const span = (
  trace: number,
  id: number,
  parent: number | null,
  now: number,
): SpanV2 => ({
  traceId: tid(trace),
  spanId: sid(id),
  ...(parent === null ? {} : { parentId: sid(parent) }),
  name: `op ${id}`,
  kind: "internal",
  start: now - 1000,
  durationMs: 1,
});
/** A trace: a root (span 0) and `children` spans below it. */
const trace = (n: number, children: number, now: number) => [
  span(n, 0, null, now),
  ...Array.from({ length: children }, (_, i) => span(n, i + 1, 0, now)),
];
function identity(now: number, sequence: number, boot: string) {
  const { metrics: _metrics, ...base } = metricBatch(now);
  void _metrics;
  return { ...base, service: "api", instance: "node-1", boot, sequence };
}
function sender(f: Fixture) {
  const boot = randomUUID();
  let sequence = 0;
  const packet = (spans: SpanV2[], now: number) => ({
    ...identity(now, ++sequence, boot),
    version: 2 as const,
    resource: { attributes: { "service.name": "api" } },
    spans,
  });
  return {
    packet,
    ingest: (body: ReturnType<typeof packet>, now: number) =>
      f.store.ingestTraces(tracesPacketSchema.parse(body), f.credential, now),
    send: (spans: SpanV2[], now: number) =>
      f.store.ingestTraces(
        tracesPacketSchema.parse(packet(spans, now)),
        f.credential,
        now,
      ).rejectReasons,
  };
}
/** An OTLP resource group, in the fixture's scope or another (`at`). */
function otlp(
  f: Fixture,
  spans: SpanV2[],
  now: number,
  at = { environment: f.scope.environment, credential: f.credential },
) {
  return f.store.ingestOtlpTraces(
    {
      app: f.scope.app,
      environment: at.environment,
      service: "api",
      instance: "node-1",
      resource: { attributes: { "service.name": "api" } },
      spans,
    },
    at.credential,
    { charged: new Set(), stored: 0, inserted: new Set() },
    now,
  );
}
/** Another environment of the fixture's app, with an ingest credential. */
function environment(f: Fixture, name: string) {
  f.store.register({
    app: f.scope.app,
    environment: name,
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
    scopes: [{ app: f.scope.app, environment: name }],
    service: "api",
  });
  return {
    environment: name,
    credential: f.store.authenticate("Bearer " + issued.token),
  };
}
/** The refused trace ids the collector remembers for an environment. */
const remembered = (f: Fixture, environment = f.scope.environment) =>
  (
    f.store as unknown as {
      refusedTraces: Map<string, Map<string, unknown>>;
    }
  ).refusedTraces.get(JSON.stringify([f.scope.app, environment]))?.size ?? 0;
/** `count` distinct new trace roots from trace `from`, refused by OTLP. */
function flood(
  f: Fixture,
  from: number,
  count: number,
  now: number,
  at?: Parameters<typeof otlp>[3],
) {
  for (let first = from; first < from + count; first += 1000) {
    const size = Math.min(1000, from + count - first);
    assert.deepEqual(
      otlp(
        f,
        Array.from({ length: size }, (_, i) => span(first + i, 0, null, now)),
        now,
        at,
      ).rejectReasons,
      { trace_quota: size },
    );
  }
}
const storedSpans = (f: Fixture, n: number) =>
  f.store.one<{ count: number }>(
    "SELECT COUNT(*) AS count FROM spans WHERE trace=?",
    tid(n),
  )!.count;
/** Stored spans whose parent is not stored: fragments of a trace. */
const orphans = (f: Fixture) =>
  f.store.one<{ count: number }>(
    "SELECT COUNT(*) AS count FROM spans s WHERE s.parent IS NOT NULL AND NOT EXISTS(SELECT 1 FROM spans p WHERE p.app=s.app AND p.environment=s.environment AND p.trace=s.trace AND p.id=s.parent)",
  )!.count;
const charged = (f: Fixture, minute: number) =>
  f.store
    .all<{ trace: string }>(
      "SELECT trace FROM trace_quota WHERE bucket=? ORDER BY trace",
      minute,
    )
    .map((row) => row.trace);
const rejects = (f: Fixture) =>
  f.store.all<{ reason: string; spans: number; traces: number }>(
    "SELECT reason,SUM(spans) AS spans,SUM(traces) AS traces FROM span_rejects GROUP BY reason ORDER BY reason",
  );

test("#181: a trace refused at the minute quota stays refused, so its child packet in the next minute (quota free) leaves no fragment", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "2" }));
  try {
    const now = startOfMinute(),
      { send } = sender(f);
    assert.deepEqual(send([...trace(0, 0, now), ...trace(1, 0, now)], now), {});
    // The parent packet of trace 2 meets the full minute: refused whole,
    // answered 200 (a 429 makes the SDK replay it minutes later).
    assert.deepEqual(send([span(2, 0, null, now)], now), { trace_quota: 1 });
    // Next minute, quota free: the child of trace 2 is still refused, while
    // a new trace is admitted.
    const next = now + minuteMs;
    assert.deepEqual(
      send([span(2, 1, 0, next), ...trace(3, 1, next)], next),
      { trace_quota: 1 },
    );
    assert.equal(storedSpans(f, 2), 0);
    assert.equal(storedSpans(f, 3), 2);
    assert.equal(orphans(f), 0);
    assert.deepEqual(charged(f, next - 1000), [tid(3)]);
  } finally {
    f.destroy();
  }
});

test("#181: a trace admitted in one minute keeps its late spans in a full next minute and is not charged twice", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "2" }));
  try {
    const now = startOfMinute(),
      { send } = sender(f);
    assert.deepEqual(send([span(0, 0, null, now)], now), {});
    const next = now + minuteMs;
    assert.deepEqual(send([...trace(1, 0, next), ...trace(2, 0, next)], next), {});
    assert.deepEqual(send([span(0, 1, 0, next), span(0, 2, 1, next)], next), {});
    assert.equal(storedSpans(f, 0), 3);
    assert.deepEqual(charged(f, now - 1000), [tid(0)]);
    assert.deepEqual(charged(f, next - 1000), [tid(1), tid(2)]);
    assert.equal(orphans(f), 0);
  } finally {
    f.destroy();
  }
});

test("#181: a packet over the minute quota stores admitted traces whole and refuses new ones whole; an identical replay returns the same ack and stores nothing", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "4" }));
  try {
    const now = startOfMinute(),
      { send, packet, ingest } = sender(f);
    assert.deepEqual(
      send([span(0, 0, null, now), span(10, 0, null, now), span(11, 0, null, now)], now),
      {},
    );
    // Trace 0 is admitted; trace 1 takes the last place of the minute;
    // traces 2 and 3 are new past the quota.
    const mixed = packet(
      [
        span(0, 1, 0, now),
        ...trace(1, 1, now),
        // A child before its parent: refused with it.
        span(2, 1, 0, now),
        span(2, 0, null, now),
        span(2, 2, 0, now),
        span(3, 0, null, now),
      ],
      now,
    );
    const first = ingest(mixed, now);
    assert.equal(first.duplicate, false);
    assert.equal(first.rejectedSpans, 4);
    assert.deepEqual(first.rejectReasons, { trace_quota: 4 });
    const spans = () =>
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count;
    assert.equal(spans(), 6);
    const replay = ingest(mixed, now + 5000);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.rejectedSpans, 4);
    assert.deepEqual(replay.rejectReasons, { trace_quota: 4 });
    assert.equal(spans(), 6);
    assert.equal(storedSpans(f, 0), 2);
    assert.equal(storedSpans(f, 1), 2);
    assert.equal(storedSpans(f, 2) + storedSpans(f, 3), 0);
    // Counted once: four spans, two whole traces.
    assert.deepEqual(rejects(f), [{ reason: "trace_quota", spans: 4, traces: 2 }]);
  } finally {
    f.destroy();
  }
});

test("#181: OTLP refuses a new trace whole past the minute quota, keeps refusing its late spans, and never throws a retryable 429", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "1" }));
  try {
    const now = startOfMinute();
    assert.deepEqual(
      otlp(f, [...trace(0, 0, now), ...trace(1, 2, now)], now).rejectReasons,
      { trace_quota: 3 },
    );
    // Nothing of this group is stored: still answered, not thrown.
    assert.deepEqual(otlp(f, trace(2, 0, now), now).rejectReasons, {
      trace_quota: 1,
    });
    const next = now + minuteMs;
    assert.deepEqual(
      otlp(f, [span(1, 9, 0, next), ...trace(3, 0, next)], next).rejectReasons,
      { trace_quota: 1 },
    );
    // The admitted trace keeps its late span in the full next minute.
    assert.deepEqual(otlp(f, [span(0, 1, 0, next)], next).rejectReasons, {});
    assert.equal(storedSpans(f, 1), 0);
    assert.equal(storedSpans(f, 0), 2);
    assert.equal(orphans(f), 0);
    assert.deepEqual(rejects(f), [{ reason: "trace_quota", spans: 5, traces: 2 }]);
  } finally {
    f.destroy();
  }
});

test("#181: over HTTP an OTLP request past the trace quota is 200 with partial_success counting whole traces, without Retry-After", async () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "1" }));
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const now = Date.now();
    const traceOf = () => {
      const root = otlpSpan(now);
      return [
        root,
        otlpSpan(now, { traceId: root.traceId, parentSpanId: root.spanId }),
      ];
    };
    const post = (spans: ReturnType<typeof otlpSpan>[]) =>
      monitor.app.inject({
        method: "POST",
        url: "/v1/traces",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + f.ingest.token,
        },
        payload: encode(
          otlpRequest([
            {
              resource: {
                "service.namespace": "restaurant",
                "deployment.environment.name": "test",
                "service.name": "api",
              },
              spans,
            },
          ]),
          "json",
        ),
      });
    const response = await post([...traceOf(), ...traceOf(), ...traceOf()]);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["retry-after"], undefined);
    assert.deepEqual(response.json(), {
      partialSuccess: {
        rejectedSpans: "4",
        errorMessage:
          "4 of 6 spans rejected: trace_quota 4 (over HM_MAX_TRACES_PER_MINUTE)",
      },
    });
    // A request that stores nothing is answered the same way, not with a
    // retryable 429 (unless a new minute began in between).
    const refused = await post(traceOf());
    assert.equal(refused.statusCode, 200, refused.body);
    if (Math.floor(Date.now() / minuteMs) === Math.floor(now / minuteMs))
      assert.equal(refused.json().partialSuccess.rejectedSpans, "2");
    assert.equal(orphans(f), 0);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("#181: a full span window refuses new traces whole and remembers them; admitted traces keep entering up to twice the window", () => {
  // A 1000-span window.
  const f = fixture(env({ HM_MAX_SPANS_PER_SECOND: "100" }));
  try {
    const now = Math.floor(Date.now() / 10000) * 10000 - 60000 + 1000,
      { send } = sender(f);
    const windowSpans = (at: number) =>
      f.store.one<{ spans: number }>(
        "SELECT spans FROM span_quota WHERE bucket=?",
        Math.floor(at / 10000) * 10000,
      )?.spans ?? 0;
    assert.deepEqual(send(trace(0, 599, now), now), {});
    // Trace 1 starts with room: admitted whole, past the window.
    assert.deepEqual(send(trace(1, 499, now), now), {});
    assert.equal(windowSpans(now), 1100);
    // Full: a new trace is refused whole.
    assert.deepEqual(send(trace(2, 9, now), now), { span_quota: 10 });
    // Admitted trace 0 fills up to twice the window, then is cut off span by
    // span (not remembered).
    const more = (from: number, n: number, at: number) =>
      Array.from({ length: n }, (_, i) => span(0, from + i, 0, at));
    assert.deepEqual(send(more(600, 900, now), now), {});
    assert.equal(windowSpans(now), 2000);
    assert.deepEqual(send(more(1500, 5, now), now), { span_quota: 5 });
    // The next window: trace 0 continues, trace 2 stays refused.
    const later = now + 10000;
    assert.deepEqual(
      send([...more(1500, 5, later), span(2, 20, 0, later)], later),
      { span_quota: 1 },
    );
    assert.equal(storedSpans(f, 0), 1505);
    assert.equal(storedSpans(f, 2), 0);
    assert.equal(orphans(f), 0);
    assert.deepEqual(rejects(f), [{ reason: "span_quota", spans: 16, traces: 1 }]);
  } finally {
    f.destroy();
  }
});

test("#181: a scope's refused trace ids are bounded by count and forgotten after the span age", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "1" }));
  try {
    const now = startOfMinute();
    assert.deepEqual(otlp(f, trace(0, 0, now), now).rejectReasons, {});
    const count = refusedTraceScopeLimit + 2000;
    flood(f, 1, count, now);
    assert.equal(remembered(f), refusedTraceScopeLimit);
    // The oldest ids were forgotten, the newest are remembered: in the next
    // minute (quota free) the first refused trace is admitted, the last not.
    const next = now + minuteMs;
    assert.deepEqual(
      otlp(f, [span(count, 1, 0, next), span(1, 1, 0, next)], next)
        .rejectReasons,
      { trace_quota: 1 },
    );
    assert.equal(storedSpans(f, 1), 1);
    // Past their age (OTLP: HM_OTLP_MAX_SPAN_AGE_SECONDS after the last
    // refused span) they are forgotten too: one refusal then keeps only
    // itself and the ids refused since.
    const late = next + hourMs + minuteMs;
    assert.deepEqual(
      otlp(f, [...trace(count + 1, 0, late), ...trace(count + 2, 0, late)], late)
        .rejectReasons,
      { trace_quota: 1 },
    );
    assert.equal(remembered(f), 1);
  } finally {
    f.destroy();
  }
});

test("#181: a refused trace is remembered for its path's maximum span age, refreshed by its later spans: OTLP for HM_OTLP_MAX_SPAN_AGE_SECONDS, v2 for 5 minutes", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "1" }));
  try {
    // Two hours back, so every later time used is in the past.
    const now = startOfMinute() - 2 * hourMs,
      { send } = sender(f);
    assert.deepEqual(otlp(f, trace(0, 0, now), now).rejectReasons, {});
    assert.deepEqual(otlp(f, trace(1, 0, now), now).rejectReasons, {
      trace_quota: 1,
    });
    assert.deepEqual(send(trace(2, 0, now), now), { trace_quota: 1 });
    // A v2 refusal lasts the v2 span age, 5 minutes after its last span.
    const v2Later = now + 4 * minuteMs;
    assert.deepEqual(send([span(2, 1, 0, v2Later)], v2Later), { trace_quota: 1 });
    // 6 minutes later, quota free: a late OTLP child of trace 1 is still
    // refused; a span too old to accept is reported as too_old.
    const later = now + 6 * minuteMs;
    assert.deepEqual(
      otlp(
        f,
        [
          span(1, 1, 0, later),
          { ...span(1, 2, 0, later), start: later - 2 * hourMs },
        ],
        later,
      ).rejectReasons,
      { too_old: 1, trace_quota: 1 },
    );
    // The v2 refusal is forgotten 5 minutes after its last span.
    const v2Forgotten = v2Later + 5 * minuteMs + 1000;
    assert.deepEqual(send([span(2, 2, 0, v2Forgotten)], v2Forgotten), {});
    // The OTLP child refreshed its refusal: 59 minutes on, past an hour from
    // the root, another child is refused; an hour after the last refused
    // span the id is forgotten.
    const refreshed = later + 59 * minuteMs;
    assert.deepEqual(otlp(f, [span(1, 3, 0, refreshed)], refreshed).rejectReasons, {
      trace_quota: 1,
    });
    const forgotten = refreshed + hourMs + 1000;
    assert.deepEqual(otlp(f, [span(1, 4, 0, forgotten)], forgotten).rejectReasons, {});
    assert.equal(storedSpans(f, 1), 1);
    assert.equal(storedSpans(f, 2), 1);
  } finally {
    f.destroy();
  }
});

test("#181: refused trace ids are bounded per app and environment: a flood in one scope evicts only its own, and all scopes share refusedTraceLimit", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "1" }));
  try {
    const now = startOfMinute(),
      prod = environment(f, "prod");
    assert.deepEqual(otlp(f, trace(0, 0, now), now).rejectReasons, {});
    assert.deepEqual(otlp(f, trace(1, 0, now), now).rejectReasons, {
      trace_quota: 1,
    });
    // Another environment refuses more distinct ids than its limit (an
    // overload, or a flood of made-up ids).
    flood(f, 10, refusedTraceScopeLimit + 2000, now, prod);
    // Next minute, quota free: trace 1's late child is still refused, and
    // a new trace takes the minute's quota.
    const next = now + minuteMs;
    assert.deepEqual(
      otlp(f, [span(1, 1, 0, next), ...trace(5, 0, next)], next).rejectReasons,
      { trace_quota: 1 },
    );
    assert.equal(orphans(f), 0);
    assert.equal(remembered(f, "prod"), refusedTraceScopeLimit);
    assert.equal(remembered(f), 1);
    // More scopes holding ids share refusedTraceLimit equally: with five,
    // each keeps at most a fifth, its newest ids, and the small scope keeps
    // its one.
    let first = 100000;
    const more = ["e2", "e3", "e4"].map((name) => environment(f, name));
    for (const at of more) {
      flood(f, first, refusedTraceScopeLimit, next, at);
      first += refusedTraceScopeLimit;
    }
    const share = refusedTraceLimit / 5;
    for (const name of ["prod", "e2", "e3", "e4"])
      assert.equal(remembered(f, name), share, name);
    assert.equal(remembered(f), 1);
    const last = next + minuteMs;
    assert.deepEqual(
      otlp(f, [span(first - 1, 1, 0, last)], last, more[2]).rejectReasons,
      { trace_quota: 1 },
    );
    assert.deepEqual(otlp(f, [span(1, 2, 0, last)], last).rejectReasons, {
      trace_quota: 1,
    });
    assert.equal(orphans(f), 0);
  } finally {
    f.destroy();
  }
});

test("#224: a refusal rolled back with its transaction is forgotten, so the retry counts the trace once and the warning comes after the commit", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "1" }));
  const warnings: Record<string, unknown>[] = [];
  f.store.warn = (fields) => warnings.push(fields as Record<string, unknown>);
  try {
    const now = startOfMinute(),
      { packet, ingest } = sender(f);
    assert.deepEqual(ingest(packet(trace(0, 0, now), now), now).rejectReasons, {});
    // A group commit that rolls back after the packet refused trace 1 (a
    // failed COMMIT, or a later packet that aborts the transaction).
    const body = packet(trace(1, 1, now), now);
    assert.throws(
      () =>
        f.store.transaction(() => {
          assert.deepEqual(ingest(body, now).rejectReasons, { trace_quota: 2 });
          throw new Error("group commit rolled back");
        }),
      /group commit rolled back/,
    );
    assert.deepEqual(rejects(f), []);
    assert.equal(remembered(f), 0);
    // Nor is the scope it created left behind, empty, to take a share of
    // refusedTraceLimit.
    assert.equal(
      (f.store as unknown as { refusedTraces: Map<string, unknown> })
        .refusedTraces.size,
      0,
    );
    assert.equal(warnings.length, 0);
    // The SDK retries the identical packet: refused and counted once.
    assert.deepEqual(ingest(body, now).rejectReasons, { trace_quota: 2 });
    assert.deepEqual(rejects(f), [{ reason: "trace_quota", spans: 2, traces: 1 }]);
    assert.equal(warnings.length, 1);
    assert.deepEqual([warnings[0].spans, warnings[0].traces], [2, 1]);
    // Within one group commit a later packet sees the refusal of an earlier
    // one and does not count the trace again.
    f.store.transaction(() => {
      assert.deepEqual(ingest(packet(trace(2, 0, now), now), now).rejectReasons, {
        trace_quota: 1,
      });
      assert.deepEqual(
        ingest(packet([span(2, 1, 0, now)], now), now).rejectReasons,
        { trace_quota: 1 },
      );
    });
    assert.deepEqual(rejects(f), [{ reason: "trace_quota", spans: 4, traces: 2 }]);
  } finally {
    f.destroy();
  }
});

test("a throwing post-commit step (here the drop warning's logger) neither fails the committed ingest nor skips the steps after it", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "1" }));
  const logged: Record<string, unknown>[] = [];
  f.store.warn = (fields) => {
    logged.push(fields as Record<string, unknown>);
    throw new Error("logger down");
  };
  try {
    const now = startOfMinute(),
      { send } = sender(f);
    // Trace 0 is admitted, trace 1 refused: the drop warning throws after
    // the commit, and so does the report of that failure.
    assert.deepEqual(send(trace(0, 1, now), now), {});
    assert.deepEqual(send(trace(1, 0, now), now), { trace_quota: 1 });
    assert.equal(storedSpans(f, 0), 2);
    assert.deepEqual(rejects(f), [{ reason: "trace_quota", spans: 1, traces: 1 }]);
    assert.equal(remembered(f), 1);
    assert.deepEqual(
      logged.map((fields) => fields.code),
      ["trace_quota_drops", "post_commit_step_failed"],
    );
    // Past trace 1's memory (5 minutes), another refusal: its warning throws
    // first, and the trim that runs after it still forgets trace 1.
    const later = now + 6 * minuteMs;
    assert.deepEqual(send(trace(2, 0, later), later), {});
    assert.deepEqual(send(trace(3, 0, later), later), { trace_quota: 1 });
    assert.equal(storedSpans(f, 2), 1);
    assert.deepEqual(rejects(f), [{ reason: "trace_quota", spans: 2, traces: 2 }]);
    assert.equal(remembered(f), 1);
  } finally {
    f.destroy();
  }
});

test("#224: drops are counted per reason with whole traces, reported in /v1/capacity by hour, and warned at most once a minute per scope and reason", async () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "2" }));
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const warnings: { fields: Record<string, unknown>; message: string }[] = [];
  const warn = monitor.app.log.warn;
  monitor.app.log.warn = ((fields: Record<string, unknown>, message: string) => {
    warnings.push({ fields, message });
  }) as typeof warn;
  try {
    const hour = Math.floor(Date.now() / hourMs) * hourMs,
      earlier = hour - hourMs + 1000,
      now = Math.min(hour + 1000, Date.now()),
      { send } = sender(f);
    // The earlier hour: two admitted traces, then two refused (3 spans) and
    // a span dropped on its own.
    assert.deepEqual(send([...trace(0, 0, earlier), ...trace(7, 0, earlier)], earlier), {});
    assert.deepEqual(
      send(
        [
          { ...span(1, 5, null, earlier), start: earlier - 400000 },
          ...trace(1, 1, earlier),
          span(2, 0, null, earlier),
        ],
        earlier,
      ),
      { too_old: 1, trace_quota: 3 },
    );
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].fields, {
      code: "trace_quota_drops",
      app: "restaurant",
      environment: "test",
      reason: "trace_quota",
      spans: 3,
      traces: 2,
    });
    assert.match(warnings[0].message, /^dropped 3 spans \(2 whole traces\) of restaurant\/test over HM_MAX_TRACES_PER_MINUTE/);
    // Within the minute: counted, not warned again; a minute later the
    // warning carries the drops since the last one.
    assert.deepEqual(send([span(1, 7, 0, earlier + 1000)], earlier + 1000), {
      trace_quota: 1,
    });
    assert.equal(warnings.length, 1);
    const later = earlier + minuteMs + 1000;
    assert.deepEqual(send([...trace(3, 0, later), ...trace(8, 0, later)], later), {});
    assert.equal(warnings.length, 1);
    assert.deepEqual(send(trace(6, 0, later), later), { trace_quota: 1 });
    assert.equal(warnings.length, 2);
    assert.deepEqual(
      [warnings[1].fields.spans, warnings[1].fields.traces],
      [2, 1],
    );
    // The current hour: one more refused trace.
    assert.deepEqual(send([...trace(4, 2, now), ...trace(9, 0, now)], now), {});
    assert.deepEqual(send(trace(5, 1, now), now), { trace_quota: 2 });
    const response = await monitor.app.inject({
      url: `/v1/capacity?${new URLSearchParams(f.scope)}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, 200, response.body);
    const expected = {
      windowHours: 24,
      spans: 8,
      traces: 4,
      reasons: {
        too_old: { spans: 1, traces: 0 },
        trace_quota: { spans: 7, traces: 4 },
      },
      hourly: [
        { hour: hour - hourMs, spans: 6, traces: 3 },
        { hour, spans: 2, traces: 1 },
      ],
    };
    assert.deepEqual(response.json().data.traces.dropped, expected);
    // A day later the earlier hour has left the window.
    assert.deepEqual(
      storageCapacity(f.store, f.scope, hour + 23 * hourMs + 1000).traces
        .dropped.hourly,
      [{ hour, spans: 2, traces: 1 }],
    );
  } finally {
    monitor.app.log.warn = warn;
    await monitor.close();
    f.destroy();
  }
});

test("v1 trace packets keep the atomic per-packet quota", () => {
  const f = fixture(env({ HM_MAX_TRACES_PER_MINUTE: "2" }));
  try {
    const now = startOfMinute(),
      boot = randomUUID();
    const v1Span = (n: number, id: number, parent: number | null, at: number): Span => ({
      traceId: tid(n),
      spanId: sid(id),
      ...(parent === null ? {} : { parentId: sid(parent) }),
      name: "internal.operation",
      kind: "internal",
      start: at - 1000,
      durationMs: 1,
      attributes: {},
    });
    const v1 = (spans: Span[], at: number, sequence: number) =>
      f.store.ingestTraces(
        tracesPacketSchema.parse({ ...identity(at, sequence, boot), spans }),
        f.credential,
        at,
      );
    const code = (work: () => unknown) => {
      try {
        work();
        return "ok";
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    assert.equal(
      code(() => v1([v1Span(0, 0, null, now), v1Span(2, 0, null, now)], now, 1)),
      "ok",
    );
    assert.equal(
      code(() => v1([v1Span(0, 1, 0, now), v1Span(1, 0, null, now)], now, 2)),
      "trace_quota",
    );
    assert.equal(storedSpans(f, 0), 1);
    // A v1 trace is charged again in a later minute, as before.
    const next = now + minuteMs;
    assert.equal(
      code(() => v1([v1Span(1, 0, null, next), v1Span(3, 0, null, next)], next, 3)),
      "ok",
    );
    assert.equal(
      code(() => v1([v1Span(0, 1, 0, next)], next, 4)),
      "trace_quota",
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM span_rejects")!.count,
      0,
    );
  } finally {
    f.destroy();
  }
});

test("schema 17 adds the refused-trace count to span_rejects on an existing schema 16 database", () => {
  const f = fixture(env());
  try {
    const now = Date.now();
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17);
    old
      .prepare("INSERT INTO span_rejects VALUES(?,?,?,?,?,?)")
      .run(f.scope.app, f.scope.environment, "api", Math.floor(now / hourMs) * hourMs, "too_old", 3);
    old.close();
    const store = new Store(f.config);
    try {
      assert.equal(store.db.pragma("user_version", { simple: true }), 19);
      assert.deepEqual(
        store.all("SELECT reason,spans,traces FROM span_rejects"),
        [{ reason: "too_old", spans: 3, traces: 0 }],
      );
      assert.deepEqual(storageCapacity(store, f.scope, now).traces.dropped.reasons, {
        too_old: { spans: 3, traces: 0 },
      });
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

test("schema 18 drops the receipts' sequence gap and keeps the receipts: a packet stored before the upgrade still replays", () => {
  const f = fixture(env());
  try {
    const packet = metricBatch();
    assert.equal(f.store.ingestMetrics(packet, f.credential).duplicate, false);
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18);
    old.close();
    const store = new Store(f.config);
    try {
      assert.ok(
        !store
          .all<{ name: string }>("PRAGMA table_info(receipts)")
          .some((column) => column.name === "gap"),
      );
      assert.equal(store.ingestMetrics(packet, f.credential).duplicate, true);
      assert.throws(
        () => store.ingestMetrics({ ...packet, end: packet.end - 1 }, f.credential),
        /batch_conflict/,
      );
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});
