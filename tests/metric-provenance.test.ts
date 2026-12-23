import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { buckets } from "../sdk/metrics.js";
import type { Metric } from "../src/protocol.js";

test("unscoped counter/histogram sums have aggregate instance identity while exact instance reads and gauges keep provenance", () => {
  const f = fixture();
  try {
    const packet = metricBatch();
    const metrics: Metric[] = [
      { name: "http.requests", value: 3, labels: {} },
      { name: "http.active", value: 7, labels: {} },
      {
        name: "http.duration",
        count: 1,
        sum: 1,
        labels: {},
        buckets: [1, ...buckets.map(() => 0)],
      },
    ];
    for (const instance of ["node-1", "node-2"])
      f.store.ingestMetrics(
        { ...packet, metrics, instance, boot: randomUUID() },
        f.credential,
      );
    const selection = {
      ...f.scope,
      from: packet.start,
      to: packet.start + 60000,
      resolution: 60000,
      limit: 20,
    };
    const counter = f.store.metrics({ ...selection, metric: "http.requests" });
    assert.equal(counter[0].value, 6);
    assert.equal(counter[0].instance, null);
    const hist = f.store.metrics({ ...selection, metric: "http.duration" });
    assert.equal(hist[0].count, 2);
    assert.equal(hist[0].instance, null);
    assert.equal(
      f.store.metrics({
        ...selection,
        metric: "http.requests",
        instance: "node-2",
      })[0].instance,
      "node-2",
    );
    // Time buckets and a downsampled long range merge the same way.
    for (const merged of [
      { ...selection, metric: "http.requests", aggregate: "1" },
      { ...selection, metric: "http.requests", resolution: 86400000, downsample: "1", from: packet.start - 86400000 },
    ] as const) {
      const [point] = f.store.metrics(merged);
      assert.deepEqual([point.instance, point.value], [null, 6]);
      const [exact] = f.store.metrics({ ...merged, instance: "node-2" });
      assert.deepEqual([exact.instance, exact.value], ["node-2", 3]);
    }
    assert.deepEqual(
      f.store
        .metrics({ ...selection, metric: "http.active" })
        .map((row) => [row.instance, row.value]),
      [
        ["node-1", 7],
        ["node-2", 7],
      ],
    );
  } finally {
    f.destroy();
  }
});
