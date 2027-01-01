# ClickHouse storage and recovery

Use a Linux server with at least 4 GB of RAM. Run the current `deploy/pulserill.sh install DOMAIN` to start PulseRill, private ClickHouse 26.8 and Caddy. For an upgrade first obtain the new deployment files, preserve your Compose file, then run `./pulserill.sh update IMAGE`. Follow [deployment](../deploy/README.md) for image arguments, backups and recovery. [Which database holds what](storage-retention.md#which-database-holds-what) lists what stays in SQLite. Traces that an earlier release stored in SQLite are not imported. The upgraded database deletes them after seven days; the pre-update backup keeps them. A rollback uses that backup and cannot show newer traces. The ClickHouse data needs [a backup of its own](../deploy/README.md#backups).

**One ClickHouse server is the supported setup.** Clusters with shards and replicas, the S3 cold tier and volumes near a billion spans a day are experimental: see [what was measured](clickhouse-qualification.md) before relying on them.

For an existing database set `HM_CLICKHOUSE_URL` to its HTTPS endpoint and provision `HM_CLICKHOUSE_DATABASE` (default `pulserill`). For a managed service the URL may contain percent-encoded credentials. Prefer separate `HM_CLICKHOUSE_READ_USER`, `HM_CLICKHOUSE_WRITE_USER`, `HM_CLICKHOUSE_MIGRATE_USER` and matching `_PASSWORD` variables (replace `_USER`). Use the grants in [the private user profile](../deploy/clickhouse-users.xml). Keep environment files private. Never expose the native or HTTP ports to the Internet. Use a UTC server clock. Check the system log retention limits on managed servers.

## Writes, limits and outages

PulseRill starts and keeps health, alerts and the intake of SDK metrics and events working while ClickHouse is unreachable. Trace ingest answers 503 with Retry-After until it is back, so senders keep their data. Charts and lists answer 503 too. A malformed ClickHouse URL or layout still stops the start. Every other failure is logged as `clickhouse_unavailable` with a `reason`: a network error such as `ECONNREFUSED`, or ClickHouse's error number, such as `code_516` for a wrong password and `code_497` for a missing grant.

A gateway writes one JSONEachRow insert per request per shard. A successful acknowledgement waits for the asynchronous insert. A rejected row is permanent. Retry overload, timeout or outage responses with identical bytes and respect Retry-After. Upgrade the SDK to 1.1.1 before relying on this guarantee. The SDK retries a timed-out packet intact with a longer timeout and limits subsequent packets to 256 KiB. Use a [persistent Collector queue](otlp.md#the-opentelemetry-collector) for longer outages. Monitor queue age and capacity. A gateway has no disk spool.

Size the deduplication window on **all three tables** to at least peak requests/s × 600 × 2 day partitions. This works only within the retained window. Rebatching, delayed retries or an intervening shard layout change can duplicate counts. Detail collapses duplicate span IDs. SDK batch conflict detection is local to the gateway's bounded receipt cache. Sampling uses the trace ID and a shared keep ratio. The control plane schedules each overloaded ten-second window in advance. Gateways look up the SDK packet end or latest OTLP span end, so the same bytes use the same scheduled ratio on a later retry. Very late reports, clock skew and stale settings during an outage can skew sampling. Ratios can change between spans. Sampling starts only when an app has used up what it left unused in the last hour (`HM_SPAN_BURST_SECONDS`), so a queue sent after an outage is stored whole. A restart gives an app the full hour again. A gateway reserves the full selected set at once. Local saturation rejects that set with span_quota on a single node and asks for a retry with 429 across gateways. See /v1/capacity for hourly drops. Trace packets do not count toward the instance, batch and request limits of metrics. They have a limit of their own, `HM_TRACE_REQUESTS_PER_MINUTE` for each credential and process (429 with Retry-After past it), and the span rate limits. Authorization and registration apply as usual.

A mixed export may include future spans, expired spans or disabled sources that become eligible on retry. Before insertion the control plane records only the request digest, time bounds, refused group positions and any early sampling decision. Records expire after ten minutes, with capacity for 10,000 decisions. Exclusions beyond 192,000 resource groups return 413. Replays always check current permissions and age.

Gateways use cached settings and keep accepting traces for HM_GATEWAY_SETTINGS_TTL_S while the control plane is unavailable. A partial selection is stored under a deduplication token of its own, so a retry never claims success for spans that were not stored. When an insert ends without a known outcome, the gateway remembers what it selected for ten minutes and inserts exactly that again on a retry. Three cases are left in which a retry can select other spans and store the ones it shares with the first attempt twice: it reaches another gateway while the control plane is down, or the gateway restarted in between, or had more than 100,000 traces to remember. Detail collapses such spans, counts do not.

ClickHouse flushes each insert to the disk before it is acknowledged. Two narrow windows remain on a single server. If ClickHouse is killed in the fraction of a millisecond between recording the deduplication token and publishing the data, a retry of that one insert is acknowledged without being stored. After a power failure the deduplication log can miss its last entries, so a retry can be stored twice. Without spare disk space ClickHouse refuses inserts while 1 GiB is still free.

List pages scan bounded intervals, newest first. Keep the original time bounds and use nextCursor even on short or empty pages. A filtered match must occur within one hour of the start. Duration and error filters apply to the trace summary. The list marks missing roots. Detail checks depth and cycles and returns at most HM_MAX_SPANS distinct spans (default 2,000), marking truncated traces partial. Only OTLP server spans contribute service-minute request statistics. A service's own counters take precedence. Failed health reads pause incident decisions and trigger a separate operator warning.

## Retention and capacity

Choose 1, 2, 3, 7 (default), 14, 30, 60 or 90 days for newly ingested spans. The wire field traceHours takes these values multiplied by 24. Legacy policies round down to a supported class with a one-day floor. The setting applies equally to failures. Allow eight days of space for a seven-day TTL and extra time for background merges. Request aggregates expire after 180 days. Free space at or below 25% triggers an alert. At 15% the guard attempts to drop the oldest completed UTC day, checks space again and pauses trace writes with 503 if pressure persists. It never drops today or the service-minute statistics that health uses. Treat this as emergency data loss. Check disk and part counts before increasing the rate.

What one server was measured with is in [the qualification record](qualification-record.md). The larger sizes below are **experimental**: planning estimates at 100 bytes/span with merge headroom that nobody has run.

| Spans/day | Peak spans/s | Starting hardware |
| --- | ---: | --- |
| 1 billion | 35,000 | 8 vCPU, 32 GB RAM, 1.5 TB NVMe |
| 5 billion | 175,000 | Three 4-vCPU gateways, two 32-vCPU 128 GB replicas with 7.5 TB each, three Keeper nodes |
| 20 billion | 700,000 | Ten or more gateways, four such replica pairs, three Keeper nodes, central Collector batches of 8,192 |

See the [scale-out guide](scale-out.md) for the replica, gateway and Keeper overlays.

Measure real redacted data with `HM_BENCH_ROWS=/private/sanitized.jsonl npm run bench:traces` against an isolated server. Increase HM_MAX_SPANS_PER_SECOND from its default of 2,000 per app when testing higher rates. Verify body size limits separately. Never point a crash or load qualification at production.

## SDK metrics and events

A metric or event packet is checked, counted and written to SQLite in one transaction, together with a pending delivery to ClickHouse. Only then is it acknowledged. The delivery follows in the background, usually within a second, so **a 200 means that the packet is durable, not that a chart shows it yet**. During an outage the deliveries wait in SQLite and go out when ClickHouse is back. They may take a quarter of the soft storage budget (`HM_STORAGE_SOFT_MB`). Past that, metric and event packets get 503 `clickhouse_unavailable` with Retry-After 30 until there is room; heartbeats, health and settings go on.

A packet that ClickHouse refuses for its content is kept and tried again every ten minutes for seven days, because a fixed or newer version may take it. The log says `history_rows_refused` while there are any and `history_rows_lost` when one is given up. `delivery` in [the capacity answer](storage-capacity.md#response-fields-and-coverage) and the Console's storage settings count waiting and refused packets.

Each delivery carries the complete value of its metric rows with a growing version, and the newest version wins. So repeated, late or reordered deliveries cannot count twice. Queries read with FINAL. The history tables are on the first shard; keep it first when expanding.

### The copy on the first start

The first start after an upgrade copies the metric and event history from SQLite, 5,000 rows at a time. Each page is read back and compared row by row before the copy goes on; rows that are missing or differ are sent again. An interrupted copy goes on where it stopped. Nothing is deleted from SQLite before everything is verified, and the copy of the database made before the upgrade stays until then too. Expect about 27,000 rows a second: a few seconds for most installations, about seven minutes for ten million rows. `/readyz` answers 503 `starting` meanwhile, and `HM_STORAGE_STARTUP_TIMEOUT_S` bounds it.

If ClickHouse refuses a row or cannot be reached, PulseRill starts, accepts packets and repeats the copy: every second until ClickHouse answers, every minute after a refused row (logged as `history_import_failed`). It keeps everything in SQLite, and `/readyz` keeps failing.

After a rollback and a second upgrade, and after restoring an older SQLite backup beside newer ClickHouse data, the rows of SQLite win where both have the same one. Metric rows that were still being filled when the backup was made (the current hour and five minutes) then lack what arrived between the backup and the restore.

An installation that ran a development build of this release needs an empty ClickHouse database: the order of the metric tables has changed.
