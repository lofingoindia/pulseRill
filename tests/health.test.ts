import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.js";
import { evaluateHealth } from "../src/health.js";
import type { Incident, State } from "../src/store.js";
import type { HealthStatus } from "../src/protocol.js";

/**
 * The `api` source on a simulated clock: `tick` evaluates once and moves the
 * clock on, by the 15 s between two evaluations unless told otherwise.
 */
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
  const tick = (ms = 15000) => {
    evaluateHealth(store, clock.now);
    clock.now += ms;
  };
  /** `minutes` in which nothing arrives. */
  const quiet = (minutes: number) => {
    for (let i = 0; i < minutes * 4; i++) tick();
  };
  return {
    f,
    clock,
    packet,
    beat,
    tick,
    quiet,
    /** `minutes` with a heartbeat of each instance in every one. */
    alive(
      minutes: number,
      instances = ["node-1"],
      status: HealthStatus = "Healthy",
      reason = "process_alive",
    ) {
      for (let i = 0; i < minutes; i++) {
        for (const instance of instances) beat(status, reason, instance);
        quiet(1);
      }
    },
    /** How often the source is registered to report. */
    cadence: (seconds: number) =>
      store.run(
        "UPDATE services SET config=json_set(config,'$.expectedCadenceSeconds',?)",
        seconds,
      ),
    enable: (enabled: boolean) =>
      store.run("UPDATE services SET policy=?", JSON.stringify({ enabled })),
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
  try {
    for (let i = 0; i < 3; i++) s.observe("Down", "unavailable");
    assert.equal(s.incidents()[0].resolved, null);
    s.enable(false);
    s.tick();
    const [incident] = s.incidents();
    assert.ok(incident.resolved);
    assert.deepEqual([incident.status, incident.reason], ["Down", "unavailable"]);
    assert.deepEqual(s.events(), ["opened", "source_disabled"]);
    assert.deepEqual(s.alerts(), ["opened", "resolved"]);
    const { status, reason } = s.state();
    assert.deepEqual([status, reason], ["Unknown", "source_disabled"]);
    s.tick();
    s.enable(true);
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

const nodes = ["node-1", "node-2", "node-3", "node-4", "node-5"];

test("a service whose every instance stops reporting opens one incident about five minutes later", () => {
  const s = simulate();
  try {
    s.alive(2, nodes);
    const last = s.clock.now - 60000;
    s.quiet(30);
    const [incident] = s.incidents();
    assert.deepEqual([incident.status, incident.reason], ["Unknown", "stopped_reporting"]);
    const after = (incident.opened - last) / 1000;
    assert.ok(after >= 270 && after <= 300, `${after} s after the last heartbeat`);
    assert.deepEqual([s.state().status, s.state().reason], ["Unknown", "stopped_reporting"]);
    assert.deepEqual(s.events(), ["opened"]);
    // Back: Healthy at once, resolved by the second healthy heartbeat.
    s.alive(1);
    assert.equal(s.state().status, "Healthy");
    assert.deepEqual(s.events(), ["opened"]);
    s.alive(1);
    assert.deepEqual(s.events(), ["opened", "resolved"]);
    assert.deepEqual(s.alerts(), ["opened", "resolved"]);
  } finally {
    s.f.destroy();
  }
});

test("a service that starts, reports once and dies again and again is one incident", () => {
  // The second case is Healthy for over three minutes after each start.
  for (const [cadence, minutes] of [
    [60, 6],
    [100, 8],
  ]) {
    const s = simulate();
    try {
      s.cadence(cadence);
      for (let i = 0; i < 5; i++) {
        s.beat("Healthy", "process_alive");
        s.quiet(minutes);
      }
      assert.deepEqual(s.events(), ["opened"], `every ${minutes} minutes`);
    } finally {
      s.f.destroy();
    }
  }
});

for (const [name, run] of Object.entries<(s: ReturnType<typeof simulate>) => void>({
  "one of three instances stops": (s) => {
    s.alive(2, nodes.slice(0, 3));
    s.alive(10, nodes.slice(1, 3));
  },
  "it is scaled in from five instances to one": (s) => {
    s.alive(2, nodes);
    s.alive(10);
  },
  "a rolling deploy gives every instance a new name": (s) => {
    for (let i = 0; i < 4; i++) s.alive(3, nodes.slice(i, i + 2));
  },
  "its one instance restarts within 90 seconds": (s) => {
    s.alive(2);
    s.quiet(1.5);
    s.alive(10);
  },
  "the collector is off for ten minutes": (s) => {
    s.alive(2);
    s.clock.now += 600000;
    s.quiet(1); // Until the next heartbeat.
    s.alive(10);
  },
  "it never reported": (s) => s.quiet(10),
  "it is stopped after its source was suspended": (s) => {
    s.alive(2);
    s.enable(false);
    s.quiet(10);
  },
  "it never sent a heartbeat, and no request comes for a while": (s) => {
    s.clock.now += 30000;
    s.requests(1, 0);
    s.quiet(10);
  },
  "its heartbeats stop but not its metrics": (s) => {
    s.clock.now += 30000;
    s.alive(1);
    for (let i = 0; i < 10; i++) {
      s.requests(1, 0);
      s.quiet(1);
    }
  },
}))
  test(`a service opens no incident for silence when ${name}`, () => {
    const s = simulate();
    try {
      run(s);
      assert.deepEqual(s.incidents(), []);
    } finally {
      s.f.destroy();
    }
  });

test("a silent service that comes back failing turns its incident into that failure", () => {
  const s = simulate();
  try {
    s.clock.now += 30000;
    s.alive(2);
    s.quiet(10);
    // Its first metrics arrive before its first heartbeat.
    s.requests(1, 1);
    s.quiet(0.75);
    s.alive(4, ["node-1"], "Down", "unavailable");
    const [incident, ...more] = s.incidents();
    assert.deepEqual([incident.status, incident.reason], ["Down", "unavailable"]);
    assert.deepEqual(more, []);
    s.alive(2);
    assert.deepEqual(s.events(), ["opened", "escalated", "resolved"]);
    assert.deepEqual(s.alerts(), ["opened", "escalated", "resolved"]);
  } finally {
    s.f.destroy();
  }
});

test("a failing service that stops reporting has this added to its open incident", () => {
  for (const status of ["Degraded", "Down"] as const) {
    const s = simulate();
    try {
      s.alive(3, ["node-1"], status, "unavailable");
      s.quiet(10);
      const [silent] = s.incidents();
      assert.deepEqual([silent.status, silent.reason], [status, "stopped_reporting"]);
      assert.equal(s.state().status, "Unknown");
      assert.deepEqual(s.events(), ["opened", "stopped_reporting"]);
      assert.deepEqual(s.alerts(), ["opened"]);
      s.alive(3, ["node-1"], status, "unavailable");
      const [back] = s.incidents();
      assert.deepEqual([back.status, back.reason], [status, "unavailable"]);
      s.alive(2);
      assert.deepEqual(s.events(), ["opened", "stopped_reporting", "updated", "resolved"]);
      assert.equal(s.incidents().length, 1);
    } finally {
      s.f.destroy();
    }
  }
});

test("an incident still alerts that the service is Down after it was silent or Degraded", () => {
  type Step = (s: ReturnType<typeof simulate>) => void;
  const silent: Step = (s) => s.quiet(8),
    degraded: Step = (s) => s.alive(4, ["node-1"], "Degraded", "unavailable");
  for (const steps of [
    [degraded, silent],
    [silent, degraded],
  ]) {
    const s = simulate();
    try {
      s.alive(1);
      for (const step of steps) step(s);
      assert.deepEqual(s.alerts(), ["opened"]);
      s.alive(4, ["node-1"], "Down", "unavailable");
      const [incident, ...more] = s.incidents();
      assert.deepEqual([incident.status, incident.resolved], ["Down", null]);
      assert.deepEqual(more, []);
      assert.deepEqual(s.alerts(), ["opened", "escalated"]);
    } finally {
      s.f.destroy();
    }
  }
});

test("without heartbeats, new packets end an incident for silence, but traces do not", () => {
  const s = simulate();
  try {
    s.clock.now += 30000;
    s.alive(1); // The only heartbeat it ever sends.
    s.requests(1, 0);
    s.quiet(10);
    assert.deepEqual(s.events(), ["opened"]);
    s.f.store.ingestTraces(
      {
        ...s.packet("node-1"),
        version: 2,
        resource: { attributes: {} },
        spans: [
          {
            traceId: randomUUID().replaceAll("-", ""),
            spanId: "00f067aa0ba902b7",
            name: "op",
            kind: "internal",
            start: s.clock.now - 10,
            durationMs: 1,
          },
        ],
      },
      s.f.credential,
      s.clock.now,
    );
    s.quiet(2);
    assert.deepEqual(s.events(), ["opened"]);
    s.requests(1, 0);
    s.quiet(1.5);
    assert.deepEqual(s.events(), ["opened", "resolved"]);
  } finally {
    s.f.destroy();
  }
});

test("a source that reports Unknown is back, too, when it reports again", () => {
  const s = simulate();
  try {
    s.alive(2, ["node-1"], "Unknown", "not_configured");
    s.quiet(6);
    assert.deepEqual(s.events(), ["opened"]);
    s.alive(2, ["node-1"], "Unknown", "not_configured");
    assert.deepEqual(s.events(), ["opened", "resolved"]);
  } finally {
    s.f.destroy();
  }
});

test("a daily job with its cadence set may miss one run, and its next heartbeat ends the incident", () => {
  const s = simulate();
  // One heartbeat a run; between the runs one evaluation an hour is enough.
  const day = (runs: boolean) => {
    if (runs) s.beat("Healthy", "process_alive");
    for (let i = 0; i < 24; i++) s.tick(3600000);
  };
  try {
    s.cadence(86400);
    for (let i = 0; i < 3; i++) day(true);
    day(false);
    assert.deepEqual(s.incidents(), []);
    s.quiet(4);
    assert.deepEqual(s.events(), ["opened"]);
    s.beat("Healthy", "process_alive");
    s.quiet(4);
    assert.deepEqual(s.events(), ["opened", "resolved"]);
  } finally {
    s.f.destroy();
  }
});

test("a source that reports every five minutes needs that as its cadence, or an incident stays open", () => {
  for (const [cadence, events] of [
    [60, ["opened"]],
    [300, []],
  ] as const) {
    const s = simulate();
    try {
      s.cadence(cadence);
      for (let i = 0; i < 4; i++) {
        s.beat("Healthy", "http_probe_succeeded");
        // The last of 20 evaluations comes 10 s before the next report.
        s.clock.now += 5000;
        s.quiet(4.75);
        s.tick(10000);
      }
      assert.deepEqual(s.events(), events, `cadence ${cadence}`);
    } finally {
      s.f.destroy();
    }
  }
});

for (const [name, pause] of Object.entries<
  (s: ReturnType<typeof simulate>, hours: number) => void
>({
  "the collector was off": (s, hours) => {
    s.clock.now += hours * 3600000;
  },
  "its source was suspended": (s, hours) => {
    s.enable(false);
    s.tick(hours * 3600000);
    s.tick();
    s.enable(true);
  },
})) {
  test(`after ${name}, a slow source gets the time to send its next report`, () => {
    for (const alive of [true, false]) {
      const s = simulate();
      try {
        // It reports every two hours, and each report matters.
        s.cadence(3700);
        s.beat("Healthy", "process_alive");
        s.tick();
        // The reports of five hours are lost; the next is due in 110 minutes.
        pause(s, 5);
        s.quiet(110);
        assert.deepEqual(s.incidents(), []);
        if (alive) s.beat("Healthy", "process_alive");
        s.quiet(17);
        assert.deepEqual(s.events(), alive ? [] : ["opened"]);
      } finally {
        s.f.destroy();
      }
    }
  });

  test(`after ${name}, the time still counts from a heartbeat that is fresh`, () => {
    const s = simulate();
    try {
      s.cadence(3700);
      const last = s.clock.now;
      s.beat("Healthy", "process_alive");
      s.tick();
      pause(s, 1.5);
      s.quiet(60);
      // Two cadences and three minutes, as without the pause.
      const [incident] = s.incidents();
      const after = (incident.opened - last) / 1000;
      assert.ok(after >= 7550 && after <= 7580, `${after} s after the heartbeat`);
    } finally {
      s.f.destroy();
    }
  });
}

test("a service that stopped more than a day ago opens no incident, as after an update", () => {
  for (const [hours, events] of [
    [23, ["opened"]],
    [25, []],
  ] as const) {
    const s = simulate();
    try {
      s.alive(2);
      s.clock.now += hours * 3600000;
      // What the version before the rule leaves of a silent service.
      s.f.store.run(
        "UPDATE service_state SET status='Unknown',candidate='Unknown',reason='telemetry_stale',streak=1",
      );
      s.quiet(10);
      assert.deepEqual(s.events(), events, `${hours} hours`);
      // Once it reports again, its next silence is news.
      s.alive(2);
      s.quiet(6);
      assert.equal(s.incidents().at(-1)!.resolved, null);
      assert.equal(s.incidents().length, events.length + 1);
    } finally {
      s.f.destroy();
    }
  }
});

test("a source enabled again gets the time to start before its silence counts", () => {
  const s = simulate();
  try {
    s.alive(2);
    s.enable(false);
    s.quiet(20);
    s.enable(true);
    s.quiet(4.5);
    assert.deepEqual(s.incidents(), []);
    s.quiet(1);
    assert.deepEqual(s.events(), ["opened"]);
  } finally {
    s.f.destroy();
  }
});

test("silence is noticed after the clock was turned back", () => {
  const s = simulate();
  try {
    s.alive(2, nodes);
    s.clock.now -= 3600000;
    s.alive(2);
    assert.deepEqual(s.incidents(), []);
    s.quiet(6); // The other instances were last seen in an hour.
    assert.deepEqual(s.events(), ["opened"]);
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
