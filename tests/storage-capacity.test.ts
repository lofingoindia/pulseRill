import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fixture, metricBatch } from "./fixture.js";
import { randomBytes } from "node:crypto";
import {
  storageCapacity,
  metricStorageBudget,
  backfillMetricStorage,
} from "../src/storage-capacity.js";
import { Store } from "../src/store.js";
import { createMonitor } from "../src/server.js";
import type { LightMyRequestResponse } from "fastify";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configuration } from "../src/config.js";
import { migrations } from "../src/migrations.js";

const day = 86400000;

test("an app over its metric share evicts its own oldest rows, built-in and custom, and another app keeps its history (#190)", () => {
  // A share of 117,440 bytes (16 MiB soft budget, 100 apps) and one route
  // plus one custom counter, one packet a minute for three hours: the share
  // fills in under two hours.
  const f = fixture({
    HM_STORAGE_SOFT_MB: "16",
    HM_STORAGE_HARD_MB: "32",
    HM_MAX_APPS: "100",
  });
  try {
    f.store.register({
      ...f.store.service({ ...f.scope, service: "api" })!,
      service: "capacity-api",
      labels: { route: ["/orders/:id"] },
    });
    const definition = {
      ...f.scope,
      service: "capacity-api",
      name: "custom.capacity.count",
      kind: "counter",
      unit: "count",
      description: "Reviewed counter that shares the app's history",
      labels: {},
      updateBehavior: "interval_delta",
      signed: false,
      maxSeries: 1,
      maxSamplesPerMinute: 100,
      expectedCadenceSeconds: 60,
      enabled: true,
    };
    const approve = (name: string) =>
      f.store.changeCustomDefinition(
        {
          definition: { ...definition, name },
          revision: 0,
          reason: "Reviewed counter",
        },
        "operator",
        randomBytes(16).toString("hex"),
      );
    approve(definition.name);
    const issued = f.store.issue({
        role: "ingest",
        owner: "tests",
        scopes: [f.scope],
        service: "capacity-api",
      }),
      credential = f.store.authenticate("Bearer " + issued.token);
    const hotel = { app: "hotel", environment: "test" };
    f.store.register({
      ...f.store.service({ ...f.scope, service: "api" })!,
      app: "hotel",
    });
    const hotelKey = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [hotel],
      service: "api",
    });
    const start = Math.floor((Date.now() - 4 * 3600000) / 3600000) * 3600000;
    f.store.ingestMetrics(
      {
        ...metricBatch(start + 1000),
        app: "hotel",
        start,
        end: start + 900,
      },
      f.store.authenticate("Bearer " + hotelKey.token),
      start + 1000,
    );
    const hotelRows = f.store.all(
      "SELECT * FROM rollups WHERE app='hotel' ORDER BY resolution",
    );
    const base = metricBatch();
    const budget = metricStorageBudget(f.store, f.scope.app).budget;
    assert.equal(budget, 117440);
    let now = start;
    for (let minute = 0; minute < 180; minute++) {
      now = start + minute * 60000 + 1000;
      const ack = f.store.ingestMetrics(
        {
          ...base,
          service: "capacity-api",
          sequence: minute + 1,
          start: now - 1000,
          end: now - 100,
          metrics: [
            {
              name: "http.requests",
              labels: { route: "/orders/:id" },
              value: 1,
            },
            {
              name: definition.name,
              definitionRevision: 1,
              labels: {},
              value: 1,
            },
          ],
        },
        credential,
        now,
      );
      assert.equal(ack.rejectedMetrics, 0);
      f.store.cleanup(now);
      // Maintenance keeps the app at its share.
      assert.ok(
        metricStorageBudget(f.store, f.scope.app).committed <= budget,
        `minute ${minute}`,
      );
    }
    const capacity = storageCapacity(f.store, f.scope, now);
    assert.ok(capacity.gaps.evictedRows > 0);
    assert.equal(capacity.gaps.lastEvictedAt, now);
    assert.equal(capacity.gaps.evidence, "oldest_rows_evicted_for_app_share");
    // The newest minute is kept; the oldest kept minute is within the window
    // the share allows, and both kinds were evicted.
    const minute = capacity.projection.resolutions[0];
    assert.ok(minute.effectiveDays < minute.configuredDays);
    assert.ok(minute.oldestRetainedAt! > start);
    assert.ok(minute.oldestRetainedAt! <= now - 3600000);
    for (const metric of ["http.requests", definition.name]) {
      const kept = f.store.one<{ oldest: number; newest: number }>(
        "SELECT MIN(bucket) AS oldest,MAX(bucket) AS newest FROM rollups WHERE app='restaurant' AND metric=? AND resolution=60000",
        metric,
      )!;
      // A batch may end mid-minute: the two series differ by one row at most.
      assert.ok(kept.oldest - minute.oldestRetainedAt! <= 60000, metric);
      assert.equal(kept.newest, Math.floor(now / 60000) * 60000);
    }
    // The ledger still matches the rows.
    assert.deepEqual(
      f.store.one(
        "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage WHERE app='restaurant'",
      ),
      f.store.one(
        "SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups WHERE app='restaurant'",
      ),
    );
    // A full app still admits a new definition: its history shares the
    // same eviction.
    approve("custom.capacity.second");
    // Another app is untouched.
    assert.deepEqual(
      f.store.all(
        "SELECT * FROM rollups WHERE app='hotel' ORDER BY resolution",
      ),
      hotelRows,
    );
    assert.equal(storageCapacity(f.store, hotel, now).gaps.evictedRows, 0);
    assert.equal(storageCapacity(f.store, hotel, now).gaps.lastEvictedAt, null);
  } finally {
    f.destroy();
  }
});

/**
 * One service with `routes` routes sends http.requests, http.errors and
 * http.duration for each (three built-in series a route), one packet a
 * minute on a simulated clock, with maintenance after each packet (the
 * collector runs it every second, and every 100 ms while work is pending).
 */
function soak(
  t: TestContext,
  label: string,
  routes: number,
  days: number,
  policy?: { minuteDays: number; fiveMinuteDays: number; hourlyDays: number },
) {
  const f = fixture();
  try {
    const names = Array.from({ length: routes }, (_, i) => `/route-${i}/:id`);
    f.store.register({
      ...f.store.service({ ...f.scope, service: "api" })!,
      service: "soak",
      labels: { route: names },
    });
    if (policy) {
      const before = f.store.policy(f.scope);
      f.store.changeSettings(
        f.scope,
        before.revision,
        { ...before.policy, ...policy },
        "Compressed retention for a soak",
        "operator",
        randomBytes(16).toString("hex"),
      );
    }
    const issued = f.store.issue({
        role: "ingest",
        owner: "tests",
        scopes: [f.scope],
        service: "soak",
      }),
      credential = f.store.authenticate("Bearer " + issued.token);
    const counts = Array(13).fill(0) as number[];
    counts[3] = 5;
    const metrics = names.flatMap((route) => [
      { name: "http.requests" as const, labels: { route }, value: 5 },
      { name: "http.errors" as const, labels: { route }, value: 1 },
      {
        name: "http.duration" as const,
        labels: { route },
        count: 5,
        sum: 200,
        buckets: counts,
      },
    ]);
    const base = metricBatch();
    const budget = metricStorageBudget(f.store, f.scope.app).budget;
    const start = Math.floor(Date.now() / 3600000) * 3600000 - days * day;
    let now = start,
      longestPass = 0,
      longestTransaction = 0,
      over = 0,
      firstEviction: number | null = null;
    const daily: string[] = [];
    for (let minute = 0; minute < days * 1440; minute++) {
      now = start + minute * 60000 + 1000;
      // Throws on a refusal (the old 409 metric_storage_budget).
      const ack = f.store.ingestMetrics(
        {
          ...base,
          service: "soak",
          sequence: minute + 1,
          start: now - 1000,
          end: now - 100,
          metrics,
        },
        credential,
        now,
      );
      assert.equal(ack.rejectedMetrics, 0);
      for (let pass = 0; pass < 20; pass++) {
        const report = f.store.cleanup(now);
        longestPass = Math.max(longestPass, report.totalMs);
        longestTransaction = Math.max(longestTransaction, report.transactionMs);
        if (!report.pending) break;
      }
      const committed = metricStorageBudget(f.store, f.scope.app).committed;
      if (committed > budget) over++;
      if (
        firstEviction === null &&
        storageCapacity(f.store, f.scope, now).gaps.evictedRows
      )
        firstEviction = minute;
      if (minute % 1440 === 1439)
        daily.push(`day ${(minute + 1) / 1440}: ${committed} B`);
    }
    const capacity = storageCapacity(f.store, f.scope, now);
    t.diagnostic(
      `${label}: share ${budget} B; ${daily.join(", ")}; first eviction after ${((firstEviction ?? 0) / 1440).toFixed(2)} days; ${capacity.gaps.evictedRows} rows evicted; effective days ${capacity.projection.resolutions.map((row) => row.effectiveDays.toFixed(2)).join("/")} of ${capacity.projection.resolutions.map((row) => row.configuredDays).join("/")}; longest maintenance pass ${longestPass.toFixed(1)} ms (${longestTransaction.toFixed(1)} ms in its write transaction)`,
    );
    // Never refused, never over the share after maintenance.
    assert.equal(over, 0);
    assert.ok(firstEviction !== null);
    assert.ok(capacity.gaps.evictedRows > 0);
    assert.equal(capacity.gaps.lastEvictedAt, now);
    // Past full retention, every resolution keeps about the same fraction
    // of its configured days. Before that, eviction takes the finest rows
    // first: they are furthest into their retention.
    const fractions = capacity.projection.resolutions.map(
      (row) => row.effectiveDays / row.configuredDays,
    );
    assert.ok(fractions[0] < 1);
    if (policy)
      assert.ok(
        Math.max(...fractions) - Math.min(...fractions) < 0.05,
        `${fractions}`,
      );
    // The newest minute is kept.
    assert.equal(
      f.store.one<{ newest: number }>(
        "SELECT MAX(bucket) AS newest FROM rollups WHERE resolution=60000",
      )!.newest,
      Math.floor(now / 60000) * 60000,
    );
    assert.deepEqual(
      f.store.one(
        "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage",
      ),
      f.store.one(
        "SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups",
      ),
    );
  } finally {
    f.destroy();
  }
}

test("a default install keeps storing built-in metrics past its share: 5 routes for 4 days (#190)", (t) => {
  // Before #190 this service got 409 metric_storage_budget after 2.8 days.
  soak(t, "5 routes, default retention", 5, 4);
});

test("20 routes at the default share past full (compressed) retention evict oldest-first and are never refused (#190)", (t) => {
  // Retention of 1, 1 and 2 days (1,776 rows a series, 54 MB for 60 series)
  // for 3 days, so every resolution reaches steady state, at the default
  // share.
  soak(t, "20 routes, 1/1/2-day retention", 20, 3, {
    minuteDays: 1,
    fiveMinuteDays: 1,
    hourlyDays: 2,
  });
});

test("V8 history backfills in bounded restart-safe chunks without fabricating reporting rates and exposes cleanup backlog", () => {
  const prefix = resolve(tmpdir(), "monitor-capacity-upgrade-"),
    directory = mkdtempSync(prefix);
  const db = new Database(join(directory, "monitor.sqlite")),
    scope = { app: "restaurant", environment: "test" };
  const now = Date.now(),
    old = Math.floor((now - 8 * 86400000) / 3600000) * 3600000;
  let store: Store | undefined;
  try {
    for (const migration of migrations.filter((item) => item.version <= 8))
      db.exec(migration.sql);
    db.pragma("user_version = 8");
    db.pragma("journal_mode = WAL");
    db.prepare("INSERT INTO apps(id,created_at) VALUES(?,?)").run(
      scope.app,
      old,
    );
    db.prepare(
      "INSERT INTO environments(app,id,display_name,created,changed) VALUES(?,?,?,?,?)",
    ).run(scope.app, scope.environment, "Legacy scope", old, old);
    const source = {
      ...scope,
      service: "api",
      type: "api",
      displayName: "Legacy source",
      metricNames: ["http.requests"],
      labels: { route: ["/health"] },
      dependencies: [],
      expectedCadenceSeconds: 60,
    };
    db.prepare(
      "INSERT INTO services(app,environment,id,config) VALUES(?,?,?,?)",
    ).run(scope.app, scope.environment, "api", JSON.stringify(source));
    const insert = db.prepare(
      "INSERT INTO rollups VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    db.transaction(() => {
      for (let i = 0; i < 1001; i++)
        insert.run(
          scope.app,
          scope.environment,
          "api",
          "legacy-slot",
          "http.requests",
          '{"route":"/health"}',
          60000,
          old - i * 60000,
          1,
          0,
          0,
          "[]",
          old,
          old,
        );
      for (const resolution of [300000, 3600000])
        insert.run(
          scope.app,
          scope.environment,
          "api",
          "legacy-slot",
          "http.requests",
          '{"route":"/health"}',
          resolution,
          old,
          1001,
          0,
          0,
          "[]",
          old,
          old,
        );
    })();
    db.close();
    const config = configuration({
      HM_DATA_DIR: directory,
      HM_DISK_HEADROOM_MB: "0",
    });
    store = new Store(config);
    assert.equal(
      storageCapacity(store, scope).accounting.state,
      "initializing",
    );
    const cursor = store.one<{ value: number }>(
      "SELECT value FROM metadata WHERE key='storage_backfill_cursor'",
    )!.value;
    assert.ok(cursor > 0 && cursor <= 200);
    store.close();
    store = new Store(config);
    assert.ok(
      store.one<{ value: number }>(
        "SELECT value FROM metadata WHERE key='storage_backfill_cursor'",
      )!.value >= cursor,
    );
    let complete = false;
    for (let iteration = 0; iteration < 100 && !complete; iteration++) {
      const result = backfillMetricStorage(store);
      assert.ok(result.processed <= 200);
      complete = result.complete;
    }
    assert.equal(complete, true);
    assert.equal(storageCapacity(store, scope).accounting.state, "complete");
    assert.equal(storageCapacity(store, scope).projection.state, "unobserved");
    assert.equal(
      store.one<{ rows: number }>("SELECT COUNT(*) AS rows FROM rollups")!.rows,
      1003,
    );
    assert.deepEqual(
      store.one(
        "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage",
      ),
      store.one(
        "SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups",
      ),
    );
    const coarse = store.metrics({
      ...scope,
      service: "api",
      metric: "http.requests",
      from: old,
      to: old + 3600000,
      resolution: 3600000,
      limit: 10,
    });
    assert.equal(coarse[0].value, 1001);
    assert.equal("estimated_bytes" in coarse[0], false);
    for (let tick = 0; tick < 3; tick++) {
      store.cleanup(now + tick);
      assert.equal(storageCapacity(store, scope).gaps.cleanupPending, tick < 2);
    }
    assert.equal(
      store.one<{ rows: number }>(
        "SELECT COUNT(*) AS rows FROM rollups WHERE resolution=60000",
      )!.rows,
      0,
    );
    assert.equal(
      storageCapacity(store, scope).accounting.retained.reduce(
        (rows, row) => rows + row.rows,
        0,
      ),
      2,
    );
    assert.equal(store.db.pragma("quick_check", { simple: true }), "ok");
  } finally {
    store?.close();
    if (db.open) db.close();
    assert.ok(resolve(directory).startsWith(prefix));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("minute coalescing, receipt retries and new boots preserve exact retained accounting and observed growth", async () => {
  const f = fixture();
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined,
    reopened: Store | undefined;
  try {
    const start = Math.floor((Date.now() - 60 * 60000) / 3600000) * 3600000;
    const base = metricBatch(),
      boots = [base.boot, "00000000-0000-4000-8000-000000000043"];
    let finalNow = start;
    for (let minute = 0; minute < 60; minute++)
      for (let instance = 0; instance < 2; instance++) {
        const now = (finalNow = start + minute * 60000 + 1000);
        const batch = {
          ...base,
          instance: `instance-${instance}`,
          boot: boots[minute < 30 ? 0 : 1],
          sequence: minute + 1,
          start: now - 1000,
          end: now - 100,
          metrics: [
            {
              name: "http.requests" as const,
              labels: { route: "/orders/:id" },
              value: 1,
            },
            {
              name: "http.errors" as const,
              labels: { route: "/orders/:id" },
              value: 1,
            },
          ],
        };
        f.store.ingestMetrics(batch, f.credential, now);
        const growth = f.store.all(
          "SELECT * FROM metric_growth ORDER BY resolution,kind,bucket",
        );
        assert.equal(
          f.store.ingestMetrics(batch, f.credential, now).duplicate,
          true,
        );
        assert.deepEqual(
          f.store.all(
            "SELECT * FROM metric_growth ORDER BY resolution,kind,bucket",
          ),
          growth,
        );
        // Same minute, new interval: counters update without another stored row or rate charge.
        f.store.ingestMetrics(
          { ...batch, sequence: minute + 1001, start: now, end: now + 100 },
          f.credential,
          now + 200,
        );
        assert.deepEqual(
          f.store.all(
            "SELECT * FROM metric_growth ORDER BY resolution,kind,bucket",
          ),
          growth,
        );
      }
    const actual = f.store.one<{ rows: number; bytes: number }>(
      "SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups",
    )!;
    const accounted = f.store.one<{ rows: number; bytes: number }>(
      "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage",
    )!;
    assert.deepEqual(accounted, actual);
    assert.equal(actual.rows, 292);
    const snapshot = storageCapacity(f.store, f.scope, finalNow);
    assert.equal(snapshot.accounting.state, "complete");
    assert.equal(snapshot.projection.state, "observed");
    assert.equal(snapshot.projection.guarantee, false);
    assert.deepEqual(
      snapshot.projection.resolutions.map((row) => row.newBuiltinRowsPerDay),
      [5760, 1152, 96],
    );
    assert.ok(snapshot.projection.estimatedCoverageFraction! < 1);
    const before = f.store.policy(f.scope),
      audit = f.store.all("SELECT * FROM audit"),
      nonce = randomBytes(16).toString("hex");
    assert.throws(
      () =>
        f.store.changeSettings(
          f.scope,
          before.revision,
          { ...before.policy, hourlyDays: before.policy.hourlyDays + 1 },
          "Review observed retained capacity",
          "operator",
          nonce,
          finalNow,
        ),
      /metric_retention_capacity/,
    );
    assert.deepEqual(f.store.policy(f.scope), before);
    assert.deepEqual(f.store.all("SELECT * FROM audit"), audit);
    assert.equal(
      f.store.one("SELECT nonce FROM actor_nonces WHERE nonce=?", nonce),
      undefined,
    );
    f.store.changeSettings(
      f.scope,
      before.revision,
      { ...before.policy, minuteDays: 1, fiveMinuteDays: 1, hourlyDays: 1 },
      "Review shorter bounded history",
      "operator",
      nonce,
      finalNow,
    );
    assert.equal(
      storageCapacity(f.store, f.scope, finalNow).projection
        .estimatedCoverageFraction,
      1,
    );
    f.store.close();
    reopened = new Store(f.config);
    assert.deepEqual(
      reopened.one(
        "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage",
      ),
      accounted,
    );
    monitor = await createMonitor({
      config: f.config,
      store: reopened,
      timers: false,
      logger: false,
    });
    // The read path must stay on the bounded ledger/rate tables, even if history is huge.
    const all = reopened.all.bind(reopened);
    reopened.all = ((sql: string, ...params: (string | number | null)[]) => {
      assert.doesNotMatch(sql, /\brollups\b|\bdbstat\b/i);
      return all(sql, ...params);
    }) as Store["all"];
    for (const path of ["/v1/capacity", "/v1/settings"]) {
      const response: LightMyRequestResponse = await monitor.app.inject({
        method: "GET",
        url: path + "?app=restaurant&environment=test",
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(response.statusCode, 200, response.body);
      const data = path.endsWith("settings")
        ? response.json().data.capacity
        : response.json().data;
      assert.equal(
        data.accounting.retained.reduce(
          (sum: number, row: { rows: number }) => sum + row.rows,
          0,
        ),
        292,
      );
      assert.equal(JSON.stringify(data).includes(f.read.token), false);
    }
    const foreign = await monitor.app.inject({
      method: "GET",
      url: "/v1/capacity?app=hotel&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(foreign.statusCode, 403);
    const denied = await monitor.app.inject({
      method: "GET",
      url: "/v1/capacity?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.ingest.token },
    });
    assert.equal(denied.statusCode, 403);
  } finally {
    await monitor?.close();
    reopened?.close();
    f.destroy();
  }
});

test("bounded retention cleanup releases only expired row charges while preserving coarser history", () => {
  const f = fixture();
  try {
    const now = Date.now(),
      batch = metricBatch(now - 8 * 86400000);
    f.store.ingestMetrics(batch, f.credential, now - 8 * 86400000);
    assert.equal(
      storageCapacity(f.store, f.scope, now).accounting.retained.reduce(
        (rows, row) => rows + row.rows,
        0,
      ),
      3,
    );
    f.store.cleanup(now);
    const retained = f.store.one<{ rows: number; bytes: number }>(
      "SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups",
    )!;
    assert.equal(retained.rows, 2);
    assert.deepEqual(
      f.store.one(
        "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage",
      ),
      retained,
    );
    const bytes = metricStorageBudget(f.store, f.scope.app).committed;
    f.store.cleanup(now);
    assert.equal(metricStorageBudget(f.store, f.scope.app).committed, bytes);
    assert.equal(
      storageCapacity(f.store, f.scope, now).projection.state,
      "unobserved",
    );
    assert.equal(
      storageCapacity(f.store, f.scope, now).projection
        .estimatedCoverageFraction,
      null,
    );
  } finally {
    f.destroy();
  }
});

test("shorter retention remains available after tighter startup limits and does not refund stored history before cleanup", () => {
  const f = fixture({
    HM_MAX_APPS: "1",
    HM_STORAGE_SOFT_MB: "8",
    HM_STORAGE_HARD_MB: "16",
  });
  let reopened: Store | undefined;
  try {
    const routes = Array.from({ length: 100 }, (_, i) => `/reviewed-${i}/:id`);
    f.store.register({
      ...f.store.service({ ...f.scope, service: "api" })!,
      service: "capacity-api",
      labels: { route: routes },
    });
    const issued = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [f.scope],
      service: "capacity-api",
    });
    const old = Date.now() - 8 * 86400000;
    f.store.ingestMetrics(
      {
        ...metricBatch(old),
        service: "capacity-api",
        metrics: routes.map((route) => ({
          name: "http.requests",
          labels: { route },
          value: 1,
        })),
      },
      f.store.authenticate("Bearer " + issued.token),
      old,
    );
    const charged = metricStorageBudget(f.store, f.scope.app).committed;
    f.store.close();
    reopened = new Store({ ...f.config, maxApps: 100 });
    assert.ok(charged > metricStorageBudget(reopened, f.scope.app).budget);
    const policy = reopened.policy(f.scope);
    reopened.changeSettings(
      f.scope,
      policy.revision,
      { ...policy.policy, minuteDays: 1, fiveMinuteDays: 1, hourlyDays: 1 },
      "Reduce history after reviewed deployment change",
      "operator",
      randomBytes(16).toString("hex"),
    );
    assert.equal(metricStorageBudget(reopened, f.scope.app).committed, charged);
    reopened.cleanup();
    assert.equal(metricStorageBudget(reopened, f.scope.app).committed, 0);
    reopened.ingestMetrics(
      {
        ...metricBatch(),
        service: "capacity-api",
        metrics: [
          { name: "http.requests", labels: { route: routes[0] }, value: 1 },
        ],
      },
      reopened.authenticate("Bearer " + issued.token),
    );
    assert.ok(metricStorageBudget(reopened, f.scope.app).committed > 0);
  } finally {
    reopened?.close();
    f.destroy();
  }
});
