import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createMonitor } from "../src/server.js";
import type { readMetrics } from "../src/trace-metrics.js";
import { traceRow } from "../src/trace-row.js";
import { fixture, metricBatch } from "./fixture.js";
import { spanId, traceId } from "./otlp-encode.js";

const minute = 60000;
const now = Math.floor(Date.now() / 3600000) * 3600000 - 20 * minute;

async function setup(t: TestContext) {
  t.mock.method(Date, "now", () => now + 30000);
  const f = fixture();
  const monitor = await createMonitor({ store: f.store, config: f.config, timers: false, logger: false });
  t.after(async () => { await monitor.close(); f.destroy(); });
  function seed(service: string, minutesAgo: number, status = 200, ms = 25, method = "GET") {
    const row = traceRow({ ...f.scope, service, instance: "pod" }, {
      name: "orders", traceId: traceId(), spanId: spanId(), kind: "server",
      start: now - minutesAgo * minute + 100 - ms, durationMs: ms,
      attributes: { "http.request.method": method, "http.response.status_code": status },
    }, { attributes: {} }, now, 7, true);
    f.store.memoryTraces!.rows.push(row);
    return row;
  }
  async function query(extra: Record<string, string> = {}, status = 200) {
    const response = await monitor.app.inject({
      url: "/v1/metrics?" + new URLSearchParams({
        ...f.scope, from: String(now - 10 * minute), to: String(now),
        metric: "http.requests", ...extra,
      }),
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, status, response.body);
    return response.json().data as Awaited<ReturnType<typeof readMetrics>> & { resolution: number };
  }
  return { ...f, seed, query };
}

test("trace metrics use end minutes, match HTTP labels, and keep comparison periods distinct", async t => {
  const { seed, query } = await setup(t);
  seed("api", 20);
  seed("api", 11);
  seed("api", 10, 504, 30001);
  seed("api", 1, 404, 5, "POST");
  seed("api", 1, 502);
  seed("api", 1).environment = "other";
  const data = await query({ compare: "previous" });
  assert.deepEqual(data.points.map(p => [p.bucket, p.labels, p.value, p.instance]), [
    [now - 10 * minute, { method: "GET", outcome: "timeout" }, 1, null],
    [now - minute, { method: "GET", outcome: "server_error" }, 1, null],
    [now - minute, { method: "POST", outcome: "client_error" }, 1, null],
  ]);
  assert.equal(data.total?.value, 3);
  assert.equal(data.comparison?.previous.value, 2);
  assert.equal(data.comparison?.current.value, 3);
  // A rate divides by what the total covers: from the first request of the app.
  assert.equal(data.total?.from, now - 10 * minute);
  assert.equal((await query({ from: String(now - 60 * minute) })).total?.from, now - 20 * minute);
  assert.equal((await query({ outcome: "timeout" })).total?.value, 1);
  assert.equal((await query({ method: "POST" })).total?.value, 1);
  assert.equal((await query({ metric: "http.errors" })).total?.value, 2);
  assert.equal((await query({ metric: "http.timeouts" })).total?.value, 1);
  assert.equal((await query({ metric: "http.active" })).points.length, 0);
  assert.equal((await query({ route: "/orders/:id" })).points.length, 0);
});

test("a service switching to SDK counters keeps earlier trace minutes in charts, totals and comparisons", async t => {
  const { seed, query, store, credential } = await setup(t);
  seed("api", 20);
  seed("api", 11);
  seed("api", 7, 500);
  seed("api", 2);
  seed("api", 1, 504);
  store.ingestMetrics(metricBatch(now), credential, now);
  const current = await query({ service: "api", aggregate: "1", compare: "previous" });
  assert.deepEqual(current.points.map(p => [p.bucket, p.value]), [
    [now - 7 * minute, 1], [now - 2 * minute, 1], [now - minute, 10],
  ]);
  assert.equal(current.total?.value, 12);
  assert.equal(current.comparison?.previous.value, 2);
  assert.equal(current.comparison?.current.value, 12);
  assert.equal((await query({ metric: "http.errors" })).total?.value, 1);
  const coarse = await query({ aggregate: "all", downsample: "1", limit: "1" });
  assert.equal(coarse.points[0].value, 14);
  assert.equal(coarse.total?.value, 12);
  const consoleChart = await query({ service: "api", aggregate: "1", downsample: "1", limit: "1" });
  assert.deepEqual(consoleChart.points.map(p => [p.service, p.value]), [["api", 14]]);
  assert.equal(consoleChart.total?.value, 12);
});

test("a service returns to trace metrics an hour after its own last counter", async t => {
  const { seed, query, store, credential } = await setup(t);
  const sent = now - 65 * minute;
  store.ingestMetrics(metricBatch(sent), credential, sent);
  seed("api", 7);
  seed("api", 4);
  const answer = await query({ service: "api" });
  assert.deepEqual(answer.points.map(p => p.bucket), [now - 4 * minute]);
  assert.equal(answer.total?.value, 1);
});

test("the SDK owns its service's minute, while aggregate and busiest routes include trace-only services", async t => {
  const { seed, query, store, credential } = await setup(t);
  store.ingestMetrics(metricBatch(now), credential, now);
  seed("api", 1, 503);
  seed("orders", 1);
  seed("orders", 1, 500);
  const byService = await query({ aggregate: "1" });
  assert.deepEqual(byService.points.map(p => [p.service, p.value]), [["api", 10], ["orders", 2]]);
  const all = await query({ aggregate: "all" });
  assert.deepEqual(all.points.map(p => [p.service, p.value]), [[null, 12]]);
  assert.equal(all.total?.value, 12);
  assert.equal((await query({ service: "api", metric: "http.errors" })).total, undefined);
  assert.equal((await query({ metric: "http.errors" })).total?.value, 1);
  const routes = await query({ aggregate: "route" });
  assert.equal(routes.routes, 2);
  assert.deepEqual(routes.points.map(p => [p.labels.route, p.value]), [["/orders/:id", 10], ["", 2]]);
  const top = await query({ aggregate: "route", limit: "1" });
  assert.equal(top.routes, 2);
  assert.equal(top.points.length, 1);
  assert.equal(top.points[0].value, 10);
});

test("a coarse chart keeps exact histogram totals, and point limits apply to trace series", async t => {
  const { seed, query } = await setup(t);
  seed("api", 11, 200, 60000);
  seed("api", 9, 200, 5);
  seed("api", 8, 504, 30001);
  seed("api", 7, 504, 30);
  await query({ limit: "1" }, 413);
  const chart = await query({ metric: "http.duration", downsample: "1", limit: "1", aggregate: "1" });
  assert.equal(chart.points.length, 1);
  assert.equal(chart.resolution, 3600000);
  assert.equal(chart.points[0].count, 4);
  assert.equal(chart.points[0].overflow, 2);
  assert.equal(chart.points[0].p95, 30000);
  assert.equal(chart.total?.count, 3);
  assert.equal(chart.total?.sum, 30036);
  assert.deepEqual(chart.total?.buckets, [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  const routes = await query({ metric: "http.duration", aggregate: "route" });
  assert.equal(routes.points[0].count, 3);
  assert.equal(routes.points[0].overflow, 1);
});
