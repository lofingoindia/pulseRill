# Deployment configuration and scoped settings

Collector configuration is read at startup from environment; npm dev/start/operator load an optional private `.env`. Use absolute local `HM_DATA_DIR` in production. An empty value (`KEY=`) counts as unset and takes the default. Numbers are plain decimals only (`4187`, `0.05`); hex, exponent, signs and surrounding spaces are rejected at startup. Unknown source identity is denied. Operator registry JSON defines the service's metric families, dependencies, normalized label values, expected cadence and optional diagnostic allowlists; registry identity is immutable in version 1. Built-in metrics are stored whatever families and label values the registration lists, within the series ceilings (`HM_MAX_SERIES`, `HM_MAX_APP_SERIES`), which count the series written in the last hour.

| Environment                                   | Default            | Allowed range / purpose                                               |
| --------------------------------------------- | ------------------ | --------------------------------------------------------------------- |
| HM_HOST / HM_PORT                             | 127.0.0.1 / 4187   | IP / 1–65535; non-loopback needs HM_TLS_PROXY=1                       |
| HM_TRUSTED_PROXIES                            | empty              | Comma-separated IPs/CIDRs of reverse proxies whose X-Forwarded-For is used for the client IP (rate limits, login lockout). Empty uses the socket peer. List only the proxy's own address |
| HM_DATA_DIR                                   | ./data             | Private local directory, no shared/network filesystem                 |
| HM_STORAGE_SOFT_MB / HM_STORAGE_HARD_MB       | 512 / 768          | 8–65536 / 16–65536; soft < hard. The database file may take 70% of the hard budget (the rest is for its write-ahead log and backups), so a soft budget above 70% of the hard one counts as 70%, with a warning at startup |
| HM_DISK_HEADROOM_MB                           | 128                | 0–65536; zero only for isolated tests. Free disk kept on the data volume: ingest stops before it, and schema upgrades check for their space above it ([disk for schema upgrades](upgrade-and-recovery.md#disk-for-schema-upgrades)). Do not lower it to get an upgrade through; free the space the message names |
| HM_STORAGE_STARTUP_TIMEOUT_S                  | 3600               | 10–86400 seconds for startup storage work: a schema migration, and the integrity check after an unclean shutdown. Ordinary initialisation keeps a fixed 10 s. Past it, start-up fails and the migration is rolled back; see [upgrade and recovery](upgrade-and-recovery.md#start-up-time-on-a-large-database) |
| HM_PRE_MIGRATION_SNAPSHOT                     | 1                  | 0 starts a schema upgrade without first keeping a [copy of the database](upgrade-and-recovery.md#the-copy-made-before-an-upgrade); only for installations that take a verified backup before every upgrade |
| HM_MAX_APPS / HM_MAX_SERVICES                 | 10 / 1000          | 1–100 / 1–5000 total registered identities                           |
| HM_MAX_INSTANCES                              | 8                  | 1–100 instance identities per service active in the last five minutes, however often each restarts; trace senders are exempt |
| HM_MAX_ENVIRONMENTS_PER_APP                   | 10                 | 1–50 environments registered per application                          |
| HM_MAX_SERIES / HM_MAX_APP_SERIES             | 200 / 2000         | 1–1000 / 1–500000 series written in the last hour per service / per application; an entry that would add one more is dropped with `series_limit` |
| HM_MAX_CUSTOM_DEFINITIONS / HM_MAX_APP_CUSTOM_DEFINITIONS | 32 / 128 | 1–32 / 1–128 [custom metric](custom-metrics.md) definitions per service / per application |
| HM_MAX_CUSTOM_SERIES                          | 32                 | 1–200 reserved series per custom metric, also capped by HM_MAX_SERIES |
| HM_MAX_CUSTOM_SAMPLES_PER_MINUTE              | 10000              | 1–100000 accepted samples per minute declared by one custom metric    |
| HM_MAX_CUSTOM_DAILY_MB                        | 8                  | 1–128 MiB estimated daily storage growth per custom metric definition |
| HM_MAX_BODY_BYTES / HM_MAX_BATCH_METRICS      | 262144 / 200       | 4096–1048576 / 1–1000                                                 |
| HM_MAX_TRACE_BODY_BYTES                       | 1048576            | 4096–4194304; `POST /v1/ingest/traces` body as sent and after gzip decompression, never below HM_MAX_BODY_BYTES |
| HM_MAX_OTLP_DECODED_BYTES                     | 4194304            | 4096–4194304; [OTLP](otlp.md) `POST /v1/traces` body as sent and after gzip decompression, never below HM_MAX_TRACE_BODY_BYTES |
| HM_REQUESTS_PER_MINUTE                        | 120                | 10–1000 per credential, before body parsing, in calendar-minute windows; past it a request gets `429 rate_limit` with `Retry-After` to the next minute. Trace exports have their own limit, in the next row. SDK metrics, events and heartbeats sharing a credential share this budget. Failed authentication (missing, invalid or revoked token) is also limited to 10× this per client address (IPv6 grouped by /64); valid credentials are never limited by address. The installed Console's in-process reads are not counted here; the Console limits each signed-in user to 600 API requests a minute (see [Console authentication](../console/docs/authentication.md)) |
| HM_TRACE_REQUESTS_PER_MINUTE                  | 6000               | 60–600000 trace exports per credential in a calendar minute, before body parsing, on top of the span limits. Each gateway counts for itself. Past it the answer is `429 rate_limit` with `Retry-After`, which the SDK and OpenTelemetry exporters honour |
| HM_MAX_INGEST_BATCHES_PER_MINUTE              | 1200               | 60–300000 globally, durable accepted batches                            |
| HM_MAX_INGEST_POINTS_PER_MINUTE               | 30000              | 1000–10000000 globally                                                  |
| HM_MAX_APP_BATCHES_PER_MINUTE                 | 600                | 30–150000 per app                                                       |
| HM_MAX_APP_POINTS_PER_MINUTE                  | 10000              | 500–5000000 per app                                                     |
| HM_MAX_CONNECTIONS                            | 256                | 10–1000 accepted sockets. A request must arrive whole, headers and body, within 10 s; one that has not is answered 408 and closed at most 2 s later, so a slow sender cannot keep a socket longer |
| HM_MAX_SSE_CLIENTS                            | 50                 | 2–200 (1 is refused: the reserve below would leave the Console no stream); additionally ten per credential, except the installed Console's signed relay streams, which together may hold this total minus a one-fifth reserve (at least one) and are capped at eight per user and four per session |
| HM_MAX_QUERY_DAYS / HM_MAX_QUERY_POINTS       | 180 / 1000         | 1–365 / 10–2000                                                       |
| HM_ROLE | all | all or ingest. See [private cluster deployment](scale-out.md) |
| HM_CONTROL_URL / HM_GATEWAY_SECRET | unset | HTTPS control origin for ingest, independent secret on both roles |
| HM_GATEWAY_COUNT / HM_GATEWAY_SETTINGS_TTL_S | 1 / 900 | 1–1024 senders, cache lifetime 5–3600 seconds. Revocations usually arrive in five seconds; a gateway cut off from the control plane accepts a revoked key, and traces at all, only for this long |
| HM_CLICKHOUSE_SHARDS | unset | Ordered JSON array of groups of 2–8 HTTPS replica origins |
| HM_CLICKHOUSE_DEDUP_WINDOW / HM_CLICKHOUSE_QUORUM | 100000 / 1 | Same count window on all trace tables. Quorum cannot exceed replica count |
| HM_CLICKHOUSE_URL | required | [ClickHouse endpoint and credentials](clickhouse.md) |
| HM_MAX_SPANS / HM_MAX_TRACE_DEPTH | 2000 / 128 | Trace detail row and depth bounds, applied on read |
| HM_MAX_SPANS_PER_SECOND | 2000 | 100–10000000 per app across gateways, as an average over HM_SPAN_BURST_SECONDS. Past it traces are sampled and the dropped spans reported |
| HM_SPAN_BURST_SECONDS | 3600 | 10–86400; what an app left unused of its spans in this time can be stored at any speed, so a sender can deliver its queue after an outage |
| HM_TRACE_CLOCK_SKEW_MS                        | 60000              | 5000–300000; trace protocol v2 only: a span ending further ahead is dropped (`clock_skew`). v1 keeps 5 s |
| HM_OTLP_MAX_SPAN_AGE_SECONDS                  | 3600               | 300–86400; an [OTLP](otlp.md) span that ended longer ago is dropped (`too_old`); v2 packets keep 5 minutes |
| HM_MIN_RETENTION_DAYS / HM_MAX_RETENTION_DAYS | 1 / 365            | 1–3650; min <= max                                                    |
| HM_MAX_SAMPLE_RATE                            | 1                  | 0–1; root sampling ceiling for collector policy                      |
| HM_MAX_DIAGNOSTIC_SAMPLE_RATE                 | HM_MAX_SAMPLE_RATE | Ordinary ceiling–1; temporary diagnostics hard ceiling                |
| HM_MAX_DIAGNOSTIC_SECONDS                     | 900                | 60–3600; maximum temporary investigation duration                     |
| HM_MIN_PROBE_SECONDS                          | 30                 | 15–3600; minimum active-probe cadence                                 |
| HM_ACTOR_KEY                                  | unset              | Random >=32 byte distinct admin assertion key                         |
| HM_PROBES_FILE                                | unset              | Operator-owned JSON, at most 20 pinned HTTP targets. Two are probed at a time; the others wait their turn |
| HM_ALERT_FORMAT                               | pulserill          | `pulserill`: JSON for a receiver of your own; `slack` or `discord`: a message for that service's incoming webhook. See [alerts](incident-runbook.md#where-alerts-go) |
| HM_ALERT_URL / HM_ALERT_IPS / HM_ALERT_TOKEN  | unset              | HTTPS receiver, 1–8 approved socket IPs, >=32-char bearer secret. With `HM_ALERT_FORMAT=slack` and a `hooks.slack.com` URL, or `discord` and a `discord.com` or `discordapp.com` URL, only the URL is needed. Such a URL is itself a secret |
| HM_ALERT_ALLOW_LOOPBACK                       | 0                  | 1 only for deliberately isolated test receivers                       |
| HM_DEBUG                                      | unset              | 1 adds the stack trace when the collector or an operator command fails to start or run |

## Sizing a service fleet

The 1,000-service registry default controls identities. Size non-trace admission separately. For example, 1,000 services sending from five instances each once a minute, with one metric batch, one heartbeat and one event per instance, need at least 15,000 batches per minute. Reserve headroom for clock boundaries and reconnects. Per-app allowance is capped at the global limit divided by the number of registered apps. Per-service policy remains capped at 50,000 points and 1,000 batches per minute. Keep each credential scoped to one source.

The disposable service gate uses one app, a 60,000 global and per-app batch ceiling, a 500,000 global and per-app point ceiling, 100,000 active series per app, and 1,000 requests per credential per minute. It drives the SDK over loopback HTTP for three one-minute rounds, restarts the storage runtime, verifies heartbeat coverage, event pagination and chart totals, and checks the three ClickHouse resolutions. It requires a fresh, empty, dedicated ClickHouse 26.8 database with a name starting with `qa_`. Supply the three account credentials through the private environment, including migration access to `system.tables`. The gate keeps the database for inspection.

```sh
npm run build
PULSERILL_QA_DISPOSABLE=1 HM_CLICKHOUSE_URL=https://qa-db.internal:8443 HM_CLICKHOUSE_DATABASE=qa_services npm run qualify:clickhouse-services
```

## Console settings

The Console server (`console/server/main.ts`, the Docker image's entry point) also reads the following; an empty value counts as unset here too:

| Environment       | Default                         | Purpose |
| ----------------- | ------------------------------- | ------- |
| HM_CONSOLE_ORIGIN | `http://127.0.0.1:` + `HM_PORT` | Exact browser origin of the Console, used for Origin/CSRF checks and, when it is a public `https://` address, for the [link in alerts](incident-runbook.md#where-alerts-go). Must be `https://…` or an explicit loopback `http://` origin. Required whenever the Console is reached through a domain (for example behind the reverse proxy in `deploy/compose.yaml`) |
| HM_CONSOLE_DIST   | `./dist`                        | Directory of the compiled Console assets, resolved against the working directory (the image runs from `/app/console`) |

The SDK's [`TraceTrust`](trace-trust.md#opt-in-hmac-mode-tracetrust) runs in your application process, not in the collector, and takes one sizing option on the receiving side:

| `TraceTrust` option  | Default | Allowed range / purpose |
| -------------------- | ------- | ----------------------- |
| `maxProofsPerSecond` | 1000    | 1–10000 verified `x-monitor-trace-proof` headers per second, sustained, that one receiver keeps with full replay protection. It bounds the replay set at 36 s of this rate (36,000 nonces, about 6 MiB, by default; each further 1000 a second adds about 6 MiB). Above it, the oldest seconds of nonces are dropped: proofs from those seconds, late or replayed, are linked instead of continued, fresh proofs keep joining, and the SDK warns once (`PULSERILL_SDK_TRACE_PROOF_LIMIT`). Raise it only for a receiver that verifies more proofs than this |

Scoped effective policy defaults: minute history 7d, five-minute 30d, hourly 180d, spans 7d, events 14d, resolved incidents 180d; sample rate HM_MAX_SAMPLE_RATE (1 by default, so a fresh install records every trace; lower it in Console settings); staleness 120s, or twice the expected cadence of a slower source (a service silent for three minutes more [opens an incident](incident-runbook.md#a-service-that-stops-reporting)); failure/recovery observations 3/2; API error rate .05 with >=100 requests in five minutes (with fewer, five failures that are at least half of them) and p95 1000ms with >=100 samples; overdue backlog 1800s; HTTP probes 60s; alerts enabled. Retention defaults and saved retention settings clamp to `HM_MIN_RETENTION_DAYS`/`HM_MAX_RETENTION_DAYS` (spans to `HM_MAX_RETENTION_DAYS` × 24 hours) when read, so restarting with a lower maximum shortens history that was saved longer; maintenance then removes it in bounded cleanup. Audit is protected for at least 365d, and active incidents are never purged by retention.

Settings changes include complete policy, current revision and a reason. Numeric values are finite and validated; ordered retention, environment ceilings, minimum cadence, trace bounds and sane thresholds cannot be overridden. A saved source policy (series, instances, batches and points per minute) is clamped to the current environment ceilings each time it is read, so restarting with lower `HM_MAX_*` values tightens every source at once. Policy updates do not grant network access, change tokens, add apps/services, change storage paths, disable authentication or write source queue state. Probe cadence reads policy at runtime; SDK acknowledgments apply the policy sample rate to roots, within each source's `sampleRate`. Spans with a parent always follow the parent's decision. Source integration-specific schedule, connection privileges and metric support stay operator-owned.

Trace retention changes affect only new spans. See [supported day classes and the disk guard](clickhouse.md). Metric policy changes still check storage reservations.

Batch and point limits apply across non-trace signals. Settings report the current registered application count and shared budget. Trace quotas use only the span rate.

Temporary diagnostics use a separate audited per-service revision and finite expiry. Both collector environment and immutable source configuration constrain the effective rate/duration. Lowering the collector duration at restart shortens an existing window; its requested policy and audit remain available. See [diagnostic sampling](diagnostic-sampling.md) for the complete admin/HTTP/SDK contract and applied-state limitations.
