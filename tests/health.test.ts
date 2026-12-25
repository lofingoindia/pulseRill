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
