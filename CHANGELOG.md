# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Contains SDK version 1.1.1.

### Added

- **ClickHouse 26.8 is required** and holds traces, metrics and events. SQLite keeps accounts, settings, incidents and what is on its way to ClickHouse ([which database holds what](docs/storage-retention.md#which-database-holds-what)). Use the new installer and allow at least 4 GB RAM. The first start copies the metric and event history and verifies it before SQLite drops anything. Traces are not copied; they stay in the pre-update backup.
- Filter spans by attribute and explore cross-service calls in the Console. A Collector tail sampling guide is available.
- `./pulserill.sh backup --clickhouse` and `restore --clickhouse` include traces, metrics and events, on the local disk or in S3.
- A limit on trace requests per credential, `HM_TRACE_REQUESTS_PER_MINUTE` (6,000).
- `GET /v1/capacity` and the Console say how many accepted packets wait for ClickHouse, in `delivery`.
- The Console says on every page when ClickHouse is not reachable or its disk is almost full. Each event of `GET /v1/stream` carries this state as `clickhouse`.
- Experimental: separate HTTPS ingest gateways with replicated shards and Keeper, and older spans on S3.
- SDK 1.1.1 preserves trace packets on timeout. Lists and details check completeness on read. Trace admission uses a per-app span rate.
- Two guides, [Node.js monitoring](docs/nodejs-monitoring.md) and an [OpenTelemetry tracing walkthrough](docs/opentelemetry-tracing.md), and an [index of all documentation](docs/README.md).
- The Console says when no alert receiver is configured, in Settings and on the incident page, and names what became of each alert: pending, accepted, to be retried, or not sent and why. `GET /v1/settings` and `GET /v1/incidents/:id` carry `externalAlertsConfigured`, and an alert's `outcome` has the new values `expired`, `muted`, `no_receiver` and `not_announced`. See [the runbook](docs/incident-runbook.md).
- A tested [Fastify section](docs/web-frameworks.md#fastify): one `onRequest` hook names requests by the route Fastify matched.
- `GET /v1/metrics` returns `total` for one counter or histogram: the whole range summed on the server, whatever the resolution of the points, with the window it covers. `compare=previous` adds `comparison`, the totals of two periods of the same length, one right after the other. `aggregate=route` adds `routes`, how many service/route pairs there are. See [the API reference](docs/api-reference.md#queries-and-pagination).
- `GET /v1/metrics?aggregate=all` merges all services of the query into one series of a counter or histogram, so its slots do not get coarser with more services. Its points have `"service": null`; with `service` it answers like `aggregate=1`. See [the API reference](docs/api-reference.md#queries-and-pagination).
- `GET /v1/services` tells with `signals.fromTraces` whether a service's requests, errors and latency are counted from its OpenTelemetry traces. See [OTLP ingest](docs/otlp.md#requests-errors-and-health).
- The operator command `backup DIR --copy-only` ends as soon as the files are copied, and `complete COPY` checks the copy and makes it a backup while the collector runs again. See [the offline operator commands](docs/upgrade-and-recovery.md#offline-operator-commands).
- Alerts can go to a Slack or Discord channel: set `HM_ALERT_FORMAT` to `slack` or `discord` and `HM_ALERT_URL` to the channel's incoming webhook. A message names the service, its app and environment, the cause in words and when the incident opened. Neither `HM_ALERT_IPS` nor `HM_ALERT_TOKEN` is needed for `hooks.slack.com`, `discord.com` and `discordapp.com`: their addresses are looked up for each message and must be public. The JSON for a receiver of your own stays the default. See [alerts](docs/incident-runbook.md#alerts).
- An alert links to its incident in the Console, as `url` in the JSON, when `HM_CONSOLE_ORIGIN` is a public `https://` address.
- The operator command `test-alert` sends a test message the way an alert is sent, also while the collector runs, and prints whether the receiver accepted it. See [the deployment guide](deploy/README.md#alerts).
- `npm run bench:abba`, a quick check for developers of whether a change made the SDK's hot path slower. It does not replace the overhead gate. See [the benchmark](bench/overhead/README.md#quick-check-while-developing).
- [Making a release](docs/releasing.md) describes the steps up to the container image and the npm package. Neither is on a registry yet.
- **Deployment**: the Compose file passes `HM_ALERT_FORMAT`, `HM_ALERT_URL`, `HM_ALERT_IPS` and `HM_ALERT_TOKEN` from `.env` to PulseRill. They had no effect there.
- **SDK**: `stats().droppedSpans.invalid` also counts spans with an empty name or an unknown kind, and the SDK says so once, through `onError` (`span_refused`) or as a `PULSERILL_SDK_SPAN` warning. See [the SDK guide](docs/typescript-sdk.md).
- **SDK**: `process.event_loop_max_ms` reports the longest event-loop stall of every 15 seconds as a histogram, with `runtimeMetrics: true`. `process.event_loop_ms` is a mean: a stall of half a second moved it by less than a millisecond. The SDK sends the new metric only to a collector that says it drops unknown names one by one, so a 1.0.0 collector keeps getting the other metrics. **Console**: new Node.js API services list it on the Performance page and in their Metrics tab; for an existing service, tick it in the service's settings. See [the SDK guide](docs/typescript-sdk.md).
- **Console**: an incident links to the "Metrics" and the "Failed traces" of its service, from 15 minutes before it opened until five minutes after it was resolved (or until now). A route on the Performance page links to its traces in the same time range. The shared labels `unmatched` and `other` are not routes and have no link. When there are no failed traces, the page says what that can mean. See [the incident runbook](docs/incident-runbook.md).
- **Console**: the Overview has a chart of the error rate over time, as one line over all services that stays as fine with forty services as with one, and the Overview tab of a service that reports requests shows requests, error rate and p95 as three charts. A time without requests is a gap, not 0%.
- **Console**: drag over a chart to zoom the page to that time. The browser's Back button undoes it.

### Changed

- `HM_MAX_SPANS_PER_SECOND` is an average over `HM_SPAN_BURST_SECONDS` (3,600) instead of a limit for each ten seconds. A Collector or an SDK that delivers its queue after an outage no longer loses spans to `span_quota`.
- Metrics and events are kept for the configured days whatever their size. An app's storage share no longer shortens its history, and `409 metric_retention_capacity` is gone.
- `./pulserill.sh` prints the last log lines when PulseRill does not become healthy, and the log says why ClickHouse is unavailable.
- Large request bodies share 16 MiB while they arrive, not counting the first 64 KiB of each. Past it the oldest unfinished body is refused with `503 storage_capacity` and `Retry-After: 1`, and can be sent again unchanged. Before, uploads that never finished could hold several hundred MiB. See [error codes](docs/error-codes.md).
- A request must arrive whole, headers and body, within 10 seconds, and this is now checked every 2 seconds. Late requests get 408; before, a slow one could keep its connection for up to 90 seconds.
- `HEAD` on `/v1/stream` and `/console/stream` answers 404. It opened a stream that nobody read.
- OTLP JSON: a `null` field is read as an absent one, and a number may be quoted with a fraction or an exponent (`"1.5"`, `"1e3"`), as in the protobuf JSON mapping. Such a span, resource or scope was rejected, or the whole request was refused with 400. See [OTLP ingest](docs/otlp.md).
- Alerts and probes with several approved addresses move to the next one when an address refuses or does not accept the connection. Only the first was ever tried. See [security](docs/security.md).
- An alert is retried while its incident is open and for 24 hours after it ends, instead of at most eight times (about two hours), so one raised during a longer receiver outage still arrives.
- `/readyz` answers 503 when no health evaluation has succeeded for two minutes. The [deployment guide](deploy/README.md) now has the step to watch it from another host.
- **A service that stops reporting opens an incident.** When every instance of a service has been silent for about five minutes, an incident opens with the reason `stopped_reporting`; its status stays Unknown ("No heartbeat"), and an alert is sent like for any other incident. A crashed service opened none before. One missing instance of several, a rolling deploy, a scale-in, a short restart and a pause of the collector open none (a nightly run lost in such a pause can count as missed), and neither does a service whose last packet is more than a day old, so the update does not announce services that stopped long ago. If a service that is already Degraded or Down goes silent, its open incident says so. See [the incident runbook](docs/incident-runbook.md#a-service-that-stops-reporting). Check before you update:
  - A job that sends a heartbeat only when it runs needs its schedule as the expected cadence, or an incident opens after a run although nothing is wrong. See [jobs that run once a night](docs/incident-runbook.md#jobs-that-run-once-a-night).
  - An HTTP probe that runs less often than every two minutes (`intervalSeconds` in `HM_PROBES_FILE`, or **Probe interval** in the Console) needs its interval as the expected cadence of the probed service. Without it, a probe every five minutes or less often opens an incident although it succeeds, and that incident stays open.
  - A service set up from an older setup snippet, with one heartbeat at the start and no timer, opens an incident when it has no traffic. Repeat the heartbeat every 60 seconds.
  - Suspend the ingestion of a service you stop on purpose, and turn the alerts off for environments whose services come and go.
  - `status` in alerts and `GET /v1/incidents` can be `Unknown`, and the `reason` of a silent service in the API is `stopped_reporting` instead of `telemetry_stale`.
- A service with fewer than 100 requests in five minutes becomes Degraded when at least five of them, and at least half, failed. It stayed Healthy even when every request failed. The latency threshold still applies from 100 requests on. See [the incident runbook](docs/incident-runbook.md).
- **Requests in OpenTelemetry traces count for health.** The collector counts the server spans sent to `POST /v1/traces` as `http.requests`, `http.errors`, `http.timeouts` and `http.duration`, by method and outcome, for a service that does not send `http.requests` itself. A service that sends only traces shows its error rate and p95 and is Healthy or Degraded instead of "No heartbeat", and an incident opens when its requests fail or are slow. A service that also sends Healthy heartbeats no longer stays Healthy while its traced requests fail. Traces neither hide nor delay that a service stopped reporting, and a service that sends only traces and falls silent opens no incident: add an HTTP probe for that. See [requests, errors and health](docs/otlp.md#requests-errors-and-health). Check before you update:
  - A sampler that keeps failed or slow traces and drops others, such as the OpenTelemetry Collector's tail sampling, makes the error rate too high, and healthy services can open incidents. Count before you sample, or turn the environment's alerts off. A higher error-rate threshold helps only a service with at least 100 received requests in five minutes, fewer than half of them failed.
  - A services credential, which sends traces for several services, now influences their health. See [security](docs/security.md).
  - Each such service takes about four metric series for each request method, up to about 2 MB of disk a day for one method, from the same series ceilings and storage share as sent metrics. They use up no metric points.
- **Incidents count failure and recovery by condition.** Degraded and Down both count as failing, Healthy and Idle both as working. A service that changes between Degraded and Down now opens an incident after its third failing observation, and one that changes between Healthy and Idle now closes it; before, each change of the exact status started the count again. Expect incidents for services that kept failing without one. See [the incident runbook](docs/incident-runbook.md).
- An incident needs repeated evidence of the failure itself: one failing heartbeat no longer opens an incident because other instances kept reporting in the meantime. When one of several instances fails, the incident opens at its third failing heartbeat, as it does for a single instance.
- Suspending a source closes its open incident, shown as "Ingestion suspended" in the incident's timeline. The alert sent is the usual `resolved` one.
- The collector keeps only the newest heartbeat of each instance, the one health is read from. The older ones of an existing database leave a few at a time, within about a day at the default retention.
- `HM_STORAGE_SOFT_MB` counts up to 70% of `HM_STORAGE_HARD_MB`, the most the database file may take; a higher value is lowered to that with a warning at startup. Such an installation gets smaller metric and trace shares; raise the hard budget to keep them. The defaults and the Docker deployment are not affected. See [configuration](docs/configuration.md).
- The guides recommend `compression: "gzip"` when the collector is on another host. The default stays uncompressed.
- The collector takes bursts. 128 requests may wait or run at once instead of 32, ingest waits up to 1.5 seconds for its turn instead of 250 ms, and at most four trace packets are stored at the same time, so heartbeats, metrics and the Console are served in between. When many processes send at once, as after a restart, most of them used to get `503 storage_capacity` and pause. Memory for waiting requests is bounded as before (8 MiB). See [testing and performance](docs/testing-and-performance.md).
- A built-in metric name the collector does not know, from an SDK newer than it, costs only its own entries, reported as `unknown_metric` in `rejectReasons`. The whole packet was refused with 400. See [error codes](docs/error-codes.md).
- An idle collector runs its maintenance every ten seconds instead of every second, and writes about a third as much to the disk. See [storage and retention](docs/storage-retention.md).
- The collector stays smaller under load: a burst of large trace exports peaked at about 260 MB instead of 380 MB in our measurement, for about a tenth more CPU.
- `GET /v1/metrics?aggregate=route` returns the busiest `limit` rows, busiest first, instead of `413 query_series_too_large` when there are more. `bucket` and `resolution` of its rows are the start and length of the window they cover.
- With `downsample=1`, the points of `GET /v1/metrics` start with the slot that holds `from`. That first, partly older slot was left out, up to several hours of a chart. Other reads return the same slots as before.
- **Deployment**: `./pulserill.sh backup` stops PulseRill only while it copies the files and verifies the copy after starting it again. With a 1.4 GB database PulseRill did not answer for about 5 seconds instead of 19. Until it is verified the copy is named `unverified-pulserill-backup-<time>`, and `restore` refuses it; copies left by failed or interrupted backups are not removed automatically. `update` still waits for a verified backup before it changes anything. See [the deployment guide](deploy/README.md#backups).
- OTLP: an `http.target` over 2048 characters keeps up to 2048 characters each of its path and its query, as a protocol v2 span does, instead of 2048 of both together.
- After an alert receiver answers 429 with `Retry-After` in seconds, nothing is sent to it until that time is over, an hour at most. The alert was retried after a minute and others were sent meanwhile.
- Alerts are sent with a `Content-Length` instead of chunked.
- **Failed traces stay longer when an app's trace share is full.** The oldest healthy traces go first, and failed ones from before the recent history may take about 20% of the share, so a rare failure can be looked up until the configured trace hours end instead of disappearing with the healthy traces around it. When failed traces alone take more, the oldest of them go. The history of all traces is up to a fifth shorter in return; the last hour is still never removed. `GET /v1/capacity` reports how far back failed traces go in `traces.failedEffectiveHours`, and the Console shows it beside the trace history kept; `traces.oldestRetainedAt` and `effectiveHours` describe the history that holds every trace. The upgrade (schema 19) rebuilds one index and rewrites no stored trace. See [the trace share](docs/storage-capacity.md#trace-share-and-size-based-trace-retention).
- **SDK**: span names may be any non-empty text, cut at 512 characters. Names with spaces or slashes, such as `load user`, used to be left out silently.
- **SDK**: trace ids start with the second the trace started, so the collector writes to fewer places on disk. Anyone who sees an id can read that second. Sampling is unchanged, and the collector accepts any valid id as before. See [trace ids](docs/distributed-tracing.md#trace-ids).
- **SDK**: the first trace leaves about a second after its first span instead of at the next 15-second flush.
- **SDK**: `rabbitmqConsumer` passes the `null` that amqplib delivers when the broker cancels a consumer on to the handler. In TypeScript, a handler whose message parameter has no type annotation must now handle `null`; one annotated with a message type compiles as before. See [RabbitMQ](docs/rabbitmq.md).
- **SDK**: the package has what npm needs to publish it (description, repository, public access), its README links to the documentation, and the release check compares the archive's files with its sources.
- **Console**: trace pages and the Traces tab of a service show the end of a shortened trace id, not its start.
- **Console**: the services tables and the head of a service's page say that their error rate and p95 cover the last five minutes, whatever range is selected.
- **Console**: the change of a counter against the previous period is grey: more requests are neither better nor worse. Counters of errors, timeouts and failures stay red when they rise.
- **Console**: every time is shown in your local time zone on the 24-hour clock. The tooltips of charts, data tables, the status history, incidents and traces also name the zone. Charts and the status history were in UTC while the rest was local, so an incident could not be matched to a chart. See [testing](console/docs/testing.md).
- **Console**: a signed-in user may make 600 API requests a minute instead of 300, and pages and static files count against a budget of their own. Requests without a session keep 300 a minute per address. See [authentication](console/docs/authentication.md).
- **Console**: signing in opens the page that was asked for, also after a session expired. It always opened the Overview, so a link from an alert was lost. After **Sign out** the next sign-in still starts at the Overview.
- **Console**: the Overview lists services with a problem first and at most ten, with "All services" for the rest. The Services page still lists them all.
- **Console**: a service that sends only traces shows "Receiving traces" instead of "Awaiting SDK", and its page says that the requests come from traces.

### Fixed

- The collector could stop serving reads and ingest (`503 storage_capacity` or `storage_not_started`) until a restart, because some requests never gave their storage slot back. Slots now return however a request ends.
- The collector no longer exits when clients reset their connections while their requests are being accepted.
- The collector no longer stops after a long storage stall, or when `HM_MAX_CONNECTIONS` is low and many requests or streams are open. The storage worker closed connections the collector was still using, which looked like a lost worker. `HM_MAX_CONNECTIONS` now applies only to connections from outside.
- A live stream whose client left before it opened is closed at once. It kept one of the credential's stream places for about five minutes.
- Live streams and OTLP exports are recognised however their path is percent-encoded, so their limits and error formats always apply.
- Alerts (`HM_ALERT_URL`) and probes (`HM_PROBES_FILE`) whose URL has a host name never connected on Node.js 24: alerts were not delivered and such a probe reported Down. Only URLs with an IP address worked.
- Alerts of an app with alerts turned off, or at its cap of five a minute, no longer hold up the alerts of every other app. The newest alert goes first, and `resolved` is sent only after the alerts before it.
- Configuring an alert receiver no longer sends every old incident first: only incidents that are still open, or ended less than a day ago and were queued for a receiver, are sent. Turning alerts off for an environment finishes its pending alerts; they are not sent when alerts are turned on again.
- Every configured HTTP probe runs at its interval. With more than eight 60-second probes, the last ones in the file never ran.
- An incident keeps its cause while the service recovers; the reason of the first good heartbeat ("connected") no longer replaces it.
- After the host's clock was turned back, health follows the current heartbeats and metrics instead of those dated in the future, and retention, checkpoints and the expiry of the pre-upgrade copy keep running.
- With a soft storage budget close to the hard one, the database could fill up before eviction began, and then refused every write, heartbeats too.
- Callers that read a large answer slowly no longer hold the storage slots, which refused every other request with 503 meanwhile. Eight answers of any size can be read at once, and more as long as they stay within 128 MiB together; past that the oldest is cut off.
- After the storage budget was lowered below the size of the database, or an upgrade freed much of it, free space returns to the disk within minutes instead of hours, and spans are accepted again. A slow disk still takes longer, so that requests are answered meanwhile. See [storage and retention](docs/storage-retention.md).
- On Node 24.12 to 24.15, a connection that closed while several of its requests were waiting for their answers left their bodies and answers in memory, and stopping the collector then took five seconds. The Docker image uses a newer Node and was not affected.
- A range whose finest metric rows had been evicted because the app's share was full came back empty or cut short, although its five-minute or hourly rows were still there. Charts and totals now use the finest rows that reach back to its start. See [storage capacity](docs/storage-capacity.md).
- Reading a chart of many services takes much less CPU: with 40 services of five routes, a read of the last hour about a sixth, one of the last 24 hours about half.
- **Deployment**: `./pulserill.sh backup` interrupted while PulseRill was stopping, stopped or being started again (Ctrl-C, also pressed repeatedly, or a lost SSH session) could leave it stopped without a message. It now starts PulseRill again and says so.
- **Deployment**: `./pulserill.sh install` no longer recreates a running PulseRill while the verification of an interrupted backup is still running.
- HTTP probes keep their interval after the collector's clock is turned back. They used to stop until the old time returned.
- The collector no longer exits when an alert or an HTTP probe is due while its host has no route to the pinned address. The attempt fails and is retried.
- The web framework guide's Next.js client and the worker guide now repeat the heartbeat. A service that copied them read Unknown. If you did, send it every 60 seconds.
- **SDK**: a cancelled RabbitMQ consumer, a BullMQ worker whose error handler removed itself, or a process out of file descriptors could make the SDK throw into the host process.
- **SDK**: a wall-clock correction could stop export for as long as the step, or expire the whole queue. Retries, packet ages and queue probe intervals now use the monotonic clock.
- **SDK**: a request whose client left before the middleware ran was not recorded and stayed in `http.active` for good.
- **SDK**: `AbortSignal.timeout()` errors and the network errors `fetch` wraps are now classified as `timeout` or `unavailable` instead of `failed`, and so are failures of `spanSync()`, which also records RabbitMQ publishes.
- **SDK**: `request()` returns whatever the handler returned, or rethrows its error, also when that is not a `Response`; such a request counts as failed.
- **SDK**: changing an attributes object after a span ended no longer changes the span.
- **SDK**: past 10,000 recent trace ids, each new trace no longer rescans the list of tracked ids.
- **SDK**: metrics that a collector drops because it does not know them are reported through `onError` as `unknown_metric`, not as the generic `metric_rejected`.
- **Console**: requests, errors, error rate, throughput and percentiles of a range could be far too low, more so with more services: with 40 services, "last hour" could show a third of the requests. They were added up from chart points, which get coarser with every service and left out the start of the range. They now come from `total`, all cover the same time, and say so when that differs from the range by 2% (and at least a minute) or more: "Recorded since …" when history starts later, "Recorded from … to …" when only coarser rows are left.
- **Console**: "vs previous" showed a change for constant traffic, such as -66% for an hour of 40 services. It now compares two whole periods of the same length, names them in its tooltip, and is not shown when there is no history for both.
- **Console**: the route table of the Performance page failed with more than 100 services and routes. It lists the 100 busiest and says so: "Top 100 of 240 by volume". Requests without a route are listed as "No route" instead of a blank name.
- **Console**: a range shorter than an hour of which only hourly data is left showed "No data" although there was some.
- **Console**: the generated SDK setup sent one heartbeat, so a service that used it read Unknown after about two minutes and got no health alerts. It now reports every 60 seconds for every source type, a database by probing it again; so do the orders example and the Next.js client in the [quickstart](docs/quickstart.md). If you pasted the earlier setup, add the timer: `setInterval(report, 60000).unref()`, where `report` sends your heartbeat.
- **Console**: loading or reloading a page in the browser read all its data twice within a second.
- **Console**: a tooltip in an application's environment list was always open and covered the environment's name.
- **Console**: the names of the services in a trace's summary were printed over each other. Up to three names wrap; more are shown as a number, with all names in the timeline's legend.
- **Console**: a long metric name in the Performance page's summary was cut off on a phone.
- **Console**: the Overview no longer jumps while it loads. Its layout shift was up to 0.7 on a desktop screen and 0.8 on a phone; it is now below 0.02, also when the history starts inside the time range.
- **Console**: a single value between two times without data was missing in a chart. It is drawn as a point.
- **Console**: the "Custom range" dialog refused the time range of a link that reaches past now.

### Security

- Fastify 5.12.10 and Node.js 24.24.0 in the container image, with their security fixes.
- A small trace packet with a long attribute value could keep the storage thread busy for tens of seconds while the value was checked for secrets. The check now takes time proportional to the text and is no longer slowed down by malformed percent escapes in URL queries.
- OTLP traces: a secret that crossed the stored length of a name, status message or attribute value was cut before it was recognized, and its start was stored in clear. Long texts are now redacted before they are cut. Protocol v2 packets, which the PulseRill SDK sends, were not affected. Spans already stored are not changed; they leave with trace retention.
- OTLP traces: a credential in JSON text inside a key-value list or mixed array (`{"password":...}` as a string item) was stored in clear. It is now redacted.
- User info in a whole URL in `http.target` or `url.path` is redacted also when a query follows it.
- Long attribute values and list items in OTLP exports are redacted fewer times, so a small compressed export can no longer keep the storage thread busy for as long. A long value of a span, event or link is now redacted exactly as in a protocol v2 span.
- When several URLs follow each other without whitespace, in a list (`redis://user:pass@a,redis://user:pass@b`), in compact JSON or unencoded in a parameter of another URL (also in `url.query` and `http.target`), the credentials of each are redacted, on both ingest paths. All but the first one's could be stored in clear. See [OTLP ingest](docs/otlp.md#what-is-stored).
- In JSON text a URL or an argument no longer hides the credentials of the members after it, and in complete JSON it no longer takes those members along with its own credential. The value of a credential-named member is redacted when it is a list (`{"set-cookie":["..."]}`) or cut short, too; both were stored in clear.
- A password with an `@` in a URL (`redis://user:pa@ss@host`) is redacted whole. The part after its first `@` was stored in clear.
- JSON Web Tokens in `url.query` and in the query of `http.target` are redacted as in every other text. They were stored in clear.
- The value of a credential-named `name=value` in a span or event name (`password=...`) is redacted like that of `--password=...`. It was stored in clear. Harmless values such as `page_token=2` are replaced in names too; other texts keep theirs. A name should still not contain secrets. See [OTLP ingest](docs/otlp.md#what-is-stored).

## [1.0.0] - 2026-12-23

First public release, under the Apache License 2.0. It contains SDK version 1.0.8.

### Added

- **Collector**: a single-process Fastify service that stores metrics, heartbeats, events and traces in SQLite (WAL), with scoped credentials, bounded admission, retention, incidents and HTTPS alerts. See [architecture](docs/architecture.md) and [configuration](docs/configuration.md).
- **Traces**: whole-trace sampling and quotas with every drop counted by reason, on the OpenTelemetry span model with W3C Trace Context. See [distributed tracing](docs/distributed-tracing.md).
- **OTLP/HTTP trace ingest** for OpenTelemetry SDKs and the Collector, as protobuf or JSON. See [OTLP ingest](docs/otlp.md).
- **Node.js SDK** (`@pulserill/sdk`) with no runtime dependencies: middleware for Express, Connect and `node:http`, Next.js route handlers, `fetch`, custom metrics and signed trace trust. Signed trust works behind a proxy (`publicUrl`), trace packets can be gzipped (`compression`), and lost spans are counted by reason (`stats().droppedSpans`). See [the SDK guide](docs/typescript-sdk.md) and [web frameworks](docs/web-frameworks.md).
- **Integrations**: MySQL, PostgreSQL, ClickHouse and Redis [adapters](docs/adapters.md), [RabbitMQ](docs/rabbitmq.md), [BullMQ](docs/bullmq.md) and [generic jobs](docs/jobs-and-trace-metadata.md).
- **Console**: the web UI, with password and TOTP sign-in, Owner, Admin and Viewer roles, service onboarding and audited settings. See [the Console README](console/README.md).
- **Deployment**: one container image behind Caddy, with verified offline backup, upgrade and rollback. See [the deployment guide](deploy/README.md).

### Known issues

- The SDK overhead release gate is not met. In the last counted run, after the SDK optimizations, the metrics profile cost about 1.9 µs of CPU per operation against a 1.5 µs budget with a healthy collector, and 2.1-2.6 µs with an unreachable or unresponsive one. See [the benchmark](bench/overhead/README.md).
- At a sample rate of 1.0 a busy service can exceed the collector's default span quota, and spans past it are dropped. Lower `sampleRate` or raise `HM_MAX_SPANS_PER_SECOND`.
- There is no log ingestion; PulseRill handles metrics, events and traces.
- The SDK is not published on npm. Build and install it from the repository or a release archive.
