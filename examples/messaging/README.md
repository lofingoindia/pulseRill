# Restaurant and Hotel messaging examples

These small, independent Node.js applications show how an existing application can use the separately packaged SDK. There is no frontend. The native qualification below runs them against real RabbitMQ and Redis engines; functional qualification does not establish performance or production capacity.

| Application | Actual work                                                                              | Observed services                               | Logical queue          |
| ----------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------------------- |
| Restaurant  | authenticated HTTP → RabbitMQ confirm → consumer → application SQLite commit → owner ACK | `restaurant-demo/demo/http-api`, `queue-worker` | `rabbitmq/orders/demo` |
| Hotel       | authenticated HTTP → BullMQ add → regular or delayed worker → application SQLite commit  | `hotel-demo/demo/http-api`, `queue-worker`      | `bullmq/checkins`      |

The Restaurant's `demo` vhost label is a reviewed logical alias; the AMQP URL selects the actual vhost. Raw broker names and the eight-hex run ID do not become metric labels. The Hotel uses a run-owned BullMQ Redis prefix. Both applications use a separate business UUID for durable idempotency; trace identifiers never control business results.

## Install and run

Use Node 24 (qualified runtime 24.21.0) to build from the repository root; the examples themselves run on Node 22.13 and later. From the repository root:

```sh
npm run build:sdk
npm ci --prefix examples/messaging --no-audit --no-fund
```

The locked examples use `file:../../sdk` for local development. To prove independence from the repository, copy this directory outside the repository and replace that dependency with the locally packed SDK:

```sh
npm pack ./sdk
# In the copied example directory, install the returned absolute .tgz path.
npm install /absolute/path/to/pulserill-sdk-<version>.tgz --save-exact --no-audit --no-fund
```

The example's native broker drivers belong to the application. The base SDK has no mandatory RabbitMQ, BullMQ or Redis runtime dependency. The detached native harness still needs this repository's test fixtures, but `run.mjs` and the two application factories do not.

Use a disposable loopback RabbitMQ/Redis instance with private credentials. The examples deliberately reject remote brokers. The native test fixtures are described in [RabbitMQ](../../docs/rabbitmq.md) and [BullMQ](../../docs/bullmq.md). Do not point the examples at production queues. Each distinct `DEMO_RUN_ID` creates its own queue/prefix and application data directory.

Configure environment variables in the example's ignored `.env` (see [.env.example](.env.example)), or in your shell. At minimum, set `DEMO_RUN_ID` to eight lowercase hex characters, `DEMO_API_KEY` to a randomly generated secret of at least 32 bytes, and the appropriate broker URL. With the collector disabled, monitoring credentials are unnecessary:

```sh
export DEMO_RUN_ID="$(openssl rand -hex 4)"
export DEMO_API_KEY="$(openssl rand -hex 32)"
export DEMO_PORT=8089
export MONITOR_ENABLED=0
# Set DEMO_AMQP_URL privately to your disposable RabbitMQ URL.
npm --prefix examples/messaging run restaurant
```

Run the Hotel in another shell, with a separate run ID/API key, `DEMO_PORT=8090`, `DEMO_REDIS_URL` set privately, and `npm --prefix examples/messaging run hotel`. A successful startup prints only its kind, HTTP URL and whether monitoring is configured. It does not print credentials. Ctrl+C closes only application-owned HTTP/channel/worker connections; the application does not stop the broker or delete queues/data.

## Exercise real work

All application endpoints require `Authorization: Bearer DEMO_API_KEY`. These credentials authorize this fake application's own work; monitoring credentials grant no business authority. For the Restaurant, use the shell holding its API key:

```sh
id="$(node -e "console.log(crypto.randomUUID())")"
curl -sS -X POST http://127.0.0.1:8089/orders \
  -H "Authorization: Bearer $DEMO_API_KEY" -H 'Content-Type: application/json' \
  -d "{\"id\":\"$id\"}"
curl -sS "http://127.0.0.1:8089/orders/$id" -H "Authorization: Bearer $DEMO_API_KEY"
```

POST returns 202 only after native publisher confirmation (Restaurant) or real queue acceptance (Hotel). GET returns 404 `unobserved` until the application database actually contains the completed work, then 200 `completed`. Acceptance is not completion. A publisher timeout is uncertain: the message might still arrive; inspect completion and reuse the same business ID if your own policy retries. These examples never retry or requeue from monitor code.

For the Hotel, POST `/checkins` with `{ "id": "a-new-uuid", "delayMs": 600 }`, then GET `/checkins/{id}`. The owner sets `attempts: 1`; BullMQ owns eligibility, claiming, completion and retained-job cleanup. The examples cap delay at ten seconds. Repeat a POST with the same UUID to exercise the application's `INSERT OR IGNORE` idempotency. Work is stored under `.local/monitor-messaging/<kind>-<run-id>/business.sqlite`, relative to the process working directory. Reusing a run ID reuses its queue and durable business file.

GET `/health` is authenticated and reports actual owner-observed accepting state. Missing auth returns 401; malformed/extra input returns 400; bodies larger than 4 KiB return 413; more than eight in-flight producers or an observed unavailable business dependency returns 503. This is a fake workload with synchronous, application-owned Node SQLite; substitute your existing database/domain operations in a real application. The SDK neither creates nor owns that database. [Node 24.21 SQLite documentation](https://github.com/nodejs/node/blob/v24.21.0/doc/api/sqlite.md) describes its synchronous API and release-candidate status.

## Enable monitoring through the running admin API

Use [online management](../../docs/online-management.md) and [API reference](../../docs/api-reference.md) to create the two application/environment scopes and register each of the four reviewed services from [sources.json](sources.json). Register each application's `queue-worker` before its `http-api`, which declares that dependency; the file preserves that order. A service registration is the `registration` object in a signed `POST /v1/registrations` mutation; use its current revision and a meaningful audit reason. Initial privileged credential bootstrap is the only offline step. Normal onboarding, issuance, rotation and revocation use the running collector.

Issue one ingest token per service through signed `POST /v1/credentials`. Keep read/admin/actor credentials out of these applications. Configure:

- `MONITOR_ENABLED=1`, `MONITOR_URL` (default collector port is 4187).
- `MONITOR_API_TOKEN` for `http-api`, `MONITOR_WORKER_TOKEN` for `queue-worker`, in the matching `<kind>-demo/demo` scope.
- A separate private `MONITOR_MESSAGE_KEY` shared only by this application's producer/consumer. It is a trace trust key, distinct from all API/collector tokens. If omitted, a random per-process key is used, so queued proofs from an earlier process are untrusted after restart; business processing continues.

Both clients retain an ordinary sampling ceiling of 0.01. An HTTP request without a `traceparent` starts a fresh root; a valid `traceparent` is continued and its sampled flag followed (set [`publicEndpoint`](../../docs/trace-trust.md) for untrusted callers); signed queue metadata is bound to app/environment/recipient/engine/queue/vhost; each execution creates a fresh worker root with a source-reported producer link. Database operations become children when their parent is retained. No customer body, UUID, SQL, SQL parameter or credential is exported. The aliases/stage names are fixed and reviewed before integration.

The CLI sends source heartbeats every 30 seconds from its owner-observed transport state. Passive lifecycle counters cover native publishing/processing/ACKs and timing; the source registration advertises **no backlog-probe capabilities**. Queue current APIs therefore show unobserved backlog coverage, rather than fabricated zero depth. Add a separate, permission-limited bounded [RabbitMQ](../../docs/rabbitmq.md) or [BullMQ](../../docs/bullmq.md) probe only when your integration needs and supports it.

Query each scope with its separate read token through `/v1/metrics`, `/v1/traces` and `/v1/traces/{id}`. The [queue API](../../docs/queues.md) explains lifecycle history versus latest capability snapshots. Credentials for the Restaurant cannot read Hotel telemetry. For collector downtime, keep these applications running, stop only your owned test collector, submit new work and verify database completion; requests and workers never flush or wait for monitoring transport.

## Reproduce native qualification

From the repository root, on Linux with Docker (for RabbitMQ) and `redis-server` on `PATH` (or `REDIS_SERVER_PATH` set to the executable; exactly Redis 8.0.5):

```sh
npm run build
npm run qualify:messaging
```

The run goes through `scripts/run-qualification.sh`, which enforces a fixed 1,200-second deadline, removes its fresh fixture directory and writes the report to `.local/qualification/messaging.json` (set `PULSERILL_QA_EVIDENCE` for another directory). The npm script takes no other options.

The harness starts its own loopback collector, native RabbitMQ and native Redis. It tests both applications with monitoring disabled, enabled, an actually stopped collector and an owned HTTP endpoint that accepts requests without responding; native completion/idempotency, authorization/input bounds, delayed/regular eligibility, historical ingestion, producer links/database children, telemetry privacy and cross-application denial. It checks actual engine versions, closes owned connections/processes, and writes safe evidence with source hashes. Synthetic business data remains in ignored run-owned directories. The enabled runs send their requests with a caller's sampled `traceparent`, which is followed at any ceiling, so trace evidence is retained at the unchanged 0.01; it is never performance evidence or a measured sampling rate.

These bounded demonstration applications stop accepting work on owner-observed broker errors and intentionally have no application reconnect policy. Production reconnects, durable retry/dead-letter policy, database migration, business retention and process topology belong to the integrating application. Native fault/recovery coverage of the adapters is described in the [RabbitMQ](../../docs/rabbitmq.md) and [BullMQ](../../docs/bullmq.md) guides; sustained multi-application source performance is a separate gate.
