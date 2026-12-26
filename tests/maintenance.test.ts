import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { fixture } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { preMigrationDirectory } from "../src/pre-migration.js";
import type { Credential, Store } from "../src/store.js";
import type { Metric, Scope } from "../src/protocol.js";
import { buckets } from "../sdk/metrics.js";

function source(
  f: ReturnType<typeof fixture>,
  scope: Scope,
  service: string,
  routes: string[] = [],
) {
  f.store.register({
    ...scope,
    service,
    type: "api",
    displayName: service,
    metricNames: [
      "http.requests",
      "http.errors",
      "http.timeouts",
      "http.duration",
    ],
    labels: routes.length ? { route: routes } : {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const key = f.store.issue({
    role: "ingest",
    owner: "maintenance-test",
    scopes: [scope],
    service,
  });
  return f.store.authenticate("Bearer " + key.token);
}

test("maintenance measures all work, paces checkpoints and rotates scopes fairly", (t) => {
  const f = fixture({ HM_MAX_APPS: "1", HM_MAX_ENVIRONMENTS_PER_APP: "50" });
  try {
    for (let index = 0; index < 19; index++)
      source(f, { app: "restaurant", environment: `env-${index}` }, "api");
    let clock = 0;
    const visited = new Set<string>();
    t.mock.method(performance, "now", () => clock);
    const policy = f.store.policy.bind(f.store),
      storage = f.store.storage.bind(f.store),
      checkpoint = f.store.checkpoint.bind(f.store),
      pragma = f.store.db.pragma.bind(f.store.db);
    t.mock.method(f.store, "policy", (scope: Scope) => {
      clock += 8;
      visited.add(scope.environment);
      return policy(scope);
    });
    t.mock.method(f.store, "storage", () => {
      clock += 8;
      return storage();
    });
    t.mock.method(f.store, "checkpoint", () => {
      clock += 15;
      return checkpoint();
    });
    t.mock.method(f.store.db, "pragma", (sql: string, ...args: any[]) => {
      if (sql.startsWith("incremental_vacuum")) clock += 15;
      return (pragma as any)(sql, ...args);
    });
    const logicalNow = Date.now();
    for (let tick = 0; tick < 20; tick++) {
      const at = performance.now();
      f.store.cleanup(logicalNow);
      const total = performance.now() - at;
      const measured = (
        f.store as typeof f.store & {
          lastMaintenance?: {
            totalMs: number;
            checkpointMs: number;
            vacuumMs: number;
          };
        }
      ).lastMaintenance;
      assert.equal(measured?.totalMs, total);
      assert.equal(
        measured?.checkpointMs,
        tick === 0 ? 15 : 0,
        "idle checkpoint permits pinned-reader recovery",
      );
      assert.equal(
        measured?.vacuumMs,
        0,
        "reusable pages are not needlessly vacuumed",
      );
    }
    assert.equal(
      visited.size,
      20,
      "a time budget must not strand later environments",
    );
    assert.equal(
      f.store.cleanup(logicalNow + 1000).checkpointMs,
      15,
      "checkpoint resumes when its wall-clock interval actually expires",
    );
  } finally {
    f.destroy();
  }
});

test("complete maintenance timing includes FULL transaction and both post-write stages", (t) => {
  const f = fixture();
  try {
    const old = Date.now() - 366 * 86400000;
    f.store.run(
      "INSERT INTO events(app,environment,service,received,measured,code,severity,duration) VALUES(?,?,?,?,?,?,?,?)",
      f.scope.app,
      f.scope.environment,
      "api",
      old,
      old,
      "request_timeout",
      "error",
      1000,
    );
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    const checkpoint = f.store.checkpoint.bind(f.store),
      pragma = f.store.db.pragma.bind(f.store.db);
    t.mock.method(f.store, "checkpoint", () => {
      clock += 15;
      return checkpoint();
    });
    t.mock.method(f.store.db, "pragma", (sql: string, ...args: any[]) => {
      if (sql.startsWith("incremental_vacuum")) clock += 15;
      return (pragma as any)(sql, ...args);
    });
    const report = f.store.cleanup();
    assert.equal(report.deletedRows, 1);
    assert.equal(report.checkpointMs, 15);
    assert.equal(report.vacuumMs, 0);
    assert.equal(report.totalMs, 15);
    assert.equal(f.store.db.pragma("synchronous", { simple: true }), 2);
  } finally {
    f.destroy();
  }
});

test("slow filesystem inspection cannot consume the entire deletion progress allowance", (t) => {
  const f = fixture();
  try {
    const old = Date.now() - 366 * 86400000;
    f.store.run(
      "INSERT INTO events(app,environment,service,received,measured,code,severity,duration) VALUES(?,?,?,?,?,?,?,?)",
      f.scope.app,
      f.scope.environment,
      "api",
      old,
      old,
      "request_timeout",
      "error",
      1000,
    );
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    const storage = f.store.storage.bind(f.store);
    t.mock.method(f.store, "storage", () => {
      clock += 75;
      return storage();
    });
    const report = f.store.cleanup();
    assert.equal(
      report.deletedRows,
      1,
      "expiry must still make bounded progress after slow preflight I/O",
    );
    assert.ok(report.totalMs >= 75);
  } finally {
    f.destroy();
  }
});

test("scheduled expiry drains 600 admitted metric series without a growing minute backlog and preserves coarse history", async (t) => {
  const base = Math.floor(Date.now() / 60000) * 60000;
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: base });
  const f = fixture({ HM_MAX_APPS: "1" });
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  try {
    const routes = Array.from({ length: 50 }, (_, i) => `/route-${i}`);
    const metrics: Metric[] = routes.flatMap((route) => [
      { name: "http.requests", labels: { route }, value: 1 },
      { name: "http.errors", labels: { route }, value: 0 },
      { name: "http.timeouts", labels: { route }, value: 0 },
      {
        name: "http.duration",
        labels: { route },
        count: 1,
        sum: 1,
        buckets: [1, ...buckets.map(() => 0)],
      },
    ]);
    const start = base - 8 * 86400000;
    for (const service of ["load-one", "load-two", "load-three"]) {
      const credential = source(f, f.scope, service, routes);
      const accepted = f.store.ingestMetrics(
        {
          version: 1,
          ...f.scope,
          service,
          instance: "node-1",
          boot: randomUUID(),
          sequence: 1,
          start,
          end: start + 1000,
          metrics,
        },
        credential,
        start + 1001,
      );
      assert.equal(accepted.duplicate, false);
    }
    assert.equal(
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM rollups WHERE resolution=60000",
      )!.n,
      600,
    );
    monitor = await createMonitor({
      store: f.store,
      config: f.config,
      logger: false,
    });
    for (let elapsed = 0; elapsed < 60000; elapsed += 100)
      t.mock.timers.tick(100);
    assert.equal(
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM rollups WHERE resolution=60000",
      )!.n,
      0,
      "expiry service capacity must exceed 600 rows/minute",
    );
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM rollups")!.n,
      1200,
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
    await monitor?.close();
    f.destroy();
  }
});

test("scheduled receipt expiry keeps up with 1200 admitted batches per minute", async (t) => {
  const base = Math.floor(Date.now() / 60000) * 60000;
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: base });
  const f = fixture({ HM_MAX_APPS: "2" });
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  try {
    const sources: {
      scope: Scope;
      service: string;
      credential: Credential;
      boot: string;
    }[] = [];
    for (const app of ["restaurant", "hotel"])
      for (let i = 0; i < 10; i++) {
        const scope = { app, environment: "test" },
          service = `load-${i}`;
        sources.push({
          scope,
          service,
          credential: source(f, scope, service),
          boot: randomUUID(),
        });
      }
    const old = base - 1200000;
    for (const { scope, service, credential, boot } of sources)
      for (let sequence = 1; sequence <= 60; sequence++) {
        f.store.ingestHeartbeat(
          {
            version: 1,
            ...scope,
            service,
            instance: "node-1",
            boot,
            sequence,
            start: old,
            end: old,
            status: "Healthy",
            reason: "process_alive",
            capabilities: [],
            dependencies: [],
          },
          credential,
          old,
        );
      }
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM receipts")!.n,
      1200,
    );
    monitor = await createMonitor({
      store: f.store,
      config: f.config,
      logger: false,
    });
    for (let elapsed = 0; elapsed < 60000; elapsed += 100)
      t.mock.timers.tick(100);
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM receipts")!.n,
      0,
      "expiry service capacity must exceed 1200 batches/minute",
    );
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM observations")!.n,
      sources.length,
      "receipt expiry must not erase the newest heartbeat of an instance",
    );
  } finally {
    await monitor?.close();
    f.destroy();
  }
});

/** Any committed change, as ingest makes. */
const write = (store: Store) =>
  store.run("INSERT INTO metadata VALUES('test',1) ON CONFLICT(key) DO UPDATE SET value=value+1");

test("maintenance and its checkpoints keep their pace after the clock was turned back", async (t) => {
  let wall = Date.now();
  t.mock.method(Date, "now", () => wall);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture();
  const cleanup = t.mock.method(f.store, "cleanup"),
    checkpoint = t.mock.method(f.store, "checkpoint");
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  /** Passes, one every 1.1 s, and checkpoints during eleven busy seconds. */
  const run = () => {
    const before = [cleanup.mock.callCount(), checkpoint.mock.callCount()];
    for (let elapsed = 0; elapsed < 11000; elapsed += 100) {
      wall += 100;
      write(f.store);
      t.mock.timers.tick(100);
    }
    return [
      cleanup.mock.callCount() - before[0],
      checkpoint.mock.callCount() - before[1],
    ];
  };
  try {
    monitor = await createMonitor({
      store: f.store,
      config: f.config,
      logger: false,
    });
    assert.deepEqual(run(), [10, 10]);
    wall -= 3600000;
    assert.deepEqual(run(), [10, 10]);
  } finally {
    await monitor?.close();
    f.destroy();
  }
});

test("an idle collector makes one maintenance pass in ten seconds, until something is written or storage is under pressure", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture();
  const cleanup = t.mock.method(f.store, "cleanup"),
    use = f.store.storage.bind(f.store);
  let pressure: ReturnType<typeof use>["pressure"] = "normal";
  t.mock.method(f.store, "storage", () => ({ ...use(), pressure }));
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  /** Passes during `seconds`. */
  const passes = (seconds: number) => {
    const before = cleanup.mock.callCount();
    for (let tick = 0; tick < seconds * 10; tick++) t.mock.timers.tick(100);
    return cleanup.mock.callCount() - before;
  };
  try {
    monitor = await createMonitor({ store: f.store, config: f.config, logger: false });
    // Past the start and one health evaluation, which writes every 15 s.
    passes(16);
    assert.equal(passes(9.9), 1);
    write(f.store);
    assert.equal(passes(1.1), 1, "a write is followed by the next regular pass");
    pressure = "soft";
    passes(10);
    assert.equal(passes(11), 10, "no pass is skipped under pressure");
  } finally {
    await monitor?.close();
    f.destroy();
  }
});

test("under pressure free pages return to the disk within a few passes, and slowly on a slow disk or while a reader holds the WAL", (t) => {
  const f = fixture();
  const reader = new Database(f.store.filename, { readonly: true });
  try {
    let clock = 0,
      passMs = 0;
    t.mock.method(performance, "now", () => clock);
    const free = () => f.store.db.pragma("freelist_count", { simple: true }) as number,
      size = () => f.store.db.pragma("page_count", { simple: true }) as number,
      /** The pages each of the next passes returns. */
      returned = (passes: number) =>
        Array.from({ length: passes }, () => {
          const before = free();
          assert.equal(f.store.cleanup().pending, true);
          return before - free();
        });
    f.store.db.exec(
      "CREATE TABLE filler(content); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000) INSERT INTO filler SELECT zeroblob(4000) FROM n; DROP TABLE filler",
    );
    assert.ok(free() >= 2000);
    const use = f.store.storage.bind(f.store);
    assert.equal(f.store.cleanup().pending, false, "without pressure they stay for reuse");
    t.mock.method(f.store, "storage", () => {
      clock += passMs;
      return { ...use(), pressure: "soft" as const };
    });
    reader.exec("BEGIN");
    reader.prepare("SELECT 1 FROM metadata").get();
    write(f.store);
    const before = free();
    f.store.cleanup();
    assert.equal(before - free(), 16);
    reader.exec("ROLLBACK");
    const pages = size();
    assert.deepEqual(returned(5), [32, 64, 128, 256, 256]);
    passMs = 250;
    assert.deepEqual(returned(6), [256, 128, 64, 32, 16, 16]);
    passMs = 0;
    let passes = 1;
    while (f.store.cleanup().pending) passes++;
    assert.equal(free(), 0);
    assert.ok(size() < pages - 1950, `${pages} to ${size()} pages`);
    assert.ok(passes <= 7, String(passes));
  } finally {
    reader.close();
    f.destroy();
  }
});

test("page reclamation and the expiry of the upgrade copy do not wait for the old time to return", (t) => {
  const f = fixture();
  try {
    const now = Date.now(),
      pragma = t.mock.method(f.store.db, "pragma");
    f.store.cleanup(now);
    const directory = join(f.directory, preMigrationDirectory),
      copy = join(directory, "schema-14-to-15.sqlite");
    mkdirSync(directory);
    writeFileSync(copy, "");
    utimesSync(copy, 0, 0);
    pragma.mock.resetCalls();
    f.store.cleanup(now - 3600000);
    assert.ok(!existsSync(copy));
    assert.ok(
      pragma.mock.calls.some((call) => call.arguments[0] === "freelist_count"),
    );
  } finally {
    f.destroy();
  }
});
