# PulseRill documentation

Guides and reference for running PulseRill, a self-hosted observability server, and for sending it metrics, events and traces. New here? Follow the [quickstart](quickstart.md). PulseRill does not take logs, OpenTelemetry metrics or OTLP over gRPC.

## Set up a server

- [ClickHouse storage](clickhouse.md), [scale-out](scale-out.md), [cold storage](cold-tier.md) and [tail sampling](tail-sampling.md)
- [Quickstart](quickstart.md): from an empty Linux host to a first trace
- [Self-hosting with Docker Compose](../deploy/README.md): requirements, sizing, backup, update, rollback and restore
- [Deployment](deployment.md): running under systemd without Docker
- [Configuration](configuration.md): environment variables and audited settings
- [Security](security.md): tokens, scopes, privacy and network controls

## Monitor Node.js services

- [Node.js monitoring](nodejs-monitoring.md): SDK or OpenTelemetry, and a complete small service
- [Express, Fastify, Next.js and Node HTTP](web-frameworks.md)
- [Node.js and TypeScript SDK reference](typescript-sdk.md)
- [Custom metrics](custom-metrics.md)

## OpenTelemetry and tracing

- [OpenTelemetry tracing walkthrough](opentelemetry-tracing.md): an Express app with OpenTelemetry's own packages
- [OTLP reference](otlp.md): Python, Java, Go, the Collector, limits and responses
- [Distributed tracing](distributed-tracing.md): sampling, propagation, span names and attributes
- [Trace trust](trace-trust.md): incoming trace context, public endpoints and signed proofs
- [Temporary diagnostic sampling](diagnostic-sampling.md)

## Databases, queues and jobs

- [Database and Redis checks](adapters.md): [MySQL](mysql-adapter.md), [PostgreSQL](postgresql-adapter.md), [ClickHouse](clickhouse-adapter.md), [Redis](redis-adapter.md)
- [RabbitMQ](rabbitmq.md) and [BullMQ](bullmq.md)
- [Existing workers and queues](workers-and-queues.md), and the [worker, job and trace guides](workers-and-tracing.md) at a glance
- [Jobs and trace metadata](jobs-and-trace-metadata.md)
- [Queue snapshots and APIs](queues.md)

## Operate

- [Health, incidents and alerts](incident-runbook.md)
- [Storage, budgets and recovery](storage-retention.md) and the [capacity API](storage-capacity.md)
- [Upgrade and recovery](upgrade-and-recovery.md)
- [Registration and credentials over the API](online-management.md)
- [Console guides](../console/README.md#guides): sign-in, onboarding, credentials and troubleshooting

## API

- [HTTP API reference](api-reference.md) and [OpenAPI document](openapi.json)
- [HTTP integration from any language](http-integration.md)
- [Error codes](error-codes.md)

## Project

- [Architecture](architecture.md)
- [Testing and performance](testing-and-performance.md), [ClickHouse qualification](clickhouse-qualification.md) and [the qualification record](qualification-record.md): what ran, and with what result
- [Contributing](../CONTRIBUTING.md), [making a release](releasing.md) and the [changelog](../CHANGELOG.md)
