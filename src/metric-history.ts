import type { ClickHouse } from "./clickhouse.js";
import { historyReader, historyStart } from "./history.js";
import { labelKeys, MonitorError, type Scope } from "./protocol.js";
import type { Query, Rollup, Store } from "./store.js";

type Params = Record<string, string | number>;
type Aggregate = Parameters<Store["mergedPoint"]>[1];
type Kind = "counter" | "histogram";
const hour = 3600000;

// Use only compiler-owned fields in SQL. Scope, time windows, label values,
// resolutions and limits all travel separately as typed query parameters.
function filter(query: Query) {
  const params: Params = { app: query.app, env: query.environment };
  const where = ["r.app={app:String}", "r.environment={env:String}"];
  for (const key of ["service", "instance", "metric"] as const) {
    if (!query[key]) continue;
    params[key] = query[key]!;
    where.push(`r.${key}={${key}:String}`);
  }
  for (const key of labelKeys) {
    if (typeof key !== "string") continue;
    const value = query[key];
    if (value === undefined) continue;
    if (key === "vhost" && value === "") where.push("NOT JSONHas(r.labels,'vhost')");
    else {
      params[key] = value;
      where.push(`JSONExtractString(r.labels,'${key}')={${key}:String}`);
    }
  }
  return { params, where: where.join(" AND ") };
}

function sums(kind: Kind, width: number) {
  // The point merges shared with SQLite take buckets as a JSON string.
  const buckets = kind === "histogram"
    ? "toJSONString(sumForEach(r.buckets))"
    : "'" + JSON.stringify(Array<number>(width).fill(0)) + "'";
  return `sum(r.value) AS value, sum(r.count) AS count, sum(r.sum) AS sum, ${buckets} AS buckets`;
}

const table = "metric_rollups AS r FINAL";
const dimensions = "r.app, r.environment, r.metric";
const times = "max(r.measured) AS measured, max(r.received) AS received";
const tooLarge = () => new MonitorError(413, "query_series_too_large");

export class MetricHistory {
  private readonly store: Store;
  private readonly reader: Pick<ClickHouse, "query">;
  constructor(store: Store, reader: Pick<ClickHouse, "query"> = historyReader()) {
    this.store = store;
    this.reader = reader;
  }

  private history(scope: Scope) {
    return historyStart(this.store, scope, this.reader);
  }

  async retainedResolution(scope: Scope, from: number, resolution: number) {
    return this.store.retainedResolution(scope, from, resolution, await this.history(scope));
  }

  /** The periods in which a service counted its requests itself: [service, start, stop]. */
  async ownRequests(query: Query, from: number, to: number, limit: number) {
    const step = await this.retainedResolution(query, from, 60000);
    const params: Params = { app: query.app, env: query.environment, step, to, limit,
      from: Math.floor((from - hour - 300000) / step) * step };
    if (query.service) params.service = query.service;
    return this.reader.query<{ service: string; start: number; stop: number }>(
      `WITH reported AS (
        SELECT service, bucket, greatest(bucket + {step:Int64}, intDiv(max(received), 60000) * 60000 + 3600000) AS until
        FROM metric_rollups WHERE app={app:String} AND environment={env:String} AND resolution={step:Int64}
          AND metric='http.requests' AND instance!='' AND bucket>={from:Int64} AND bucket<{to:Int64}
          ${query.service ? "AND service={service:String}" : ""}
        GROUP BY service, bucket
      ), coverage AS (
        SELECT *, max(until) OVER (PARTITION BY service ORDER BY bucket
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior FROM reported
      ), contiguous AS (
        SELECT *, countIf(prior < bucket) OVER (PARTITION BY service ORDER BY bucket) AS run FROM coverage
      )
      SELECT service, min(bucket) AS start, max(until) AS stop
      FROM contiguous GROUP BY service, run LIMIT {limit:UInt32}`, params);
  }

  async metrics(query: Query): Promise<ReturnType<Store["metrics"]>> {
    const kind = this.store.queriedKind(query);
    if (query.resolution > hour && !query.aggregate && !(query.downsample && kind))
      throw new MonitorError(422, "long_range_requires_aggregate");
    if (query.aggregate && kind !== "counter" && kind !== "histogram")
      throw new MonitorError(422, "aggregation_requires_counter_or_histogram");
    const stored = Math.min(query.resolution, hour);
    const from = Math.max((await this.history(query))(stored),
      query.downsample ? Math.floor(query.from / stored) * stored : query.from);
    if (from >= query.to) return [];
    const selected = filter(query);
    const params: Params = { ...selected.params, stored, from, to: query.to,
      step: query.resolution, cap: query.limit + 1 };
    const where = `${selected.where} AND r.resolution={stored:Int64}
      AND r.bucket>={from:Int64} AND r.bucket<{to:Int64}`;
    const slot = "intDiv(r.bucket,{step:Int64}) * {step:Int64}";
    if (kind === "counter" || kind === "histogram") {
      const boundaries = this.store.metricBuckets({ ...query, service: query.service ?? "" }, query.metric!);
      const merged = query.aggregate === "all" && !query.service;
      const group = [dimensions, slot];
      if (!merged) group.push("r.service");
      if (!query.aggregate) group.push("r.labels");
      const width = query.aggregate || kind === "histogram" ? boundaries.length + 1 : 0;
      const rows = await this.reader.query<Aggregate>(
        `SELECT ${dimensions}, ${merged ? "NULL AS service" : "r.service"}, '' AS instance,
           ${query.aggregate ? "'{}' AS labels" : "r.labels"}, {step:Int64} AS resolution,
           ${slot} AS bucket, ${sums(kind, width)}, ${times}
         FROM ${table} WHERE ${where} GROUP BY ${group.join(", ")}
         ORDER BY bucket, service, metric, labels LIMIT {cap:UInt32}`, params,
      );
      if (rows.length > query.limit) throw tooLarge();
      if (query.aggregate)
        return rows.map(row => this.store.mergedPoint(query, row, boundaries));
      return this.store.mergePoints(query, rows.map(row => ({
        ...row, service: row.service!, estimated_bytes: 0,
      })));
    }

    // Unnamed queries may contain counters and gauges at once. Preserve
    // instance provenance until the existing metric-specific merge.
    const capacity = Math.min(99999, this.store.config.maxQueryPoints * this.store.config.maxInstances);
    const cap = kind === "gauge" ? query.limit + 1 : capacity + 1;
    params.cap = cap;
    const latest = query.resolution > hour;
    const rows = await this.reader.query<Rollup>(
      `SELECT ${dimensions}, r.service, r.instance, r.labels, {step:Int64} AS resolution,
          ${slot} AS bucket, r.value, r.count, r.sum, toJSONString(r.buckets) AS buckets, r.measured, r.received, 0 AS estimated_bytes
       FROM ${table} WHERE ${where}
       ORDER BY ${slot}, service, metric, labels, instance, measured DESC, received DESC, r.bucket DESC
       ${latest ? `LIMIT 1 BY ${slot}, service, metric, labels, instance` : ""} LIMIT {cap:UInt32}`, params,
    );
    if (rows.length >= cap) throw tooLarge();
    return this.store.mergePoints(query, rows);
  }

  private async range(query: Query, kind: Kind, finest?: number) {
    const start = await this.history(query);
    const { from, to, spans, boundaries } = this.store.rangeSums(query, kind, finest, start);
    const { params, where } = filter(query);
    // Without history a bound is Infinity. Never send it as an Int64.
    const ranges = spans.map(([step,a,b]) => [step,Math.max(a,start(step)),b]).filter(([, a, b]) => a < b && Number.isFinite(a) && Number.isFinite(b))
      .map(([step, a, b], i) => {
        params["step" + i] = step;
        params["lo" + i] = a;
        params["hi" + i] = b;
        return `(r.resolution={step${i}:Int64} AND r.bucket>={lo${i}:Int64} AND r.bucket<{hi${i}:Int64})`;
      });
    if (!ranges.length) return;
    return {
      params, from, to, boundaries, columns: sums(kind, boundaries.length + 1),
      source: `FROM ${table} WHERE ${where} AND (${ranges.join(" OR ")})`,
    };
  }

  async metricTotal(query: Query, finest?: number): Promise<ReturnType<Store["metricTotal"]>> {
    const kind = this.store.queriedKind(query);
    if (kind !== "counter" && kind !== "histogram") return;
    const range = await this.range(query, kind, finest);
    if (!range) return;
    const { columns, source, params, from, to } = range;
    const [total] = await this.reader.query<Pick<Rollup, "value" | "count" | "sum" | "buckets">>(
      `SELECT ${columns} ${source} HAVING count() > 0`, params,
    );
    if (total) return { ...total, from, to, buckets: JSON.parse(total.buckets) as number[] };
  }

  async comparedPeriods(query: Query) {
    return this.store.comparedPeriods(query, await this.history(query));
  }

  async metricComparison(query: Query): Promise<ReturnType<Store["metricComparison"]>> {
    const periods = await this.comparedPeriods(query);
    if (!periods) return;
    const { slot, from, to, length } = periods;
    const [current, previous] = await Promise.all([
      this.metricTotal({ ...query, from, to }, slot),
      this.metricTotal({ ...query, from: from - length, to: from }, slot),
    ]);
    return current && previous && { current, previous };
  }

  async routeTotals(query: Query): Promise<ReturnType<Store["routeTotals"]>> {
    const kind = this.store.queriedKind(query);
    if (kind !== "counter" && kind !== "histogram")
      throw new MonitorError(422, "aggregation_requires_counter_or_histogram");
    const range = await this.range(query, kind);
    if (!range) return { routes: 0, points: [] };
    const { params, columns, source, from, to, boundaries } = range;
    const route = "JSONExtractString(r.labels,'route')";
    const busiest = await this.reader.query<Omit<Aggregate, "bucket" | "resolution"> & { routes: number }>(
      `SELECT ${dimensions}, r.service, '' AS instance, toJSONString(map('route', ${route})) AS labels,
         ${columns}, ${times}, count() OVER () AS routes
       ${source} GROUP BY ${dimensions}, r.service, ${route}
       ORDER BY ${kind === "counter" ? "value" : "count"} DESC, service, labels LIMIT {cap:UInt32}`,
      { ...params, cap: query.limit },
    );
    return {
      routes: busiest[0]?.routes ?? 0,
      points: busiest.map(({ routes, ...row }) => {
        void routes;
        return this.store.mergedPoint(query, { ...row, bucket: from, resolution: to - from }, boundaries);
      }),
    };
  }
}
