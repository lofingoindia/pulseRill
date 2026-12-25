import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.js";
import { evaluateHealth, serviceEvidence } from "../src/health.js";
import type { State } from "../src/store.js";
import type { Metric, HealthStatus } from "../src/protocol.js";

function observers(type: "worker" | "redis") {
  const f = fixture(),
    service = "observer";
  const source = {
    ...f.scope,
    service,
    type,
    displayName: "Observers",
    metricNames:
      type === "worker"
        ? ["worker.backlog", "worker.oldest_due_seconds"]
        : ["redis.subscriber_ready"],
    labels: { stage: ["a", "b"] },
    dependencies: [],
    expectedCadenceSeconds: 60,
  };
  f.store.register(source);
  const issued = f.store.issue({
      role: "ingest",
      owner: "observer-test",
      scopes: [f.scope],
      service,
    }),
    credential = f.store.authenticate("Bearer " + issued.token);
  const now = Date.now() - 10;
  const measure = (instance: string, end: number, metrics: Metric[]) => {
    const packet = {
      version: 1 as const,
      ...f.scope,
      service,
      instance,
      boot: randomUUID(),
      sequence: 1,
      start: Math.max(Math.floor(end / 60000) * 60000, end - 1000),
      end,
    };
    f.store.ingestMetrics({ ...packet, metrics }, credential, end);
    return packet;
  };
  /** Metrics and the heartbeat that goes with them. */
  const report = (
    instance: string,
    end: number,
    metrics: Metric[],
    status: HealthStatus = "Healthy",
    reason = "process_alive",
  ) => {
    const packet = measure(instance, end, metrics);
    f.store.ingestHeartbeat(
      {
        ...packet,
        start: end,
        status,
        reason,
        dependencies: [],
        capabilities:
          type === "redis"
            ? [
                {
                  name: "subscriber_readiness",
                  state: "available" as const,
                  source: "client" as const,
                },
              ]
            : [],
      },
      credential,
      end,
    );
  };
  return {
    f,
    now,
    measure,
    report,
    evidence: () =>
      serviceEvidence(f.store, f.store.service(source)!, now + 10),
  };
}
const worker = (backlog: number, age: number, stage = "a"): Metric[] => [
  { name: "worker.backlog", value: backlog, labels: { stage } },
  { name: "worker.oldest_due_seconds", value: age, labels: { stage } },
];

test("a newer healthy observer cannot mask another fresh overdue worker or missing Redis subscriber", () => {
  const w = observers("worker"),
    r = observers("redis");
  try {
    w.report("bad", w.now - 1000, worker(3, 3600));
    w.report("healthy", w.now, worker(0, 0));
    assert.equal(w.evidence().candidate, "Degraded");
    assert.equal(w.evidence().reason, "worker_backlog_overdue");
    assert.equal(w.evidence().signals.backlog, 3);
    assert.equal(w.evidence().signals.oldestDueSeconds, 3600);
    r.report("bad", r.now - 1000, [
      { name: "redis.subscriber_ready", value: 0, labels: {} },
    ]);
    r.report("healthy", r.now, [
      { name: "redis.subscriber_ready", value: 1, labels: {} },
    ]);
    assert.equal(r.evidence().candidate, "Degraded");
    assert.equal(r.evidence().reason, "redis_subscriber_missing");
  } finally {
    w.f.destroy();
    r.f.destroy();
  }
});

test("worker backlog and age never cross observer, stage or measured-interval identities", () => {
  const w = observers("worker");
  try {
    w.report("age-only", w.now, worker(0, 3600, "b"));
    w.report("backlog-only", w.now - 1, worker(3, 0, "a"));
    assert.equal(w.evidence().candidate, "Healthy");
    assert.equal(w.evidence().signals.backlog, 3);
    assert.equal(w.evidence().signals.oldestDueSeconds, 0);
    // The source's business failure remains authoritative even with zero backlog.
    w.report(
      "business-failure",
      w.now,
      worker(0, 0),
      "Degraded",
      "worker_failed",
    );
    assert.equal(w.evidence().candidate, "Degraded");
    assert.equal(w.evidence().reason, "worker_failed");
  } finally {
    w.f.destroy();
  }
});

test("a healthy observer adds no evidence of another one's overdue worker or missing subscriber", () => {
  const w = observers("worker"),
    r = observers("redis");
  const ready = (value: number): Metric[] => [
    { name: "redis.subscriber_ready", value, labels: {} },
  ];
  try {
    for (const [o, bad, good] of [
      [w, worker(3, 3600), worker(0, 0)],
      [r, ready(0), ready(1)],
    ] as const) {
      o.report("bad", o.now - 2000, bad);
      o.report("healthy", o.now - 1000, good);
      const first = o.evidence();
      assert.equal(first.candidate, "Degraded");
      o.report("healthy", o.now, good);
      assert.equal(o.evidence().evidenceId, first.evidenceId);
      o.report("bad", o.now, bad);
      assert.ok(o.evidence().evidenceId > first.evidenceId);
    }
  } finally {
    w.f.destroy();
    r.f.destroy();
  }
});

test("a heartbeat counts once, also when metrics alone change which workers are overdue", () => {
  const w = observers("worker");
  const evaluate = () => {
    evaluateHealth(w.f.store, w.now + 10);
    const { candidate, streak } = w.f.store.one<State>(
      "SELECT * FROM service_state WHERE service='observer'",
    )!;
    return [candidate, streak];
  };
  try {
    w.report("one", w.now - 5000, worker(3, 3600));
    w.report("two", w.now - 4000, worker(3, 3600));
    assert.deepEqual(evaluate(), ["Degraded", 1]);
    // The newest heartbeat leaves the overdue ones and comes back unchanged.
    w.measure("two", w.now - 3000, worker(0, 0));
    assert.deepEqual(evaluate(), ["Degraded", 1]);
    w.measure("two", w.now - 2000, worker(3, 3600));
    assert.deepEqual(evaluate(), ["Degraded", 1]);
    w.report("two", w.now - 1000, worker(3, 3600));
    assert.deepEqual(evaluate(), ["Degraded", 2]);
  } finally {
    w.f.destroy();
  }
});

test("a gauge dated before the clock was turned back does not stand in for the current one", () => {
  const w = observers("worker");
  try {
    w.report("one", w.now + 3600000, worker(3, 3600));
    w.report("one", w.now, worker(0, 0));
    assert.equal(w.evidence().reason, "worker_idle");
  } finally {
    w.f.destroy();
  }
});
