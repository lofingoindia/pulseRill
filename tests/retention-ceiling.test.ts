import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { Store } from "../src/store.js";

test("30-day hourly history expires at its own boundary and refunds exactly the deleted ledger", () => {
  const f = fixture({ HM_MAX_RETENTION_DAYS: "30" });
  try {
    const before = f.store.policy(f.scope);
    f.store.changeSettings(f.scope, before.revision,
      { ...before.policy, minuteDays: 1, fiveMinuteDays: 7, hourlyDays: 30 },
      "Owned thirty-day boundary control", "qualification", randomBytes(16).toString("hex"));
    const hour = 3600000, day = 24 * hour;
    const end = Math.floor(Date.now() / hour) * hour;
    const boot = randomUUID();
    for (let tick = 1; tick <= 32 * 24; tick++) {
      const at = end - 32 * day + tick * hour + 5000;
      const batch = { ...metricBatch(at), boot, sequence: tick };
      f.store.ingestMetrics(batch, f.credential, at);
    }
    const now = end + 6000;
    for (let pass = 0; pass < 100; pass++) {
      const result = f.store.cleanup(now);
      if (!result.pending) break;
    }
    for (const [resolution, days] of [[60000, 1], [300000, 7], [hour, 30]]) {
      const row = f.store.one<{ n: number; oldest: number }>(
        "SELECT COUNT(*) AS n,MIN(bucket) AS oldest FROM rollups WHERE resolution=?", resolution)!;
      assert.equal(row.n, days * 24 * metricBatch().metrics.length);
      assert.ok(row.oldest >= now - days * day);
    }
    assert.deepEqual(
      f.store.one("SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage"),
      f.store.one("SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups"));
    assert.equal(f.store.db.pragma("integrity_check", { simple: true }), "ok");
  } finally { f.destroy(); }
});

test("a lower HM_MAX_RETENTION_DAYS clamps a saved policy for maintenance after restart (#171)", () => {
  const f = fixture();
  let reopened: Store | undefined;
  try {
    const before = f.store.policy(f.scope);
    f.store.changeSettings(f.scope, before.revision,
      { ...before.policy, minuteDays: 7, fiveMinuteDays: 30, hourlyDays: 180 },
      "Keep long rollup history", "operator", randomBytes(16).toString("hex"));
    const day = 86400000, now = Date.now();
    const boot = randomUUID();
    for (const [sequence, age] of [[1, 10 * day], [2, 2 * day]]) {
      const at = now - age;
      f.store.ingestMetrics({ ...metricBatch(at), boot, sequence }, f.credential, at);
    }
    f.store.close();
    const store = (reopened = new Store({ ...f.config, maxRetentionDays: 3 }));
    const policy = store.policy(f.scope).policy;
    assert.deepEqual(
      [policy.minuteDays, policy.fiveMinuteDays, policy.hourlyDays, policy.eventDays, policy.incidentDays, policy.traceHours],
      [3, 3, 3, 3, 3, 48]);
    for (let pass = 0; pass < 100 && store.cleanup(now).pending; pass++);
    for (const resolution of [60000, 300000, 3600000]) {
      const rows = store.all<{ bucket: number }>(
        "SELECT bucket FROM rollups WHERE resolution=?", resolution);
      // The 10-day-old rollups are gone at every resolution; the 2-day-old stay.
      assert.equal(rows.length, metricBatch().metrics.length, String(resolution));
      assert.ok(rows.every((row) => row.bucket >= now - 3 * day - resolution));
    }
  } finally {
    reopened?.close();
    f.destroy();
  }
});

test("availability history expires at the policy's own boundary for each resolution", () => {
  const f = fixture({ HM_MAX_RETENTION_DAYS: "30" });
  try {
    const before = f.store.policy(f.scope);
    f.store.changeSettings(f.scope, before.revision,
      { ...before.policy, minuteDays: 1, fiveMinuteDays: 7, hourlyDays: 30 },
      "Shorter history", "operator", randomBytes(16).toString("hex"));
    const hour = 3600000, day = 24 * hour, now = Math.floor(Date.now() / hour) * hour;
    const limits = [[60000, 1], [300000, 7], [hour, 30]] as const;
    for (const [resolution, days] of limits)
      for (const bucket of [now, now - days * day, now - days * day - resolution])
        f.store.run(
          "INSERT INTO availability(app,environment,service,resolution,bucket,healthy,samples) VALUES(?,?,?,?,?,1,1)",
          f.scope.app, f.scope.environment, "api", resolution, bucket);
    for (let pass = 0; pass < 100 && f.store.cleanup(now).pending; pass++);
    for (const [resolution, days] of limits)
      assert.deepEqual(
        f.store.all<{ bucket: number }>(
          "SELECT bucket FROM availability WHERE resolution=? ORDER BY bucket", resolution,
        ).map((row) => row.bucket),
        [now - days * day, now], String(resolution));
  } finally { f.destroy(); }
});

test("a settings change outside the deployment's bounds is refused and changes nothing", () => {
  const f = fixture({
    HM_MIN_RETENTION_DAYS: "2",
    HM_MAX_RETENTION_DAYS: "3",
    HM_MAX_SAMPLE_RATE: "0.5",
    HM_MIN_PROBE_SECONDS: "60",
  });
  try {
    const before = f.store.policy(f.scope), { revision, policy } = before;
    const valid = { ...policy, minuteDays: 2, fiveMinuteDays: 3, hourlyDays: 3, eventDays: 3,
      incidentDays: 3, traceHours: 72, sampleRate: 0.5, probeSeconds: 60 };
    const change = (part: Partial<typeof policy>) => f.store.changeSettings(
      f.scope, revision, { ...valid, ...part }, "Bounds", "operator", randomBytes(16).toString("hex"));
    for (const key of ["minuteDays", "fiveMinuteDays", "hourlyDays", "eventDays", "incidentDays"] as const)
      for (const days of [1, 4])
        assert.throws(() => change({ [key]: days }), { statusCode: 422, code: "retention_bound" }, `${key} ${days}`);
    for (const part of [
      { traceHours: 73 },
      { sampleRate: 0.51 },
      { probeSeconds: 59 },
      { minuteDays: 3, fiveMinuteDays: 2 },
      { fiveMinuteDays: 3, hourlyDays: 2 },
    ])
      assert.throws(() => change(part), { statusCode: 422, code: "policy_bound" }, JSON.stringify(part));
    assert.deepEqual(f.store.policy(f.scope), before);
    // Each bound itself is allowed.
    assert.deepEqual(change({}).policy, valid);
  } finally { f.destroy(); }
});
