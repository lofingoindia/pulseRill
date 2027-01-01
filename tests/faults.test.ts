import { memoryDetail } from "../src/trace-detail.js";
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { fork } from "node:child_process";
import { once } from "node:events";
import { writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { Store } from "../src/store.js";
import { createMonitor } from "../src/server.js";
import { mysqlAdapter } from "../sdk/adapters.js";
import { buckets } from "../sdk/metrics.js";
import { startAlerts } from "../src/alerts.js";
import { createServer } from "node:http";
import { evaluateHealth, serviceEvidence } from "../src/health.js";

test("worker incident heartbeat is accepted through the HTTP contract", async () => {
  const f = fixture();
  f.store.register({
    ...f.scope,
    service: "worker",
    type: "worker",
    displayName: "Jobs",
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const token = f.store.issue({
    role: "ingest",
    owner: "tests",
    scopes: [f.scope],
    service: "worker",
  }).token;
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const now = Date.now();
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/heartbeat",
      headers: { authorization: "Bearer " + token },
      payload: {
        version: 1,
        ...f.scope,
        service: "worker",
        instance: "worker-1",
        boot: randomUUID(),
        sequence: 1,
        start: now,
        end: now,
        status: "Degraded",
        reason: "worker_failed",
        dependencies: [],
        capabilities: [
          "backlog",
          "backlog_capped",
          "source_incidents",
          "mail_delivery_incidents",
          "payment_reconciliation_incidents",
        ].map((name) => ({
          name,
          state: "available",
          source: "queue",
          value: name === "source_incidents" ? 1 : 0,
          unit: "count",
        })),
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const evidence = serviceEvidence(
      f.store,
      f.store.service({ ...f.scope, service: "worker" })!,
    );
    assert.equal(evidence.candidate, "Degraded");
    assert.ok(
      evidence.capabilities.some(
        (capability: unknown) =>
          (capability as { name: string }).name === "source_incidents",
      ),
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("unused Redis subscription does not inherit a stale degraded readiness gauge", () => {
  const f = fixture();
  try {
    const source = {
      ...f.scope,
      service: "redis",
      type: "redis",
      displayName: "Transport",
      metricNames: ["redis.subscriber_ready"],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    };
    f.store.register(source);
    const issued = f.store.issue({
        role: "ingest",
        owner: "tests",
        scopes: [f.scope],
        service: "redis",
      }),
      credential = f.store.authenticate("Bearer " + issued.token);
    const batch = {
      ...metricBatch(),
      service: "redis",
      metrics: [
        { name: "redis.subscriber_ready" as const, value: 0, labels: {} },
      ],
    };
    f.store.ingestMetrics(batch, credential);
    const now = Date.now();
    f.store.ingestHeartbeat(
      {
        ...batch,
        start: now,
        end: now,
        status: "Idle",
        reason: "transport_idle",
        dependencies: [],
        capabilities: [
          {
            name: "subscriber_readiness",
            state: "not_configured",
            source: "client",
          },
        ],
      },
      credential,
    );
    assert.equal(
      serviceEvidence(f.store, f.store.service(source)!).candidate,
      "Idle",
    );
  } finally {
    f.destroy();
  }
});

test("availability counts a durable cadence once and refuses silently truncated history", async () => {
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const at = Math.floor(Date.now() / 60000) * 60000 - 120000;
    evaluateHealth(f.store, at);
    evaluateHealth(f.store, at + 1);
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT SUM(samples) AS count FROM availability WHERE resolution=60000",
      )!.count,
      1,
    );
    evaluateHealth(f.store, at + 60000);
    const response = await monitor.app.inject({
      url: `/v1/availability?app=restaurant&environment=test&from=${at}&to=${at + 120000}&limit=1`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, 413);
    assert.equal(response.json().error, "query_point_limit");
    assert.equal(
      (await monitor.app.inject({ url: "/readyz" })).json().storage,
      undefined,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("driver cancellation failure has a deadline and never accumulates abandoned work", async () => {
  let calls = 0;
  const probe = mysqlAdapter(
    async () => {
      calls++;
      return new Promise(() => {});
    },
    { timeoutMs: 25 },
  );
  const start = performance.now();
  assert.equal((await probe()).reason, "probe_timeout");
  assert.ok(performance.now() - start < 500);
  assert.equal((await probe()).status, "Down");
  assert.equal(calls, 1);
});
test("collector ownership rejects a second writer and WAL survives process termination", async () => {
  const f = fixture();
  try {
    assert.throws(() => new Store(f.config), /Another collector owns/);
    f.store.close();
    const child = fork(
      new URL("./crash-fixture.js", import.meta.url),
      [f.directory],
      { stdio: ["ignore", "ignore", "pipe", "ipc"] },
    );
    let diagnostic = "";
    child.stderr?.on("data", (value) => {
      diagnostic += String(value);
    });
    const timer = setTimeout(() => child.kill(), 10000);
    try {
      const result = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(() => {
          throw new Error(diagnostic || "crash fixture exited early");
        }),
      ]);
      assert.equal(result[0], "committed");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      assert.ok(statSync(join(f.directory, "monitor.sqlite-wal")).size > 0);
      const recovered = new Store(f.config);
      assert.equal(
        recovered.one<{ value: number }>(
          "SELECT SUM(value) AS value FROM rollups WHERE resolution=60000",
        )!.value,
        10,
      );
      assert.equal(recovered.db.pragma("quick_check", { simple: true }), "ok");
      recovered.close();
    } finally {
      clearTimeout(timer);
      child.kill();
    }
  } finally {
    f.destroy();
  }
});
test("online backup is consistent during writes and remains independently readable", async () => {
  const f = fixture();
  try {
    const batch = metricBatch();
    f.store.ingestMetrics(batch, f.credential);
    const backup = f.store.backup();
    f.store.ingestMetrics(
      { ...batch, instance: "node-2", boot: randomUUID() },
      f.credential,
    );
    const file = await backup,
      reader = new Database(file, { readonly: true });
    assert.equal(reader.pragma("quick_check", { simple: true }), "ok");
    const count = (
      reader
        .prepare(
          "SELECT SUM(value) AS value FROM rollups WHERE resolution=60000",
        )
        .get() as { value: number }
    ).value;
    assert.ok(count === 10 || count === 20);
    reader.close();
    assert.equal(
      f.store.one<{ value: number }>(
        "SELECT SUM(value) AS value FROM rollups WHERE resolution=60000",
      )!.value,
      20,
    );
  } finally {
    f.destroy();
  }
});
test("busy writer fails boundedly and storage pressure preserves acknowledged metrics", () => {
  const f = fixture({ HM_STORAGE_SOFT_MB: "8", HM_STORAGE_HARD_MB: "16" });
  const lock = new Database(f.store.filename);
  try {
    const batch = metricBatch();
    f.store.ingestMetrics(batch, f.credential);
    lock.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    assert.throws(
      () =>
        f.store.ingestMetrics({ ...batch, instance: "node-2" }, f.credential),
      /locked/,
    );
    assert.ok(performance.now() - start < 1000);
    lock.exec("ROLLBACK");
    writeFileSync(
      join(f.directory, "owned-budget.bin"),
      Buffer.alloc(16 * 1048576),
    );
    assert.throws(
      () =>
        f.store.ingestMetrics({ ...batch, instance: "node-3" }, f.credential),
      /storage_pressure/,
    );
    assert.equal(
      f.store.one<{ value: number }>(
        "SELECT SUM(value) AS value FROM rollups WHERE resolution=60000",
      )!.value,
      10,
    );
    assert.equal(f.store.storage().pressure, "hard");
  } finally {
    if (lock.inTransaction) lock.exec("ROLLBACK");
    lock.close();
    f.destroy();
  }
});
test("corrupted SQLite never starts an empty replacement", () => {
  const f = fixture();
  try {
    f.store.close();
    writeFileSync(f.store.filename, "invalid database");
    assert.throws(() => new Store(f.config));
  } finally {
    f.destroy();
  }
});
test("combined route percentiles merge bucket counts rather than averages", () => {
  const f = fixture();
  try {
    const batch = metricBatch(),
      slow = Array(buckets.length + 1).fill(0) as number[],
      fast = [...slow];
    fast[0] = 99;
    slow[8] = 1;
    batch.metrics = [
      {
        name: "http.duration",
        count: 99,
        sum: 198,
        buckets: fast,
        labels: { route: "/health" },
      },
      {
        name: "http.duration",
        count: 1,
        sum: 2000,
        buckets: slow,
        labels: { route: "/orders/:id" },
      },
    ];
    f.store.ingestMetrics(batch, f.credential);
    const rows = f.store.metrics({
      ...f.scope,
      metric: "http.duration",
      from: batch.start,
      to: batch.end + 1000,
      limit: 10,
      resolution: 60000,
      aggregate: "1",
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 100);
    assert.ok(rows[0].p95! < 5);
    const route = f.store.metrics({
      ...f.scope,
      metric: "http.duration",
      route: "/orders/:id",
      from: batch.start,
      to: batch.end + 1000,
      limit: 10,
      resolution: 60000,
      aggregate: "1",
    });
    assert.equal(route[0].count, 1);
    assert.ok(route[0].p95! > 1000);
  } finally {
    f.destroy();
  }
});
test("retention removes expired detail while preserving aggregates, audits and active incidents", () => {
  const f = fixture();
  try {
    const now = Date.now(),
      batch = metricBatch(now - 8 * 86400000);
    f.store.ingestMetrics(batch, f.credential, now - 8 * 86400000);
    f.store.run(
      "INSERT INTO incidents(app,environment,service,status,reason,opened,updated) VALUES(?,?,?,'Down','unavailable',?,?)",
      f.scope.app,
      f.scope.environment,
      "api",
      now - 200 * 86400000,
      now,
    );
    f.store.run(
      "INSERT INTO audit(app,environment,at,actor,reason,before,after,revision) VALUES(?,?,?,'operator','retention test','{}','{}',1)",
      f.scope.app,
      f.scope.environment,
      now - 200 * 86400000,
    );
    f.store.cleanup(now);
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE resolution=60000",
      )!.count,
      0,
    );
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE resolution=300000",
      )!.count,
      1,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM audit")!
        .count,
      1,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM incidents")!
        .count,
      1,
    );
  } finally {
    f.destroy();
  }
});
test("trace pagination keeps ties and read credential revocation closes SSE", async () => {
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const now = Date.now() - 1000,
      batch = metricBatch();
    const spans = [1, 2, 3].map((i) => ({
      traceId: i.toString(16).padStart(32, "0"),
      spanId: i.toString(16).padStart(16, "0"),
      name: "http.request",
      kind: "server" as const,
      start: now,
      durationMs: 10,
      attributes: {},
    }));
    f.store.ingestTraces({ ...batch, spans }, f.credential);
    const headers = { authorization: "Bearer " + f.read.token },
      scope = new URLSearchParams(f.scope);
    const page1 = await monitor.app.inject({
      url: `/v1/traces?${scope}&limit=2`,
      headers,
    });
    assert.equal(page1.statusCode, 200, page1.body);
    const page2 = await monitor.app.inject({
      url: `/v1/traces?${scope}&limit=2&cursor=${encodeURIComponent(page1.json().nextCursor)}`,
      headers,
    });
    assert.equal(page2.statusCode, 200, page2.body);
    assert.equal(page2.json().data.length, 1);
    assert.equal(
      new Set(
        [...page1.json().data, ...page2.json().data].map(
          (t: { id: string }) => t.id,
        ),
      ).size,
      3,
    );
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const address = monitor.app.server.address() as { port: number },
      controller = new AbortController();
    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/stream?${scope}`,
      { headers, signal: controller.signal },
    );
    const reader = response.body!.getReader();
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /event: snapshot/,
    );
    f.store.revoke(f.read.id);
    monitor.publish();
    const end = await reader.read();
    assert.equal(end.done, true);
    controller.abort();
  } finally {
    await monitor.close();
    f.destroy();
  }
});
test("SQLite FULL rolls back receipts, reports failure and recovers after capacity is restored", () => {
  const f = fixture();
  try {
    const pages = f.store.db.pragma("page_count", { simple: true }) as number;
    f.store.db.pragma(`max_page_count=${pages}`);
    const base = metricBatch(),
      now = Date.now();
    let full = false;
    for (let i = 1; i <= 100; i++) {
      try {
        f.store.ingestHeartbeat(
          {
            ...base,
            sequence: i,
            start: now,
            end: now,
            status: "Healthy",
            reason: "connected",
            capabilities: [],
            dependencies: [],
          },
          f.credential,
          now,
        );
      } catch (error) {
        assert.equal((error as { code: string }).code, "SQLITE_FULL");
        full = true;
        break;
      }
    }
    assert.ok(full);
    assert.equal(f.store.failure, "SQLITE_FULL");
    const count = f.store.one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM receipts",
    )!.count;
    // The instance keeps its newest heartbeat: the last one that was stored.
    assert.deepEqual(f.store.all("SELECT id FROM observations"), [
      { id: count },
    ]);
    f.store.db.pragma(`max_page_count=${pages + 1000}`);
    f.store.ingestHeartbeat(
      {
        ...base,
        sequence: 200,
        start: now,
        end: now,
        status: "Healthy",
        reason: "connected",
        capabilities: [],
        dependencies: [],
      },
      f.credential,
      now,
    );
    assert.equal(f.store.failure, null);
  } finally {
    f.destroy();
  }
});
test("clock windows, overlap, registered version, trace cycles and instance churn fail closed", async () => {
  const f = fixture({ HM_MAX_INSTANCES: "1" }),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const batch = metricBatch();
    f.store.ingestMetrics(batch, f.credential);
    assert.throws(
      () => f.store.ingestMetrics({ ...batch, sequence: 2 }, f.credential),
      /interval_overlap/,
    );
    assert.throws(
      () =>
        f.store.ingestMetrics(
          {
            ...batch,
            sequence: 2,
            start: Date.now() + 60000,
            end: Date.now() + 60001,
          },
          f.credential,
        ),
      /timestamp_window/,
    );
    assert.throws(
      () =>
        f.store.ingestMetrics(
          {
            ...batch,
            sequence: 2,
            start: Date.now() - 600000,
            end: Date.now() - 600001,
          },
          f.credential,
        ),
      /timestamp_window/,
    );
    assert.throws(
      () =>
        f.store.ingestMetrics({ ...batch, instance: "churn" }, f.credential),
      /instance_identity_limit/,
    );
    const headers = { authorization: "Bearer " + f.ingest.token };
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: "/v1/ingest/metrics",
          headers,
          payload: { ...batch, version: 2 },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: "/v1/ingest/metrics",
          headers,
          payload: { ...batch, app: "hotel" },
        })
      ).statusCode,
      403,
    );
    const traceId = "a".repeat(32),
      a = "a".repeat(16),
      b = "b".repeat(16);
    const cycle = f.store.ingestTraces(
          {
            ...batch,
            spans: [
              {
                traceId,
                spanId: a,
                parentId: b,
                start: batch.end,
                durationMs: 1,
                name: "http.request",
                kind: "server",
                attributes: {},
              },
              {
                traceId,
                spanId: b,
                parentId: a,
                start: batch.end,
                durationMs: 1,
                name: "http.request",
                kind: "server",
                attributes: {},
              },
            ],
          },
          f.credential,
        );
    assert.equal(cycle.rejectedSpans, 0);
    const detail = memoryDetail(f.store, f.scope, traceId);
    assert.equal(detail.partial, true);
    assert.deepEqual(detail.spans, []);
    const response = await monitor.app.inject({
      url: "/v1/metrics?app=restaurant&environment=test&from=1&to=1791532800000",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, 422);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
test("independent alert receiver sees durable bounded retry and an idempotent delivery key", async () => {
  let accepted = false,
    sends = 0;
  const ids: string[] = [];
  const receiver = createServer((request, response) => {
    let body = "";
    request.on("data", (value) => {
      body += String(value);
    });
    request.on("end", () => {
      assert.equal(request.headers.authorization, "Bearer " + "t".repeat(64));
      ids.push(String(request.headers["idempotency-key"]));
      assert.equal(JSON.parse(body).service, "api");
      sends++;
      response.writeHead(accepted ? 200 : 503).end();
    });
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const f = fixture({
    HM_ALERT_URL: `http://127.0.0.1:${(receiver.address() as { port: number }).port}`,
    HM_ALERT_IPS: "127.0.0.1",
    HM_ALERT_TOKEN: "t".repeat(64),
    HM_ALERT_ALLOW_LOOPBACK: "1",
  });
  let stop = () => {};
  const wait = async (condition: () => boolean) => {
    const end = Date.now() + 4000;
    while (!condition()) {
      if (Date.now() > end) throw Error("alert test deadline");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const id = Number(
      f.store.run(
        "INSERT INTO incidents(app,environment,service,status,reason,opened,updated) VALUES(?,?,?,'Down','unavailable',?,?)",
        f.scope.app,
        f.scope.environment,
        "api",
        Date.now(),
        Date.now(),
      ).lastInsertRowid,
    );
    f.store.run(
      "INSERT INTO alerts(incident,event,due) VALUES(?,'opened',?)",
      id,
      Date.now(),
    );
    stop = startAlerts(f.store);
    await wait(() => !!f.store.one("SELECT id FROM alert_attempts"));
    stop();
    assert.equal(
      f.store.one<{ outcome: string }>("SELECT outcome FROM alerts")!.outcome,
      "rejected",
    );
    accepted = true;
    f.store.run("UPDATE alerts SET due=?", Date.now());
    stop = startAlerts(f.store);
    await wait(
      () =>
        !!f.store.one<{ delivered: number | null }>(
          "SELECT delivered FROM alerts",
        )?.delivered,
    );
    assert.equal(sends, 2);
    assert.equal(ids[0], ids[1]);
    assert.equal(
      f.store.one<{ attempts: number }>("SELECT attempts FROM alerts")!
        .attempts,
      2,
    );
  } finally {
    stop();
    await new Promise<void>((resolve) => {
      receiver.close(() => resolve());
      receiver.closeAllConnections();
    });
    f.destroy();
  }
});
