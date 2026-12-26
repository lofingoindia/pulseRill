# PulseRill

A small, self-hosted observability service: one container that collects metrics, events and traces from your services, keeps them in SQLite, and shows them in a web Console. There is no separate database, queue or agent to run.

| Signal | What works |
| --- | --- |
| Traces | From the Node.js SDK in `sdk/`, and from any OpenTelemetry SDK or the OpenTelemetry Collector over [OTLP/HTTP](docs/otlp.md) (protobuf or JSON). A trace can cross both |
| Metrics, heartbeats and events | From the Node.js SDK, or any language over the [HTTP protocol](docs/http-integration.md) |
| Logs | **Not supported.** There is no log ingestion |
| OpenTelemetry metrics and logs, OTLP over gRPC | **Not supported.** Only `POST /v1/traces` is served |

Around that: health and incidents per service, alerts to Slack, Discord or an HTTPS receiver of your own, MySQL, PostgreSQL, ClickHouse and Redis checks, RabbitMQ and BullMQ queues, users with MFA, and backup, update and rollback commands. It runs as one process on one host, so it does not cluster.

## Quick start

From nothing to a first trace on your own machine. You need Linux on amd64 with Docker Engine 25 or later and Compose, `git`, Node 24 with npm, an authenticator app, and ports 80 and 443 free.

**1. Start PulseRill.** The first run builds the image, which takes a few minutes, then asks for a user name and password for the Owner:

```sh
git clone --branch v1.0.0 https://github.com/lofingoindia/pulseRill.git ~/pulseRill   # the latest release tag
cd ~/pulseRill/deploy
./pulserill.sh install localhost
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ~/pulserill-local-ca.crt   # lets Node trust https://localhost
mkdir ~/hello-api   # the example app
```

**2. Get an ingest key.** Open `https://localhost` (the browser warns about the local certificate), sign in and set up MFA. Choose **Applications → Create application** and name it `Shop` (any audit reason of 10 or more characters will do). Choose **Services → Add service**, name it `hello-api`, continue to **Create service**, then **Generate ingest key**. Save the *Source environment* block, shown only once, as `~/hello-api/.env`.

**3. Install the SDK.** It is not on the npm registry, so pack it from the checkout:

```sh
cd ~/pulseRill && npm ci --ignore-scripts && npm run build:sdk && npm pack ./sdk
cd ~/hello-api && npm init -y
npm install ~/pulseRill/pulserill-sdk-1.1.0.tgz
```

**4. Save this as `~/hello-api/app.mjs`:**

```js
import { createServer } from "node:http";
import { MonitorClient } from "@pulserill/sdk";

const monitor = new MonitorClient({
  endpoint: process.env.MONITOR_URL,
  token: process.env.MONITOR_INGEST_TOKEN,
  app: process.env.MONITOR_APP,
  environment: process.env.MONITOR_ENVIRONMENT,
  service: process.env.MONITOR_SERVICE,
  instance: process.env.MONITOR_INSTANCE,
  onError: (event) => console.warn("pulserill:", event),
});
monitor.heartbeat("Healthy", "process_alive");
setInterval(() => monitor.heartbeat("Healthy", "process_alive"), 60000).unref();
const traced = monitor.middleware({ route: () => "/hello" });

createServer((req, res) =>
  traced(req, res, async () => {
    res.end(await monitor.span("hello.greet", "internal", async () => "Hello\n"));
  }),
).listen(3000, () => console.log("listening on http://localhost:3000"));
```

**5. Run it, and send a request** from a second terminal with `curl http://localhost:3000/hello`:

```sh
NODE_EXTRA_CA_CERTS=~/pulserill-local-ca.crt node --env-file=.env app.mjs
```

Within a few seconds **Traces** in the Console shows `GET /hello` with `hello.greet` inside it. Already using OpenTelemetry? Point its exporter at PulseRill instead of steps 3 to 5: [Python, Go, Java and Node.js](docs/otlp.md#from-an-opentelemetry-sdk).

Next: [Express and Next.js](docs/quickstart.md), and [installing on a server](deploy/README.md) with a real domain, from a release tag. `./pulserill.sh` in `deploy/` also makes backups, updates and rolls back.

## Guides

| Guide                                                                                              | Purpose                                                             |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [Quickstart](docs/quickstart.md)                                                                   | Install, sign in and see a first trace in about 10 minutes          |
| [Server install and operations](deploy/README.md)                                                  | Docker Compose, sizing, backup, update, rollback, restore           |
| [Architecture](docs/architecture.md)                                                               | Design, boundaries and tradeoffs                                    |
| [API reference](docs/api-reference.md), [OpenAPI](docs/openapi.json)                               | Authentication, exact requests, queries, errors, pagination and SSE |
| [TypeScript SDK](docs/typescript-sdk.md), [HTTP integration](docs/http-integration.md)             | Reusable source integrations                                        |
| [Web frameworks](docs/web-frameworks.md), [custom metrics](docs/custom-metrics.md)                 | Express, Next.js, Fastify and `node:http`; your own metrics         |
| [OTLP ingest](docs/otlp.md), [distributed tracing](docs/distributed-tracing.md)                    | OpenTelemetry SDKs and Collector; traces across both SDKs           |
| [Adapters](docs/adapters.md)                                                                       | MySQL, PostgreSQL, ClickHouse, Redis capabilities and executors     |
| [RabbitMQ](docs/rabbitmq.md), [BullMQ](docs/bullmq.md), [jobs](docs/jobs-and-trace-metadata.md)    | Queue and job instrumentation                                       |
| [Workers and tracing](docs/workers-and-tracing.md)                                                 | Existing queues, cadence, W3C propagation and sample semantics      |
| [Configuration](docs/configuration.md)                                                             | Environment bounds and audited settings                             |
| [Security](docs/security.md)                                                                       | Tokens, scopes, privacy, actor assertions and network controls      |
| [Storage and retention](docs/storage-retention.md)                                                 | Durability, budgets, cleanup, backup and recovery                   |
| [Capacity API](docs/storage-capacity.md)                                                           | Fair metric admission, retained accounting and coverage estimates   |
| [Upgrade and recovery](docs/upgrade-and-recovery.md)                                               | Schema migrations, start-up time, restore                           |
| [Operations](docs/incident-runbook.md)                                                             | Health, alerts, outages and incident response                       |
| [Testing](docs/testing-and-performance.md)                                                         | Test suites, qualification runs and reproduction                    |

To run it without Docker, see [deployment](docs/deployment.md) and [the Console README](console/README.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

PulseRill is licensed under the [Apache License 2.0](LICENSE). The Console bundles the Inter font under the [SIL Open Font License 1.1](console/src/assets/Inter-LICENSE.txt).
