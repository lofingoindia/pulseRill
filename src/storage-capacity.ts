import type { Store, Rollup } from "./store.js";
import type { Scope } from "./protocol.js";
import { knownHistoryStart } from "./history.js";

const day = 86400000;
/**
 * JSON width of a rollup's bucket counts. A count adds up over the hour of an
 * hourly row. A custom definition bounds it: at most maxSamplesPerMinute per
 * quota minute, and an hourly row takes packets received over at most 65
 * minutes (5 minutes late), so 120 minutes' worth is a safe ceiling. A
 * built-in count is any safe integer and may grow past 2^53, so it gets the
 * longest JSON number (23 characters) and a comma.
 */
export function bucketTextBytes(buckets: number, maxSamplesPerMinute?: number) {
  const each =
    maxSamplesPerMinute === undefined
      ? 24
      : String(120 * maxSamplesPerMinute).length + 1;
  return 2 + buckets * each;
}
export function indexedMetricBytes(
  identity: Scope & { service: string },
  metric: string,
  labelBytes: number,
  instanceBytes: number,
  bucketBytes: number,
  pageBytes: number,
) {
  const identityBytes = [
    identity.app,
    identity.environment,
    identity.service,
    metric,
  ].reduce((bytes, value) => bytes + Buffer.byteLength(value), 0);
  const primaryKeyBytes = identityBytes + instanceBytes + labelBytes + 64;
  const localIndexBytes = Math.floor(((pageBytes - 12) * 64) / 255) - 23;
  const overflowBytes =
    primaryKeyBytes > localIndexBytes
      ? Math.ceil(primaryKeyBytes / (pageBytes - 4)) * pageBytes
      : 0;
  // One row lives in the table and three indexes: app/environment/service/
  // name three times (table, primary key, query index), instance and labels
  // twice, the bucket JSON once. Cell and record headers, the eight numeric
  // columns at their widest and the four index keys come to 160 bytes.
  // Measured with dbstat over full default retention (23,040 rows a series,
  // written, updated and expired as ingestion does, 2 to 32 interleaved
  // series), expired minute rows leave table pages about 74% full and index
  // pages about 82%: the worst case measured 1.27 times this sum, so 1.35
  // keeps a margin. A primary key past the local payload threshold keeps
  // whole overflow pages, counted exactly.
  return Math.ceil(
    1.35 *
      (160 +
        3 * identityBytes +
        2 * (instanceBytes + labelBytes) +
        bucketBytes) +
      overflowBytes,
  );
}
export type MetricStorageDelta = {
  resolution: number;
  kind: "builtin" | "custom";
  bytes: number;
  rows: number;
  newBytes: number;
  newRows: number;
};
export function recordMetricStorage(
  store: Store,
  scope: Scope,
  changes: Iterable<MetricStorageDelta>,
  now: number,
) {
  for (const change of changes) {
    if (change.bytes || change.rows)
      store.run(
        "INSERT INTO metric_storage VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,resolution,kind) DO UPDATE SET bytes=bytes+excluded.bytes,rows=rows+excluded.rows",
        scope.app,
        scope.environment,
        change.resolution,
        change.kind,
        change.bytes,
        change.rows,
      );
    if (change.newRows)
      store.run(
        "INSERT INTO metric_growth VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(app,environment,resolution,kind,bucket) DO UPDATE SET bytes=bytes+excluded.bytes,rows=rows+excluded.rows,first_received=MIN(first_received,excluded.first_received),last_received=MAX(last_received,excluded.last_received)",
        scope.app,
        scope.environment,
        change.resolution,
        change.kind,
        Math.floor(now / 3600000) * 3600000,
        change.newBytes,
        change.newRows,
        now,
        now,
      );
  }
}
export function metricStorageBudget(store: Store, app: string) {
  const charged = store.one<{ builtin: number; custom: number }>(
    "SELECT COALESCE(SUM(CASE WHEN kind='builtin' THEN bytes ELSE 0 END),0) AS builtin,COALESCE(SUM(CASE WHEN kind='custom' THEN bytes ELSE 0 END),0) AS custom FROM metric_storage WHERE app=?",
    app,
  )!;
  const budget = Math.floor(
    (store.config.softBytes * 0.7) / store.config.maxApps,
  );
  return {
    budget,
    builtin: charged.builtin,
    custom: charged.custom,
    committed: charged.builtin + charged.custom,
  };
}
/** Metric rows of this window are never evicted from the only copy. */
export const evictionFloorMs = 3600000;
/**
 * The newest bucket that may be evicted. A row still takes packets until five
 * minutes after its slot ends; one evicted before that would start again at
 * zero and replace the whole slot in ClickHouse. Health reads five minutes.
 */
const evictable = (store: Store, resolution: number, now: number) =>
  now - resolution - (store.memoryTraces ? evictionFloorMs : 600000);
const resolutions = [60000, 300000, 3600000] as const;
/**
 * Size-based metric retention (#190). While an app's retained metric rows,
 * built-in and custom, are over its share, delete its oldest rows, at most
 * `limit`. Each batch comes from the environment and resolution whose oldest
 * row is furthest into its configured retention, so every resolution of every
 * environment keeps about the same fraction of its configured days, and the
 * newest data always wins. Rows from the last hour are never evicted. With
 * ClickHouse this only bounds the recent rows kept for delivery and health;
 * the history itself is not affected. Returns the rows deleted and whether
 * more could be evicted now.
 */
export function evictMetricStorage(
  store: Store,
  scopes: Scope[],
  now: number,
  limit: number,
) {
  const app = scopes[0].app;
  const policies = scopes.map((scope) => store.policy(scope).policy);
  let deleted = 0;
  while (deleted < limit) {
    const usage = store.one<{ bytes: number; rows: number }>(
      "SELECT COALESCE(SUM(bytes),0) AS bytes,COALESCE(SUM(rows),0) AS rows FROM metric_storage WHERE app=?",
      app,
    )!;
    const excess = usage.bytes - metricStorageBudget(store, app).budget;
    if (excess <= 0 || !usage.rows) return { deleted, pending: false };
    let target: { scope: Scope; resolution: number; ratio: number } | undefined;
    scopes.forEach((scope, index) => {
      const policy = policies[index];
      const days = [policy.minuteDays, policy.fiveMinuteDays, policy.hourlyDays];
      resolutions.forEach((resolution, i) => {
        const oldest = store.one<{ bucket: number }>(
          "SELECT bucket FROM rollups WHERE app=? AND environment=? AND resolution=? ORDER BY bucket LIMIT 1",
          scope.app,
          scope.environment,
          resolution,
        )?.bucket;
        if (oldest === undefined || oldest >= evictable(store, resolution, now)) return;
        const ratio = (now - oldest) / (days[i] * day);
        if (!target || ratio > target.ratio) target = { scope, resolution, ratio };
      });
    });
    // Over the share with only the last hour left: nothing to evict now.
    if (!target) return { deleted, pending: false };
    // About the rows that free the excess, at the app's average row size.
    const batch = Math.min(
      64,
      limit - deleted,
      Math.max(1, Math.ceil(excess / (usage.bytes / usage.rows))),
    );
    const removed = releaseMetricStorage(
      store,
      target.scope,
      target.resolution,
      evictable(store, target.resolution, now),
      batch,
    );
    if (store.memoryTraces) store.run(
      "INSERT INTO metric_storage_status(app,environment,evicted_rows,last_evicted) VALUES(?,?,?,?) ON CONFLICT(app,environment) DO UPDATE SET evicted_rows=evicted_rows+excluded.evicted_rows,last_evicted=excluded.last_evicted",
      target.scope.app,
      target.scope.environment,
      removed,
      now,
    );
    deleted += removed;
    if (!removed) return { deleted, pending: false };
  }
  return { deleted, pending: true };
}
function traceCapacity(store: Store, scope: Scope, now: number) {
  // Spans the collector dropped in this scope (all services and reasons)
  // and whole traces a trace quota refused, in the last 24 hourly buckets,
  // the current one included (#224).
  const since = Math.floor(now / 3600000) * 3600000 - 23 * 3600000;
  const reasons = store.all<{ reason: string; spans: number; traces: number }>(
    "SELECT reason,SUM(spans) AS spans,SUM(traces) AS traces FROM span_rejects WHERE app=? AND environment=? AND bucket>=? GROUP BY reason ORDER BY reason",
    scope.app,
    scope.environment,
    since,
  );
  const hourly = store.all<{ hour: number; spans: number; traces: number }>(
    "SELECT bucket AS hour,SUM(spans) AS spans,SUM(traces) AS traces FROM span_rejects WHERE app=? AND environment=? AND bucket>=? GROUP BY bucket ORDER BY bucket",
    scope.app,
    scope.environment,
    since,
  );
  return {
    configuredDays: store.policy(scope).policy.traceHours / 24,
    spansPerSecond: store.config.maxSpansPerSecond,
    disk: store.clickhouseStatus,
    dropped: {
      windowHours: 24,
      spans: reasons.reduce((sum, row) => sum + row.spans, 0),
      traces: reasons.reduce((sum, row) => sum + row.traces, 0),
      reasons: Object.fromEntries(
        reasons.map(({ reason, spans, traces }) => [reason, { spans, traces }]),
      ),
      hourly,
    },
  };
}
export function storageCapacity(store: Store, scope: Scope, now = Date.now()) {
  const usage = metricStorageBudget(store, scope.app),
    policy = store.policy(scope).policy;
  const retained = store.all<{
    resolution: number;
    kind: "builtin" | "custom";
    bytes: number;
    rows: number;
  }>(
    "SELECT resolution,kind,bytes,rows FROM metric_storage WHERE app=? AND environment=? ORDER BY resolution,kind",
    scope.app,
    scope.environment,
  );
  // At most 25 hourly buckets per resolution/class/scope; no historical rollup COUNT.
  const status = store.one<{
    evicted_rows: number;
    last_evicted: number | null;
    cleanup_pending: number | null;
    last_cleanup: number | null;
  }>(
    "SELECT * FROM metric_storage_status WHERE app=? AND environment=?",
    scope.app,
    scope.environment,
  );
  const growth = store.all<{
    resolution: number;
    kind: "builtin" | "custom";
    bytes: number;
    rows: number;
    first: number;
    last: number;
  }>(
    "SELECT resolution,kind,SUM(bytes) AS bytes,SUM(rows) AS rows,MIN(first_received) AS first,MAX(last_received) AS last FROM metric_growth WHERE app=? AND environment=? AND bucket>=? AND bucket<=? GROUP BY resolution,kind ORDER BY resolution,kind",
    scope.app,
    scope.environment,
    Math.floor((now - day) / 3600000) * 3600000,
    now,
  );
  const first = growth.length
    ? Math.min(...growth.map((row) => row.first))
    : null;
  const last = growth.length
    ? Math.max(...growth.map((row) => row.last))
    : null;
  const windowMs =
    first === null
      ? 0
      : Math.min(day + 3600000, Math.max(60000, now - first + 60000));
  const backfillComplete =
    store.one<{ value: number }>(
      "SELECT value FROM metadata WHERE key='storage_backfill_complete'",
    )!.value === 1;
  const state = !backfillComplete
    ? "initializing"
    : !growth.length
      ? "unobserved"
      : windowMs < 3600000
        ? "warming"
        : "observed";
  const resolutions = [60000, 300000, 3600000].map((resolution, index) => {
    const configuredDays = [
      policy.minuteDays,
      policy.fiveMinuteDays,
      policy.hourlyDays,
    ][index];
    const builtin = growth.find(
      (row) => row.resolution === resolution && row.kind === "builtin",
    );
    const oldest =
      (store.memoryTraces
        ? store.one<{ bucket: number }>(
            "SELECT bucket FROM rollups WHERE app=? AND environment=? AND resolution=? ORDER BY bucket LIMIT 1",
            scope.app,
            scope.environment,
            resolution,
          )?.bucket
        : knownHistoryStart(store, scope, resolution)) ?? null;
    return {
      resolution,
      configuredDays,
      oldestRetainedAt: oldest,
      // Once the share has made maintenance evict, the history kept is the
      // retention in effect; until then it is the configured one.
      effectiveDays:
        status?.last_evicted === null || status?.last_evicted === undefined
          ? configuredDays
          : oldest === null
            ? 0
            : Math.min(configuredDays, (now - oldest) / day),
      newBuiltinRowsPerDay: windowMs
        ? ((builtin?.rows ?? 0) * day) / windowMs
        : null,
      builtinBytesPerDay: windowMs
        ? ((builtin?.bytes ?? 0) * day) / windowMs
        : null,
    };
  });
  const scopeBuiltinBytes = retained
    .filter((row) => row.kind === "builtin")
    .reduce((bytes, row) => bytes + row.bytes, 0);
  const scopeBudget = Math.max(
    0,
    usage.budget - usage.custom - (usage.builtin - scopeBuiltinBytes),
  );
  const projected = growth.length
    ? resolutions.reduce(
        (bytes, row) =>
          bytes + (row.builtinBytesPerDay ?? 0) * row.configuredDays,
        0,
      )
    : null;
  const fraction =
    state === "observed" && projected !== null && projected > 0
      ? // ClickHouse keeps metrics for their time, whatever their size.
        store.memoryTraces
        ? Math.min(1, scopeBudget / projected)
        : 1
      : null;
  return {
    ...scope,
    at: now,
    basis: "calibrated_indexed_rows_recent_accepted_growth" as const,
    budget: {
      metricBytesPerApp: usage.budget,
      protectedFraction: 0.3,
      committedMetricBytes: usage.committed,
      remainingMetricBytes: Math.max(0, usage.budget - usage.committed),
      allocation: "configured_max_apps" as const,
      customDailyLimitBytes: store.config.maxCustomDailyBytes,
    },
    // Each enabled custom definition at the service's active instances. One
    // whose estimated daily growth is over customDailyLimitBytes does not fit:
    // its entries are dropped (custom_storage_reservation) until it fits again.
    custom: store
      .customDefinitions(scope)
      .filter(({ definition }) => definition.enabled)
      .map(({ definition }) => {
        const estimate = store.customEstimate(definition, now);
        return {
          service: definition.service,
          name: definition.name,
          instances: estimate.instances,
          dailyBytes: estimate.dailyBytes,
          fits: estimate.dailyBytes <= store.config.maxCustomDailyBytes,
        };
      }),
    accounting: {
      state: backfillComplete
        ? ("complete" as const)
        : ("initializing" as const),
      retained,
      physicalBytesIncluded: false as const,
    },
    traces: traceCapacity(store, scope, now),
    // Accepted metric and event packets on their way to ClickHouse, all apps.
    delivery: store.one<{
      pendingPackets: number;
      pendingBytes: number;
      oldestPendingAt: number | null;
      refusedPackets: number;
    }>(
      "SELECT COUNT(*) AS pendingPackets,(SELECT value FROM metadata WHERE key='history_pending_bytes') AS pendingBytes,MIN(created) AS oldestPendingAt,COALESCE(SUM(retry_at>0),0) AS refusedPackets FROM history_pending",
    )!,
    gaps: {
      // With ClickHouse, rows leave SQLite without leaving the history.
      evictedRows: store.memoryTraces ? (status?.evicted_rows ?? 0) : 0,
      lastEvictedAt: store.memoryTraces ? (status?.last_evicted ?? null) : null,
      evidence: "oldest_rows_evicted_for_app_share" as const,
      cleanupPending:
        status?.cleanup_pending === null ||
        status?.cleanup_pending === undefined
          ? null
          : !!status.cleanup_pending,
      lastCleanupAt: status?.last_cleanup ?? null,
    },
    projection: {
      state,
      windowMs,
      firstReceived: first,
      lastReceived: last,
      projectedBuiltinRetainedBytes: projected,
      scopeBuiltinBudgetBytes: scopeBudget,
      estimatedCoverageFraction: fraction,
      guarantee: false as const,
      resolutions: resolutions.map((row) => ({
        ...row,
        estimatedDays: fraction === null ? null : row.configuredDays * fraction,
      })),
    },
  };
}

export function backfillMetricStorage(store: Store) {
  if (
    store.one<{ value: number }>(
      "SELECT value FROM metadata WHERE key='storage_backfill_complete'",
    )!.value
  )
    return { complete: true, processed: 0 };
  return store.transaction(() => {
    const cursor = store.one<{ value: number }>(
      "SELECT value FROM metadata WHERE key='storage_backfill_cursor'",
    )!.value;
    const upper = store.one<{ value: number }>(
      "SELECT value FROM metadata WHERE key='storage_backfill_upper'",
    )!.value;
    const rows = store.all<Rollup & { rowid: number }>(
      "SELECT rowid,* FROM rollups WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 200",
      cursor,
      upper,
    );
    const at = performance.now(),
      pageBytes = store.pageBytes;
    let processed = 0,
      next = cursor;
    for (const row of rows) {
      next = row.rowid;
      processed++;
      if (!row.estimated_bytes) {
        const bytes = indexedMetricBytes(
          row,
          row.metric,
          Buffer.byteLength(row.labels),
          Buffer.byteLength(row.instance),
          bucketTextBytes((JSON.parse(row.buckets) as number[]).length),
          pageBytes,
        );
        store.run(
          "UPDATE rollups SET estimated_bytes=? WHERE rowid=?",
          bytes,
          row.rowid,
        );
        recordMetricStorage(
          store,
          row,
          [
            {
              resolution: row.resolution,
              kind: row.metric.startsWith("custom.") ? "custom" : "builtin",
              bytes,
              rows: 1,
              newBytes: 0,
              newRows: 0,
            },
          ],
          Date.now(),
        );
      }
      if (performance.now() - at >= 10) break;
    }
    const complete =
      !rows.length ||
      next >= upper ||
      (processed === rows.length && rows.length < 200);
    store.run(
      "UPDATE metadata SET value=? WHERE key='storage_backfill_cursor'",
      next,
    );
    if (complete)
      store.run(
        "UPDATE metadata SET value=1 WHERE key='storage_backfill_complete'",
      );
    return { complete, processed };
  });
}

export function releaseMetricStorage(
  store: Store,
  scope: Scope,
  resolution: number,
  before: number,
  limit = 500,
) {
  // DELETE RETURNING is bounded by the indexed, oldest-first selection; old uncharged rows subtract nothing.
  const removed = store.all<{ metric: string; estimated_bytes: number }>(
    "DELETE FROM rollups WHERE rowid IN (SELECT rowid FROM rollups WHERE app=? AND environment=? AND resolution=? AND bucket<? ORDER BY bucket LIMIT ?) RETURNING metric,estimated_bytes",
    scope.app,
    scope.environment,
    resolution,
    before,
    limit,
  );
  for (const kind of ["builtin", "custom"] as const) {
    const charged = removed.filter(
      (row) =>
        row.estimated_bytes &&
        (row.metric.startsWith("custom.") ? "custom" : "builtin") === kind,
    );
    if (charged.length)
      store.run(
        "UPDATE metric_storage SET bytes=bytes-?,rows=rows-? WHERE app=? AND environment=? AND resolution=? AND kind=?",
        charged.reduce((bytes, row) => bytes + row.estimated_bytes, 0),
        charged.length,
        scope.app,
        scope.environment,
        resolution,
        kind,
      );
  }
  return removed.length;
}
