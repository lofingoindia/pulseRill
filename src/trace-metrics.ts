import { MetricHistory } from "./metric-history.js";
import { buckets } from "../sdk/metrics.js";
import type { Labels } from "../sdk/types.js";
import { ClickHouseError } from "./clickhouse.js";
import { canonicalLabels, labelKeys, MonitorError, percentile } from "./protocol.js";
import type { Query, Store } from "./store.js";
import { traceReader, traceTable } from "./trace-read.js";
import type { TraceRow } from "./trace-row.js";

const minute = 60000, hour = 3600000;
const floor = (time: number, step = minute) => Math.floor(time / step) * step;
const ceil = (time: number, step = minute) => Math.ceil(time / step) * step;
const emptyBuckets = () => Array<number>(buckets.length + 1).fill(0);

// Mirror service_minute_mv for node:test fixtures, including the receiver clock cap.
export function memoryMinute(row: TraceRow) {
  const end = Math.round(Number(row.start) * 1e6) + row.duration_us;
  return floor(Math.min(end / 1000, Math.round(Number(row.received) * 1000)));
}

export function memoryBuckets(row: TraceRow) {
  const counts = emptyBuckets();
  const i = buckets.findIndex(bound => row.duration_us <= bound * 1000);
  counts[i < 0 ? buckets.length : i]++;
  return counts;
}

type Point = ReturnType<Store["metrics"]>[number];
type Total = NonNullable<ReturnType<Store["metricTotal"]>>;
type Answer = {
  points: Point[];
  routes?: number;
  total?: Total;
  comparison?: { current: Total; previous: Total };
};
type Sample = {
  service: string;
  method: string;
  outcome: string;
  stamp: number;
  n: number;
  micros: number;
  histogram: number[];
};

const names = ["http.requests", "http.errors", "http.timeouts", "http.duration"];
function matches(metric: string, outcome: string) {
  if (metric === "http.timeouts") return outcome === "timeout";
  if (metric === "http.errors") return outcome === "timeout" || outcome === "server_error";
  return true;
}

// The first minute with a request span, if the app has one. Most have none, and
// working out which periods the SDK covers costs more than the chart itself.
// Spans can arrive late and old ones expire, so it is read again as
// historyStart() is, and serves meanwhile.
type FirstSpan = { at: number; minute?: number; reading?: Promise<void> };
const firstSpans = new WeakMap<Store, Map<string, FirstSpan>>();
async function firstRequestSpan(store: Store, { app, environment }: Query) {
  if (store.memoryTraces) return store.memoryTraces.rows.filter(row =>
    row.request_outcome && row.app === app && row.environment === environment)
    .map(memoryMinute).sort((a, b) => a - b)[0];
  let known = firstSpans.get(store);
  if (!known) firstSpans.set(store, (known = new Map()));
  const key = JSON.stringify([app, environment]);
  const found: FirstSpan = known.get(key) ?? { at: 0 };
  known.set(key, found);
  const missing = found.minute === undefined;
  if (missing || found.at < Date.now() - 600000) {
    const reading = found.reading ??= traceReader().query<{ first: number | null }>(
      `SELECT toInt64(toUnixTimestamp(minOrNull(minute))) * 1000 AS first FROM ${traceTable("service_minute")}
       WHERE app={app:String} AND environment={env:String}`, { app, env: environment }, 10000, { max_rows_to_read: 0 })
      .then(([row]) => row?.first ?? undefined, (error: unknown) => {
        if (!(error instanceof ClickHouseError && error.limit)) throw error;
        return found.minute ?? 0;
      })
      .then(first => { found.minute = first; found.at = Date.now(); })
      .finally(() => { found.reading = undefined; });
    if (missing) await reading;
    else reading.catch(() => undefined);
  }
  return found.minute;
}

// A query parameter has room for 128 KiB, URL-encoded: 38 bytes a period.
export const mostPeriods = 3000;

// An SDK request counter takes precedence for the service's reported
// minutes and an hour after receipt, independently of method, outcome and
// instance filters. Compact overlapping intervals before sending them.
async function ownRequests(store: Store, q: Query, from: number, to: number, sdk: Store | MetricHistory) {
  const rows = sdk instanceof MetricHistory
    ? await sdk.ownRequests(q, from, to, mostPeriods + 1) : memoryOwnRequests(store, q, from, to);
  if (rows.length > mostPeriods) throw new MonitorError(413, "query_series_too_large");
  const owned = new Map<string, [number, number][]>();
  for (const { service, start, stop } of rows) {
    const periods = owned.get(service) ?? [];
    periods.push([start, stop]);
    owned.set(service, periods);
  }
  return owned;
}

// Mirror MetricHistory.ownRequests for node:test fixtures.
function memoryOwnRequests(store: Store, q: Query, from: number, to: number) {
  const step = store.retainedResolution(q, from, minute);
  return store.all<{ service: string; start: number; stop: number }>(
    `WITH reported AS (
      SELECT service, bucket, MAX(bucket + ?, (MAX(received)/60000)*60000 + 3600000) AS stop
      FROM rollups WHERE app=? AND environment=?
        AND resolution=? AND bucket>=? AND bucket<? AND metric='http.requests'
        AND instance<>'' ${q.service ? "AND service=?" : ""}
      GROUP BY service, bucket
    ), coverage AS (
      SELECT *, MAX(stop) OVER (PARTITION BY service ORDER BY bucket
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior FROM reported
    ), contiguous AS (
      SELECT *, SUM(CASE WHEN prior >= bucket THEN 0 ELSE 1 END) OVER
        (PARTITION BY service ORDER BY bucket) AS run FROM coverage
    )
    SELECT service, MIN(bucket) AS start, MAX(stop) AS stop
    FROM contiguous GROUP BY service, run LIMIT ${mostPeriods + 1}`,
    step, q.app, q.environment, step, floor(from - hour - 300000, step), to,
    ...(q.service ? [q.service] : []),
  );
}

async function samples(store: Store, q: Query, edges: number[], owned: Awaited<ReturnType<typeof ownRequests>>) {
  const from = Math.min(...edges), to = Math.max(...edges);
  if (q.service && owned.get(q.service)?.some(([a, b]) => a <= from && b >= to)) return [];
  if (store.memoryTraces) {
    const result: Sample[] = [];
    for (const row of store.memoryTraces.rows) {
      const { request_outcome: outcome, request_method: method, service } = row;
      if (!outcome || row.app !== q.app || row.environment !== q.environment ||
          (q.service && service !== q.service) ||
          (q.instance && row.instance !== q.instance) || (q.method && q.method !== method) ||
          (q.outcome && q.outcome !== outcome)) continue;
      const stamp = memoryMinute(row);
      if (owned.get(service)?.some(([a, b]) => stamp >= a && stamp < b)) continue;
      if (stamp >= from && stamp < to)
        result.push({ service, method, outcome, stamp, n: 1,
          micros: row.duration_us, histogram: memoryBuckets(row) });
    }
    return result;
  }
  const params: Record<string, string | number> = {
    app: q.app, env: q.environment, from, to, step: q.resolution,
  };
  const where: string[] = [];
  for (const key of ["service", "instance", "method", "outcome"] as const) {
    if (!q[key]) continue;
    params[key] = q[key]!;
    where.push(key + " = {" + key + ":String}");
  }
  if (owned.size) {
    // Service names hold no character that needs an escape (protocol.ts).
    params.owners = "['" + [...owned.keys()].join("','") + "']";
    params.owned = "[" + [...owned.values()].map(periods =>
      "[" + periods.map(period => "(" + period.join() + ")").join() + "]").join() + "]";
    // Entry 0 of an array, for a service that is not listed, is empty.
    where.push(`NOT arrayExists(period -> ms >= period.1 AND ms < period.2,
      {owned:Array(Array(Tuple(Int64, Int64)))}[transform(service, {owners:Array(String)}, arrayEnumerate({owners:Array(String)}), 0)])`);
  }
  if (q.metric === "http.errors") where.push("outcome IN ('server_error','timeout')");
  if (q.metric === "http.timeouts") where.push("outcome = 'timeout'");
  // Split only at chart slots and range edges. A total and both comparison
  // periods remain minute-accurate without returning months of minute rows.
  const dimensions = ["service", "outcome"];
  if (q.aggregate === "all" && !q.service) dimensions.shift();
  if (!q.aggregate) dimensions.push("method");
  const group = [...dimensions];
  if (q.aggregate !== "route") {
    group.push("intDiv(ms, {step:Int64})");
    edges.forEach((edge, i) => {
      params["edge" + i] = edge;
      group.push("ms >= {edge" + i + ":Int64}");
    });
  }
  // Four outcomes per point, plus the previous period and edge splits.
  params.cap = q.aggregate === "route" ? 10001 : (q.limit + 8) * 12;
  const rows = await traceReader().query<Sample>(
    `WITH toInt64(toUnixTimestamp(minute)) * 1000 AS ms
     SELECT ${dimensions.join(", ")}, max(ms) AS stamp, sum(requests) AS n,
       sum(duration_us) AS micros, sumForEachMerge(buckets) AS histogram
     FROM ${traceTable("service_minute")}
     WHERE app={app:String} AND environment={env:String}
       AND minute >= fromUnixTimestamp64Milli({from:Int64})
       AND minute < fromUnixTimestamp64Milli({to:Int64})
       ${where.map(w => "AND " + w).join(" ")}
     GROUP BY ${group.join(", ")} LIMIT {cap:UInt32}`, params,
  );
  if (rows.length === params.cap) throw new MonitorError(413, "query_series_too_large");
  return rows;
}

function add(target: Pick<Total, "value" | "count" | "sum" | "buckets">, row: Sample, metric: string) {
  if (metric !== "http.duration") target.value += row.n;
  else {
    target.count += row.n;
    target.sum += row.micros / 1000;
    row.histogram.forEach((count, i) => { target.buckets[i] += count; });
  }
}

function updatePoint(point: Point, row: Sample) {
  add(point, row, point.metric);
  point.received = Math.max(point.received, row.stamp);
  point.measured = Math.max(point.measured, row.stamp);
  point.p50 = percentile(point.buckets, .5);
  point.p95 = percentile(point.buckets, .95);
  point.p99 = percentile(point.buckets, .99);
  point.lowSample = point.count < 100;
  point.overflow = point.buckets.at(-1) ?? 0;
}

function compare(a: string | null, b: string | null) {
  return (a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0;
}

type Compared = Query & { compare?: string };
/** The windows to read from traces; undefined when traces cannot answer the query. */
function traceWindows(q: Compared, periods: ReturnType<Store["comparedPeriods"]>) {
  if ((q.metric && !names.includes(q.metric)) ||
      (q.outcome && q.metric && q.metric !== "http.requests") ||
      labelKeys.some(key => key !== "method" && key !== "outcome" &&
        q[key] !== undefined && !(key === "vhost" && q[key] === ""))) return;
  const route = q.aggregate === "route";
  const now = Date.now(), stored = Math.min(q.resolution, hour);
  const from = floor(q.from), to = Math.min(ceil(q.to), now);
  const chartFrom = route ? from : (q.downsample ? floor : ceil)(q.from, stored);
  const chartTo = route ? to : ceil(q.to, stored);
  // As for SDK metrics, omit the unfinished slot and allow 20s for reports.
  const length = periods?.length ?? floor(q.to - q.from);
  const end = periods?.to ?? floor(Math.min(q.to, now - 20000));
  const mid = end - length, begin = mid - length;
  const comparing = !!(q.compare && q.metric && length && !route);
  const edges = [chartFrom, chartTo, from, to, ...(comparing ? [begin, mid, end] : [])];
  return { route, from, to, chartFrom, chartTo, begin, mid, end, comparing, edges, reported: !!periods };
}

async function withTraces(
  store: Store, q: Compared, answer: Answer, sdk: Store | MetricHistory,
  windows: NonNullable<ReturnType<typeof traceWindows>>, owned: Awaited<ReturnType<typeof ownRequests>>, first: number,
) {
  const { route, from, to, chartFrom, chartTo, begin, mid, end, comparing, edges, reported } = windows;
  const rows = await samples(store, q, edges, owned);
  if (!rows.length) return answer;

  const sums = (start: number, stop: number, base?: Total, since = start) => {
    let total = base;
    for (const row of rows) {
      if (row.stamp < start || row.stamp >= stop || !matches(q.metric!, row.outcome)) continue;
      total ??= { from: since, to: stop, value: 0, count: 0, sum: 0, buckets: emptyBuckets() };
      total.from = Math.min(total.from, since, row.stamp);
      total.to = Math.max(total.to, stop);
      add(total, row, q.metric!);
    }
    return total;
  };
  // Like a total of SDK metrics, it covers the range from where history starts.
  if (!route && q.metric) answer.total = sums(from, to, answer.total, Math.max(from, first));
  // History of metrics or of spans must reach back to the start of both periods.
  if (comparing && (reported || first <= begin)) {
    // Either period can be entirely trace-backed while the other includes
    // SDK data. In that case the SDK-only comparison has no pair to return.
    const current = sums(mid, end, answer.comparison?.current ??
      await sdk.metricTotal({ ...q, from: mid, to: end }));
    const previous = sums(begin, mid, answer.comparison?.previous ??
      await sdk.metricTotal({ ...q, from: begin, to: mid }));
    if (current && previous) answer.comparison = { current, previous };
  }
  const grouped = new Map<string, Point>();
  const merged = q.aggregate === "all" && !q.service;
  const pointKey = (bucket: number, service: string | null, metric: string, labels: Labels) =>
    JSON.stringify([bucket, merged ? null : service, metric, canonicalLabels(labels)]);
  if (!route) for (const point of answer.points)
    grouped.set(pointKey(point.bucket, point.service, point.metric, point.labels), point);
  for (const row of rows) {
    if (row.stamp < chartFrom || row.stamp >= chartTo) continue;
    const bucket = route ? from : floor(row.stamp, q.resolution);
    for (const metric of q.metric ? [q.metric] : names) {
      if ((q.outcome && metric !== "http.requests") || !matches(metric, row.outcome)) continue;
      const labels: Labels = {};
      const method = q.aggregate ? q.method : row.method;
      if (method) labels.method = method as Labels["method"];
      const outcome = q.aggregate ? q.outcome : row.outcome;
      if (outcome && metric === "http.requests") labels.outcome = outcome as Labels["outcome"];
      // No route label is attached to span-derived metrics. The API groups
      // such series under the empty route when listing the busiest routes.
      if (route) labels.route = "";
      const key = pointKey(bucket, row.service, metric, labels);
      let point = grouped.get(key);
      if (!point) {
        point = {
          app: q.app, environment: q.environment, service: merged ? null : row.service,
          instance: q.instance ?? null, metric, labels, bucket,
          resolution: route ? to - from : q.resolution,
          value: 0, count: 0, sum: 0, measured: row.stamp, received: row.stamp,
          buckets: q.aggregate || metric === "http.duration" ? emptyBuckets() : [],
          p50: null, p95: null, p99: null, lowSample: true, overflow: 0,
        };
        grouped.set(key, point);
        answer.points.push(point);
        if (!route && answer.points.length > q.limit)
          throw new MonitorError(413, "query_series_too_large");
      }
      updatePoint(point, row);
    }
  }
  const bySeries = (a: Point, b: Point) => compare(a.service, b.service) ||
    compare(a.metric, b.metric) || compare(canonicalLabels(a.labels), canonicalLabels(b.labels));
  if (route) {
    const weight = q.metric === "http.duration" ? "count" : "value";
    answer.routes = answer.routes! + grouped.size;
    answer.points.sort((a, b) => b[weight] - a[weight] || bySeries(a, b));
    answer.points = answer.points.slice(0, q.limit);
  } else answer.points.sort((a, b) => a.bucket - b.bucket || bySeries(a, b));
  return answer;
}

export async function readMetrics(
  store: Store,
  q: Compared,
  coarsen: () => boolean,
): Promise<Answer> {
  const sdk = store.memoryTraces ? store : new MetricHistory(store);
  // The chart of the previous period is drawn next to this one.
  q.resolution = await sdk.retainedResolution(q, q.compare ? 2 * q.from - q.to : q.from, q.resolution);
  const periods = q.compare ? await sdk.comparedPeriods(q) : undefined;
  const read = async (): Promise<Answer> => {
    if (q.aggregate === "route") return sdk.routeTotals(q);
    const [points, total, comparison] = await Promise.all([
      sdk.metrics(q), sdk.metricTotal(q), periods && sdk.metricComparison(q),
    ]);
    return { points, total, comparison };
  };
  while (true) {
    try {
      const windows = traceWindows(q, periods);
      const [answer, spans] = await Promise.all([read(), windows && firstRequestSpan(store, q).then(async first =>
        first === undefined ? undefined : { first, owned:
          await ownRequests(store, q, Math.min(...windows.edges), Math.max(...windows.edges), sdk) })]);
      return windows && spans ? await withTraces(store, q, answer, sdk, windows, spans.owned, spans.first) : answer;
    } catch (error) {
      if (!(error instanceof MonitorError && error.code === "query_series_too_large" &&
          q.aggregate !== "route" && coarsen())) throw error;
    }
  }
}
