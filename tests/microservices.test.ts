import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.js";
import { MonitorClient, catalog } from "../sdk/index.js";
import { createMonitor } from "../src/server.js";
import { evaluateHealth } from "../src/health.js";
import { backendPair } from "../examples/backends.js";

test("restaurant and hotel integrate over HTTP with real scoped ingestion, propagation, SSE and history", async (context) => {
  context.mock.method(Math, "random", () => 0);
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const clients: MonitorClient[] = [],
    backends: Awaited<ReturnType<typeof backendPair>>[] = [];
  let fail = false;
  try {
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
    const source = (
      app: string,
      service: string,
      type: "api" | "worker" | "postgresql" | "clickhouse",
      dependencies: string[] = [],
    ) => {
      const scope = { app, environment: "integration" };
      f.store.register({
        ...scope,
        service,
        type,
        displayName: service,
        metricNames: Object.keys(catalog),
        labels: {
          route: ["/work"],
          dependency: ["worker", "analytics"],
          operation: ["query", "dispatch"],
        },
        dependencies,
        expectedCadenceSeconds: 60,
      });
      const token = f.store.issue({
        role: "ingest",
        owner: "example",
        scopes: [scope],
        service,
      });
      const client = new MonitorClient({
        ...scope,
        service,
        endpoint,
        token: token.token,
        instance: "demo-1",
        timers: false,
      });
      clients.push(client);
      return client;
    };
    for (const app of ["restaurant-demo", "hotel-demo"]) {
      const restaurant = app === "restaurant-demo",
        engine = restaurant ? "postgresql" : "clickhouse";
      const database = source(app, "database", engine),
        downstream = source(
          app,
          restaurant ? "worker" : "analytics",
          "worker",
          ["database"],
        ),
        api = source(app, "api", "api", [downstream.options.service]);
      const backend = await backendPair({
        api,
        downstream,
        database,
        engine,
        read: async (sql) => {
          if (fail)
            throw Object.assign(new Error("fixture outage"), {
              code: "ECONNREFUSED",
            });
          if (sql.includes("SELECT 1")) return [{ connected: 1 }];
          if (sql.includes("pg_stat_database"))
            return [
              {
                commits: 20,
                rollbacks: 0,
                cache_hits: 50,
                blocks_read: 10,
                deadlocks: 0,
              },
            ];
          if (sql.includes("pg_stat_activity"))
            return [{ connections: 2, active_queries: 1 }];
          if (sql.includes("system.metrics"))
            return [{ metric: "Query", value: 1 }];
          return [];
        },
      });
      backends.push(backend);
      api.heartbeat("Healthy", "process_alive");
      downstream.heartbeat("Healthy", "worker_active");
      assert.equal((await fetch(backend.url)).status, 200);
    }
    await Promise.all(clients.map((client) => client.flush()));
    const scope = { app: "restaurant-demo", environment: "integration" },
      read = f.store.issue({ role: "read", owner: "viewer", scopes: [scope] }),
      headers = { Authorization: "Bearer " + read.token },
      query = new URLSearchParams(scope);
    const metrics = await fetch(
      `${endpoint}/v1/metrics?${query}&service=api&metric=http.requests&aggregate=1`,
      { headers },
    );
    assert.equal(metrics.status, 200);
    assert.equal((await metrics.json()).data.points[0].value, 1);
    const traces = await fetch(`${endpoint}/v1/traces?${query}`, { headers });
    const list = (await traces.json()).data;
    assert.equal(list.length, 1);
    const detail = await fetch(`${endpoint}/v1/traces/${list[0].id}?${query}`, {
      headers,
    });
    const trace = (await detail.json()).data;
    assert.equal(trace.partial, false);
    assert.equal(trace.spans.length, 4);
    assert.deepEqual(
      new Set(trace.spans.map((span: { service: string }) => span.service)),
      new Set(["api", "worker"]),
    );
    assert.equal(
      trace.spans.filter((span: { parent: string | null }) => !span.parent)
        .length,
      1,
    );
    assert.equal(
      (
        await fetch(
          `${endpoint}/v1/traces?app=hotel-demo&environment=integration`,
          { headers },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${endpoint}/v1/apps`, {
          headers: { Authorization: "Bearer " + clients[0].options.token },
        })
      ).status,
      403,
    );
    const stream = await fetch(`${endpoint}/v1/stream?${query}`, { headers }),
      reader = stream.body!.getReader();
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /snapshot/,
    );
    fail = true;
    assert.equal((await fetch(backends[0].url)).status, 503);
    for (let i = 0; i < 3; i++) {
      const database = clients[0];
      database.heartbeat("Down", "probe_failed");
      await database.flush();
      evaluateHealth(f.store);
    }
    monitor.publish();
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /change/,
    );
    await reader.cancel();
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM incidents WHERE app='restaurant-demo' AND service='database' AND resolved IS NULL",
      )!.count,
      1,
    );
    assert.ok(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM spans WHERE app='hotel-demo'",
      )!.count >= 4,
    );
  } finally {
    await Promise.all(backends.map((backend) => backend.close()));
    await Promise.all(clients.map((client) => client.shutdown()));
    await monitor.close();
    f.destroy();
  }
});
