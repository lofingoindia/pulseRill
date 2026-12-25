import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.js";
import { evaluateHealth } from "../src/health.js";
import type { Incident, State } from "../src/store.js";
import type { HealthStatus } from "../src/protocol.js";

/** The `api` source on a simulated clock: `tick` moves it 15 s, one evaluation. */
function simulate(env: NodeJS.ProcessEnv = {}) {
  const f = fixture({ NODE_ENV: "test", ...env }),
    { store } = f;
  const boot = randomUUID();
  let sequence = 0;
  const clock = { now: Math.floor(Date.now() / 60000) * 60000 };
  const packet = (instance: string) => ({
    version: 1 as const,
    ...f.scope,
    service: "api",
    instance,
    boot,
    sequence: ++sequence,
    start: clock.now,
    end: clock.now,
  });
  const beat = (status: HealthStatus, reason: string, instance = "node-1") =>
    store.ingestHeartbeat(
      {
        ...packet(instance),
        status,
        reason,
        dependencies: [],
        capabilities: [],
      },
      f.credential,
      clock.now,
    );
  const tick = () => {
    evaluateHealth(store, clock.now);
    clock.now += 15000;
  };
  return {
    f,
    clock,
    packet,
    beat,
    tick,
    /** One metrics packet with HTTP requests of `node-1`, `errors` of them failed. */
    requests: (value: number, errors: number, duration?: number[]) =>
      store.ingestMetrics(
        {
          ...packet("node-1"),
          start: clock.now - 1000,
          metrics: [
            { name: "http.requests", value, labels: { route: "/health" } },
            { name: "http.errors", value: errors, labels: { route: "/health" } },
            ...(duration
              ? [
                  {
                    name: "http.duration" as const,
                    labels: { route: "/health" },
                    buckets: duration,
                    count: value,
                    sum: value * 8000,
                  },
                ]
              : []),
          ],
        },
        f.credential,
        clock.now,
      ),
    /** One heartbeat of `node-1` and its evaluation. */
    observe(status: HealthStatus, reason: string) {
      beat(status, reason);
      tick();
    },
    state: () => store.one<State>("SELECT * FROM service_state")!,
    incidents: () => store.all<Incident>("SELECT * FROM incidents ORDER BY id"),
    events: () =>
      store
        .all<{ code: string }>("SELECT code FROM incident_events ORDER BY id")
        .map((event) => event.code),
    alerts: () =>
      store
        .all<{ event: string }>("SELECT event FROM alerts ORDER BY id")
        .map((alert) => alert.event),
  };
}

test("an incident keeps what broke while the service recovers and after it resolved", () => {
  const s = simulate();
  try {
    for (let i = 0; i < 3; i++) s.observe("Down", "unavailable");
    s.observe("Healthy", "connected");
    const [recovering] = s.incidents();
    assert.equal(recovering.resolved, null);
    assert.deepEqual([recovering.status, recovering.reason], ["Down", "unavailable"]);
    s.observe("Healthy", "connected");
    const [resolved] = s.incidents();
    assert.ok(resolved.resolved);
    // The webhook reads the same columns when it sends "resolved".
    assert.deepEqual([resolved.status, resolved.reason], ["Down", "unavailable"]);
    assert.deepEqual(s.events(), ["opened", "resolved"]);
    assert.deepEqual(s.alerts(), ["opened", "resolved"]);
  } finally {
    s.f.destroy();
  }
});

test("an open incident takes a new cause of the same failure", () => {
  const s = simulate();
  try {
    for (let i = 0; i < 3; i++) s.observe("Down", "unavailable");
    s.observe("Down", "probe_failed");
    assert.equal(s.incidents()[0].reason, "probe_failed");
    assert.deepEqual(s.events(), ["opened", "updated"]);
  } finally {
    s.f.destroy();
  }
});

test("alternating Down and Degraded is one failure: one incident, Down until Degraded repeats", () => {
  const s = simulate();
  try {
    for (let i = 0; i < 20; i++) {
      s.observe("Degraded", "worker_failed");
      s.observe("Down", "unavailable");
    }
    assert.equal(s.state().status, "Down");
    // Opened by the third observation, a Degraded one; the next one is worse.
    assert.deepEqual(s.events(), ["opened", "escalated"]);
    assert.deepEqual(s.alerts(), ["opened", "escalated"]);
    const [incident] = s.incidents();
    assert.deepEqual([incident.status, incident.reason], ["Down", "unavailable"]);
    s.observe("Degraded", "worker_failed");
    assert.equal(s.state().status, "Down");
    s.tick(); // Reading the same observation again does not repeat it.
    assert.equal(s.state().status, "Down");
    s.observe("Degraded", "worker_failed");
    assert.equal(s.state().status, "Degraded");
    const [eased] = s.incidents();
    assert.deepEqual([eased.status, eased.reason], ["Degraded", "worker_failed"]);
    assert.deepEqual(s.events(), ["opened", "escalated", "updated"]);
  } finally {
    s.f.destroy();
  }
});

test("alternating Healthy and Idle is one recovery and resolves the incident", () => {
  const s = simulate();
  try {
    for (let i = 0; i < 3; i++) s.observe("Down", "unavailable");
    s.observe("Healthy", "worker_active");
    assert.equal(s.state().status, "Down");
    s.observe("Idle", "worker_idle");
    assert.equal(s.state().status, "Idle");
    assert.ok(s.incidents()[0].resolved);
    const { changed } = s.state();
    for (let i = 0; i < 10; i++) {
      s.observe("Healthy", "worker_active");
      s.observe("Idle", "worker_idle");
    }
    assert.equal(s.state().changed, changed, "the status must not flap");
    s.observe("Healthy", "worker_active");
    s.observe("Healthy", "worker_active");
    assert.equal(s.state().status, "Healthy");
    assert.equal(s.incidents().length, 1);
  } finally {
    s.f.destroy();
  }
});

/**
 * `count` instances with a heartbeat a minute each, spread over the minute:
 * node-1 sends `failing` from its second one on, as often as listed, then
 * Healthy again. Returns the ticks after its first failure at which the
 * incident was opened and resolved.
 */
function oneFails(count: number, failing: HealthStatus[]) {
  const s = simulate({ HM_MAX_INSTANCES: "10" });
  try {
    let opened: number | undefined, resolved: number | undefined;
    for (let at = -4; at < 40; at++) {
      for (let i = 0; i < count; i++) {
        if ((at + 40 - i) % 4) continue;
        const status = i === 0 && at >= 0 ? failing[at / 4] : undefined;
        if (status) s.beat(status, "unavailable", "node-1");
        else s.beat("Healthy", "connected", `node-${i + 1}`);
      }
      s.tick();
      const [incident] = s.incidents();
      if (incident) opened ??= at;
      if (incident?.resolved) resolved ??= at;
    }
    assert.ok(s.incidents().length <= 1);
    return { opened, resolved };
  } finally {
    s.f.destroy();
  }
}

test("too few failing heartbeats open no incident, however many healthy instances keep reporting", () => {
  for (const count of [1, 2, 3, 10])
    for (const failing of [["Down"], ["Degraded"], ["Down", "Down"]] as HealthStatus[][])
      assert.deepEqual(
        oneFails(count, failing),
        { opened: undefined, resolved: undefined },
        `${failing} among ${count} instances`,
      );
});

test("a lasting failure of one instance opens an incident at its third heartbeat, whatever the others report", () => {
  for (const count of [1, 2, 3, 10]) {
    const { opened, resolved } = oneFails(count, ["Down", "Degraded", "Down", "Down"]);
    // Two minutes after its first failing heartbeat, as with one instance.
    assert.equal(opened, 8, `${count} instances`);
    // It reports Healthy from tick 16 on; every healthy heartbeat confirms that.
    assert.ok(resolved! > 16 && resolved! <= 20, `${count} instances: ${resolved}`);
  }
});

test("the failure of every instance is confirmed by all of them", () => {
  const s = simulate({ HM_MAX_INSTANCES: "10" });
  try {
    for (let i = 1; i <= 10; i++) s.beat("Healthy", "connected", `node-${i}`);
    s.tick();
    for (let i = 1; i <= 10; i++) {
      s.beat("Down", "unavailable", `node-${i}`);
      if (i % 4 === 0) s.tick();
    }
    s.tick();
    assert.equal(s.incidents().length, 1);
  } finally {
    s.f.destroy();
  }
});

test("an instance that recovers leaves no new evidence for the one still failing", () => {
  const s = simulate();
  try {
    s.beat("Down", "unavailable", "node-1");
    s.tick();
    s.beat("Down", "unavailable", "node-2");
    s.tick();
    for (let i = 0; i < 3; i++) {
      s.beat("Healthy", "connected", "node-2");
      s.tick();
    }
    assert.equal(s.state().streak, 2);
    assert.deepEqual(s.incidents(), []);
  } finally {
    s.f.destroy();
  }
});

test("disabling a source ends its incident without calling it a recovery, and re-enabling starts afresh", () => {
  const s = simulate();
  const enable = (enabled: boolean) =>
    s.f.store.run("UPDATE services SET policy=?", JSON.stringify({ enabled }));
  try {
    for (let i = 0; i < 3; i++) s.observe("Down", "unavailable");
    assert.equal(s.incidents()[0].resolved, null);
    enable(false);
    s.tick();
    const [incident] = s.incidents();
    assert.ok(incident.resolved);
    assert.deepEqual([incident.status, incident.reason], ["Down", "unavailable"]);
    assert.deepEqual(s.events(), ["opened", "source_disabled"]);
    assert.deepEqual(s.alerts(), ["opened", "resolved"]);
    const { status, reason } = s.state();
    assert.deepEqual([status, reason], ["Unknown", "source_disabled"]);
    s.tick();
    enable(true);
    // Its last Down heartbeat is still fresh, but the failure must confirm itself again.
    s.tick();
    s.observe("Down", "unavailable");
    assert.equal(s.incidents().length, 1);
    s.observe("Down", "unavailable");
    assert.equal(s.incidents().length, 2);
  } finally {
    s.f.destroy();
  }
});

test("health follows new evidence after the clock was turned back, not what is dated later", () => {
  const s = simulate();
  try {
    s.clock.now += 30000;
    s.requests(10000, 0);
    for (let i = 0; i < 3; i++) s.observe("Healthy", "connected");
    s.clock.now -= 3600000;
    s.tick();
    // Nothing is known until the instance reports again.
    assert.equal(s.state().status, "Unknown");
    for (let i = 0; i < 3; i++) s.observe("Down", "unavailable");
    assert.equal(s.state().status, "Down");
    for (let i = 0; i < 2; i++) s.observe("Healthy", "connected");
    assert.ok(s.incidents()[0].resolved);
    s.clock.now += 30000;
    s.requests(200, 100);
    s.observe("Healthy", "connected");
    assert.equal(s.state().reason, "api_error_rate");
    s.clock.now += 300000; // The source stops: no evidence, not Healthy.
    s.tick();
    assert.equal(s.state().status, "Unknown");
  } finally {
    s.f.destroy();
  }
});

/** The reasons of the incidents that `count` requests, `errors` of them failed, open. */
function incidentsFor(count: number, errors: number, duration?: number[]) {
  const s = simulate();
  try {
    s.clock.now += 30000;
    s.requests(count, errors, duration);
    for (let i = 0; i < 3; i++) s.observe("Healthy", "process_alive");
    return s.incidents().map((incident) => `${incident.status} ${incident.reason}`);
  } finally {
    s.f.destroy();
  }
}

test("below 100 requests, five failures that are half of all requests are a high error rate", () => {
  for (const [count, errors] of [
    [5, 5],
    [10, 5],
    [99, 50],
    [100, 5], // From 100 on, the threshold of the settings (5%).
  ])
    assert.deepEqual(
      incidentsFor(count, errors),
      ["Degraded api_error_rate"],
      `${errors} of ${count}`,
    );
  for (const [count, errors] of [
    [4, 4],
    [11, 5],
    [99, 49],
    [100, 4],
    [0, 5], // Failures of nothing known: no rate.
  ])
    assert.deepEqual(incidentsFor(count, errors), [], `${errors} of ${count}`);
});

test("slow responses open an incident only from 100 requests on", () => {
  const slow = (count: number) => [...Array<number>(10).fill(0), count, 0, 0];
  assert.deepEqual(incidentsFor(99, 0, slow(99)), []);
  assert.deepEqual(incidentsFor(100, 0, slow(100)), ["Degraded api_latency"]);
});

test("a small service whose requests all fail opens one incident, and closes it when they succeed", () => {
  const s = simulate();
  try {
    s.clock.now += 45000;
    // One request a minute, with the heartbeat.
    const minute = (errors: number) => {
      s.requests(1, errors);
      s.beat("Healthy", "process_alive");
      for (let i = 0; i < 4; i++) s.tick();
    };
    for (let i = 0; i < 5; i++) minute(0);
    for (let i = 0; i < 4; i++) minute(1);
    assert.deepEqual(s.incidents(), []);
    for (let i = 0; i < 6; i++) minute(1);
    for (let i = 0; i < 10; i++) minute(0);
    assert.deepEqual(s.events(), ["opened", "resolved"]);
    assert.equal(s.state().status, "Healthy");
  } finally {
    s.f.destroy();
  }
});

test("only the newest heartbeat of an instance is kept, and an older database drains in small steps", () => {
  const s = simulate();
  const kept = () =>
    s.f.store
      .all<{ instance: string; at: number; reason: string }>(
        "SELECT instance,measured AS at,reason FROM observations ORDER BY instance,id",
      )
      .map((row) => [row.instance, row.at - start, row.reason]);
  const start = s.clock.now;
  try {
    s.observe("Healthy", "connected");
    s.beat("Healthy", "connected", "node-2");
    s.observe("Down", "unavailable");
    assert.deepEqual(kept(), [
      ["node-1", 15000, "unavailable"],
      ["node-2", 15000, "connected"],
    ]);
    // A late one was measured before the one it follows.
    s.clock.now += 1000;
    const late = { ...s.packet("node-1"), start, end: start };
    s.f.store.ingestHeartbeat(
      {
        ...late,
        status: "Healthy",
        reason: "process_alive",
        dependencies: [],
        capabilities: [],
      },
      s.f.credential,
      s.clock.now,
    );
    assert.deepEqual(kept()[0], ["node-1", 15000, "unavailable"]);
    // Of two measured at the same time, the last received counts.
    s.clock.now = start + 15000;
    s.beat("Down", "probe_failed");
    assert.deepEqual(kept()[0], ["node-1", 15000, "probe_failed"]);
    // After the clock was turned back, the current one counts.
    s.clock.now = start - 3600000;
    s.beat("Healthy", "connected");
    assert.deepEqual(kept()[0], ["node-1", -3600000, "connected"]);

    for (let i = 1; i <= 25; i++)
      s.f.store.run(
        "INSERT INTO observations(app,environment,service,instance,boot,measured,received,status,reason,capabilities) SELECT app,environment,service,instance,boot,measured-?,received-?,status,reason,capabilities FROM observations WHERE instance='node-1' ORDER BY id LIMIT 1",
        i * 60000,
        i * 60000,
      );
    const left = [];
    for (let i = 0; i < 4; i++) {
      s.observe("Healthy", "worker_active");
      left.push(kept().length - 1);
      assert.equal(s.state().reason, "worker_active");
    }
    assert.deepEqual(left, [17, 8, 1, 1]);
  } finally {
    s.f.destroy();
  }
});
