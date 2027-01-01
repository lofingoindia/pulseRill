# Capacity API and metric retention

`GET /v1/capacity?app=restaurant&environment=production` requires a **read** credential authorized for that exact scope. Only `app` and `environment` query parameters are accepted. `GET /v1/settings` includes the same object as `data.capacity`. Responses use the usual `{data,sequence}` envelope. An admin gateway can forward it with a read credential for the exact scope.

## Metric history and storage shares

Metrics and events are kept in ClickHouse **for the configured days, whatever their size**. Its [disk guard](clickhouse.md#retention-and-capacity) warns when the disk runs low. SQLite holds only the metric rows that still take packets, and the packets ClickHouse does not have yet (see [which database holds what](storage-retention.md#which-database-holds-what)).

Those recent rows have a fair share per app: `floor(HM_STORAGE_SOFT_MB * 1048576 * 0.7 / HM_MAX_APPS)`. A soft budget above 70% of `HM_STORAGE_HARD_MB` counts as 70% here and below, because that is all the database file may take. The share uses the configured maximum application count, unlike ingestion quotas, which divide by currently registered apps. Shares are not borrowed. All environments, services and instances of one app consume its share. The remaining 30% protects capacity for core evidence, metadata and waiting packets; it is not an allocation guarantee for any individual table.

A ledger records estimated indexed bytes and rows by scope, resolution and built-in/custom class. Estimates account for identity/label copies, histogram width, possible SQLite primary-key overflow pages and a calibrated margin. New rows charge the ledger in the same transaction as receipts, quota and rollups. Updates to an already charged row do not charge a second one. Cleanup refunds only rows it actually removes.

Maintenance (every second, every 200 ms while work is pending, and only every ten seconds while nothing is written) removes the rows that can take no more packets, and while an app is over its share the oldest such rows first. A row is never removed before ten minutes after its slot has ended, because a late packet would otherwise start it again at zero. If the recent rows alone are more than the share, the app stays over it; the collector-wide disk guards (`storage_pressure`) still apply. Work is bounded: batches of at most 64 rows within the same 500-row, 20 ms maintenance pass as retention cleanup, so a pass never holds the writer for long.

Custom definitions do not reserve storage. Admission bounds only a definition's estimated daily growth at the service's active instances (see [custom metrics](custom-metrics.md#capacity)).

Ledger bytes are estimates of indexed metric rows, **not physical directory usage**. Whole-directory pressure separately includes database pages, WAL/SHM, backups and all regular files except the copy made before an upgrade. Check both `settings.storage`/overview storage and capacity. Freelist pages, other tables, pinned WAL or backups can stop ingestion even when a metric share has room. See [storage recovery](storage-retention.md).

## Trace retention

See [ClickHouse](clickhouse.md) for disk guard and TTL.

## Response fields and coverage

| Field                                                                                 | Meaning                                                                                                      |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `budget.metricBytesPerApp`                                                            | Shared app ceiling across all its environments.                                                              |
| `budget.customDailyLimitBytes`                                                        | `HM_MAX_CUSTOM_DAILY_MB`: the most estimated daily growth one custom definition may have.                     |
| `custom`                                                                              | Each enabled custom definition of the scope: `service`, `name`, `instances` (active in the last five minutes, at least one), estimated `dailyBytes` at them, and `fits`. While `fits` is false its entries are dropped with `custom_storage_reservation`. |
| `budget.committedMetricBytes`, `remainingMetricBytes`                                 | App-wide estimate of the recent rows in SQLite, and the remaining share.                                     |
| `accounting.state`                                                                    | `initializing` during legacy backfill; otherwise `complete`.                                                 |
| `accounting.retained`                                                                 | At most six scoped resolution/class rows with the estimated `bytes` and the `rows` in SQLite.                |
| `projection.state`                                                                    | `initializing`, `unobserved`, `warming` (less than one hour), or `observed`.                                 |
| `projection.firstReceived`, `lastReceived`, `windowMs`                                | Recent accepted new-row evidence and its extrapolation window; Unix milliseconds.                            |
| `projection.resolutions`                                                              | Configured days, `oldestRetainedAt` (bucket of the oldest kept row, or null), `effectiveDays` (with ClickHouse the configured days), accepted new built-in rows/day, estimated bytes/day and estimated days for each resolution. |
| `projection.scopeBuiltinBudgetBytes`                                                  | App share of the recent rows after custom metrics and other environments.                                    |
| `projection.projectedBuiltinRetainedBytes`                                            | Recent growth extrapolated over the three configured retention targets, in SQLite's row size. ClickHouse needs far less. |
| `projection.estimatedCoverageFraction`                                                | One with ClickHouse, when growth was observed. Otherwise null.                                               |
| `projection.guarantee`                                                                | Always false. Estimates do not promise complete source reporting or future retention.                        |
| `gaps.evictedRows`, `lastEvictedAt`                                                   | Always 0 and null with ClickHouse, which keeps metrics for the configured days. |
| `delivery.pendingPackets`, `pendingBytes`, `oldestPendingAt` | Accepted metric and event packets of all apps that ClickHouse does not hold yet: their number, their size and the time of the oldest. |
| `delivery.refusedPackets` | How many of them ClickHouse refused. They are tried again for seven days. |
| `traces.configuredDays`, `traces.spansPerSecond`, `traces.disk` | New span retention, quota and shared disk state |
| `traces.dropped` | Last 24 hourly buckets of sampled and rejected spans |
| `gaps.cleanupPending`, `lastCleanupAt`                                                | Cached expired-metric backlog flag and last cleanup time. Null until cleanup has run.                        |

Growth uses at most 25 recent hourly buckets per resolution/class, reflecting newly accepted retained rows. Retries and updates within an existing bucket do not inflate it. The window is rounded to hourly selection and can cover up to 25 hours; rates use elapsed time with a minimum minute. It is not a measurement of uninterrupted service availability. Changing cadence, instances, routes, backups or retention invalidates assumptions; rejected/dropped source data can make an accepted-growth estimate optimistic.

`cleanupPending=true` means the last bounded metric cleanup removed 500 rows at a resolution and an indexed check found more expired rows. It is not an exact backlog count. Coarse rollups keep their own retention targets when finer data expires. These diagnostics and elapsed-time projections can change without advancing the accepted sequence. Refresh them periodically as well as after SSE invalidations; do not cache solely by sequence.

## Audited settings and migration

Retention changes always recompute custom estimates atomically. New metric and event rows get the new retention; rows already in ClickHouse keep the one they were written with, and a shorter setting hides what is older at once.

Migration 9 adds a constant-default charge column and small ledger/growth/status tables. Legacy rollups are charged in restart-safe rowid batches of at most 200 with a best-effort 10ms processing budget, once at startup and then by the existing periodic timer. Until it finishes, the ledger is a lower bound, accounting and projection report `initializing`, and whole-directory guards remain enforced.

Admin reads use cached ledger, registry and bounded recent-growth queries, and a lookup of the oldest stored row per resolution that is cached for ten minutes. They do not count historical rollups, run DBSTAT, delete history or invoke a full vacuum.
