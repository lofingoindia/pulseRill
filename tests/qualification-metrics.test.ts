import { test } from "node:test";
import assert from "node:assert/strict";

test("finite qualification preserves an earlier process RSS peak and fails closed on missing peak evidence", async () => {
  // The qualification runner is an ESM operational script, not collector code.
  const { collectorPeakRssBytes } =
    await import("../scripts/qualification-metrics.mjs");
  assert.equal(
    collectorPeakRssBytes([
      { rss: 40 * 1048576, peakRssBytes: 120 * 1048576 },
      { rss: 60 * 1048576, peakRssBytes: 90 * 1048576 },
    ]),
    120 * 1048576,
  );
  assert.throws(
    () => collectorPeakRssBytes([{ rss: 60 * 1048576 }]),
    /peakRssBytes/,
  );
  assert.throws(() => collectorPeakRssBytes([]), /Missing/);
  assert.throws(
    () => collectorPeakRssBytes([{ rss: 1, peakRssBytes: NaN }]),
    /Invalid/,
  );
});
