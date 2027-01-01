import type { Registration } from "./protocol.js";
import { buckets } from "./protocol.js";
import { ClickHouseError } from "./clickhouse.js";
import { packetClockSkewMs, type Store } from "./store.js";
import { traceReader, traceTable } from "./trace-read.js";
import { memoryBuckets, memoryMinute } from "./trace-metrics.js";

type Source = Pick<Registration, "app" | "environment" | "service">;
type Requests = {
  requests: number;
  errors: number;
  timeouts: number;
  histogram: number[];
};
type Minute = Source & Requests & { bucket: number };
const name = (s: Source) => JSON.stringify([s.app, s.environment, s.service]);
const snapshots = new WeakMap<Store, Map<string, Minute[]>>();
const failedOnce = new WeakSet<Store>();

const windowStart = (now: number) => Math.floor((now - 300000) / 60000) * 60000;
const empty = (): Requests => ({
  requests: 0, errors: 0, timeouts: 0, histogram: Array<number>(buckets.length + 1).fill(0),
});

function add(total: Requests, row: Requests) {
  total.requests += row.requests;
  total.errors += row.errors;
  total.timeouts += row.timeouts;
  row.histogram.forEach((count, index) => { total.histogram[index] += count; });
}

// One snapshot for the entire evaluation. Do not hold a SQLite transaction
// across the HTTP request or expose a partial result if a shard fails.
export async function refreshTraceHealth(store: Store, now = Date.now()) {
  if (store.memoryTraces) return;
  try {
    const rows = await traceReader().query<Minute>(
      `SELECT app, environment, service, toUInt64(toUnixTimestamp(minute)) * 1000 AS bucket,
          sum(m.requests) AS requests,
          sumIf(m.requests, outcome IN ('server_error', 'timeout')) AS errors,
          sumIf(m.requests, outcome = 'timeout') AS timeouts,
          sumForEachMerge(m.buckets) AS histogram
       FROM ${traceTable("service_minute")} AS m
       WHERE minute >= toDateTime({from:UInt32}) AND minute <= toDateTime({to:UInt32})
       GROUP BY app, environment, service, minute`,
      { from: windowStart(now) / 1000, to: Math.floor((now + packetClockSkewMs) / 1000) },
    );
    const next = new Map<string, Minute[]>();
    for (const row of rows) {
      if (row.histogram.length !== buckets.length + 1 ||
          row.histogram.reduce((sum, count) => sum + count, 0) !== row.requests ||
          ![...row.histogram, row.requests, row.errors, row.timeouts, row.bucket]
            .every(n => Number.isSafeInteger(n) && n >= 0) ||
          row.errors > row.requests || row.timeouts > row.errors)
        throw Error("invalid_service_minute");
      const key = name(row);
      let minutes = next.get(key);
      if (!minutes) next.set(key, (minutes = []));
      minutes.push(row);
    }
    snapshots.set(store, next);
    store.clickhouseUnavailable = false;
    failedOnce.delete(store);
    if (store.diskStatus === "disk_full" || !store.tracesReady) store.tracesLostAt = now;
  } catch (error) {
    // One slow or failed query is no outage: the last snapshot serves once more.
    if (snapshots.has(store) && !failedOnce.has(store)) {
      failedOnce.add(store);
      return;
    }
    if (store.clickhouseStatus !== "unavailable") 
      store.warn({ reason: error instanceof ClickHouseError ? error.reason : "unexpected_answer" }, "clickhouse_unavailable");
    store.clickhouseUnavailable = true;
    store.tracesLostAt = now;
  }
}

export function traceSignals(store: Store, source: Source, now: number) {
  const total = empty();
  if (store.clickhouseStatus === "unavailable") return total;
  const cached = snapshots.get(store)?.get(name(source));
  if (!cached && !store.memoryTraces) return total;
  const from = windowStart(now), to = now + packetClockSkewMs;
  // Prefer the service's own HTTP counts for an hour after their receipt.
  // Also exclude minutes within that hour when it ends inside this window.
  const hour = 3600000;
  const own = store.one<{ last: number | null }>(
    `SELECT MAX(received) AS last FROM rollups
     WHERE app=? AND environment=? AND service=? AND resolution=3600000
       AND metric='http.requests' AND instance<>'' AND bucket BETWEEN ? AND ?
       AND received BETWEEN ? AND ?`,
    source.app, source.environment, source.service,
    Math.floor((from - hour - 300000) / hour) * hour, to, from - hour, now,
  )!.last;
  if (own !== null && own + hour >= now) return total;
  const first = own === null ? from : Math.max(from, Math.floor((own + hour) / 60000) * 60000);
  if (store.memoryTraces) {
    for (const row of store.memoryTraces.rows) {
      if (!row.request_outcome || row.app !== source.app ||
          row.environment !== source.environment || row.service !== source.service) continue;
      const bucket = memoryMinute(row);
      if (bucket < first || bucket > to) continue;
      const timeout = row.request_outcome === "timeout";
      add(total, {
        requests: 1, errors: Number(timeout || row.request_outcome === "server_error"),
        timeouts: Number(timeout), histogram: memoryBuckets(row),
      });
    }
  } else {
    for (const row of cached ?? []) if (row.bucket >= first && row.bucket <= to) add(total, row);
  }
  return total;
}
