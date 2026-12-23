import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { configuration } from "../src/config.js";
import { createMonitor } from "../src/server.js";
import { actorSignature } from "../src/actor.js";
import { Store } from "../src/store.js";
import Database from "better-sqlite3";
import { statSync } from "node:fs";
import { metricsSchema, buckets } from "../src/protocol.js";
import { storageCapacity } from "../src/storage-capacity.js";

function approve(f: ReturnType<typeof fixture>, enabled = true) {
  return f.store.changeCustomDefinition(
    {
      definition: {
        ...f.scope,
        service: "api",
        name: "custom.capacity.counter",
        kind: "counter",
        unit: "count",
        description: "Reviewed bounded capacity counter",
        labels: {},
        updateBehavior: "interval_delta",
        signed: false,
        maxSeries: 1,
        maxSamplesPerMinute: 100,
        expectedCadenceSeconds: 60,
        enabled,
      },
      revision: 0,
      reason: "Qualify finite indexed storage reservations",
    },
    "operator",
    randomBytes(16).toString("hex"),
  );
}

test("maximum permitted long-key updates cannot exceed physical directory budget with a pinned reader", (t) => {
  const f = fixture({
    HM_STORAGE_SOFT_MB: "48",
    HM_STORAGE_HARD_MB: "64",
    HM_MAX_APPS: "1",
    HM_MAX_SERIES: "1000",
    HM_MAX_BATCH_METRICS: "1000",
    HM_MAX_BODY_BYTES: "1048576",
  });
  let reader: Database.Database | undefined;
  try {
    const routes = Array.from({ length: 100 }, (_, i) =>
      `/reviewed-${i}/:id`.padEnd(160, "r"),
    );
    const operations = Array.from({ length: 8 }, (_, i) =>
      `operation-${i}`.padEnd(96, "o"),
    );
    const fixed = Object.fromEntries(
      ["stage", "dependency", "queue", "vhost", "engine"].map((key) => [
        key,
        key.padEnd(96, key[0]),
      ]),
    );
    f.store.register({
      ...f.scope,
      service: "large-packet",
      type: "api",
      displayName: "Reviewed long-key physical bound",
      metricNames: ["http.duration"],
      labels: {
        route: routes,
        operation: operations,
        method: ["GET"],
        outcome: ["success"],
        ...Object.fromEntries(
          Object.entries(fixed).map(([key, value]) => [key, [value]]),
        ),
      },
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const issued = f.store.issue({
      role: "ingest",
      owner: "physical-bound-tests",
      scopes: [f.scope],
      service: "large-packet",
    });
    const credential = f.store.authenticate("Bearer " + issued.token);
    const base = metricBatch(),
      start = base.start;
    const metrics = routes.flatMap((route) =>
      operations.map((operation) => ({
        name: "http.duration" as const,
        labels: {
          route,
          operation,
          method: "GET",
          outcome: "success",
          ...fixed,
        },
        count: 1,
        sum: 60000,
        buckets: Array.from({ length: buckets.length + 1 }, (_, i) =>
          i === buckets.length ? 1 : 0,
        ),
      })),
    );
    const initial = metricsSchema.parse({
      ...base,
      service: "large-packet",
      start,
      end: start + 999,
      metrics,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(initial)) <= f.config.bodyBytes);
    f.store.ingestMetrics(initial, credential, start + 1000);
    f.store.cleanup(start + 1000);
    reader = new Database(f.store.filename);
    reader.exec("BEGIN");
    reader.prepare("SELECT 1 FROM rollups LIMIT 1").get();
    let deniedPacket: typeof initial | undefined;
    let denied = false,
      accepted = 1,
      peakBytes = f.store.storage().bytes;
    for (let sequence = 2; sequence <= 10; sequence++) {
      const beforeSequence = f.store.sequence();
      const packet = {
        ...initial,
        sequence,
        start: start + (sequence - 1) * 1000,
        end: start + sequence * 1000 - 1,
      };
      try {
        f.store.ingestMetrics(packet, credential, packet.end + 1);
        accepted++;
      } catch (error) {
        assert.equal((error as { code: string }).code, "storage_pressure");
        assert.equal(f.store.sequence(), beforeSequence);
        denied = true;
        deniedPacket = packet;
      }
      peakBytes = Math.max(peakBytes, f.store.storage().bytes);
      assert.ok(
        peakBytes < f.config.hardBytes,
        `physical directory crossed hard budget: ${peakBytes}`,
      );
      if (denied) break;
    }
    assert.equal(
      denied,
      true,
      "largest permitted updates must reach guarded admission",
    );
    assert.equal(
      f.store.one<{ rows: number }>(
        "SELECT COUNT(*) AS rows FROM receipts WHERE kind='metrics'",
      )!.rows,
      accepted,
    );
    const sequenceBeforeRetry = f.store.sequence();
    assert.equal(
      f.store.ingestMetrics(initial, credential, start + 20000).duplicate,
      true,
    );
    assert.equal(f.store.sequence(), sequenceBeforeRetry);
    reader.exec("ROLLBACK");
    f.store.cleanup(start + 20000);
    // The first passive checkpoint unpins frames; a subsequent write reuses WAL.
    f.store.cleanup(start + 21000);
    t.diagnostic(
      JSON.stringify({
        recoveryStorage: f.store.storage(),
        recoveryMaintenance: f.store.lastMaintenance,
      }),
    );
    assert.ok(deniedPacket);
    assert.equal(
      f.store.ingestMetrics(deniedPacket, credential, deniedPacket.end + 1)
        .duplicate,
      false,
    );
    assert.ok(f.store.storage().bytes < f.config.hardBytes);
    assert.equal(f.store.db.pragma("quick_check", { simple: true }), "ok");
    t.diagnostic(
      JSON.stringify({
        longKeyPoints: metrics.length,
        accepted,
        peakBytes,
        hardBytes: f.config.hardBytes,
      }),
    );
  } finally {
    if (reader?.inTransaction) reader.exec("ROLLBACK");
    reader?.close();
    f.destroy();
  }
});

test("retention changes refresh custom estimates and are not refused for a custom definition's history (#190)", () => {
  // Custom history follows the app's size-based retention: a longer policy
  // no longer has to fit a reservation, it is kept for up to that long.
  const f = fixture();
  try {
    approve(f);
    const before = f.store.policy(f.scope),
      estimate = f.store.customDefinitions(f.scope)[0];
    f.store.changeSettings(
      f.scope,
      0,
      {
        ...before.policy,
        minuteDays: 365,
        fiveMinuteDays: 365,
        hourlyDays: 365,
      },
      "Review longer history within the app share",
      "operator",
      randomBytes(16).toString("hex"),
    );
    const longer = f.store.customDefinitions(f.scope)[0];
    assert.ok(longer.retainedBytes > estimate.retainedBytes);
    assert.equal(longer.dailyBytes, estimate.dailyBytes);
    f.store.changeSettings(
      f.scope,
      1,
      { ...before.policy, minuteDays: 1, fiveMinuteDays: 1, hourlyDays: 1 },
      "Review shorter history",
      "operator",
      randomBytes(16).toString("hex"),
    );
    assert.ok(
      f.store.customDefinitions(f.scope)[0].retainedBytes <
        estimate.retainedBytes,
    );
    assert.equal(f.store.customDefinitions(f.scope)[0].definition.revision, 1);
    assert.equal(f.store.policy(f.scope).revision, 2);
  } finally {
    f.destroy();
  }
});

test("a pinned SQLite reader can grow WAL beyond its journal target but pressure rejects growth atomically and recovers", (t) => {
  const f = fixture({
    HM_STORAGE_SOFT_MB: "8",
    HM_STORAGE_HARD_MB: "16",
    HM_MAX_APPS: "1",
  });
  const routes = Array.from({ length: 100 }, (_, i) => `/reviewed-${i}/:id`);
  f.store.register({
    ...f.store.service({ ...f.scope, service: "api" })!,
    service: "wal-api",
    labels: { route: routes },
  });
  const issued = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [f.scope],
      service: "wal-api",
    }),
    credential = f.store.authenticate("Bearer " + issued.token);
  const reader = new Database(f.store.filename, { readonly: true });
  const boot = metricBatch().boot,
    start = Math.floor((Date.now() - 300 * 60000) / 60000) * 60000;
  let accepted = 0,
    lastNow = start,
    rejected = false;
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM rollups").get();
    for (let minute = 0; minute < 300; minute++) {
      const now = (lastNow = start + minute * 60000 + 1000);
      const sequence = f.store.sequence(),
        receipts = f.store.one("SELECT COUNT(*) AS count FROM receipts"),
        quotas = f.store.all("SELECT * FROM ingest_quota ORDER BY app,bucket");
      try {
        f.store.ingestMetrics(
          metricsSchema.parse({
            ...metricBatch(now),
            service: "wal-api",
            instance: "bounded-source",
            boot,
            sequence: minute + 1,
            metrics: routes.map((route) => ({
              name: "http.duration",
              labels: { route },
              count: 1,
              sum: 10,
              buckets: buckets
                .map((_, index) => (index === 1 ? 1 : 0))
                .concat(0),
            })),
          }),
          credential,
          now,
        );
        accepted++;
      } catch (error) {
        assert.equal((error as { code: string }).code, "storage_pressure");
        assert.equal(f.store.sequence(), sequence);
        assert.deepEqual(
          f.store.one("SELECT COUNT(*) AS count FROM receipts"),
          receipts,
        );
        assert.deepEqual(
          f.store.all("SELECT * FROM ingest_quota ORDER BY app,bucket"),
          quotas,
        );
        rejected = true;
        break;
      }
    }
    assert.ok(
      rejected,
      "The pinned-reader fixture must reach physical admission pressure",
    );
    const peakWalBytes = statSync(f.store.filename + "-wal").size;
    assert.ok(
      peakWalBytes > 4194304,
      "journal_size_limit cannot cap a pinned WAL",
    );
    assert.ok(f.store.storage().bytes < f.config.hardBytes);
    reader.exec("ROLLBACK");
    f.store.checkpoint();
    for (
      let attempt = 0;
      attempt < 3 && f.store.storage().pressure !== "normal";
      attempt++
    )
      f.store.cleanup(lastNow + 1000);
    assert.equal(f.store.storage().pressure, "normal");
    f.store.ingestMetrics(
      {
        ...metricBatch(lastNow + 60000),
        service: "wal-api",
        instance: "bounded-source",
        boot,
        sequence: accepted + 1,
        metrics: [
          { name: "http.requests", labels: { route: routes[0] }, value: 1 },
        ],
      },
      credential,
      lastNow + 60000,
    );
    assert.equal(f.store.db.pragma("quick_check", { simple: true }), "ok");
    t.diagnostic(
      JSON.stringify({
        accepted,
        peakWalBytes,
        recoveredDirectoryBytes: f.store.storage().bytes,
      }),
    );
  } finally {
    if (reader.inTransaction) reader.exec("ROLLBACK");
    reader.close();
    f.destroy();
  }
});

test("custom estimates count each active stable instance once, whatever its boots, and ingestion never writes them (#189)", () => {
  const f = fixture({ HM_MAX_APPS: "5" });
  try {
    approve(f);
    const ledger = f.store.all("SELECT * FROM custom_definitions"),
      batch = metricBatch(),
      one = storageCapacity(f.store, f.scope).custom[0];
    assert.equal(one.instances, 1);
    f.store.ingestMetrics(batch, f.credential);
    f.store.ingestMetrics({ ...batch, instance: "second" }, f.credential);
    const two = storageCapacity(f.store, f.scope).custom[0];
    assert.equal(two.instances, 2);
    assert.equal(two.dailyBytes, one.dailyBytes * 2);
    f.store.ingestMetrics(
      { ...batch, boot: "00000000-0000-4000-8000-000000000099" },
      f.credential,
    );
    assert.deepEqual(storageCapacity(f.store, f.scope).custom[0], two);
    assert.deepEqual(f.store.all("SELECT * FROM custom_definitions"), ledger);
  } finally {
    f.destroy();
  }
});

test("restart refreshes derived estimates and a tightened daily bound stops custom growth while preserving built-ins and history", () => {
  const f = fixture({ HM_MAX_APPS: "5" });
  let reopened: Store | undefined;
  try {
    approve(f);
    const batch = metricBatch(),
      custom = {
        ...batch,
        metrics: [
          {
            name: "custom.capacity.counter",
            labels: {},
            value: 1,
            definitionRevision: 1,
          },
        ],
      };
    f.store.ingestMetrics(custom, f.credential);
    const definition = f.store.customDefinitions(f.scope)[0].definition;
    const original = f.store.customDefinitions(f.scope)[0].retainedBytes;
    const audit = f.store.all("SELECT * FROM audit"),
      sequence = f.store.sequence();
    f.store.run("UPDATE custom_definitions SET daily_bytes=1,retained_bytes=1");
    f.store.close();
    reopened = new Store({ ...f.config, maxCustomDailyBytes: 1048576 });
    assert.deepEqual(
      reopened.customDefinitions(f.scope)[0].definition,
      definition,
    );
    assert.equal(
      reopened.customDefinitions(f.scope)[0].retainedBytes,
      original,
    );
    assert.deepEqual(reopened.all("SELECT * FROM audit"), audit);
    assert.equal(reopened.sequence(), sequence);
    const credential = reopened.authenticate("Bearer " + f.ingest.token);
    assert.equal(reopened.ingestMetrics(custom, credential).duplicate, true);
    // The packet is accepted and its custom entry dropped on its own (#49).
    const denied = (boot: string, instance = custom.instance) =>
      assert.deepEqual(
        reopened!.ingestMetrics({ ...custom, instance, boot }, credential)
          .rejectReasons,
        { custom_storage_reservation: 1 },
      );
    denied("00000000-0000-4000-8000-000000000088");
    assert.equal(
      reopened.metrics({
        ...f.scope,
        service: "api",
        metric: definition.name,
        from: batch.start,
        to: batch.end + 1,
        resolution: 60000,
        limit: 10,
      })[0].value,
      1,
    );
    // A definition over the daily bound does not stop core observations.
    reopened.ingestMetrics(
      { ...batch, boot: "00000000-0000-4000-8000-000000000077" },
      credential,
    );
    reopened.ingestMetrics(
      { ...batch, instance: "second-stable-slot" },
      credential,
    );
    assert.equal(
      reopened.customDefinitions(f.scope)[0].retainedBytes,
      original,
    );
    denied("00000000-0000-4000-8000-000000000066", "second-stable-slot");
    assert.equal(
      reopened.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")!
        .count,
      5,
    );
    assert.equal(
      reopened.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE metric=?",
        definition.name,
      )!.count,
      3,
    );
  } finally {
    reopened?.close();
    f.destroy();
  }
});

test("three registered apps retain independent fair batch slots despite two noisy neighbors", () => {
  const f = fixture({
    NODE_ENV: "test",
    HM_MAX_INGEST_BATCHES_PER_MINUTE: "60",
    HM_MAX_APP_BATCHES_PER_MINUTE: "30",
  });
  try {
    const sources = ["restaurant", "hotel", "crm"].map((app) => {
      if (app !== f.scope.app)
        f.store.register({
          ...f.store.service({ ...f.scope, service: "api" })!,
          app,
        });
      const issued = f.store.issue({
        role: "ingest",
        owner: "tests",
        scopes: [{ ...f.scope, app }],
        service: "api",
      });
      return {
        app,
        credential: f.store.authenticate("Bearer " + issued.token),
      };
    });
    const now = Date.now(),
      minute = Math.floor(now / 60000) * 60000,
      batch = metricBatch(now);
    const send = (source: (typeof sources)[number], sequence: number) =>
      f.store.ingestMetrics(
        {
          ...batch,
          app: source.app,
          sequence,
          start: minute + sequence * 10,
          end: minute + sequence * 10 + 1,
          metrics: [
            {
              name: "http.requests",
              labels: { route: "/orders/:id" },
              value: 1,
            },
          ],
        },
        source.credential,
        now,
      );
    for (const source of sources.slice(0, 2)) {
      for (let sequence = 1; sequence <= 20; sequence++) send(source, sequence);
      assert.throws(() => send(source, 21), /ingest_quota/);
    }
    for (let sequence = 1; sequence <= 20; sequence++)
      send(sources[2], sequence);
    assert.throws(() => send(sources[2], 21), /ingest_quota/);
    assert.equal(
      f.store.one<{ batches: number }>(
        "SELECT batches FROM ingest_quota WHERE app='*'",
      )!.batches,
      60,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")!
        .count,
      60,
    );
    for (const source of sources)
      assert.equal(
        f.store.one<{ batches: number }>(
          "SELECT batches FROM ingest_quota WHERE app=?",
          source.app,
        )!.batches,
        20,
      );
  } finally {
    f.destroy();
  }
});

test("fair point ceilings reject oversized batches atomically while other apps retain their share", () => {
  const f = fixture({
    NODE_ENV: "test",
    HM_MAX_INGEST_POINTS_PER_MINUTE: "1000",
    HM_MAX_APP_POINTS_PER_MINUTE: "500",
  });
  try {
    const routes = Array.from({ length: 100 }, (_, i) => `/reviewed-${i}/:id`);
    const sources = ["restaurant", "hotel", "crm"].map((app) => {
      f.store.register({
        ...f.store.service({ ...f.scope, service: "api" })!,
        app,
        service: "fair-api",
        labels: { route: routes },
      });
      const issued = f.store.issue({
        role: "ingest",
        owner: "tests",
        scopes: [{ ...f.scope, app }],
        service: "fair-api",
      });
      return {
        app,
        credential: f.store.authenticate("Bearer " + issued.token),
      };
    });
    const now = Date.now(),
      minute = Math.floor(now / 60000) * 60000,
      batch = metricBatch(now);
    const send = (
      source: (typeof sources)[number],
      sequence: number,
      points: number,
    ) =>
      f.store.ingestMetrics(
        {
          ...batch,
          app: source.app,
          service: "fair-api",
          sequence,
          start: minute + sequence * 10,
          end: minute + sequence * 10 + 1,
          metrics: routes.slice(0, points).map((route) => ({
            name: "http.requests",
            labels: { route },
            value: 1,
          })),
        },
        source.credential,
        now,
      );
    assert.equal(f.store.ingestionBudget().appPointsPerMinute, 333);
    for (const source of sources) {
      for (let sequence = 1; sequence <= 3; sequence++)
        send(source, sequence, 100);
      const sequence = f.store.sequence(),
        receipts = f.store.one("SELECT COUNT(*) AS count FROM receipts");
      assert.throws(() => send(source, 4, 34), /ingest_quota/);
      assert.equal(f.store.sequence(), sequence);
      assert.deepEqual(
        f.store.one("SELECT COUNT(*) AS count FROM receipts"),
        receipts,
      );
      send(source, 4, 33);
      assert.equal(
        f.store.one<{ points: number }>(
          "SELECT points FROM ingest_quota WHERE app=?",
          source.app,
        )!.points,
        333,
      );
    }
    assert.equal(
      f.store.one<{ points: number }>(
        "SELECT points FROM ingest_quota WHERE app='*'",
      )!.points,
      999,
    );
  } finally {
    f.destroy();
  }
});

test("environment cannot promise more application slots than the global batch ceiling", () => {
  assert.throws(
    () =>
      configuration({
        HM_MAX_APPS: "100",
        HM_MAX_INGEST_BATCHES_PER_MINUTE: "60",
      }),
    /HM_MAX_APPS must fit/,
  );
  assert.equal(
    configuration({ HM_MAX_APPS: "60", HM_MAX_INGEST_BATCHES_PER_MINUTE: "60" })
      .maxApps,
    60,
  );
});

test("default daily admission rejects maximum-length primary keys whose index overflow exceeded the old reservation", () => {
  const f = fixture({ HM_MAX_RETENTION_DAYS: "1" });
  try {
    const scope = { app: "a".repeat(96), environment: "e".repeat(96) },
      service = "s".repeat(96);
    f.store.register({
      ...scope,
      service,
      type: "api",
      displayName: "Reviewed bounded source",
      metricNames: [],
    });
    const nonce = randomBytes(16).toString("hex"),
      sequence = f.store.sequence(),
      audit = f.store.all("SELECT * FROM audit");
    assert.throws(
      () =>
        f.store.changeCustomDefinition(
          {
            definition: {
              ...scope,
              service,
              name: `custom.${"m".repeat(56)}`,
              kind: "counter",
              unit: "count",
              description: "Reviewed fixed metric dimensions",
              labels: Object.fromEntries(
                Array.from({ length: 4 }, (_, i) => [
                  `dimension${i}`.padEnd(32, "x"),
                  ["v".repeat(96)],
                ]),
              ),
              updateBehavior: "interval_delta",
              signed: false,
              maxSeries: 1,
              maxSamplesPerMinute: 100,
              expectedCadenceSeconds: 60,
              enabled: true,
            },
            revision: 0,
            reason: "Review measured SQLite primary key occupancy",
          },
          "operator",
          nonce,
        ),
      /custom_storage_reservation/,
    );
    assert.deepEqual(f.store.customDefinitions(scope), []);
    assert.deepEqual(f.store.all("SELECT * FROM audit"), audit);
    assert.equal(f.store.sequence(), sequence);
    assert.equal(
      f.store.one("SELECT nonce FROM actor_nonces WHERE nonce=?", nonce),
      undefined,
    );
  } finally {
    f.destroy();
  }
});

test("authenticated settings API reports fair budgets and rejects unsafe retention without consuming signed assertions", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    approve(f);
    const admin = f.store.issue({
      role: "admin",
      owner: "tests",
      scopes: [f.scope],
    });
    const assertion = {
      actor: "reviewed-operator",
      timestamp: Date.now(),
      nonce: randomBytes(16).toString("hex"),
    };
    const request = (body: unknown, token = admin.token) =>
      monitor.app.inject({
        method: "PATCH",
        url: "/v1/settings",
        payload: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
          "x-monitor-actor": assertion.actor,
          "x-monitor-time": String(assertion.timestamp),
          "x-monitor-nonce": assertion.nonce,
          "x-monitor-signature": actorSignature(
            f.config.actorKey!,
            admin.id,
            "PATCH",
            "/v1/settings",
            body,
            assertion,
          ),
        },
      });
    const policy = f.store.policy(f.scope).policy;
    const body = {
      ...f.scope,
      revision: 0,
      policy: {
        ...policy,
        minuteDays: 365,
        fiveMinuteDays: 365,
        hourlyDays: 365,
      },
      reason: "Review physically bounded retention",
    };
    for (const token of [f.read.token, f.ingest.token])
      assert.equal((await request(body, token)).statusCode, 403);
    // Two hours of observed built-in growth far past the app share.
    const now = Date.now();
    f.store.run(
      "INSERT INTO metric_growth VALUES(?,?,60000,'builtin',?,?,?,?,?)",
      f.scope.app,
      f.scope.environment,
      Math.floor(now / 3600000) * 3600000,
      1e9,
      1e6,
      now - 2 * 3600000,
      now,
    );
    const denied = await request(body);
    assert.equal(denied.statusCode, 409, denied.body);
    assert.deepEqual(denied.json(), { error: "metric_retention_capacity" });
    assert.equal(
      f.store.one(
        "SELECT nonce FROM actor_nonces WHERE nonce=?",
        assertion.nonce,
      ),
      undefined,
    );
    const accepted = await request({
      ...body,
      policy: { ...policy, minuteDays: 1, fiveMinuteDays: 1, hourlyDays: 1 },
    });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(accepted.json().data.revision, 1);
    const settings = await monitor.app.inject({
      method: "GET",
      url: "/v1/settings?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(settings.statusCode, 200, settings.body);
    assert.deepEqual(
      settings.json().data.ingestionBudget,
      f.store.ingestionBudget(),
    );
    const audit = await monitor.app.inject({
      method: "GET",
      url: "/v1/settings/audit?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(audit.statusCode, 200, audit.body);
    assert.equal(audit.json().data.length, 2);
    assert.equal(audit.json().data[0].actor, assertion.actor);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
