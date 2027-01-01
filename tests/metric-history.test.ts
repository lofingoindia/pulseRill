import { ClickHouseError } from "../src/clickhouse.js";
import { importCursor, historyEvents, knownHistoryStart } from "../src/history.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MetricHistory } from "../src/metric-history.js";
import type { Query, Rollup } from "../src/store.js";
import { fixture, metricBatch } from "./fixture.js";

const minute = 60000, hour = 3600000;
const now = Math.floor(Date.now() / hour) * hour;
const yesterday = now - 24 * hour;
const zeros = Array<number>(13).fill(0);

function setup(t: TestContext) {
  const f = fixture();
  t.after(() => f.destroy());
  // The oldest stored bucket of each resolution, which ClickHouse answers.
  const starts = new Map([minute, 5 * minute, hour].map(step => [step, yesterday - step]));
  let startReads = 0, startError: Error | undefined;
  const calls: { sql: string; params: Record<string, string | number> }[] = [];
  const answers: object[][] = [];
  const history = new MetricHistory(f.store, {
    async query<T>(sql: string, params: Record<string, string | number> = {}, limitMs?: number, settings?: Record<string, string | number>) {
      assert.equal(params.app, f.scope.app);
      assert.equal(params.env, f.scope.environment);
      if (sql.startsWith("SELECT resolution, min(bucket) AS start")) {
        assert.match(sql, /WHERE app=\{app:String\} AND environment=\{env:String\} GROUP BY resolution/);
        // It reads every row of the app, which the limit of a chart can refuse.
        assert.deepEqual([limitMs, settings], [10000, { max_rows_to_read: 0 }]);
        startReads++;
        if (startError) throw startError;
        return [...starts].map(([resolution, start]) => ({ resolution, start })) as T[];
      }
      assert.match(sql, /FROM metric_rollups AS r FINAL/);
      assert.match(sql, /r.app=\{app:String\} AND r.environment=\{env:String\}/);
      calls.push({ sql, params });
      return (answers.shift() ?? []) as T[];
    },
  });
  const query: Query = { ...f.scope, from: now - hour, to: now, limit: 20, resolution: minute };
  const row: Rollup = {
    ...f.scope, service: "api", metric: "http.active", instance: "pod-1",
    labels: "{}", bucket: now - 2 * hour, resolution: 2 * hour, value: 7,
    count: 0, sum: 0, buckets: "[]", measured: now - 200, received: now - 100,
    estimated_bytes: 42,
  };
  return { ...f, history, query, row, calls, answers, starts, startReads: () => startReads,
    failStart: (error?: Error) => { startError = error; } };
}

test("history gauge charts select the last measurement of each instance in its display slot", async t => {
  const { history, query, row, calls, answers } = setup(t);
  const chart = { ...query, from: now - hour - minute, metric: row.metric,
    resolution: 2 * hour, downsample: "1" };
  answers.push([row, { ...row, instance: "pod-2", value: 13 }]);
  const points = await history.metrics(chart);
  assert.deepEqual(points.map(p => [p.instance, p.value]), [["pod-1", 7], ["pod-2", 13]]);
  assert.equal("estimated_bytes" in points[0], false);
  assert.match(calls[0].sql, /measured DESC, received DESC, r.bucket DESC/);
  assert.match(calls[0].sql, /LIMIT 1 BY .*service, metric, labels, instance/);
  assert.equal(calls[0].params.stored, hour);
  assert.equal(calls[0].params.from, now - 2 * hour);
  assert.equal(await history.metricTotal(chart), undefined);
  await assert.rejects(history.metrics({ ...chart, aggregate: "all" }), /aggregation_requires_counter/);
  await assert.rejects(history.metrics({ ...chart, downsample: undefined }), /long_range_requires/);
  answers.push([row, { ...row, instance: "pod-2" }]);
  await assert.rejects(history.metrics({ ...chart, limit: 1 }), /query_series_too_large/);
});

test("history filters bind labels including punctuation, aggregate histograms and report missing vhosts", async t => {
  const { history, query, row, calls, answers } = setup(t);
  const route = "/orders/':item";
  const chart = { ...query, metric: "http.duration", route, aggregate: "all", vhost: "" };
  const { estimated_bytes, ...fields } = row;
  void estimated_bytes;
  answers.push([{ ...fields, service: null, instance: "", metric: chart.metric,
    count: 12, value: 0, sum: 60, buckets: JSON.stringify([12, ...zeros.slice(1)]) }]);
  const [point] = await history.metrics(chart);
  assert.equal(point.count, 12);
  assert.equal(point.service, null);
  assert.equal(point.instance, null);
  assert.deepEqual(point.labels, { route });
  assert.equal(point.buckets[0], 12);
  assert.equal(calls[0].params.route, route);
  assert.equal(calls[0].sql.includes(route), false);
  assert.match(calls[0].sql, /NOT JSONHas\(r.labels,'vhost'\)/);
  assert.match(calls[0].sql, /toJSONString\(sumForEach\(r.buckets\)\)/);
});

test("history totals and previous periods follow the SQLite coverage plan with disjoint bound time slices", async t => {
  const { history, query, calls, answers, store, credential } = setup(t);
  store.ingestMetrics(metricBatch(yesterday), credential, yesterday);
  store.ingestMetrics(metricBatch(now), credential, now);
  const q = { ...query, metric: "http.requests", from: now - hour - 3 * minute };
  const total = { value: 10, count: 0, sum: 0, buckets: JSON.stringify(zeros) };
  answers.push([total], [total], [{ ...total, value: 8 }]);
  const result = await history.metricTotal(q);
  assert.deepEqual(result, store.metricTotal(q));
  const expected = store.rangeSums(q, "counter").spans.filter(([, a, b]) => a < b);
  assert.equal(expected.length, 2);
  expected.forEach(([step, from, to], i) => {
    const { params } = calls[0];
    assert.deepEqual([params["step" + i], params["lo" + i], params["hi" + i]], [step, from, to]);
  });
  const comparison = await history.metricComparison(q);
  assert.equal(comparison?.previous.value, 8);
  assert.equal(comparison?.current.value, 10);
  assert.equal(comparison?.previous.to, comparison?.current.from);
  assert.equal(await history.metricTotal(q), undefined);
});

test("history route totals retain the full route count while returning only the top routes", async t => {
  const { history, query, calls, answers, store, credential } = setup(t);
  store.ingestMetrics(metricBatch(now), credential, now);
  const q = { ...query, aggregate: "route", metric: "http.requests", limit: 1 };
  answers.push([{ app: q.app, environment: q.environment, metric: q.metric, service: "api", instance: "",
    labels: JSON.stringify({ route: "/orders/:id" }), routes: 9, value: 10, count: 0, sum: 0,
    buckets: JSON.stringify(zeros), measured: now - 100, received: now }]);
  const result = await history.routeTotals(q);
  assert.equal(result.routes, 9);
  assert.equal(result.points.length, 1);
  assert.equal(result.points[0].labels.route, "/orders/:id");
  assert.equal(result.points[0].value, 10);
  assert.match(calls[0].sql, /count\(\) OVER \(\) AS routes/);
  assert.equal(calls[0].params.cap, 1);
});

test("a shorter current policy excludes expired ClickHouse events and points before TTL merges", async t => {
  const { history, query, calls, store, starts } = setup(t);
  t.mock.method(Date,"now",()=>now);
  for (const step of starts.keys()) starts.set(step, now - 30 * 24 * hour);
  const q = {...query,from:now-20*24*hour,metric:"http.requests"};
  await history.metrics(q);
  assert.equal(calls[0].params.from,now-7*24*hour);
  await historyEvents(store,q,20,{ async query<T>(sql:string,params = {} as Record<string, string | number>) {
    assert.match(sql,/received>=\{retained:Int64\}/);
    assert.equal(params.retained,now-14*24*hour);
    return [] as T[];
  }});
});

test("where history starts comes from ClickHouse, is kept once complete, and picks the resolution", async t => {
  const { history, query, starts, startReads } = setup(t);
  // Older minutes were evicted or expired: a longer range needs coarser rows.
  starts.set(minute, now - 2 * hour);
  assert.equal(await history.retainedResolution(query, now - hour, minute), minute);
  assert.equal(await history.retainedResolution(query, now - 6 * hour, minute), 5 * minute);
  assert.equal(startReads(), 1);
  const fresh = setup(t);
  fresh.starts.clear();
  assert.deepEqual(await fresh.history.metrics({ ...query, metric: "http.requests" }), []);
  fresh.starts.set(minute, now - minute);
  assert.equal(await fresh.history.retainedResolution(query, now - 6 * hour, minute), minute);
  // Nothing is kept until every resolution has rows.
  assert.equal(fresh.startReads(), 2);
});

test("finding where history starts never fails or holds up the charts of a large app", async t => {
  const { history, query, store, scope, starts, startReads, failStart } = setup(t);
  const edge = (days: number, step: number) => Math.ceil((Date.now() - days * 24 * hour) / step) * step;
  // Too many rows to look: the retention decides, and the start is unknown.
  failStart(new ClickHouseError(false, true));
  assert.equal(await history.retainedResolution(query, edge(1, minute), minute), minute);
  assert.equal(knownHistoryStart(store, scope, minute), null);
  assert.equal(startReads(), 1);
  // Charts opened together share one read; an outage is still an error.
  const other = setup(t);
  other.failStart(new ClickHouseError());
  await assert.rejects(other.history.retainedResolution(query, now - hour, minute), /clickhouse_unavailable/);
  other.failStart();
  await Promise.all([1, 2, 3].map(() => other.history.retainedResolution(query, now - hour, minute)));
  assert.equal(other.startReads(), 2);
  // Ten minutes later the known start serves while the next one is read.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 660000 });
  other.failStart(new ClickHouseError());
  await other.history.retainedResolution(query, now - hour, minute);
  assert.equal(other.startReads(), 3);
  assert.equal(knownHistoryStart(other.store, scope, minute), starts.get(minute));
});

test("a SQLite-only restore recomputes completed cursors for empty ClickHouse history", async t => {
  const { store } = setup(t);
  for (const source of ["rollups","events"] as const) {
    store.run("UPDATE metadata SET value=-1 WHERE key IN ('history_rollups_cursor','history_events_cursor')");
    assert.equal(await importCursor(store,source,{async query<T>() { return [{}] as T[]; }}),-1);
    assert.equal(await importCursor(store,source,{async query() { return []; }}),0);
  }
});
