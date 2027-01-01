import { topology } from "./trace-cluster.js";
import { ClickHouseError, type ClickHouse } from "./clickhouse.js";
import { ExpectedError } from "./expected-error.js";

// A full disk must refuse an insert before it starts. When only the last step
// fails, its deduplication log, the table takes no insert until it is attached again.
const durable = "fsync_after_insert = 1, fsync_part_directory = 1, min_free_disk_bytes_to_perform_insert = 1073741824";
const expiry = "toDateTime(start) + toIntervalDay(retention_days)";
function coldTier(env: NodeJS.ProcessEnv) {
  const raw = env.HM_CLICKHOUSE_COLD_AFTER_DAYS;
  if (!raw) return;
  if (!/^(?:0|[1-9]|[1-8][0-9])$/.test(raw))
    throw new ExpectedError("Invalid HM_CLICKHOUSE_COLD_AFTER_DAYS (expected 0 to 89)");
  const days = Number(raw);
  const ttl = days
    ? expiry + " DELETE, toDateTime(start) + toIntervalDay(" + days + ") TO VOLUME 'cold'"
    : expiry;
  return { days, ttl };
}

export function schema(env = process.env) {
  const tier = coldTier(env);
  const window = Number(env.HM_CLICKHOUSE_DEDUP_WINDOW || 100000);
  if (!Number.isSafeInteger(window) || window < 100000 || window > 10000000) throw new ExpectedError("Invalid HM_CLICKHOUSE_DEDUP_WINDOW");
  const { replicated } = topology(env);
  const database = env.HM_CLICKHOUSE_DATABASE || "pulserill";
  if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(database)) throw new ExpectedError("Invalid HM_CLICKHOUSE_DATABASE");
  const engine = (name: string, aggregate = false) => {
    const base = aggregate ? "AggregatingMergeTree" : "MergeTree";
    return replicated
      ? "Replicated" + base + "('/pulserill/" + database + "/{shard}/" + name + "', '{replica}')"
      : base;
  };
  const dedup = replicated
    ? "replicated_deduplication_window = " + window + ", replicated_deduplication_window_seconds = 90000, " +
      "replicated_deduplication_window_for_async_inserts = " + window + ", replicated_deduplication_window_seconds_for_async_inserts = 90000"
    : "non_replicated_deduplication_window = " + window;
  const settings = `ttl_only_drop_parts = 1, ${dedup}, ${durable}`;
  return [
    `CREATE TABLE IF NOT EXISTS spans (
  t String EPHEMERAL, s String EPHEMERAL, p String EPHEMERAL,
  app LowCardinality(String), environment LowCardinality(String), service LowCardinality(String), instance LowCardinality(String),
  trace_id FixedString(16) DEFAULT unhex(t) CODEC(ZSTD(1)),
  span_id FixedString(8) DEFAULT unhex(s) CODEC(ZSTD(1)),
  parent_id FixedString(8) DEFAULT unhex(p) CODEC(ZSTD(1)),
  name LowCardinality(String), kind LowCardinality(String), status LowCardinality(String), status_message String CODEC(ZSTD(1)),
  start DateTime64(6) CODEC(Delta(8), ZSTD(1)), duration_us UInt64 CODEC(T64, ZSTD(1)), received DateTime64(3) CODEC(Delta(8), ZSTD(1)),
  http_method LowCardinality(String), http_route LowCardinality(String), http_status UInt16 CODEC(T64, ZSTD(1)), db_system LowCardinality(String),
  request_method LowCardinality(String), request_outcome LowCardinality(String), operation LowCardinality(String), error LowCardinality(String),
  labels Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  resource Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  attributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  attribute_types Map(LowCardinality(String), LowCardinality(String)) CODEC(ZSTD(1)),
  resource_types Map(LowCardinality(String), LowCardinality(String)) CODEC(ZSTD(1)),
  events String CODEC(ZSTD(1)), links String CODEC(ZSTD(1)), trace_state String CODEC(ZSTD(1)),
  retention_days UInt16 CODEC(ZSTD(1)),
  v1_kind LowCardinality(String),
  boundary LowCardinality(String),
  capture_reason LowCardinality(String),
  link String,
  producer String,
  job String,
  wire_version UInt8,
  dropped_attributes UInt32,
  dropped_events UInt32,
  dropped_links UInt32,
  dropped_resource_attributes UInt32,
  INDEX trace_bf trace_id TYPE bloom_filter(0.01) GRANULARITY 1,
  INDEX attribute_items arrayMap((k, v) -> concat(k, '=', v), mapKeys(attributes), mapValues(attributes)) TYPE text(tokenizer = 'array')
) ENGINE = ${engine("spans")}
PARTITION BY (toDate(start), retention_days)
ORDER BY (app, environment, toStartOfFiveMinutes(start), service, name, start)
TTL ${tier?.ttl ?? expiry}
SETTINGS ${settings}${tier?.days ? ", storage_policy = 'pulserill_tiered', allow_remote_fs_zero_copy_replication = 0" : ""}`,
    `CREATE TABLE IF NOT EXISTS trace_index (
  app LowCardinality(String), environment LowCardinality(String), trace_id FixedString(16) CODEC(ZSTD(1)), day Date, retention_days UInt16,
  start SimpleAggregateFunction(min, DateTime64(6)), finish SimpleAggregateFunction(max, DateTime64(6)),
  spans SimpleAggregateFunction(sum, UInt64), errors SimpleAggregateFunction(sum, UInt64),
  root AggregateFunction(argMin, Tuple(String, String), Tuple(DateTime64(6), FixedString(8))),
  services SimpleAggregateFunction(groupUniqArrayArray, Array(String))
) ENGINE = ${engine("trace_index",true)}
PARTITION BY (day, retention_days) ORDER BY (app, environment, trace_id)
TTL day + toIntervalDay(retention_days + 1)
SETTINGS ${settings}`,
    `CREATE MATERIALIZED VIEW IF NOT EXISTS trace_index_mv TO trace_index AS
SELECT app, environment, trace_id, toDate(s.start) AS day, retention_days,
  min(s.start) AS start, max(s.start + toIntervalMicrosecond(s.duration_us)) AS finish,
  count() AS spans, countIf(s.status = 'error') AS errors,
  argMinStateIf((toString(s.name), toString(s.service)), (s.start, s.span_id), s.parent_id = toFixedString('', 8)) AS root,
  groupUniqArray(toString(s.service)) AS services
FROM spans AS s GROUP BY app, environment, trace_id, day, retention_days`,
    `CREATE TABLE IF NOT EXISTS service_minute (
  app LowCardinality(String), environment LowCardinality(String), service LowCardinality(String), instance LowCardinality(String),
  method LowCardinality(String), operation LowCardinality(String), outcome LowCardinality(String), minute DateTime,
  requests SimpleAggregateFunction(sum, UInt64), duration_us SimpleAggregateFunction(sum, UInt64),
  buckets AggregateFunction(sumForEach, Array(UInt64))
) ENGINE = ${engine("service_minute",true)}
PARTITION BY toDate(minute) ORDER BY (app, environment, service, minute, instance, operation, method, outcome)
TTL minute + toIntervalDay(180)
SETTINGS ${settings}`,
    `CREATE MATERIALIZED VIEW IF NOT EXISTS service_minute_mv TO service_minute AS
SELECT app, environment, service, instance, s.request_method AS method, operation, s.request_outcome AS outcome,
  toStartOfMinute(toDateTime(least(s.start + toIntervalMicrosecond(s.duration_us), toDateTime64(s.received, 6)))) AS minute,
  count() AS requests, sum(s.duration_us) AS duration_us,
  sumForEachState(arrayMap(i -> toUInt64(i = if(s.duration_us > 30000000, 13,
    arrayFirstIndex(b -> s.duration_us <= b * 1000, [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]))), range(1, 14))) AS buckets
FROM spans AS s WHERE s.request_outcome != ''
GROUP BY app, environment, service, instance, method, operation, outcome, minute`,
  ];
}

// Each step can be replayed after an interrupted bootstrap. Upgrade Appendix A installations too.
export async function migrate(client: ClickHouse, env = process.env) {
  const statements = schema(env);
  for (const sql of statements) await client.command(sql);
  await client.command(`ALTER TABLE spans
  ADD COLUMN IF NOT EXISTS v1_kind LowCardinality(String),
  ADD COLUMN IF NOT EXISTS boundary LowCardinality(String),
  ADD COLUMN IF NOT EXISTS capture_reason LowCardinality(String),
  ADD COLUMN IF NOT EXISTS link String,
  ADD COLUMN IF NOT EXISTS producer String,
  ADD COLUMN IF NOT EXISTS job String,
  ADD COLUMN IF NOT EXISTS wire_version UInt8,
  ADD COLUMN IF NOT EXISTS dropped_attributes UInt32,
  ADD COLUMN IF NOT EXISTS dropped_events UInt32,
  ADD COLUMN IF NOT EXISTS dropped_links UInt32,
  ADD COLUMN IF NOT EXISTS dropped_resource_attributes UInt32`);
  for (const sql of statements) {
    const match = /^CREATE TABLE IF NOT EXISTS (\w+).*SETTINGS (.*)$/s.exec(sql);
    if (match) await client.command(`ALTER TABLE ${match[1]} MODIFY SETTING ${match[2]}`);
  }
  // The storage policy must already include the old "default" volume.
  // Leave it attached when disabling moves so existing cold parts stay readable.
  const tier = coldTier(env);
  if (tier) {
    const [row] = await client.query<{ ddl: string }>(
      "SELECT create_table_query AS ddl FROM system.tables WHERE database=currentDatabase() AND name='spans'",
    );
    if (!row) throw new ExpectedError("Missing spans table metadata");
    const current = /toIntervalDay\((\d+)\)\s+TO VOLUME 'cold'/i.exec(row.ddl);
    if (Number(current?.[1] ?? 0) !== tier.days || (!tier.days && /TO VOLUME 'cold'/i.test(row.ddl)))
      await client.command("ALTER TABLE spans MODIFY TTL " + tier.ttl);
  }
}

// Do not publish settings or start the embedded gateway with partially
// provisioned targets. Failover is safe after this initial barrier.
// Replicas that do not answer cannot take a write either. They are returned to
// be provisioned later, as long as one replica of their shard is complete.
/** `provisioned`: every shard already has a replica that serves. */
export async function migrateReplicas(groups: ClickHouse[][], env = process.env, provisioned = false) {
  const waiting: ClickHouse[][] = [];
  let last = new ClickHouseError();
  for (const [index,group] of groups.entries()) {
    waiting.push([]);
    for (const admin of group) {
      try { await admin.query("SELECT 1", {}, 3000); }
      catch (error) {
        if (!(error instanceof ClickHouseError)) throw error;
        waiting[index].push(admin);
        last = error;
        continue;
      }
      await migrate(admin, env);
      if (index === 0) for (const sql of historySchema(env)) await admin.command(sql);
    }
    if (!provisioned && group.length && waiting[index].length === group.length) throw last;
  }
  return waiting;
}

// SDK history belongs to the control shard. A complete rollup supersedes
// its previous value. FINAL also resolves retries before background merges.
// A chart reads one metric over a time range, so those two lead the order.
export function historySchema(env = process.env) {
  const database = env.HM_CLICKHOUSE_DATABASE || "pulserill";
  if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(database)) throw new ExpectedError("Invalid HM_CLICKHOUSE_DATABASE");
  const engine = (table:string) => topology(env).replicated
    ? "ReplicatedReplacingMergeTree('/pulserill/" + database + "/{shard}/" + table + "', '{replica}', version)"
    : "ReplacingMergeTree(version)";
  const common = "app LowCardinality(String), environment LowCardinality(String), service LowCardinality(String), " +
    "received Int64, measured Int64, version UInt64, retention_days UInt16";
  const ttl = "TTL toDateTime(intDiv(received,1000)) + toIntervalDay(retention_days) " +
    "SETTINGS " + durable;
  return [
    `CREATE TABLE IF NOT EXISTS metric_rollups (
      ${common}, instance String, metric LowCardinality(String), labels String, resolution UInt32,
      bucket Int64, value Float64, count UInt64, sum Float64, buckets Array(UInt64)
    ) ENGINE = ${engine("metric_rollups")}
    PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(bucket))
    ORDER BY (app,environment,resolution,metric,bucket,service,instance,labels) ${ttl}`,
    `CREATE TABLE IF NOT EXISTS events (
      ${common}, id UInt64, code LowCardinality(String), severity LowCardinality(String), duration Nullable(Float64)
    ) ENGINE = ${engine("events")}
    PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(measured))
    ORDER BY (app,environment,measured,id) ${ttl}`,
  ];
}
