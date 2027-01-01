import { test } from "node:test";
import assert from "node:assert/strict";
import { configuration } from "../src/config.js";

test("service fleet limits allow 5000 senders and preserve conservative per-source defaults", () => {
  const defaults = configuration({});
  assert.equal(defaults.maxServices, 1000);
  assert.equal(defaults.maxInstances, 8);
  assert.equal(defaults.maxSeries, 200);
  assert.equal(defaults.requestsPerMinute, 120);
  assert.equal(defaults.maxAppBatchesPerMinute, 600);
  const limits = configuration({
    HM_MAX_APPS: "1", HM_MAX_SERVICES: "1000",
    HM_MAX_APP_SERIES: "100000",
    HM_MAX_APP_BATCHES_PER_MINUTE: "60000", HM_MAX_INGEST_BATCHES_PER_MINUTE: "60000",
    HM_MAX_APP_POINTS_PER_MINUTE: "500000", HM_MAX_INGEST_POINTS_PER_MINUTE: "500000",
  });
  assert(limits.maxServices * limits.maxInstances >= 5000);
  assert(limits.maxAppSeries >= 1000 * 100);
  assert(limits.maxAppBatchesPerMinute >= 5000 * 3);
  assert(limits.maxIngestPointsPerMinute >= 5000 * 100);
});

test("new ceilings reject out-of-bounds and nondecimal configuration", () => {
  for (const [key, bound] of Object.entries({
    HM_GATEWAY_SETTINGS_TTL_S: 3600, HM_MAX_SERVICES: 5000, HM_MAX_APP_SERIES: 500000,
    HM_MAX_APP_BATCHES_PER_MINUTE: 150000, HM_MAX_INGEST_BATCHES_PER_MINUTE: 300000,
    HM_MAX_APP_POINTS_PER_MINUTE: 5000000, HM_MAX_INGEST_POINTS_PER_MINUTE: 10000000,
  })) {
    assert.doesNotThrow(() => configuration({ [key]: String(bound) }));
    for (const value of [String(bound + 1), "1e5", "0", "-1"])
      assert.throws(() => configuration({ [key]: value }), new RegExp(key));
  }
});
