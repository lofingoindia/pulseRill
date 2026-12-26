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

## Trace share and size-based trace retention

Traces have their own share per app, kept the same way. Each registered app gets an equal part of 90% of the soft budget, less its metric share:

```
trace share = floor(HM_STORAGE_SOFT_MB × 1048576 × 0.9 / registered apps) − metric share
```

It divides by the apps registered now, not `HM_MAX_APPS`: nothing is reserved against it, so registering an app only shortens the other apps' trace history (by bounded eviction), and another app's traffic never does. With every app at both of its shares the total is 90% of the soft budget; the other 10% is kept for events, incidents, metadata and the write-ahead log, so full shares do not reach soft pressure. At the code defaults (512 MiB soft, 10 apps) one registered app has a 425 MiB trace share; at the Docker defaults (4 GiB soft, 5 apps) one app has 3,113 MiB and each of five apps 164 MiB.

A ledger charges every stored span, trace summary and cut mark with an estimate of its bytes in the table and its indexes (`trace_storage`), in the ingest transaction, and refunds exactly that when the row is deleted (retention, a cut, eviction). An SDK trace of an HTTP server span and one database span is charged about 1.9 KB. The estimate is an upper bound: measured with dbstat it is 1.07 to 1.26 times the stored bytes, including under eviction (`tests/trace-capacity.test.ts`). Schema 15 fills the ledger from the stored traces on the first start.

Trace retention is **up to the configured hours, or less when the app's trace share is full**. A trace packet is never refused because the app's traces filled its share: old traces make room, healthy ones first. Maintenance evicts traces while the app's ledger is over the share:

- Whole traces go, oldest first by their newest span: spans, summary, cut marks and missing-parent rows together, so a kept trace is never partial because of eviction.
- **Failed traces stay longer.** When the turn of a trace with a failed span comes, it is kept, and the next healthy trace goes instead. The failed traces kept this way may take about 20% of the share; past that the oldest of them go. So the app keeps every trace of its recent history and, from before it, failed traces only. With few failures those reach back to the configured hours; when most traces fail, the share holds the newest ones, as it would without this rule. The healthy history is shorter by what the kept failed traces take, about a fifth at most.
- A trace counts as failed when any of its stored spans failed, also when that span arrived later than the others. A kept trace that gets a new span is part of the recent history again.
- Each batch comes from the environment whose oldest trace is furthest into its configured trace hours. The 20% is for all environments of the app together.
- Traces received in the last hour are never evicted. If the last hour alone is more than the share, nothing older is kept, failed or not, and the app stays over it; the collector-wide guards (`storage_pressure`) still apply.
- Batches of at most 64 traces, within the same 500-row, 20 ms maintenance pass as retention cleanup. Keeping a trace counts the rows it reads. A batch that keeps traces leaves unused resource rows to a later one that only deletes.

The configured trace hours end failed and healthy traces alike.

Only the app's own traces are evicted. Soft pressure still refuses new spans (`503 storage_pressure`) when the whole directory is over the soft budget for another reason, such as backups in the data directory or events.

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
| `traces.bytesPerApp`, `registeredApps`, `committedBytes`                              | The app's trace share, the registered apps it divides by (`allocation: "registered_apps"`), and the app's charged trace bytes in all environments. |
| `traces.retainedBytes`, `retainedTraces`                                              | Charged bytes and stored traces of this scope.                                                               |
| `traces.configuredHours`, `oldestRetainedAt`, `effectiveHours`                        | Configured trace hours; the newest-span time of the oldest trace (or null) and the hours of the history that holds every trace, healthy or failed: the configured hours until maintenance has evicted traces in this scope, then the age of that oldest trace, at most the configured hours. Failed traces kept from before it do not count. |
| `traces.failedEffectiveHours`                                                         | The hours that failed traces reach back: the age of the oldest failed trace kept beyond that history, at most the configured hours, or `effectiveHours` when there is none. |
| `traces.evictedTraces`, `lastEvictedAt`                                               | Traces of this scope, healthy or failed, evicted before their configured retention because the app's trace share was full, and the latest eviction time. |
| `traces.dropped`                                                                      | Trace data the collector dropped in this scope in the last 24 hourly buckets, the current one included (`windowHours: 24`): `spans` (all services and reasons), `traces` (whole traces refused by `HM_MAX_TRACES_PER_MINUTE` or a full `HM_MAX_SPANS_PER_SECOND` window), the same by reason (`reasons`, for example `{"trace_quota": {"spans": 40, "traces": 12}}`; `traces` is 0 for a reason that drops single spans) and per hour (`hourly`: `{hour, spans, traces}` for each hour with drops, oldest first). |
| `gaps.cleanupPending`, `lastCleanupAt`                                                | Cached expired-metric backlog flag and last cleanup time. Null until cleanup has run.                        |

Growth uses at most 25 recent hourly buckets per resolution/class, reflecting newly accepted retained rows. Retries and updates within an existing bucket do not inflate it. The window is rounded to hourly selection and can cover up to 25 hours; rates use elapsed time with a minimum minute. The estimate scales configured resolution targets by a common coverage fraction. It is not a simulation of future eviction or a measurement of uninterrupted service availability. Changing cadence, instances, routes, backups or retention invalidates assumptions; rejected/dropped source data can make an accepted-growth estimate optimistic.

`cleanupPending=true` means the last bounded metric cleanup removed 500 rows at a resolution and an indexed check found more expired rows. It is not an exact backlog count. Coarse rollups keep their own retention targets when finer data expires. These diagnostics and elapsed-time projections can change without advancing the accepted sequence. Refresh them periodically as well as after SSE invalidations; do not cache solely by sequence.

## Audited settings and migration

Retention changes always recompute custom estimates atomically. Increasing any metric retention target additionally checks observed coverage: an increase the observed growth cannot fill within the share returns `409 metric_retention_capacity` and rolls back settings, estimates, revision, audit and assertion nonce. The operator can reread capacity and retry a shorter policy with the unconsumed nonce while its assertion remains valid. Decreasing/unchanged metric retention remains available; it schedules bounded cleanup and never refunds stored rows in the admin request.

Migration 9 adds a constant-default charge column and small ledger/growth/status tables. Legacy rollups are charged in restart-safe rowid batches of at most 200 with a best-effort 10ms processing budget, once at startup and then by the existing periodic timer. Backfill preserves metric math and does not manufacture reporting-frequency evidence. Until it finishes, the ledger is a lower bound, accounting/projection explicitly report `initializing`, and whole-directory guards remain enforced. Do not treat partial legacy accounting as proof of complete fair admission; actual migration volume and maintenance latency still need deployment qualification.

Admin reads use cached ledger, registry and bounded recent-growth queries, plus one indexed lookup of the oldest row per resolution. They do not count historical rollups, run DBSTAT, delete history or invoke a full vacuum. Native storage sizing and migration tests are separate from the still-required sustained workload and performance gates.
