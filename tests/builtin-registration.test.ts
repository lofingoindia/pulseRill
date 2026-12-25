// #180: built-in metrics need no registration. Any catalog name with
// schema-valid labels is stored; the series ceiling, not the registration,
// bounds cardinality, and it drops entries one at a time.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import {
  MonitorClient,
  type NodeRequest,
  type ExportErrorEvent,
} from "../sdk/index.js";
import type { MetricsBatch, Registration } from "../src/protocol.js";

type Point = { metric: string; labels: Record<string, string>; value: number };

/** A real collector on localhost and an SDK client for a newly registered service. */
async function collector(
  env: NodeJS.ProcessEnv,
  registration: Pick<Registration, "service" | "type"> &
    Partial<Pick<Registration, "metricNames" | "labels">>,
) {
  const f = fixture({ NODE_ENV: "test", ...env });
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
  f.store.register({
    ...f.scope,
    displayName: registration.service,
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
    ...registration,
  });
  const token = f.store.issue({
    role: "ingest",
    owner: "tests",
    scopes: [f.scope],
    service: registration.service,
  }).token;
  const events: ExportErrorEvent[] = [];
  const client = new MonitorClient({
    ...f.scope,
    service: registration.service,
    instance: "node-1",
    endpoint,
    token,
    timers: false,
    sampleRate: 0,
    onError: (event) => void events.push(event),
  });
  const points = async (metric: string) => {
    const response = await fetch(
      `${endpoint}/v1/metrics?${new URLSearchParams({ ...f.scope, service: registration.service, metric })}`,
      { headers: { authorization: "Bearer " + f.read.token } },
    );
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: { points: Point[] } }).data.points;
  };
  /** Sum of a metric's values by its labels. */
  const totals = async (metric: string) => {
    const sums: Record<string, number> = {};
    for (const point of await points(metric)) {
      const key = JSON.stringify(point.labels);
      sums[key] = (sums[key] ?? 0) + point.value;
    }
    return sums;
  };
  return {
    f,
    client,
    events,
    totals,
    close: async () => {
      try {
        await client.shutdown();
        await monitor.close();
      } finally {
        f.destroy();
      }
    },
  };
}

test("an app that registers no labels or metric names gets every built-in HTTP metric from the SDK middleware and request(), CORS preflight and new routes included (#180)", async () => {
  const c = await collector({}, { service: "shop-api", type: "api" });
  // Express-style routing: the router sets req.route when a route matches.
  // `app.options("*", cors())` answers a preflight with the route "*".
  const middleware = c.client.middleware();
  const http = createServer((req, res) =>
    middleware(req as NodeRequest, res, () => {
      const express = req as unknown as Record<string, unknown>;
      if (req.method === "OPTIONS") {
        express.route = { path: "*" };
        return void res.writeHead(204).end();
      }
      const [, first, id] = req.url!.split("/");
      if (first === "orders") {
        express.params = { id };
        express.route = { path: "/orders/:id" };
        return void res.end("ok");
      }
      if (first === "reports") {
        // A route this release added; it times out upstream.
        express.params = { id };
        express.route = { path: "/reports/:id" };
        return void res.writeHead(504).end();
      }
      res.writeHead(404).end(); // no route matched
    }),
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  try {
    const preflight = await fetch(origin + "/api/user/cart", {
      method: "OPTIONS",
      headers: {
        origin: "https://shop.example",
        "access-control-request-method": "POST",
      },
    });
    assert.equal(preflight.status, 204);
    for (const path of ["/orders/7", "/orders/8", "/reports/3", "/missing"])
      await (await fetch(origin + path)).arrayBuffer();
    // The WHATWG handler wrapper of a route handler (Next.js style).
    const handler = c.client.request("/api/items/[id]", async () => new Response("ok"));
    assert.equal((await handler(new Request("http://shop.example/api/items/9"))).status, 200);
    await c.client.flush();

    assert.deepEqual(c.events, []);
    assert.equal(c.client.stats().dropped, 0);
    assert.equal(c.client.stats().pending, 0);
    // Route templates, method and status class; the CORS catch-all and the
    // request no route matched share "unmatched".
    assert.deepEqual(await c.totals("http.requests"), {
      '{"route":"unmatched","method":"OPTIONS","outcome":"success"}': 1,
      '{"route":"/orders/:id","method":"GET","outcome":"success"}': 2,
      '{"route":"/reports/:id","method":"GET","outcome":"timeout"}': 1,
      '{"route":"unmatched","method":"GET","outcome":"client_error"}': 1,
      '{"route":"/api/items/[id]","method":"GET","outcome":"success"}': 1,
    });
    assert.deepEqual(await c.totals("http.errors"), { '{"route":"/reports/:id","method":"GET"}': 1 });
    assert.deepEqual(await c.totals("http.timeouts"), { '{"route":"/reports/:id","method":"GET"}': 1 });
    assert.equal(Object.keys(await c.totals("http.duration")).length, 5);
    assert.deepEqual(Object.keys(await c.totals("http.active")), ["{}"]);
  } finally {
    http.close();
    await c.close();
  }
});

test("a worker whose registration lists other stages gets its worker metrics for an unregistered stage (#180)", async () => {
  // Registered before the app added the googleAuthCleanup stage, and
  // without the snapshot metrics or a queue.
  const c = await collector(
    {},
    {
      service: "scheduled-worker",
      type: "worker",
      metricNames: ["worker.processed", "worker.failed", "worker.duration"],
      labels: { stage: ["sendDigest"] },
    },
  );
  try {
    const stage = { stage: "googleAuthCleanup" };
    await c.client.operation("cleanup", "worker", async () => "ok", stage);
    await assert.rejects(
      c.client.operation("cleanup", "worker", async () => {
        throw new Error("fixture failure");
      }, stage),
      /fixture failure/,
    );
    await c.client.operation("digest", "worker", async () => "ok", { stage: "sendDigest" });
    c.client.workerSnapshot({ backlog: 3, lastSuccess: 1700000000 }, "googleAuthCleanup");
    c.client.record("queue.waiting", 4, { engine: "sql-jobs", queue: "auth-cleanup" });
    c.client.record("operations.exceptions", 1);
    await c.client.flush();

    assert.deepEqual(c.events, []);
    assert.equal(c.client.stats().dropped, 0);
    assert.deepEqual(await c.totals("worker.processed"), {
      '{"stage":"googleAuthCleanup"}': 1,
      '{"stage":"sendDigest"}': 1,
    });
    assert.deepEqual(await c.totals("worker.failed"), { '{"stage":"googleAuthCleanup"}': 1 });
    assert.equal(Object.keys(await c.totals("worker.duration")).length, 2);
    assert.deepEqual(await c.totals("worker.backlog"), { '{"stage":"googleAuthCleanup"}': 3 });
    assert.deepEqual(await c.totals("worker.last_success"), {
      '{"stage":"googleAuthCleanup"}': 1700000000,
    });
    assert.deepEqual(await c.totals("queue.waiting"), {
      '{"queue":"auth-cleanup","engine":"sql-jobs"}': 4,
    });
    assert.deepEqual(await c.totals("operations.exceptions"), { "{}": 1 });
  } finally {
    await c.close();
  }
});

test("past the series ceiling, built-in entries are dropped one at a time and nothing else in the packet is lost (#180)", async () => {
  // Room for 4 series in the service, 5 in the app (the fixture's own
  // service has none).
  const c = await collector(
    { HM_MAX_SERIES: "4", HM_MAX_APP_SERIES: "5" },
    { service: "shop-api", type: "api" },
  );
  try {
    const requests = (route: string, value: number) =>
      c.client.bind("http.requests", { route })(value);
    requests("/a", 1);
    requests("/b", 1);
    await c.client.flush();
    assert.equal(c.client.stats().dropped, 0);
    // The known series and two new ones fit; three more new series do not.
    requests("/a", 10);
    requests("/b", 20);
    for (const [index, route] of ["/c", "/d", "/e", "/f", "/g"].entries())
      requests(route, index + 1);
    await c.client.flush();
    assert.equal(c.client.stats().pending, 0);
    assert.equal(c.client.stats().dropped, 3 + 4 + 5);
    assert.deepEqual(c.events, [{ kind: "rejected", status: 200, code: "series_limit" }]);
    assert.deepEqual(await c.totals("http.requests"), {
      '{"route":"/a"}': 11,
      '{"route":"/b"}': 21,
      '{"route":"/c"}': 1,
      '{"route":"/d"}': 2,
    });
    // The app ceiling (5) drops the same way: a second service has room for
    // one new series, and its stored series keep their samples.
    const second = c.f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [c.f.scope],
      service: "api",
    });
    const ack = c.f.store.ingestMetrics(
      {
        version: 1,
        ...c.f.scope,
        service: "api",
        instance: "node-1",
        boot: randomUUID(),
        sequence: 1,
        start: Math.floor((Date.now() - 100) / 60000) * 60000,
        end: Date.now() - 100,
        metrics: [
          { name: "http.requests", value: 5, labels: { route: "/x" } },
          { name: "http.requests", value: 6, labels: { route: "/y" } },
        ],
      },
      c.f.store.authenticate("Bearer " + second.token),
    );
    assert.deepEqual(
      [ack.rejectedMetrics, ack.rejectedSamples, ack.rejectReasons, ack.rejectedMetricNames],
      [1, 6, { series_limit: 1 }, ["http.requests"]],
    );
    assert.deepEqual(
      c.f.store.all(
        "SELECT service, labels FROM series WHERE service='api' ORDER BY labels",
      ),
      [{ service: "api", labels: '{"route":"/x"}' }],
    );
  } finally {
    await c.close();
  }
});

const day = 86400000,
  hour = 3600000;
/** A service `service` in the fixture's scope and an ingest credential for it. */
function source(f: ReturnType<typeof fixture>, service: string) {
  f.store.register({
    ...f.store.service({ ...f.scope, service: "api" })!,
    service,
    labels: { route: ["/orders/:id"] },
  });
  return f.store.authenticate(
    "Bearer " +
      f.store.issue({ role: "ingest", owner: "t", scopes: [f.scope], service })
        .token,
  );
}

test("a one-time burst of raw paths frees the series ceiling an hour later, and its series go with their history (#180)", () => {
  const f = fixture();
  try {
    const credential = source(f, "svc");
    const base = { ...metricBatch(), service: "svc" };
    let sequence = 0;
    const send = (now: number, metrics: MetricsBatch["metrics"]) =>
      f.store.ingestMetrics(
        { ...base, sequence: ++sequence, start: now - 1000, end: now - 100, metrics },
        credential,
        now,
      );
    // The reviewer's repro: ten minutes of a raw-path bug, 20 distinct paths
    // a minute, fills the default service ceiling (200).
    const t0 = Math.floor(Date.now() / hour) * hour - 59 * day;
    for (let m = 0; m < 10; m++)
      assert.equal(
        send(
          t0 + m * 60000 + 1000,
          Array.from({ length: 20 }, (_, k) => ({
            name: "http.requests" as const,
            labels: { route: `/orders/${m * 20 + k}` },
            value: 1,
          })),
        ).rejectedMetrics,
        0,
      );
    // While the burst is recent the ceiling holds: a new route is dropped.
    const during = send(t0 + 50 * 60000 + 1000, [
      { name: "http.requests", labels: { route: "/invoices/:id" }, value: 1 },
    ]);
    assert.deepEqual(during.rejectReasons, { series_limit: 1 });
    // 59 days later, after the fix: a new route, the route dropped above, a
    // worker stage and a new custom definition all fit.
    const now = t0 + 59 * day + 1000;
    for (let pass = 0; pass < 20; pass++) f.store.cleanup(now);
    f.store.changeCustomDefinition(
      {
        definition: {
          app: "restaurant",
          environment: "test",
          service: "svc",
          name: "custom.order.retries",
          kind: "counter",
          unit: "count",
          description: "Approved order retry deltas",
          labels: { stage: ["checkout"] },
          updateBehavior: "interval_delta",
          signed: false,
          maxSeries: 1,
          maxSamplesPerMinute: 1000,
          expectedCadenceSeconds: 15,
          enabled: true,
        },
        revision: 0,
        reason: "Approved fixed operational metric",
      },
      "operator",
      randomBytes(16).toString("hex"),
      now,
    );
    const after = send(now, [
      { name: "http.requests", labels: { route: "/orders/:id" }, value: 1 },
      { name: "http.requests", labels: { route: "/invoices/:id" }, value: 1 },
      { name: "worker.processed", labels: { stage: "send" }, value: 1 },
      {
        name: "custom.order.retries",
        labels: { stage: "checkout" },
        value: 1,
        definitionRevision: 1,
      },
    ]);
    assert.deepEqual(
      [after.rejectedMetrics, after.rejectReasons],
      [0, {}],
    );
    const junk = (table: string) =>
      f.store.one<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ${table} WHERE service='svc' AND labels GLOB '{"route":"/orders/[0-9]*'`,
      )!.count;
    // The burst's hourly rows are still kept, so are its series.
    assert.equal(junk("series"), 200);
    // Once its last rollups expire (hourly, 180 days), maintenance deletes
    // the burst's series; the series written on day 59 keep theirs.
    const later = t0 + 181 * day;
    for (let pass = 0; pass < 20; pass++) f.store.cleanup(later);
    assert.equal(junk("rollups"), 0);
    assert.equal(junk("series"), 0);
    assert.deepEqual(
      f.store
        .all<{ metric: string; labels: string }>(
          "SELECT metric, labels FROM series WHERE service='svc' ORDER BY metric, labels",
        )
        .map((row) => row.metric + row.labels),
      [
        'custom.order.retries{"stage":"checkout"}',
        'http.requests{"route":"/invoices/:id"}',
        'http.requests{"route":"/orders/:id"}',
        'worker.processed{"stage":"send"}',
      ],
    );
  } finally {
    f.destroy();
  }
});

test("a sustained flood of distinct routes stays within the service and app ceilings, with every drop counted (#180)", () => {
  const f = fixture({ HM_MAX_SERIES: "20", HM_MAX_APP_SERIES: "30" });
  try {
    const credentials = ["flood-a", "flood-b"].map((service) => ({
      service,
      credential: source(f, service),
      sequence: 0,
      boot: randomUUID(),
    }));
    const active = (now: number, service?: string) =>
      f.store.one<{ count: number }>(
        `SELECT COUNT(*) AS count FROM series WHERE last_seen>?${service ? " AND service=?" : ""}`,
        ...[now - hour, ...(service ? [service] : [])],
      )!.count;
    const start = Math.floor(Date.now() / hour) * hour - 4 * hour;
    const admitted: number[] = [];
    for (let minute = 0; minute < 180; minute++) {
      const now = start + minute * 60000 + 1000;
      for (const [index, sender] of credentials.entries()) {
        // 25 new raw paths a minute, plus 5 paths of an hour ago that are
        // stored but no longer written: neither may pass the ceilings.
        const metrics = [
          ...Array.from({ length: 25 }, (_, k) => `/${sender.service}/${minute}/${k}`),
          ...(minute >= 60
            ? Array.from({ length: 5 }, (_, k) => `/${sender.service}/${minute - 60}/${k}`)
            : []),
        ].map((route) => ({ name: "http.requests" as const, labels: { route }, value: 1 }));
        const ack = f.store.ingestMetrics(
          {
            ...metricBatch(),
            service: sender.service,
            boot: sender.boot,
            sequence: ++sender.sequence,
            start: now - 1000,
            end: now - 100,
            metrics,
          },
          sender.credential,
          now,
        );
        const stored = metrics.length - ack.rejectedMetrics;
        if (index === 0) admitted[Math.floor(minute / 60)] = (admitted[Math.floor(minute / 60)] ?? 0) + stored;
        // Every refused entry is reported, as series_limit.
        assert.deepEqual(
          ack.rejectReasons,
          ack.rejectedMetrics ? { series_limit: ack.rejectedMetrics } : {},
        );
        assert.ok(active(now, sender.service) <= 20);
        assert.ok(active(now) <= 30);
      }
      f.store.cleanup(now);
    }
    // The first service fills its ceiling, then gets a new place only as one
    // of its series has not been written for an hour: at most 20 new series
    // an hour, whatever the flood sends.
    assert.deepEqual(admitted, [20, 20, 20]);
    assert.equal(active(start + 180 * 60000), 30);
  } finally {
    f.destroy();
  }
});

test("a built-in name only a newer SDK knows costs its own entries, not the packet; a malformed entry still refuses it", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    let sequence = 0;
    const packet = metricBatch();
    const send = async (...extra: unknown[]) => {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        headers: { authorization: "Bearer " + f.ingest.token },
        payload: {
          ...packet,
          sequence: ++sequence,
          start: packet.start + sequence,
          end: packet.start + sequence,
          metrics: [{ name: "http.requests", value: 10, labels: {} }, ...extra],
        },
      });
      return { status: response.statusCode, body: response.json() };
    };
    const points = () =>
      f.store.one<{ points: number }>("SELECT points FROM source_ingest_quota")!.points;
    const { status, body } = await send(
      { name: "http.body_size", labels: { route: "/", size_class: "large" }, count: 3, sum: 9, buckets: [1, 2] },
      { name: "nodejs.eventloop.delay", value: 2, labels: {} },
    );
    assert.equal(status, 200);
    assert.deepEqual(
      [body.data.rejectedMetrics, body.data.rejectedSamples, body.data.rejectReasons],
      [2, 4, { unknown_metric: 2 }],
    );
    assert.deepEqual(body.data.rejectedMetricNames, ["http.body_size", "nodejs.eventloop.delay"]);
    assert.deepEqual(f.store.all("SELECT DISTINCT metric FROM rollups"), [{ metric: "http.requests" }]);
    assert.equal(points(), 1, "a dropped entry uses none of the source's points");
    for (const malformed of [
      { name: "http.requests", value: 1, labels: { size_class: "large" } },
      { name: "http.body_size", value: "1", labels: {} },
      { name: "http.body_size", value: 1, labels: {}, unit: "bytes" },
      { name: "http.body_size", value: 1, labels: { route: 1 } },
      { name: "Http.requests", value: 1, labels: {} },
      { name: "requests", value: 1, labels: {} },
      { name: "custom.Not_valid", value: 1, labels: {}, definitionRevision: 1 },
    ])
      assert.deepEqual(await send(malformed), { status: 400, body: { error: "invalid_request" } });
    assert.equal(points(), 1);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
