# ClickHouse storage and recovery

Use a Linux server with at least 4 GB of RAM. Run the current `deploy/pulserill.sh install DOMAIN` to start PulseRill, private ClickHouse 26.8 and Caddy. For an upgrade first obtain the new deployment files, preserve your Compose file, then run `./pulserill.sh update IMAGE`. Follow [deployment](../deploy/README.md) for image arguments, backups and recovery. SQLite retains accounts, settings, credentials, health and incident state. Old SQLite traces are deleted once older than HM_MAX_RETENTION_DAYS, or than seven days when SQLite nears its storage limit. No legacy traces are imported. A rollback uses the SQLite backup and cannot show new traces. Back up ClickHouse separately to keep telemetry.

For an existing database set `HM_CLICKHOUSE_URL` to its HTTPS endpoint and provision `HM_CLICKHOUSE_DATABASE` (default `pulserill`). For a managed service the URL may contain percent-encoded credentials. Prefer separate `HM_CLICKHOUSE_READ_USER`, `HM_CLICKHOUSE_WRITE_USER`, `HM_CLICKHOUSE_MIGRATE_USER` and matching `_PASSWORD` variables (replace `_USER`). Use the grants in [the private user profile](../deploy/clickhouse-users.xml). Keep environment files private. Never expose the native or HTTP ports to the Internet. Use a UTC server clock. Check the system log retention limits on managed servers.

## Writes, limits and outages

PulseRill starts and keeps health, alerts and SDK metrics working while ClickHouse is unreachable. Trace ingest answers 503 with Retry-After until it is back, so senders keep their data. A malformed ClickHouse URL or layout still stops the start; a wrong password or missing grant looks like an outage in the log.

A gateway writes one JSONEachRow insert per request per shard. A successful acknowledgement waits for the asynchronous insert. A rejected row is permanent. Retry overload, timeout or outage responses with identical bytes and respect Retry-After. Upgrade the SDK to 1.1.1 before relying on this guarantee. The SDK retries a timed-out packet intact with a longer timeout and limits subsequent packets to 256 KiB. Use a [persistent Collector queue](otlp.md#the-opentelemetry-collector) for longer outages. Monitor queue age and capacity. A gateway has no disk spool.

Size the deduplication window on **all three tables** to at least peak requests/s × 600 × 2 day partitions. This works only within the retained window. Rebatching, delayed retries or an intervening shard layout change can duplicate counts. Detail collapses duplicate span IDs. SDK batch conflict detection is local to the gateway's bounded receipt cache. Sampling uses the trace ID and a shared keep ratio. The control plane schedules each overloaded ten-second window in advance. Gateways look up the SDK packet end or latest OTLP span end, so the same bytes use the same scheduled ratio on a later retry. Very late reports, clock skew and stale settings during an outage can skew sampling. Ratios can change between spans. A gateway reserves the full selected set at once. Local saturation rejects that set with span_quota on a single node and asks for a retry with 429 across gateways. See /v1/capacity for hourly drops. Trace packets bypass the metric instance, batch and credential rate limits. Authorization and registration still apply.

A mixed export may include future spans, expired spans or disabled sources that become eligible on retry. Before insertion the control plane records only the request digest, time bounds, refused group positions and any early sampling decision. Records expire after ten minutes, with capacity for 10,000 decisions. Exclusions beyond 192,000 resource groups return 413. Replays always check current permissions and age.

Gateways use cached settings and keep accepting traces for HM_GATEWAY_SETTINGS_TTL_S while the control plane is unavailable. A partial selection is stored under a deduplication token of its own, so a retry never claims success for spans that were not stored. If the selection changes between two attempts, the spans they share can be stored twice: detail collapses them, counts do not.

List pages scan bounded intervals, newest first. Keep the original time bounds and use nextCursor even on short or empty pages. A filtered match must occur within one hour of the start. Duration and error filters apply to the trace summary. The list marks missing roots. Detail checks depth and cycles and returns at most HM_MAX_SPANS distinct spans (default 2,000), marking truncated traces partial. Only OTLP server spans contribute service-minute request statistics. A service's own counters take precedence. Failed health reads pause incident decisions and trigger a separate operator warning.

## Retention and capacity

Choose 1, 2, 3, 7 (default), 14, 30, 60 or 90 days for newly ingested spans. The wire field traceHours takes these values multiplied by 24. Legacy policies round down to a supported class with a one-day floor. The setting applies equally to failures. Allow eight days of space for a seven-day TTL and extra time for background merges. Request aggregates expire after 180 days. Free space at or below 25% triggers an alert. At 15% the guard attempts to drop the oldest completed UTC day, checks space again and pauses trace writes with 503 if pressure persists. It never drops today or the service-minute statistics that health uses. Treat this as emergency data loss. Check disk and part counts before increasing the rate.

These are planning estimates at 100 bytes/span with merge headroom, not qualified limits.

| Spans/day | Peak spans/s | Starting hardware |
| --- | ---: | --- |
| 1 billion | 35,000 | 8 vCPU, 32 GB RAM, 1.5 TB NVMe |
| 5 billion | 175,000 | Three 4-vCPU gateways, two 32-vCPU 128 GB replicas with 7.5 TB each, three Keeper nodes |
| 20 billion | 700,000 | Ten or more gateways, four such replica pairs, three Keeper nodes, central Collector batches of 8,192 |

See the [scale-out guide](scale-out.md) for the replica, gateway and Keeper overlays.

Measure real redacted data with `HM_BENCH_ROWS=/private/sanitized.jsonl npm run bench:traces` against an isolated server. Increase HM_MAX_SPANS_PER_SECOND from its default of 2,000 per app when testing higher rates. Verify body size limits separately. Never point a crash or load qualification at production.

## SDK metrics and events

The control plane commits validation, receipt, local rollups or events, and a pending history record in one SQLite transaction. The HTTP handler acknowledges a metric or event packet once SQLite holds it, and delivers it to ClickHouse in the background, usually within a second. With 50,000 packets waiting it answers 503 instead. Replays reuse the saved version until delivery. Transient failures retry in the background. Invalid rows leave a terminal receipt. Local health, quotas, coverage and retention accounting continue to use SQLite. The history tables on the first shard store replacement versions of complete rollups and events. Queries use FINAL for the latest version. Keep that shard first when expanding.

Startup copies existing SDK metrics and events in resumable pages. Legacy OTLP rollups and SQLite spans are excluded. Set HM_STORAGE_STARTUP_TIMEOUT_S to cover this copy. Keep the local database and all ClickHouse backups from the same point in time. Restoring an earlier SQLite sequence against newer ClickHouse tables can produce conflicting versions. On a SQLite-only restore to an empty history target, startup automatically rebuilds SDK history from retained SQLite rows.
