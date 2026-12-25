# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Contains SDK version 1.1.0.

### Added

- The Console says when no alert receiver is configured, in Settings and on the incident page, and names what became of each alert: pending, accepted, to be retried, or not sent and why. `GET /v1/settings` and `GET /v1/incidents/:id` carry `externalAlertsConfigured`, and an alert's `outcome` has the new values `expired`, `muted`, `no_receiver` and `not_announced`. See [the runbook](docs/incident-runbook.md).
- **SDK**: `stats().droppedSpans.invalid` also counts spans with an empty name or an unknown kind, and the SDK says so once, through `onError` (`span_refused`) or as a `PULSERILL_SDK_SPAN` warning. See [the SDK guide](docs/typescript-sdk.md).
- A tested [Fastify section](docs/web-frameworks.md#fastify): one `onRequest` hook names requests by the route Fastify matched.

### Changed

- Large request bodies share 16 MiB while they arrive, not counting the first 64 KiB of each. Past it the oldest unfinished body is refused with `503 storage_capacity` and `Retry-After: 1`, and can be sent again unchanged. Before, uploads that never finished could hold several hundred MiB. See [error codes](docs/error-codes.md).
- A request must arrive whole, headers and body, within 10 seconds, and this is now checked every 2 seconds. Late requests get 408; before, a slow one could keep its connection for up to 90 seconds.
- `HEAD` on `/v1/stream` and `/console/stream` answers 404. It opened a stream that nobody read.
- OTLP JSON: a `null` field is read as an absent one, and a number may be quoted with a fraction or an exponent (`"1.5"`, `"1e3"`), as in the protobuf JSON mapping. Such a span, resource or scope was rejected, or the whole request was refused with 400. See [OTLP ingest](docs/otlp.md).
- Alerts and probes with several approved addresses move to the next one when an address refuses or does not accept the connection. Only the first was ever tried. See [security](docs/security.md).
- An alert is retried while its incident is open and for 24 hours after it ends, instead of at most eight times (about two hours), so one raised during a longer receiver outage still arrives.
- `/readyz` answers 503 when no health evaluation has succeeded for two minutes. The [deployment guide](deploy/README.md) now has the step to watch it from another host.
- **Incidents count failure and recovery by condition.** Degraded and Down both count as failing, Healthy and Idle both as working. A service that changes between Degraded and Down now opens an incident after its third failing observation, and one that changes between Healthy and Idle now closes it; before, each change of the exact status started the count again. Expect incidents for services that kept failing without one. See [the incident runbook](docs/incident-runbook.md).
- An incident needs repeated evidence of the failure itself: one failing heartbeat no longer opens an incident because other instances kept reporting in the meantime. When one of several instances fails, the incident opens at its third failing heartbeat, as it does for a single instance.
- Suspending a source closes its open incident, shown as "Ingestion suspended" in the incident's timeline. The alert sent is the usual `resolved` one.
- The collector keeps only the newest heartbeat of each instance, the one health is read from. The older ones of an existing database leave a few at a time, within about a day at the default retention.
- `HM_STORAGE_SOFT_MB` counts up to 70% of `HM_STORAGE_HARD_MB`, the most the database file may take; a higher value is lowered to that with a warning at startup. Such an installation gets smaller metric and trace shares; raise the hard budget to keep them. The defaults and the Docker deployment are not affected. See [configuration](docs/configuration.md).
- **SDK**: span names may be any non-empty text, cut at 512 characters. Names with spaces or slashes, such as `load user`, used to be left out silently.
- **SDK**: trace ids start with the second the trace started, so the collector writes to fewer places on disk. Anyone who sees an id can read that second. Sampling is unchanged, and the collector accepts any valid id as before. See [trace ids](docs/distributed-tracing.md#trace-ids).
- **SDK**: the first trace leaves about a second after its first span instead of at the next 15-second flush.
- **SDK**: `rabbitmqConsumer` passes the `null` that amqplib delivers when the broker cancels a consumer on to the handler. In TypeScript, a handler whose message parameter has no type annotation must now handle `null`; one annotated with a message type compiles as before. See [RabbitMQ](docs/rabbitmq.md).
- **Console**: trace pages show the end of a shortened trace id, not its start.
- The guides recommend `compression: "gzip"` when the collector is on another host. The default stays uncompressed.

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
- **SDK**: a cancelled RabbitMQ consumer, a BullMQ worker whose error handler removed itself, or a process out of file descriptors could make the SDK throw into the host process.
- **SDK**: a wall-clock correction could stop export for as long as the step, or expire the whole queue. Retries, packet ages and queue probe intervals now use the monotonic clock.
- **SDK**: a request whose client left before the middleware ran was not recorded and stayed in `http.active` for good.
- **SDK**: `AbortSignal.timeout()` errors and the network errors `fetch` wraps are now classified as `timeout` or `unavailable` instead of `failed`, and so are failures of `spanSync()`, which also records RabbitMQ publishes.
- **SDK**: `request()` returns whatever the handler returned, or rethrows its error, also when that is not a `Response`; such a request counts as failed.
- **SDK**: changing an attributes object after a span ended no longer changes the span.
- **SDK**: past 10,000 recent trace ids, each new trace no longer rescans the list of tracked ids.

### Security

- Fastify 5.12.10 and Node.js 24.24.0 in the container image, with their security fixes.
- A small trace packet with a long attribute value could keep the storage thread busy for tens of seconds while the value was checked for secrets. The check now takes time proportional to the text and is no longer slowed down by malformed percent escapes in URL queries.
- OTLP traces: a secret that crossed the stored length of a name, status message or attribute value was cut before it was recognized, and its start was stored in clear. Long texts are now redacted before they are cut. Protocol v2 packets, which the PulseRill SDK sends, were not affected. Spans already stored are not changed; they leave with trace retention.
- OTLP traces: a credential in JSON text inside a key-value list or mixed array (`{"password":...}` as a string item) was stored in clear. It is now redacted.
- User info in a whole URL in `http.target` or `url.path` is redacted also when a query follows it.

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
