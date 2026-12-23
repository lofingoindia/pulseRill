import { test } from "node:test";
import assert from "node:assert/strict";
import {
  graphSeries,
  counterTotal,
  histogramSummary,
  percentile,
} from "../src/lib/metrics.js";
import type { MetricPoint, Metrics } from "../src/api/types.js";
import { queryWith } from "../src/lib/navigation.js";

test("cross-page filters preserve exact scope/time and replace targets without stale cursors or duplicate parameters", () => {
  const params = new URLSearchParams(
    "app=restaurant&environment=production&service=old&from=1000&to=2000&tab=settings&cursor=foreign&kind=worker&status=open",
  );
  const next = new URLSearchParams(
    queryWith(params, {
      service: "mysql",
      kind: "database",
      tab: "credentials",
    }),
  );
  assert.equal(next.getAll("service").length, 1);
  assert.equal(next.get("service"), "mysql");
  assert.equal(next.get("tab"), "credentials");
  assert.equal(next.get("kind"), "database");
  assert.equal(next.get("from"), "1000");
  assert.equal(next.get("to"), "2000");
  assert(!next.has("cursor") && !next.has("status"));
});
const point = (patch: Partial<MetricPoint> = {}): MetricPoint => ({
  app: "restaurant",
  environment: "production",
  service: "api",
  instance: "one",
  metric: "http.duration",
  labels: {},
  resolution: 60000,
  bucket: 60000,
  value: 0,
  count: 1,
  sum: 0,
  buckets: Array(13).fill(0),
  measured: 60000,
  received: 60000,
  overflow: 0,
  p50: null,
  p95: null,
  p99: null,
  lowSample: true,
  ...patch,
});
test("histograms merge disjoint counts, preserve overflow and use custom unit boundaries", () => {
  const a = point({ buckets: [10, ...Array(12).fill(0)] }),
    b = point({ instance: "two", buckets: [...Array(12).fill(0), 90] });
  const summary = histogramSummary([a, b]);
  assert.equal(summary.count, 100);
  assert.equal(summary.p95, 30000);
  assert.equal(summary.overflow, 90);
  assert.notEqual(
    summary.p50,
    (percentile(a.buckets, 0.5)! + percentile(b.buckets, 0.5)!) / 2,
  );
  assert.equal(histogramSummary([]).p95, null);
  assert.equal(
    histogramSummary([point({ buckets: [0, 2, 0] })], [64, 256]).p50,
    160,
  );
});
test("gauge series remain distinct, absent buckets stay null and chart series are bounded", () => {
  const points = [
    point({ metric: "db.connections", bucket: 60000, value: 4 }),
    point({
      metric: "db.connections",
      instance: "two",
      bucket: 60000,
      value: 8,
    }),
    point({ metric: "db.connections", bucket: 240000, value: 6 }),
  ];
  const data: Metrics = { from: 0, to: 300000, resolution: 60000, points };
  const graph = graphSeries(data);
  assert.deepEqual(graph.times, [60, 120, 240]);
  assert.deepEqual(graph.series[0].values, [4, null, 6]);
  assert.deepEqual(graph.series[1].values, [8, null, null]);
  assert.equal(
    graphSeries({
      ...data,
      points: Array.from({ length: 30 }, (_, i) =>
        point({ instance: `source-${i}` }),
      ),
    }).series.length,
    16,
  );
});
test("counter interval deltas preserve unknown empty evidence and zero is an observed value", () => {
  assert.equal(counterTotal(undefined), null);
  assert.equal(
    counterTotal({ from: 0, to: 60000, resolution: 60000, points: [] }),
    null,
  );
  assert.equal(
    counterTotal({
      from: 0,
      to: 60000,
      resolution: 60000,
      points: [point({ value: 0 })],
    }),
    0,
  );
  assert.equal(
    counterTotal({
      from: 0,
      to: 60000,
      resolution: 60000,
      points: [point({ value: 8 }), point({ value: 2 })],
    }),
    10,
  );
});
