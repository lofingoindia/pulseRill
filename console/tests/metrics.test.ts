import { test } from "node:test";
import assert from "node:assert/strict";
import {
  change,
  graphSeries,
  counterTotal,
  coverage,
  dayAndTime,
  errorRates,
  histogramSummary,
  kindFor,
  percentile,
  perMinute,
} from "../src/lib/metrics.js";
import type * as metrics from "../src/lib/metrics.js";
import type { MetricPoint, Metrics, MetricTotal } from "../src/api/types.js";
import { queryWith } from "../src/lib/navigation.js";
import { profileRegistration } from "../src/lib/registration.js";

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
const total = (patch: Partial<MetricTotal> = {}): MetricTotal => ({
  from: 0,
  to: 60000,
  value: 0,
  count: 0,
  sum: 0,
  buckets: Array(13).fill(0),
  ...patch,
});
const answer = (patch: Partial<Metrics> = {}): Metrics => ({
  from: 0,
  to: 60000,
  resolution: 60000,
  points: [],
  ...patch,
});
test("histogram percentiles come from merged counts, preserve overflow and use custom unit boundaries", () => {
  const buckets = [10, ...Array(11).fill(0), 90];
  const summary = histogramSummary(total({ buckets }));
  assert.equal(summary.count, 100);
  assert.equal(summary.p95, 30000);
  assert.equal(summary.overflow, 90);
  assert.equal(summary.p50, percentile(buckets, 0.5));
  assert.equal(histogramSummary(undefined).count, 0);
  assert.equal(histogramSummary(undefined).p95, null);
  assert.equal(
    histogramSummary(total({ buckets: [0, 2, 0] }), [64, 256]).p50,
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
test("counter totals preserve unknown empty evidence and zero is an observed value", () => {
  assert.equal(counterTotal(undefined), null);
  assert.equal(counterTotal(answer()), null);
  assert.equal(perMinute(answer()), null);
  assert.equal(counterTotal(answer({ total: total() })), 0);
  // Never the sum of the points: coarser ones reach out of the range.
  assert.equal(
    counterTotal(
      answer({ points: [point({ value: 8 })], total: total({ value: 10 }) }),
    ),
    10,
  );
});
test("a rate divides by the time the total covers, and that time is named when it is not the range", () => {
  const hour = 3600000,
    range = { from: 10 * hour + 1234, to: 11 * hour + 1234 },
    whole = answer({
      ...range,
      total: total({ from: 10 * hour, to: range.to, value: 1800 }),
    });
  assert.ok(Math.abs(perMinute(whole)! - 30) < 0.02);
  assert.equal(coverage(whole), null);
  const since = answer({
    ...range,
    total: total({ from: 10.5 * hour, to: 11 * hour, value: 1800 }),
  });
  assert.equal(perMinute(since), 60);
  assert.equal(coverage(since), `since ${dayAndTime(10.5 * hour)}`);
  // A few seconds after a first report are not a rate of thousands.
  assert.equal(
    perMinute(answer({ total: total({ to: 2000, value: 50 }) })),
    50,
  );
  assert.match(
    coverage(
      answer({ ...range, total: total({ from: 10 * hour, to: 12 * hour }) }),
    )!,
    /^from .+ to .+$/,
  );
  assert.equal(coverage(answer(range)), null);
});
test("a range over complete history is not said to be recorded in part, wherever its first slot starts", () => {
  const minute = 60000,
    hour = 60 * minute,
    day = 24 * hour,
    // As the server answers a live range from rows of one slot length.
    covered = (length: number, slot: number, now: number, start = 0) =>
      coverage(
        answer({
          from: now - length,
          to: now,
          total: total({
            from: Math.max(start, Math.floor((now - length) / slot) * slot),
            to: now,
          }),
        }),
      );
  for (const [length, slot] of [
    [hour, minute],
    [6 * hour, 5 * minute],
    [day, 5 * minute],
    [7 * day, hour],
    [30 * day, hour],
  ])
    for (let now = 100 * day; now < 100 * day + slot; now += 11000)
      assert.equal(covered(length, slot, now), null);
  const now = 100 * day + 40 * minute;
  // The oldest slot may have expired just now.
  assert.equal(
    covered(30 * day, 5 * minute, now, now - 30 * day + 4 * minute),
    null,
  );
  assert.match(covered(30 * day, 5 * minute, now, 80 * day)!, /^since /);
  // 40 minutes of the day before are in this total, and nothing is missing.
  assert.match(covered(day, hour, now)!, /^from .+ to .+$/);
});
test("a change needs both periods and something to compare with", () => {
  const value = (period: MetricTotal) => period.value,
    p95 = (period: MetricTotal) => histogramSummary(period).p95;
  assert.equal(change(undefined, value), null);
  assert.equal(
    change(
      { current: total({ value: 30 }), previous: total({ value: 20 }) },
      value,
    ),
    50,
  );
  assert.equal(
    change({ current: total({ value: 30 }), previous: total() }, value),
    null,
  );
  assert.equal(change({ current: total(), previous: total() }, p95), null);
});

test("times are shown in the local zone with its name, also when daylight saving time ends", async (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  // The zone is read when the module loads, as in a browser.
  const load = async (name: string): Promise<typeof metrics> => {
    process.env.TZ = name;
    return import(`../src/lib/metrics.js?${name}`);
  };
  // The name depends on the language: GMT+5:30 or IST, EDT or GMT-4.
  const shows = (time: number, day: string, clock: string, name: RegExp) => {
    const { date, dayAndTime, timeOfDay } = local,
      text = date(time);
    assert.match(text, name);
    assert(text.includes(`${clock}:00`), text);
    assert.match(text, new RegExp(`\\b${day}\\b`));
    assert.equal(timeOfDay(time), clock);
    assert(dayAndTime(time).endsWith(clock), dayAndTime(time));
    // No tick mark names another day or time than the tooltip.
    assert(text.startsWith(dayAndTime(time)), text);
  };
  let local = await load("Asia/Kolkata");
  shows(Date.UTC(2026, 11, 23, 18, 30), "24", "00:00", /GMT\+5:30|IST/);
  shows(Date.UTC(2026, 11, 24, 1, 1), "24", "06:31", /GMT\+5:30|IST/);
  // 01:30 comes twice in New York on 1 November 2026.
  local = await load("America/New_York");
  shows(Date.UTC(2026, 10, 1, 5, 30), "1", "01:30", /EDT|GMT-4/);
  shows(Date.UTC(2026, 10, 1, 6, 30), "1", "01:30", /EST|GMT-5/);
  // And 02:00 does not come at all in Berlin on 29 March 2026.
  local = await load("Europe/Berlin");
  shows(Date.UTC(2026, 2, 29, 0, 59), "29", "01:59", /CET|GMT\+1/);
  shows(Date.UTC(2026, 2, 29, 1, 0), "29", "03:00", /CEST|GMT\+2/);
  assert.equal(local.date(null), "No data");
});

test("a Node.js API is registered with its event-loop stalls, shown as percentiles", () => {
  const { metricNames } = profileRegistration({
    app: "shop",
    environment: "production",
    name: "Orders",
    profile: "api",
    routes: [],
  });
  assert.ok(metricNames.includes("process.event_loop_ms"));
  assert.ok(metricNames.includes("process.event_loop_max_ms"));
  assert.equal(kindFor("process.event_loop_max_ms"), "histogram");
});

test("the error rate is one line over all services, with a gap where nothing was requested", () => {
  const series = (metric: string, values: [string, number, number][]) =>
    values.map(([service, minute, value]) =>
      point({ metric, service, instance: "", bucket: minute * 60000, value }),
    );
  const requests = answer({
      to: 300000,
      points: series("http.requests", [
        ["api", 0, 90],
        ["web", 0, 10],
        ["api", 1, 50],
        ["web", 2, 0],
        ["api", 4, 20],
      ]),
    }),
    errors = answer({
      to: 300000,
      points: series("http.errors", [
        ["web", 0, 5],
        ["web", 2, 3],
        // Reported late, for more requests than this minute had.
        ["api", 4, 30],
      ]),
    });
  const graph = graphSeries(errorRates(requests, errors, "All services"));
  assert.deepEqual(graph.times, [0, 60, 120, 240]);
  assert.deepEqual(graph.series, [
    { name: "All services", values: [5, 0, null, 100] },
  ]);
  assert.deepEqual(errorRates(answer(), errors, "api").points, []);
});
test("errors in finer slots than the requests are added up, and slots cut by the range are left out", () => {
  const five = 300000,
    from = 2 * 60000,
    to = 27 * 60000;
  const requests = answer({
      from,
      to,
      resolution: five,
      points: [0, 1, 2, 3, 4, 5].map((slot) =>
        point({
          instance: "",
          resolution: five,
          bucket: slot * five,
          value: 100,
        }),
      ),
    }),
    errors = answer({
      from,
      to,
      points: Array.from({ length: 25 }, (_, minute) =>
        point({ instance: "", bucket: from + minute * 60000, value: 2 }),
      ),
    });
  const rates = (now: number) =>
    errorRates(requests, errors, "api", now).points.map((point) => [
      point.bucket / five,
      point.value,
    ]);
  const whole = [1, 2, 3, 4].map((slot) => [slot, 10]);
  // Hours later the last slot holds requests from after the range.
  assert.deepEqual(rates(to + 3600000), whole);
  // The slot being filled is as far for both.
  assert.deepEqual(rates(to), [...whole, [5, 4]]);
});
