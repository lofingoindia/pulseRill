# Service registration and SDK onboarding

## Normal flow

1. Owner opens Applications and creates the application and environment through audited collector registration APIs.
2. Open Services in that app/environment and choose Add service. The first form asks only Service name and optional Description.
3. Review a bounded integration profile in step two: Node API, worker, MySQL, PostgreSQL, ClickHouse, Redis, RabbitMQ, BullMQ or existing jobs.
4. API profiles accept up to 100 approved route templates, matching the existing collector's per-label cap. Ordinary integrations keep reviewed method/outcome defaults. Optional Advanced registration adds approved built-in metric checkboxes, reviewed label arrays, dependencies, cadence, queue tuples and diagnostic allowlists. Labels replace profile defaults. The route-template field is optional: the collector accepts any schema-valid value of the built-in labels (route, method, outcome and the rest) without registration, bounded by the series ceilings, so listed routes only describe the service in the Console. Messaging profiles require a reviewed queue alias, role and optional RabbitMQ namespace. Raw customer IDs, credentials and provider bodies are disallowed. Queue/diagnostic structures use JSON to preserve the existing bounded collector contract; blank preserves defaults and explicit empty arrays remove optional queue tuples.
5. Review the complete registration, then create the real registered service and generate its source-scoped ingest key. Copy its one-time environment configuration into the source's secure server environment. The simple initial Service name/optional Description form remains unchanged. Service Settings supports subsequent reviewed metric/label/dependency/queue/capability edits with the current revision and audit reason; permission and conflict errors are displayed without an automatic retry.
6. Build/install the private SDK archive, wrap the owner handler, report measured heartbeats, flush and shut down correctly.
7. The wizard waits for actual authenticated heartbeat and registered metrics. Open the source dashboard after receipt; missing evidence remains awaiting/stale/Unknown.

Application/environment are inherited from the selected context. Service IDs are derived from names; immutable type and allowlists are displayed for review. Descriptions are separate Console metadata, not labels or audit text. If registration succeeds but metadata/issuance fails, open the existing source and retry only the missing step explicitly.

## Real SDK interface

Current private package: `@pulserill/sdk` (version in `sdk/package.json`), with exports for adapters, custom metrics, queues, jobs, RabbitMQ and BullMQ. No public npm availability is claimed and no package rename was made.

For a deliberate SDK upgrade, build and package from the `sdk/` directory at a reviewed committed source, record the package version/checksum/integrity, then independently test the source installation. `npm pack ./sdk` produces `pulserill-sdk-<version>.tgz`; an application that pins a reviewed archive keeps it until it deliberately upgrades, and local collector/Console changes do not replace it.

Generated environment names are application examples, mapped explicitly to constructor options:

| Environment          | MonitorClient option |
| -------------------- | -------------------- |
| MONITOR_URL          | endpoint             |
| MONITOR_INGEST_TOKEN | token                |
| MONITOR_APP          | app                  |
| MONITOR_ENVIRONMENT  | environment          |
| MONITOR_SERVICE      | service              |
| MONITOR_INSTANCE     | instance             |

Use a stable instance identity and the actual collector endpoint. During Vite development the collector endpoint is 4187, not the browser's 4188. In production it is the external HTTPS monitoring origin. Tokens belong to source-server secrets, never customer/browser bundles.

`monitor.request(approvedRoute, ownerFetchHandler)` observes a Fetch-compatible handler. Express, Connect and `node:http` use `app.use(monitor.middleware())`, and a Next.js Route Handler exports the wrapped handler; see [web frameworks](../../docs/web-frameworks.md). `monitor.operation`, `monitor.heartbeat`, `monitor.flush` and `monitor.shutdown` are actual SDK methods.

The generated snippet repeats its heartbeat every 60 seconds; for a database it repeats the probe and reports the result, a failure as Down. Keep that timer, since one initial heartbeat is insufficient: a service without a recent one reads Unknown and its health rules do not run. For source types without a check of their own the snippet reports Unknown until you replace it with the status you measure. Keep business execution, connections, claims, retries, acknowledgments and transactions with their existing owner. Production monitoring transport is background/bounded; the Console never executes business jobs.

## Engine integration

Database adapters accept existing bounded/cancellable source-owned readers. They do not grant database permission or fabricate server measurements. Client timings remain separate from server/probe evidence; unsupported/permission-denied/not-configured values stay explicit.

RabbitMQ uses `rabbitmqPublisher` and `rabbitmqConsumer`; BullMQ uses `bullmqProducer` and `bullmqProcessor`; existing SQL/scheduled jobs use `jobRunner`. Profiles register actual emitted queue families and a bounded reviewed tuple. Native observer gauges beyond a selected profile require explicit allowlist review before enabling an observer. Broker/current capability data does not come from producer traffic alone.

Generic HTTP uses version-1 immutable envelopes and actual `/v1/ingest/*` schemas. Aggregate locally. Use UTC millisecond intervals within one minute, integer counter deltas and disjoint histogram buckets. Retry identical accepted-envelope bytes only for transient failures within collector admission bounds. Invalid auth/schema is terminal.

The browser acceptance suite uses a detached compiled SDK and actual HTTP ingestion to prove the service flow. Native database and broker qualification runs separately; see [testing](../../docs/testing-and-performance.md).
