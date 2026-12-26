import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  configuration,
  consoleStreamLimit,
  defaultPolicy,
} from "../src/config.js";
import { Store } from "../src/store.js";
import { createMonitor } from "../src/server.js";
import { actorSignature } from "../src/actor.js";
import {
  buckets,
  metricsSchema,
  percentile,
  type MetricsBatch,
  type Heartbeat,
  type Registration,
} from "../src/protocol.js";
import { evaluateHealth } from "../src/health.js";

test(".env.example sets every collector setting it names to the collector default", () => {
  // The quick start copies .env.example, so a value there that differs from
  // the default silently changes a fresh install (HM_MAX_TRACE_DEPTH was 16
  // there and 128 in the code).
  const base = {
    HM_DATA_DIR: tmpdir(),
    HM_ACTOR_KEY: "a".repeat(64),
  };
  const lines = readFileSync(".env.example", "utf8")
    .split("\n")
    .filter((line) => /^HM_\w+=/.test(line) && !line.startsWith("HM_DATA_DIR="));
  assert.ok(lines.length > 30);
  const defaults = configuration(base);
  for (const line of lines) {
    const at = line.indexOf("=");
    assert.deepEqual(
      configuration({ ...base, [line.slice(0, at)]: line.slice(at + 1) }),
      defaults,
      line,
    );
  }
});

function fixture(overrides: NodeJS.ProcessEnv = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "pulserill-"));
  const config = configuration({
    HM_DATA_DIR: dataDir,
    HM_DISK_HEADROOM_MB: "0",
    HM_ACTOR_KEY: "a".repeat(64),
    ...overrides,
  });
  const store = new Store(config);
  const source: Registration = {
    app: "restaurant",
    environment: "test",
    service: "api",
    type: "api",
    displayName: "Orders",
    metricNames: ["http.requests", "http.errors", "http.duration"],
    labels: { route: ["/orders/:id"] },
    dependencies: [],
    expectedCadenceSeconds: 60,
  };
  store.register(source);
  const ingest = store.issue({
    role: "ingest",
    owner: "test",
    scopes: [{ app: source.app, environment: source.environment }],
    service: source.service,
  });
  // Explicit scopes contain identity only, never source metadata.
  return {
    config,
    store,
    source,
    ingest,
    destroy: () => {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
function metricBatch(now = Date.now()): MetricsBatch {
  const end = now - 1000,
    start = Math.floor(end / 60000) * 60000;
  return {
    version: 1,
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "node-1",
    boot: randomUUID(),
    sequence: 1,
    start,
    end,
    metrics: [
      { name: "http.requests", value: 10, labels: { route: "/orders/:id" } },
    ],
  };
}
test("deployment safety settings fail closed", () => {
  assert.throws(() => configuration({ HM_HOST: "0.0.0.0" }));
  assert.throws(() => configuration({ HM_STORAGE_SOFT_MB: "800" }));
  assert.throws(() => configuration({ HM_MAX_APPS: "1.5" }));
  assert.throws(() => configuration({ HM_ACTOR_KEY: "short" }));
});
test("the soft budget stays inside the database file's limit; the shipped budgets already do", () => {
  const budgets = (soft: string, hard: string) => {
    const { softBytes, softLimited } = configuration({
      HM_STORAGE_SOFT_MB: soft,
      HM_STORAGE_HARD_MB: hard,
    });
    return [softBytes / 1048576, softLimited];
  };
  assert.deepEqual(budgets("700", "1000"), [700, false]);
  assert.deepEqual(budgets("701", "1000"), [700, true]);
  assert.deepEqual(budgets("999", "1000"), [700, true]);
  assert.equal(configuration({}).softLimited, false);
  // .env.example equals the defaults (above); the Docker deployment has its own.
  for (const file of ["deploy/.env.example", "deploy/compose.yaml"]) {
    const text = readFileSync(file, "utf8");
    const value = (name: string) =>
      new RegExp(`PULSERILL_STORAGE_${name}_MB(?:=|:-)(\\d+)`).exec(text)![1];
    assert.deepEqual(
      budgets(value("SOFT"), value("HARD")),
      [Number(value("SOFT")), false],
      file,
    );
  }
});
test("a filling database reaches soft pressure, and still takes heartbeats, before it is full", () => {
  const f = fixture({ HM_STORAGE_SOFT_MB: "15", HM_STORAGE_HARD_MB: "16" });
  try {
    f.store.db.exec("CREATE TABLE filling(data BLOB)");
    const fill = f.store.db.prepare(
      "INSERT INTO filling VALUES(zeroblob(262144))",
    );
    while (f.store.storage().pressure === "normal") fill.run();
    const now = Date.now();
    f.store.ingestHeartbeat(
      {
        ...metricBatch(),
        start: now,
        end: now,
        status: "Healthy",
        reason: "connected",
        capabilities: [],
        dependencies: [],
      },
      f.store.authenticate("Bearer " + f.ingest.token),
      now,
    );
  } finally {
    f.destroy();
  }
});
test("HM_MAX_SSE_CLIENTS leaves the Console at least one live stream", () => {
  // The Console reserves at least one slot for direct readers, so a single
  // slot would leave it none: refused with a clear error instead.
  assert.throws(
    () => configuration({ HM_MAX_SSE_CLIENTS: "1" }),
    /HM_MAX_SSE_CLIENTS: must be at least 2/,
  );
  for (const value of [2, 3, 5, 50, 200]) {
    const config = configuration({ HM_MAX_SSE_CLIENTS: String(value) });
    assert.equal(config.maxSseClients, value);
    const relay = consoleStreamLimit(value);
    assert(relay >= 1 && relay < value, `${value} -> ${relay}`);
  }
  assert.equal(consoleStreamLimit(2), 1);
  assert.equal(consoleStreamLimit(50), 40);
});
test("empty settings are unset and numbers must be plain decimals", () => {
  const empty = configuration({
    HM_DATA_DIR: "",
    HM_DISK_HEADROOM_MB: "",
    HM_MAX_SAMPLE_RATE: "",
    HM_PORT: "",
  });
  assert.equal(empty.dataDir, join(process.cwd(), "data"));
  assert.notEqual(empty.dataDir, process.cwd());
  assert.equal(empty.diskHeadroomBytes, 128 * 1048576);
  assert.equal(empty.maxSampleRate, 1);
  assert.equal(empty.port, 4187);
  const blank = configuration({
    HM_HOST: "",
    HM_TRUSTED_PROXIES: "",
    HM_ACTOR_KEY: "",
    HM_ALERT_FORMAT: "",
    HM_ALERT_URL: "",
    HM_ALERT_IPS: "",
    HM_ALERT_TOKEN: "",
    HM_ALERT_ALLOW_LOOPBACK: "",
  });
  assert.equal(blank.host, "127.0.0.1");
  assert.deepEqual(blank.trustedProxies, []);
  assert.equal(blank.actorKey, undefined);
  assert.equal(blank.alertFormat, "pulserill");
  assert.equal(blank.alertUrl, undefined);
  assert.deepEqual(blank.alertIps, []);
  // Entries are trimmed like HM_TRUSTED_PROXIES (#172).
  assert.deepEqual(
    configuration({ HM_ALERT_IPS: " 1.2.3.4, 5.6.7.8 ,," }).alertIps,
    ["1.2.3.4", "5.6.7.8"],
  );
  assert.equal(blank.alertToken, undefined);
  assert.equal(blank.alertAllowLoopback, false);
  // Whitespace-only is unset too: a blank actor key or alert URL must not
  // enable (and then fail) actor signing or external alerts.
  const spaces = configuration({
    HM_HOST: " ",
    HM_ACTOR_KEY: "   ",
    HM_ALERT_URL: " ",
    HM_ALERT_TOKEN: " ",
  });
  assert.equal(spaces.host, "127.0.0.1");
  assert.equal(spaces.actorKey, undefined);
  assert.equal(spaces.alertUrl, undefined);
  assert.equal(spaces.alertToken, undefined);
  assert.equal(configuration({ HM_PORT: "4096" }).port, 4096);
  assert.equal(configuration({ HM_MAX_SAMPLE_RATE: "0.02" }).maxSampleRate, 0.02);
  for (const bad of ["0x1000", "4.096e3", "1e3", "0b1", "+4096", " 4096", "4096.0"])
    assert.throws(() => configuration({ HM_PORT: bad }), /Invalid HM_PORT/, bad);
  for (const bad of ["5e-2", "0x0", "-0.01"])
    assert.throws(
      () => configuration({ HM_MAX_SAMPLE_RATE: bad }),
      /Invalid HM_MAX_SAMPLE_RATE/,
      bad,
    );
});
test("strict metric protocol and histogram estimates preserve counts", () => {
  assert.throws(() =>
    metricsSchema.parse({ ...metricBatch(), password: "sensitive" }),
  );
  const one = buckets.map(() => 0).concat(0);
  one[3] = 100;
  assert.equal(percentile(one, 0.95), 48.75);
  assert.equal(
    percentile(
      one.map(() => 0),
      0.95,
    ),
    null,
  );
});
test("interval deltas are durable, idempotent, isolated and replay-conflict safe", () => {
  const f = fixture();
  try {
    const credential = f.store.authenticate("Bearer " + f.ingest.token),
      batch = metricBatch();
    assert.equal(f.store.db.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(f.store.db.pragma("synchronous", { simple: true }), 2);
    assert.equal(f.store.ingestMetrics(batch, credential).duplicate, false);
    assert.equal(f.store.ingestMetrics(batch, credential).duplicate, true);
    assert.throws(
      () =>
        f.store.ingestMetrics(
          {
            ...batch,
            metrics: [
              {
                name: "http.requests",
                value: 11,
                labels: { route: "/orders/:id" },
              },
            ],
          },
          credential,
        ),
      /batch_conflict/,
    );
    assert.throws(
      () => f.store.ingestMetrics({ ...batch, app: "hotel" }, credential),
      /scope_denied/,
    );
    const query = {
      app: batch.app,
      environment: batch.environment,
      from: batch.start,
      to: batch.end + 1000,
      resolution: 60000,
      limit: 100,
    };
    assert.equal(f.store.metrics(query)[0].value, 10);
    f.store.close();
    const reopened = new Store(f.config);
    assert.equal(reopened.metrics(query)[0].value, 10);
    reopened.revoke(f.ingest.id);
    assert.throws(
      () => reopened.authenticate("Bearer " + f.ingest.token),
      /unauthorized/,
    );
    reopened.close();
  } finally {
    f.destroy();
  }
});
test("invalid batch rolls back its receipt and all series", () => {
  const f = fixture();
  try {
    const credential = f.store.authenticate("Bearer " + f.ingest.token),
      batch = metricBatch();
    // A custom name with no definition refuses the packet. (Built-in names
    // and label values need no registration, #180.)
    batch.metrics.push({
      name: "custom.not_defined",
      value: 1,
      labels: {},
      definitionRevision: 1,
    });
    assert.throws(
      () => f.store.ingestMetrics(batch, credential),
      /metric_not_registered/,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")!
        .count,
      0,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM rollups")!
        .count,
      0,
    );
  } finally {
    f.destroy();
  }
});
test("histograms aggregate across instances and all stored resolutions", () => {
  const f = fixture();
  try {
    const credential = f.store.authenticate("Bearer " + f.ingest.token),
      batch = metricBatch();
    const counts = Array(buckets.length + 1).fill(0) as number[];
    counts[2] = 20;
    batch.metrics = [
      {
        name: "http.duration",
        count: 20,
        sum: 400,
        buckets: counts,
        labels: {},
      },
    ];
    f.store.ingestMetrics(batch, credential);
    f.store.ingestMetrics(
      { ...batch, instance: "node-2", boot: randomUUID() },
      credential,
    );
    for (const resolution of [60000, 300000, 3600000]) {
      const rows = f.store.metrics({
        app: batch.app,
        environment: batch.environment,
        from: Math.floor(batch.start / resolution) * resolution,
        to: batch.end + 1,
        resolution,
        limit: 100,
      });
      assert.equal(rows[0].count, 40);
      assert.equal(rows[0].sum, 800);
      assert.equal(rows[0].buckets[2], 40);
    }
  } finally {
    f.destroy();
  }
});
test("sustained evidence opens one incident; missing evidence never resolves it", () => {
  const f = fixture();
  try {
    const credential = f.store.authenticate("Bearer " + f.ingest.token),
      base = metricBatch(),
      now = Date.now();
    for (let i = 1; i <= 3; i++) {
      const heartbeat: Heartbeat = {
        ...base,
        start: now - 3000 + i,
        end: now - 3000 + i,
        sequence: i,
        status: "Down",
        reason: "unavailable",
        capabilities: [],
        dependencies: [],
      };
      f.store.ingestHeartbeat(heartbeat, credential, now);
      evaluateHealth(f.store, now);
      evaluateHealth(f.store, now); // Re-reading one sample must not satisfy hysteresis.
    }
    assert.equal(
      f.store.one<{ status: string }>("SELECT status FROM service_state")!
        .status,
      "Down",
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM incidents")!
        .count,
      1,
    );
    evaluateHealth(f.store, now + 200000);
    assert.equal(
      f.store.one<{ status: string }>("SELECT status FROM service_state")!
        .status,
      "Unknown",
    );
    assert.equal(
      f.store.one<{ resolved: number | null }>(
        "SELECT resolved FROM incidents",
      )!.resolved,
      null,
    );
    for (let i = 4; i <= 5; i++) {
      const heartbeat: Heartbeat = {
        ...base,
        start: now + 200000 + i,
        end: now + 200000 + i,
        sequence: i,
        status: "Healthy",
        reason: "connected",
        capabilities: [],
        dependencies: [],
      };
      f.store.ingestHeartbeat(heartbeat, credential, now + 200010);
      evaluateHealth(f.store, now + 200010);
    }
    assert.ok(
      f.store.one<{ resolved: number | null }>(
        "SELECT resolved FROM incidents",
      )!.resolved,
    );
  } finally {
    f.destroy();
  }
});
test("unknown routes answer 404 without authentication; every route still requires it", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    for (const [method, url] of [
      ["GET", "/v1/nope"],
      ["POST", "/v1/trace"],
      ["GET", "/missing?private=must-not-echo"],
      ["DELETE", "/v1/apps"],
    ] as const) {
      const response = await monitor.app.inject({
        method,
        url,
        headers: { authorization: "Bearer not-a-token" },
      });
      assert.equal(response.statusCode, 404, `${method} ${url}`);
      assert.equal(response.body, '{"error":"not_found"}');
      assert.match(response.headers["cache-control"] as string, /no-store/);
    }
    // The body of an unknown route is never read or parsed (#170): malformed
    // JSON is not a 400, a body past the limit is not a 413.
    for (const payload of [
      "{bad json",
      JSON.stringify({ padding: "x".repeat(200 * 1024) }),
      JSON.stringify({ padding: "x".repeat(f.config.bodyBytes + 150 * 1024) }),
      '{"__proto__":{"polluted":true}}',
    ]) {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/nope",
        payload,
        headers: { "content-type": "application/json" },
      });
      assert.equal(response.statusCode, 404, payload.slice(0, 16));
      assert.equal(response.body, '{"error":"not_found"}');
    }
    // Every registered route (except liveness/readiness) still refuses an
    // unauthenticated request instead of falling through to the handler.
    const paths = (monitor.openapi() as { paths: Record<string, object> })
      .paths;
    let checked = 0;
    for (const [path, methods] of Object.entries(paths))
      for (const method of Object.keys(methods)) {
        if (path === "/healthz" || path === "/readyz") continue;
        const url = path.replace(/\{[a-zA-Z]+\}/g, "1");
        const response = await monitor.app.inject({
          method: method.toUpperCase() as "GET",
          url,
          ...(method === "get" ? {} : { payload: {} }),
        });
        assert.equal(response.statusCode, 401, `${method} ${url}`);
        checked++;
      }
    assert.ok(checked > 20, `checked ${checked} routes`);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
test("HTTP scope, schema and signed admin revision boundaries", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const scope = { app: f.source.app, environment: f.source.environment };
    const read = f.store.issue({
      role: "read",
      owner: "dashboard",
      scopes: [scope],
    });
    const admin = f.store.issue({
      role: "admin",
      owner: "dashboard",
      scopes: [scope],
    });
    assert.equal(
      (await monitor.app.inject({ url: "/v1/apps" })).statusCode,
      401,
    );
    const missing = await monitor.app.inject({
      url: "/missing?private=must-not-echo",
      headers: { authorization: "Bearer " + read.token },
    });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: "not_found" });
    assert.equal(
      (
        await monitor.app.inject({
          url: "/v1/apps",
          headers: { authorization: "Bearer " + f.ingest.token },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await monitor.app.inject({
          url: "/v1/overview?app=hotel&environment=test",
          headers: { authorization: "Bearer " + read.token },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await monitor.app.inject({
          url: "/v1/overview?app=restaurant&environment=test&sql=DROP",
          headers: { authorization: "Bearer " + read.token },
        })
      ).statusCode,
      400,
    );
    const body = {
      ...scope,
      revision: 0,
      reason: "Adjust test retention safely",
      policy: defaultPolicy(f.config),
    };
    assert.equal(
      (
        await monitor.app.inject({
          method: "PATCH",
          url: "/v1/settings",
          payload: body,
          headers: { authorization: "Bearer " + admin.token },
        })
      ).statusCode,
      403,
    );
    const assertion = {
      actor: "superadmin-1",
      timestamp: Date.now(),
      nonce: "c".repeat(32),
    };
    const signature = actorSignature(
      f.config.actorKey!,
      admin.id,
      "PATCH",
      "/v1/settings",
      body,
      assertion,
    );
    const headers = {
      authorization: "Bearer " + admin.token,
      "x-monitor-actor": assertion.actor,
      "x-monitor-time": String(assertion.timestamp),
      "x-monitor-nonce": assertion.nonce,
      "x-monitor-signature": signature,
    };
    const response = await monitor.app.inject({
      method: "PATCH",
      url: "/v1/settings",
      payload: body,
      headers,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.revision, 1);
    assert.equal(
      (
        await monitor.app.inject({
          method: "PATCH",
          url: "/v1/settings",
          payload: body,
          headers,
        })
      ).statusCode,
      409,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM audit")!
        .count,
      1,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});
