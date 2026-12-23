# PulseRill architecture

Status: implemented. See [testing](testing-and-performance.md) for how local and native qualification are run.

The collector owns its private HTTP server and local SQLite database. Sources publish measurements over authenticated HTTP; the collector never imports application code. A dashboard gateway owns end-user authentication and sends scoped server credentials. No business request waits for a monitoring flush, probe or storage write.

```mermaid
flowchart LR
  Sources[Applications / workers] -->|Bounded async HTTP batches| Collector[Fastify collector]
  Probes[Operator provisioned read-only probes] --> Collector
  Collector --> SQLite[(Local SQLite WAL)]
  Collector -->|Coalesced SSE changes| Gateway[Authenticated dashboard gateway]
  Gateway --> Dashboard[Console UI]
  Collector -->|Durable attempts| Alerts[Independent HTTPS alert receiver]
```

## Decisions

Fastify 5.12.5 provides schema validation, serialization, hooks, Pino, graceful shutdown and injection testing with few dependencies. Express would require separate validation and structured-logging conventions; Hono's fetch interface is attractive but Fastify fits the standalone Node server lifecycle and bounded request controls. No framework runs in a source application's request critical path.

SQLite fits indexed bounded operational history with one writer. JSONL needs indexes, rewrite/retention machinery and transactional incident/audit handling. DuckDB is optimized for analytical workloads, not this small mixed operational writer. Dedicated metric servers add deployment costs that this capacity envelope does not justify. SQLite WAL must remain on local storage, owned by one collector, never a shared network mount.

better-sqlite3 13.0.3 supports Node >=22, prepared statements, transactions and incremental online backup. Node 24.21 built-in SQLite has backup support and avoids a native install, but its API remains Stability 1.2 (release candidate); better-sqlite3's mature API is selected. The native artifact must be verified by npm ci and a smoke test in the target deployment (`scripts/release-check.sh` loads it inside the image). FULL synchronous durability is selected for all commits to keep incident and audit guarantees straightforward; benchmark before increasing capacity. A storage worker is added only if measured collector stalls justify it.

Initial enforced limits: 10 applications, 100 total services, 8 active instance/boot pairs per service, 200 series per service, 2,000 per app, 200 metrics and 256 KiB per request (1 MiB for trace packets), 120 requests/minute/credential, 6,000 new traces/minute/app, 2,000 spans/trace (the SDK itself keeps at most `maxSpansPerTrace`, default 1,000, per trace id in each process), a root-to-leaf chain of 128 spans (`HM_MAX_TRACE_DEPTH`), 50 SSE clients, 1,000 query points and 180-day queries. These are engineering bounds; they are not measured production capacity. Metric retention targets: minute 7d, five-minute 30d, hour 180d; traces 48h; events 14d; resolved incidents 180d; protected audit at least 365d. Soft/hard directory budgets default to 512/768 MiB.

Histograms merge bucket counts and sums; percentiles are estimates from bucket distributions, never averages of percentiles. Missing intervals remain absent. Source counters are interval deltas, so restarts cannot roll back a global monotonic counter. Each endpoint's batch identity includes application, environment, service, instance, boot, sequence and kind. Receipt and source time are separate. Retries are idempotent and mismatched replays are rejected. A bounded late-arrival window updates all retained resolutions in the same transaction.

W3C Trace Context is validated and, by default, continued with the parent's sampled flag; routes marked `publicEndpoint` link it and start a new root instead (see [trace trust](trace-trust.md)). Detailed attributes are allowlisted and identifiers/labels are bounded. Sampling and drops are visible; incomplete traces remain incomplete. Queue observations describe existing queue capabilities and never claim or execute source jobs.

Deployment bounds dominate persisted scoped admin settings. Admin changes use revisions and trusted HMAC actor assertions, with old/new safe values and reasons committed to audit. Network targets and credentials are operator-only. Read and ingest credentials are distinct; there is no self-registration API. Credentials store only hashed verifiers and may be rotated/revoked.

The collector can observe source outages while a monitored application is down. A same-host collector cannot detect its host's total outage while stopped; an independently hosted uptime service must watch collector /healthz and /readyz. External alert delivery is at least once and requires receiver idempotency. Source buffers are finite and may drop telemetry during a prolonged outage; application requests remain independent.

## Official references

- [Fastify validation](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/), [hooks](https://fastify.dev/docs/latest/Reference/Hooks/), [server limits](https://fastify.dev/docs/latest/Reference/Server/), [TypeScript](https://fastify.dev/docs/latest/Reference/TypeScript/), [logging](https://fastify.dev/docs/latest/Reference/Logging/)
- [SQLite WAL](https://www.sqlite.org/wal.html), [pragmas and durability](https://www.sqlite.org/pragma.html), [backup](https://www.sqlite.org/backup.html)
- [better-sqlite3 API](https://raw.githubusercontent.com/WiseLibs/better-sqlite3/master/docs/api.md), [Node 24 SQLite maturity](https://raw.githubusercontent.com/nodejs/node/v24.21.0/doc/api/sqlite.md)
- [AsyncLocalStorage](https://nodejs.org/download/release/v24.21.0/docs/api/async_context.html), [performance APIs](https://nodejs.org/docs/latest-v24.x/api/perf_hooks.html)
- [W3C Trace Context](https://www.w3.org/TR/trace-context/), [SRE monitoring](https://sre.google/sre-book/monitoring-distributed-systems/)
- [MySQL 8.4 digests](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-statement-digests.html), [PostgreSQL monitoring](https://www.postgresql.org/docs/current/monitoring.html), [pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html)
- [ClickHouse metrics](https://clickhouse.com/docs/reference/system-tables/metrics), [asynchronous metrics](https://clickhouse.com/docs/reference/system-tables/asynchronous_metrics), [query log](https://clickhouse.com/docs/reference/system-tables/query_log)
- [Redis INFO](https://redis.io/docs/latest/commands/info/), [node-redis connections](https://redis.io/docs/latest/develop/clients/nodejs/connect/)

Next.js (checked with 16.3.8): `register` initializes process timers. Next's `onRequestError` hook does not measure successful responses, so explicit handler wrappers record success and failure timing. Long-lived SSE is excluded from short-request latency.
