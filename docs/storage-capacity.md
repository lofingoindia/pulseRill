# Capacity API and metric retention

`GET /v1/capacity?app=restaurant&environment=production` requires a **read** credential authorized for that exact scope. Only `app` and `environment` query parameters are accepted. `GET /v1/settings` includes the same object as `data.capacity`. Responses use the usual `{data,sequence}` envelope. An admin gateway can forward it with a read credential for the exact scope.

## Fair storage shares and size-based retention

The metric share per app is `floor(HM_STORAGE_SOFT_MB * 1048576 * 0.7 / HM_MAX_APPS)`. A soft budget above 70% of `HM_STORAGE_HARD_MB` counts as 70% here and below, because that is all the database file may take. The share uses the configured maximum application count, unlike ingestion quotas, which divide by currently registered apps. Shares are not borrowed. All environments/services/instances of one app consume its share. The remaining 30% protects capacity for core non-metric evidence, metadata and other storage; it is not an allocation guarantee for any individual table.

An incremental ledger records estimated indexed bytes and retained rows by scope, resolution and built-in/custom class. Estimates account for identity/label copies, histogram width, possible SQLite primary-key overflow pages and a calibrated margin. Accepted new rows charge the ledger in the same transaction as receipts, quota and rollups. Updates to an already charged rollup do not charge a second row. Cleanup refunds only rows it actually removes. Committed usage is the app's retained built-in plus custom bytes.

Metric retention is **up to the configured days, or less when the app's share is full**, the way Prometheus' `--storage.tsdb.retention.size` works. A metrics packet is never refused because history filled the share: the newest data always wins. Maintenance (every second, every 200 ms while work is pending, and only every ten seconds while nothing is written) evicts the app's oldest metric rows while its committed bytes are over the share:

- It deletes from the environment and resolution whose oldest row is furthest into its configured retention (age of the oldest row divided by the configured days). Every resolution of every environment of the app therefore keeps about the same fraction of its configured days: with 7, 30 and 180 days and a share that holds a fifth of that, about 1.4, 6 and 36 days. Before a resolution's data is that old, the finest rows go first, because they are furthest into their retention. Charts and totals of an older range are then read from the coarser rows that are left.
- Built-in and custom rows are evicted the same way, oldest first.
- Rows received in the last hour are never evicted. If the last hour alone is more than the share (many series and instances on a small share), the app stays over it until older rows exist; the collector-wide disk guards (`storage_pressure`) still apply.
- Work is bounded and incremental: batches of at most 64 rows, oldest first through the existing expiry index, within the same 500-row, 20 ms maintenance pass as retention cleanup, so a pass never holds the writer for long.

Other apps keep their own shares and history. At the defaults (512 MiB soft budget, 10 apps, 37.6 MB a share) a service with 5 routes (15 built-in series) fills its share after about 2.5 days and then keeps about 2.2 days of minute rows; with 20 routes the share holds about 60% of a 1, 1 and 2-day retention (both measured by the soak tests in `tests/storage-capacity.test.ts`).

Custom definitions do not reserve history: their rows share the same eviction. Admission bounds only a definition's estimated daily growth at the service's active instances (see [custom metrics](custom-metrics.md#capacity)).

Ledger bytes are estimates of indexed metric rows, **not physical directory usage**. Whole-directory pressure separately includes database pages, WAL/SHM, backups and all regular files except the copy made before an upgrade. Check both `settings.storage`/overview storage and capacity. Freelist pages, other tables, pinned WAL or backups can stop ingestion even when a metric share has room. See [storage recovery](storage-retention.md).

## Trace retention

See [ClickHouse](clickhouse.md) for disk guard and TTL.

## Response fields and coverage

| Field                                                                                 | Meaning                                                                                                      |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `budget.metricBytesPerApp`                                                            | Shared app ceiling across all its environments.                                                              |
| `budget.customDailyLimitBytes`                                                        | `HM_MAX_CUSTOM_DAILY_MB`: the most estimated daily growth one custom definition may have.                     |
| `custom`                                                                              | Each enabled custom definition of the scope: `service`, `name`, `instances` (active in the last five minutes, at least one), estimated `dailyBytes` at them, and `fits`. While `fits` is false its entries are dropped with `custom_storage_reservation`. |
| `budget.committedMetricBytes`, `remainingMetricBytes`                                 | App-wide estimated commitment and remaining share.                                                           |
| `accounting.state`                                                                    | `initializing` during legacy backfill; otherwise `complete`.                                                 |
| `accounting.retained`                                                                 | At most six scoped resolution/class rows containing estimated `bytes` and retained `rows`.                   |
| `projection.state`                                                                    | `initializing`, `unobserved`, `warming` (less than one hour), or `observed`.                                 |
| `projection.firstReceived`, `lastReceived`, `windowMs`                                | Recent accepted new-row evidence and its extrapolation window; Unix milliseconds.                            |
| `projection.resolutions`                                                              | Configured days, `oldestRetainedAt` (bucket of the oldest kept row, or null), `effectiveDays` (the configured days until maintenance has evicted rows in this scope, then the age of the oldest kept row, at most the configured days), accepted new built-in rows/day, estimated bytes/day and estimated days for each resolution. |
| `projection.scopeBuiltinBudgetBytes`                                                  | App share after protecting custom commitment and retained built-in usage in other environments.              |
| `projection.projectedBuiltinRetainedBytes`                                            | Recent accepted growth extrapolated across the three configured retention targets.                           |
| `projection.estimatedCoverageFraction`                                                | The lesser of one and scope budget/projected usage, only when observed growth is positive. Otherwise null.   |
| `projection.guarantee`                                                                | Always false. Estimates do not promise complete source reporting or future retention.                        |
| `gaps.evictedRows`, `lastEvictedAt`                                                   | Metric rows of this scope evicted before their configured retention because the app's share was full, and the latest eviction time. |
| `traces.configuredDays`, `traces.spansPerSecond`, `traces.disk` | New span retention, quota and shared disk state |
| `traces.dropped` | Last 24 hourly buckets of sampled and rejected spans |
| `gaps.cleanupPending`, `lastCleanupAt`                                                | Cached expired-metric backlog flag and last cleanup time. Null until cleanup has run.                        |

Growth uses at most 25 recent hourly buckets per resolution/class, reflecting newly accepted retained rows. Retries and updates within an existing bucket do not inflate it. The window is rounded to hourly selection and can cover up to 25 hours; rates use elapsed time with a minimum minute. The estimate scales configured resolution targets by a common coverage fraction. It is not a simulation of future eviction or a measurement of uninterrupted service availability. Changing cadence, instances, routes, backups or retention invalidates assumptions; rejected/dropped source data can make an accepted-growth estimate optimistic.

`cleanupPending=true` means the last bounded metric cleanup removed 500 rows at a resolution and an indexed check found more expired rows. It is not an exact backlog count. Coarse rollups keep their own retention targets when finer data expires. These diagnostics and elapsed-time projections can change without advancing the accepted sequence. Refresh them periodically as well as after SSE invalidations; do not cache solely by sequence.

## Audited settings and migration

Retention changes always recompute custom estimates atomically. Increasing any metric retention target additionally checks observed coverage: an increase the observed growth cannot fill within the share returns `409 metric_retention_capacity` and rolls back settings, estimates, revision, audit and assertion nonce. The operator can reread capacity and retry a shorter policy with the unconsumed nonce while its assertion remains valid. Decreasing/unchanged metric retention remains available; it schedules bounded cleanup and never refunds stored rows in the admin request.

Migration 9 adds a constant-default charge column and small ledger/growth/status tables. Legacy rollups are charged in restart-safe rowid batches of at most 200 with a best-effort 10ms processing budget, once at startup and then by the existing periodic timer. Backfill preserves metric math and does not manufacture reporting-frequency evidence. Until it finishes, the ledger is a lower bound, accounting/projection explicitly report `initializing`, and whole-directory guards remain enforced. Do not treat partial legacy accounting as proof of complete fair admission; actual migration volume and maintenance latency still need deployment qualification.

Admin reads use cached ledger, registry and bounded recent-growth queries, plus one indexed lookup of the oldest row per resolution. They do not count historical rollups, run DBSTAT, delete history or invoke a full vacuum. Native storage sizing and migration tests are separate from the still-required sustained workload and performance gates.
