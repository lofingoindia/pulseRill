# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
