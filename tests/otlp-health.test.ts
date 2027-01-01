// Requests counted from the server spans of POST /v1/traces: which spans count
// and where, when a service counts its own requests instead, and what health
// makes of a service that sends traces with and without heartbeats.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { startAlerts } from "../src/alerts.js";
import { refreshTraceHealth } from "../src/trace-health.js";
import { readMetrics } from "../src/trace-metrics.js";
import { evaluateHealth, serviceEvidence } from "../src/health.js";
import { defaultPolicy } from "../src/config.js";
import { createMonitor } from "../src/server.js";
import { defaultDiagnostics } from "../src/protocol.js";
import type { HealthStatus, MetricsBatch, SpanV2 } from "../src/protocol.js";
import type { Incident, State } from "../src/store.js";
import { fixture } from "./fixture.js";
import {
  attrs,
  contentType,
  encode,
  encodings,
  otlpRequest,
  otlpSpan,
  spanId,
  traceId,
} from "./otlp-encode.js";

type Fields = Partial<SpanV2> & { code?: number | string };

/** The `api` source on a simulated clock, as in health.test.ts. */
function simulate(env?: NodeJS.ProcessEnv) {
  const f = fixture(env),
    { store } = f;
  const boot = randomUUID();
  let sequence = 0;
  const clock = { now: Math.floor(Date.now() / 60000) * 60000 + 30000 };
  const packet = (instance = "node-1") => ({
    version: 1 as const,
    ...f.scope,
    service: "api",
    instance,
    boot,
    sequence: ++sequence,
  });
  /** A server span that ends now, unless `fields` say otherwise. */
  const span = ({ code = 200, ...fields }: Fields = {}): SpanV2 => ({
    traceId: traceId(),
    spanId: spanId(),
    name: "GET /orders/:id",
    kind: "server",
    start: clock.now - 20,
    durationMs: 20,
    attributes: {
      "http.request.method": "GET",
      "http.route": "/orders/:id",
      "http.response.status_code": code,
    },
    ...fields,
  });
  const send = (spans: SpanV2[], instance = "pod-1", credential = f.credential) =>
    store.ingestOtlpTraces(
      { ...f.scope, service: "api", instance, resource: { attributes: {} }, spans },
      credential,
      { charged: new Set(), stored: 0, inserted: new Set() },
      clock.now,
    );
  const metrics = (entries: MetricsBatch["metrics"], instance?: string) =>
    store.ingestMetrics(
      { ...packet(instance), start: clock.now - 1000, end: clock.now, metrics: entries },
      f.credential,
      clock.now,
    );
  const beat = (status: HealthStatus = "Healthy", reason = "process_alive") =>
    store.ingestHeartbeat(
      {
        ...packet(),
        start: clock.now,
        end: clock.now,
        status,
        reason,
        dependencies: [],
        capabilities: [],
      },
      f.credential,
      clock.now,
    );
  return {
    f,
    store,
    clock,
    span,
    send,
    beat,
    /** A packet that says nothing about health or requests. */
    active: (instance?: string) =>
      metrics([{ name: "http.active", value: 3, labels: {} }], instance),
    /** `count` requests, `failed` of them answered with 500. */
    requests: (count: number, failed = 0) =>
      send(Array.from({ length: count }, (_, i) => span({ code: i < failed ? 500 : 200 }))),
    /** Requests the service counts itself, as the PulseRill SDK does. */
    own: (value: number, errors = 0) =>
      metrics([
        { name: "http.requests", value, labels: { route: "/orders/:id" } },
        { name: "http.errors", value: errors, labels: { route: "/orders/:id" } },
      ]),
    /** `count` minutes, each with what `each` sends and four evaluations. */
    minutes(count: number, each: () => void = () => {}) {
      for (let i = 0; i < count; i++) {
        each();
        for (let tick = 0; tick < 4; tick++) {
          evaluateHealth(store, clock.now);
          clock.now += 15000;
        }
      }
    },
    evidence: () =>
      serviceEvidence(store, store.service({ ...f.scope, service: "api" })!, clock.now),
    state: () => {
      const { status, reason } = store.one<State>("SELECT * FROM service_state")!;
      return `${status} ${reason}`;
    },
    incidents: () => store.all<Incident>("SELECT * FROM incidents ORDER BY id"),
    events: () =>
      store
        .all<{ code: string }>("SELECT code FROM incident_events ORDER BY id")
        .map((event) => event.code),
    alerts: () =>
      store
        .all<{ event: string }>("SELECT event FROM alerts ORDER BY id")
        .map((alert) => alert.event),
    /** Read derived and sent metrics through the same path as /v1/metrics. */
    rows: async () => {
      const rows: Record<string, number> = {};
      for (const metric of ["http.requests", "http.errors", "http.timeouts", "http.duration"]) {
        const result = await readMetrics(store, {
          ...f.scope, service: "api", metric, from: clock.now - 3600000,
          to: clock.now + 1000, resolution: 60000, limit: 100,
        }, () => false);
        for (const point of result.points) {
          const offset = (point.bucket - Math.floor(clock.now / 60000) * 60000) / 60000;
          const key = [offset, metric, ...Object.values(point.labels)].join(" ");
          rows[key] = (rows[key] ?? 0) + point.value + point.count;
        }
      }
      return rows;
    },
  };
}
type Simulation = ReturnType<typeof simulate>;
function simulated(
  name: string,
  run: (s: Simulation) => void | Promise<void>,
  env?: NodeJS.ProcessEnv,
) {
  test(name, async () => {
    const s = simulate(env);
    try {
      await run(s);
    } finally {
      s.f.destroy();
    }
  });
}

simulated("a service that only sends traces opens one incident when its requests fail, and closes it when they succeed", (s) => {
  s.minutes(3, () => s.requests(3));
  assert.equal(s.state(), "Healthy requests_served");
  s.minutes(10, () => s.requests(3, 3));
  assert.equal(s.state(), "Degraded api_error_rate");
  s.minutes(10, () => s.requests(3));
  assert.equal(s.state(), "Healthy requests_served");
  assert.deepEqual(s.events(), ["opened", "resolved"]);
  assert.deepEqual(s.alerts(), ["opened", "resolved"]);
  const [incident] = s.incidents();
  assert.deepEqual([incident.status, incident.reason], ["Degraded", "api_error_rate"]);
});

simulated("a Healthy heartbeat does not hide that every request in the traces fails", (s) => {
  s.minutes(4, () => {
    s.beat();
    s.requests(50, 50);
  });
  assert.equal(s.state(), "Degraded api_error_rate");
  assert.deepEqual(s.events(), ["opened"]);
});

simulated("slow requests in traces are a latency incident, with and without heartbeats", (s) => {
  const slow = () =>
    s.send(Array.from({ length: 100 }, () => s.span({ start: s.clock.now - 4000, durationMs: 4000 })));
  s.minutes(4, slow);
  assert.equal(s.state(), "Degraded api_latency");
  s.beat();
  s.minutes(1, slow);
  assert.equal(s.state(), "Degraded api_latency");
  assert.deepEqual(s.events(), ["opened"]);
});

simulated("a failing service that only sends traces needs three observations, a minute apart", (s) => {
  s.clock.now += 30000; // A whole minute.
  s.minutes(5, () => s.requests(3));
  const failed = s.clock.now;
  s.minutes(5, () => s.requests(20, 20));
  const [incident] = s.incidents();
  assert.equal((incident.opened - failed) / 1000, 120);
});

simulated("a service that only sends traces and stops is Unknown again, without an incident", (s) => {
  s.minutes(3, () => s.requests(3));
  s.minutes(4);
  assert.equal(s.state(), "Healthy requests_served"); // As long as they are in the window.
  s.minutes(30);
  assert.equal(s.state(), "Unknown telemetry_stale");
  assert.deepEqual(s.incidents(), []);
});

simulated("an incident of failed requests stays open when no request follows", (s) => {
  s.minutes(5, () => s.requests(10, 10));
  s.minutes(60);
  assert.equal(s.state(), "Unknown telemetry_stale");
  assert.deepEqual(s.events(), ["opened"]);
  s.minutes(3, () => s.requests(1));
  assert.deepEqual(s.events(), ["opened", "resolved"]);
});

simulated("too few failures for an incident are not shown as Healthy", (s) => {
  s.minutes(5, () => s.requests(1));
  // The last good requests leave the window, and never five failures are in it.
  for (let i = 0; i < 6; i++) {
    s.requests(1, 1);
    s.minutes(2);
  }
  assert.equal(s.state(), "Unknown too_few_requests");
  assert.deepEqual(s.incidents(), []);
  // From 100 requests on, the threshold of the settings decides.
  s.store.run(
    "INSERT INTO settings VALUES(?,?,1,?,'tests',?)",
    ...Object.values(s.f.scope),
    JSON.stringify({ ...defaultPolicy(s.f.config), errorRate: 0.8 }),
    s.clock.now,
  );
  s.minutes(6, () => s.requests(100, 60));
  assert.equal(s.state(), "Healthy requests_served");
});

simulated("requests in traces neither hide nor delay that a service stopped reporting", (s) => {
  s.minutes(3, s.beat);
  const last = s.clock.now - 60000;
  // Their error rate rises above the threshold and falls below it again.
  for (let i = 0; i < 4; i++) {
    s.minutes(1, () => s.requests(12, 12));
    s.minutes(1, () => s.requests(250));
    s.minutes(1);
  }
  assert.equal(s.state(), "Unknown stopped_reporting");
  const [incident] = s.incidents();
  assert.deepEqual([incident.status, incident.reason], ["Unknown", "stopped_reporting"]);
  const after = (incident.opened - last) / 1000;
  assert.ok(after >= 270 && after <= 300, `${after} s after the last heartbeat`);
  assert.deepEqual(s.events(), ["opened"]);
  s.minutes(2, s.beat);
  assert.deepEqual(s.events(), ["opened", "resolved"]);
});

simulated("good requests in traces do not recover a service whose heartbeats stopped while other packets arrive", (s) => {
  s.minutes(5, () => {
    s.beat("Down");
    s.active();
  });
  assert.equal(s.state(), "Down process_alive");
  const good = () => {
    s.active();
    s.requests(10);
  };
  s.minutes(8, good);
  assert.equal(s.state(), "Unknown telemetry_stale");
  assert.deepEqual(s.events(), ["opened"]);
  // Failing ones are the only evidence there is.
  s.minutes(5, () => {
    s.active();
    s.requests(100, 100);
  });
  assert.equal(s.state(), "Degraded api_error_rate");
  s.minutes(12, good);
  assert.equal(s.state(), "Unknown telemetry_stale");
  assert.deepEqual(s.events(), ["opened", "updated"]);
  assert.equal(s.incidents()[0].resolved, null);
  s.minutes(2, s.beat);
  assert.deepEqual(s.events(), ["opened", "updated", "resolved"]);
});

simulated("good requests in traces do not recover a service whose heartbeats are from before the clock was turned back", (s) => {
  s.minutes(5, () => s.beat("Down"));
  s.clock.now -= 3600000;
  s.minutes(3, () => s.requests(10));
  assert.equal(s.state(), "Unknown telemetry_stale");
  assert.deepEqual(s.events(), ["opened"]);
  // It was Down all the time, which is no news.
  s.minutes(5, () => {
    s.beat("Down");
    s.requests(10);
  });
  assert.equal(s.state(), "Down process_alive");
  assert.deepEqual(s.alerts(), ["opened"]);
  s.minutes(2, s.beat);
  assert.deepEqual(s.events(), ["opened", "resolved"]);
});

simulated("good requests in traces do not recover a service whose heartbeats came from an instance that others replaced", (s) => {
  s.minutes(5, () => s.beat("Down"));
  s.minutes(5); // An instance idle for five minutes gives up its slot.
  // As many as health reads, and their packets say nothing about health.
  for (let i = 0; i < s.f.config.maxInstances; i++) s.active(`new-${i}`);
  assert.equal(s.evidence().coverage.observedInstances, 0);
  s.minutes(3, () => s.requests(10));
  assert.equal(s.state(), "Unknown telemetry_stale");
  assert.equal(s.incidents()[0].resolved, null);
});

simulated("a service moved from heartbeats to traces is judged by these once its last heartbeat is off the record", (s) => {
  s.minutes(3, s.beat);
  s.minutes(8, () => s.requests(10));
  assert.equal(s.state(), "Unknown stopped_reporting");
  s.clock.now += 8 * 86400000;
  for (let pass = 0; pass < 20; pass++) s.store.cleanup(s.clock.now);
  s.minutes(3, () => s.requests(10));
  assert.equal(s.state(), "Healthy requests_served");
  assert.deepEqual(s.events(), ["opened", "resolved"]);
});

simulated("a suspended source is not judged by the requests it sent before", (s) => {
  s.minutes(5, () => s.requests(10, 10));
  s.store.run("UPDATE services SET policy=?", JSON.stringify({ enabled: false }));
  s.minutes(1);
  assert.equal(s.state(), "Unknown source_disabled");
  assert.deepEqual(s.events(), ["opened", "source_disabled"]);
});

simulated("server spans are counted by method, outcome and the minute they ended in, without a route", async (s) => {
  const { now } = s.clock;
  s.send([
    s.span(),
    s.span({ code: 302 }),
    s.span({ code: 404 }),
    s.span({ code: 404, status: { code: "error" } }),
    s.span({ code: 500 }),
    s.span({ code: "503" }), // Envoy sends text.
    s.span({ code: 504, start: now - 3000, durationMs: 3000 }),
    s.span({ status: { code: "error" } }), // Broken off after its headers.
    // The conventions before 1.21, and a method without a label of its own.
    s.span({ attributes: { "http.method": "POST", "http.status_code": 500 } }),
    s.span({ attributes: { "http.request.method": "PROPFIND" } }),
    // Not HTTP.
    s.span({ attributes: { "rpc.system": "grpc" }, status: { code: "error" } }),
    // No requests to this service.
    ...(["client", "internal", "producer", "consumer"] as const).map((kind) =>
      s.span({ kind, code: 500 }),
    ),
    // By its end: started in the minute before, and queued for 40 minutes.
    s.span({ start: now - 45000, durationMs: 44000 }),
    s.span({ start: now - 2400020 }),
    // A clock 40 s ahead: it cannot have ended after it arrived.
    s.span({ start: now + 40000 }),
  ]);
  const expected = {
    "http.duration": 3,
    "http.duration GET": 10,
    "http.duration POST": 1,
    "http.errors": 1,
    "http.errors GET": 4,
    "http.errors POST": 1,
    "http.requests server_error": 1,
    "http.requests success": 1,
    "http.requests GET client_error": 2,
    "http.requests GET server_error": 3,
    "http.requests GET success": 4,
    "http.requests GET timeout": 1,
    "http.requests POST server_error": 1,
    "http.timeouts GET": 1,
  };
  assert.deepEqual(await s.rows(), {
    "-40 http.duration GET": 1,
    "-40 http.requests GET success": 1,
    ...Object.fromEntries(
      Object.entries({ ...expected, "http.duration": 2 }).map(([key, value]) => ["0 " + key, value]),
    ),
  });
  const { signals, instances, coverage } = s.evidence();
  assert.deepEqual([signals.requests, signals.errors, signals.timeouts], [13, 6, 1]);
  assert.equal(signals.fromTraces, true);
  assert.deepEqual(instances, []);
  assert.deepEqual(coverage, { reportingInstances: 0, observedInstances: 0 });
  // The totals of a range hold the late one, too, and no point names an instance.
  const query = {
    ...s.f.scope,
    service: "api",
    metric: "http.requests",
    from: now - 3600000,
    to: now + 1000,
    resolution: 60000,
    limit: 100,
  };
  const result = await readMetrics(s.store, query, () => false);
  assert.ok("total" in result);
  assert.equal(result.total?.value, 14);
  assert.ok(result.points.every(point => point.instance === null));
});

simulated("a retried export with the same body counts no request twice", (s) => {
  const spans = [s.span(), s.span({ code: 500 }), s.span({ code: 500 })];
  s.send(spans);
  s.clock.now += 5000;
  assert.deepEqual(s.send(spans).rejectReasons, {});
  const { requests, errors, samples } = s.evidence().signals;
  assert.deepEqual([requests, errors, samples], [3, 2, 3]);
  // A changed body is a separate insert. A repeated id is collapsed in
  // detail only, and spans refused for age still never count.
  assert.deepEqual(
    s.send([{ ...spans[0], name: "other" }, s.span({ start: s.clock.now - 4000000 })]).rejectReasons,
    { too_old: 1 },
  );
  assert.equal(s.evidence().signals.requests, 4);
});

simulated("requests are not counted from the traces of a service that counts its own", async (s) => {
  s.requests(5, 5); // Exported before the first metrics packet.
  s.own(20);
  s.requests(20, 20);
  assert.equal(s.store.memoryTraces!.rows.length, 25);
  assert.deepEqual(await s.rows(), {
    "0 http.errors /orders/:id": 0,
    "0 http.requests /orders/:id": 20,
  });
});

simulated("counting switches with who counts: at once to the service itself, an hour later back to its traces", (s) => {
  const { evidence } = s;
  s.requests(5, 5);
  assert.equal(evidence().signals.requests, 5);
  // Its own numbers are the whole evidence, not added to the ones above.
  s.own(20);
  assert.deepEqual([evidence().signals.requests, evidence().signals.errors], [20, 0]);
  assert.equal(evidence().signals.fromTraces, false);
  s.clock.now += 59 * 60000;
  s.requests(3);
  assert.equal(evidence().signals.requests, 0);
  s.clock.now += 2 * 60000;
  s.requests(3);
  assert.equal(evidence().signals.requests, 3);
  assert.equal(evidence().signals.fromTraces, true);
});

simulated("spans sent as PulseRill packets are not counted: that SDK sends its own metrics", async (s) => {
  s.store.ingestTraces(
    {
      version: 2,
      ...s.f.scope,
      service: "api",
      instance: "node-1",
      boot: randomUUID(),
      sequence: 1,
      start: s.clock.now - 1000,
      end: s.clock.now,
      resource: { attributes: {} },
      spans: [s.span({ code: 500 })],
    },
    s.f.credential,
    s.clock.now,
  );
  assert.deepEqual(await s.rows(), {});
});

simulated("trace-only requests consume no SQLite series, whatever their instances", (s) => {
  for (let pod = 0; pod < 5; pod++) s.send([s.span(), s.span({ code: 500 })], `pod-${pod}`);
  const signals = s.evidence().signals;
  assert.deepEqual([signals.requests, signals.errors, signals.samples], [10, 5, 10]);
  assert.equal(s.store.one("SELECT 1 FROM series"), undefined);
  assert.equal(s.store.one("SELECT 1 FROM rollups"), undefined);
  assert.equal(s.store.one("SELECT 1 FROM metric_storage WHERE rows>0 OR bytes>0"), undefined);
  assert.equal(s.store.one("SELECT 1 FROM observations"), undefined);
  assert.equal(s.store.one("SELECT 1 FROM instances WHERE boot<>'traces'"), undefined);
});

simulated(
  "requests in traces use up no metric points, so many small exports refuse no heartbeat of their app",
  (s) => {
    // Each has eight metric entries, together more than the 500 points of the app.
    const post = { "http.request.method": "POST" };
    for (let i = 0; i < 100; i++)
      s.send(
        [
          s.span(),
          s.span({ code: 500 }),
          s.span({ attributes: post }),
          s.span({ attributes: post, status: { code: "error" } }),
        ],
        `pod-${i % 5}`,
      );
    const { requests, errors } = s.evidence().signals;
    assert.deepEqual([requests, errors], [400, 200]);
    s.beat();
    // Of the collector, the app and the source: only the heartbeat's own.
    assert.deepEqual(
      s.store.all("SELECT points FROM ingest_quota UNION ALL SELECT points FROM source_ingest_quota"),
      [{ points: 1 }, { points: 1 }, { points: 1 }],
    );
  },
  { NODE_ENV: "test", HM_MAX_APP_POINTS_PER_MINUTE: "500" },
);

simulated("the SQLite metric series ceiling cannot suppress requests from ClickHouse", (s) => {
  s.store.run("UPDATE services SET policy=?", JSON.stringify({ maxSeries: 3 }));
  const warnings: unknown[] = [];
  s.store.warn = (fields) => warnings.push(fields);
  const both = () => s.send([s.span(), s.span({ code: 500 })]);
  assert.deepEqual(both().rejectReasons, {});
  assert.deepEqual(both().rejectReasons, {});
  assert.equal(s.store.memoryTraces!.rows.length, 4);
  assert.equal(s.store.one("SELECT 1 FROM rollups"), undefined);
  assert.equal(s.evidence().signals.requests, 4);
  s.clock.now += 3600000;
  both();
  both();
  assert.equal(s.evidence().signals.errors, 2);
  assert.deepEqual(warnings, []);
});

simulated("heartbeat reason text cannot suppress a failure", s => {
  s.store.run("UPDATE services SET config=json_set(config,'$.diagnostics',json(?))",
    JSON.stringify({ ...defaultDiagnostics, reasons: [...defaultDiagnostics.reasons, "clickhouse_unavailable"] }));
  s.minutes(5, () => s.beat("Down", "clickhouse_unavailable"));
  assert.deepEqual(s.events(), ["opened"]);
});

simulated("worker heartbeats cannot clear an open trace incident during an outage", s => {
  s.store.run("UPDATE services SET config=json_set(config,'$.type','worker')");
  s.minutes(5, () => { s.beat(); s.requests(100, 100); });
  assert.deepEqual(s.events(), ["opened"]);
  s.store.clickhouseUnavailable = true;
  s.minutes(10, s.beat);
  assert.deepEqual(s.events(), ["opened"]);
  assert.equal(s.state(), "Unknown clickhouse_unavailable");
});

simulated("SDK evidence can still open and resolve an incident during a trace outage", s => {
  s.store.clickhouseUnavailable = true;
  s.minutes(6, () => { s.beat(); s.own(100, 100); });
  assert.equal(s.state(), "Degraded api_error_rate");
  assert.deepEqual(s.events(), ["opened"]);
  s.minutes(12, () => { s.beat(); s.own(100); });
  assert.deepEqual(s.events(), ["opened", "resolved"]);
});

simulated("an unavailable trace store alone opens no incident and cannot resolve an existing one", s => {
  s.minutes(3, () => s.requests(10));
  s.store.clickhouseUnavailable = true;
  s.minutes(6);
  assert.equal(s.state(), "Unknown clickhouse_unavailable");
  assert.deepEqual(s.incidents(), []);
  s.store.clickhouseUnavailable = false;
  s.minutes(5, () => s.requests(20, 20));
  assert.deepEqual(s.events(), ["opened"]);
  s.store.clickhouseUnavailable = true;
  s.minutes(10, s.beat);
  assert.equal(s.state(), "Unknown clickhouse_unavailable");
  assert.deepEqual(s.events(), ["opened"]);
  assert.equal(s.incidents()[0].resolved, null);
  // The minutes of the outage are still missing: silence proves nothing yet.
  s.store.clickhouseUnavailable = false;
  s.store.tracesLostAt = s.clock.now;
  s.minutes(4, s.beat);
  assert.deepEqual(s.events(), ["opened"]);
  s.minutes(3, s.beat);
  assert.deepEqual(s.events(), ["opened", "resolved"]);
});

for (const encoding of encodings)
  test(`over HTTP, a services credential's ${encoding} export gives a service without heartbeats its status, and never an instance`, async () => {
    const f = fixture({ NODE_ENV: "test" });
    const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
    try {
      const { token } = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" });
      const now = Date.now();
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/traces",
        headers: { authorization: "Bearer " + token, "content-type": contentType(encoding) },
        payload: encode(
          otlpRequest([
            {
              resource: {
                "service.namespace": f.scope.app,
                "deployment.environment.name": f.scope.environment,
                "service.name": "api",
                "service.instance.id": "pod-1",
              },
              spans: Array.from({ length: 10 }, () =>
                otlpSpan(now, { attributes: attrs({ "http.request.method": "GET", "http.response.status_code": 500 }) }),
              ),
            },
          ]),
          encoding,
        ),
      });
      assert.equal(response.statusCode, 200, response.body);
      for (let minute = 0; minute < 3; minute++) evaluateHealth(f.store, now + minute * 60000);
      const { data } = (
        await monitor.app.inject({
          url: `/v1/services/api?${new URLSearchParams(f.scope)}`,
          headers: { authorization: "Bearer " + f.read.token },
        })
      ).json();
      assert.deepEqual([data.status, data.reason], ["Degraded", "api_error_rate"]);
      assert.deepEqual(
        [data.signals.requests, data.signals.errors, data.signals.fromTraces],
        [10, 10, true],
      );
      assert.deepEqual([data.instances, data.freshness], [[], null]);
    } finally {
      await monitor.close();
      f.destroy();
    }
  });

test("one snapshot covers all services, rejects invalid results and alerts the operator separately", async t => {
  const now = Date.now(), bucket = Math.floor(now / 60000) * 60000;
  const histogram = [10, ...Array<number>(12).fill(0)];
  const service = { app: "restaurant", environment: "test", service: "api" };
  const sample = { ...service, bucket, requests: 10, errors: 3, timeouts: 1, histogram };
  const queries: string[] = [];
  let mode = "available";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/operator") {
      server.emit("delivery", JSON.parse(body));
      res.end("ok");
      return;
    }
    queries.push(body);
    if (mode === "down") res.writeHead(503).end("private");
    else if (mode === "invalid") res.end(JSON.stringify({ ...sample, requests: 99 }));
    else res.end([sample, { ...sample, service: "other" }, { ...sample, app: "other" }]
      .map(row => JSON.stringify(row)).join("\n") + "\n");
  });
  const original = process.env.HM_CLICKHOUSE_URL;
  t.after(() => {
    if (original === undefined) delete process.env.HM_CLICKHOUSE_URL;
    else process.env.HM_CLICKHOUSE_URL = original;
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  process.env.HM_CLICKHOUSE_URL = url;
  const f = fixture({
    HM_ALERT_URL: url + "/operator", HM_ALERT_IPS: "127.0.0.1",
    HM_ALERT_ALLOW_LOOPBACK: "1", HM_ALERT_TOKEN: "t".repeat(64),
  });
  t.after(() => f.destroy());
  // Read the fake HTTP service with the fixture's SQLite control state.
  const store = Object.create(f.store, { memoryTraces: { value: undefined } }) as typeof f.store;
  const registration = store.service(service)!;
  const evidence = () => serviceEvidence(store, registration, now);
  await refreshTraceHealth(store, now);
  assert.equal(evidence().signals.requests, 10);
  assert.equal(evidence().signals.errors, 3);
  assert.equal(evidence().signals.timeouts, 1);
  assert.equal(evidence().signals.samples, 10);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /sumForEachMerge/);
  assert.match(queries[0], /GROUP BY app, environment, service, minute/);
  mode = "invalid";
  // One failed query is no outage; the next one is.
  await refreshTraceHealth(store, now);
  assert.equal(store.clickhouseStatus, "normal");
  assert.equal(evidence().signals.requests, 10);
  await refreshTraceHealth(store, now);
  assert.equal(store.clickhouseStatus, "unavailable");
  assert.equal(evidence().signals.requests, 0);
  mode = "down";
  await refreshTraceHealth(store, now);
  assert.equal(evidence().candidate, "Unknown");
  const delivery = once(server, "delivery", { signal: AbortSignal.timeout(5000) });
  const stop = startAlerts(store);
  try {
    const [message] = await delivery;
    assert.deepEqual(message, {
      version: 1, event: "clickhouse_storage", status: "unavailable", reason: "unavailable",
    });
  } finally {
    stop();
  }
  assert.equal(store.one("SELECT 1 FROM incidents"), undefined);
  mode = "available";
  await refreshTraceHealth(store, now);
  assert.equal(store.clickhouseStatus, "normal");
  assert.equal(evidence().signals.requests, 10);
  assert.equal(queries.length, 5);
  // Reads work, but every trace is refused until ClickHouse has its tables.
  store.tracesReady = false;
  await refreshTraceHealth(store, now + 1000);
  assert.equal(store.clickhouseStatus, "unavailable");
  assert.equal(store.tracesLostAt, now + 1000);
});
