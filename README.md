# PulseRill: self-hosted observability for Node.js and OpenTelemetry traces

PulseRill is an open-source monitoring server for metrics, events and distributed traces. Its Console shows health, incidents and alerts. The installer starts PulseRill, ClickHouse and Caddy. SQLite holds control state. Read the [storage and sizing guide](docs/clickhouse.md) before upgrading.

[Quick start](#quick-start) · [Node.js monitoring](docs/nodejs-monitoring.md) · [OpenTelemetry tracing](docs/opentelemetry-tracing.md) · [Self-hosting](deploy/README.md) · [All documentation](docs/README.md)

## What it collects

| Signal | What works |
| --- | --- |
| Traces | From the Node.js SDK in `sdk/`, and from any OpenTelemetry SDK or the OpenTelemetry Collector over [OTLP/HTTP](docs/otlp.md) (protobuf or JSON). A trace can cross both |
| Metrics, heartbeats and events | From the Node.js SDK, or any language over the [HTTP protocol](docs/http-integration.md) |
| Logs | **Not supported.** There is no log ingestion |
| OpenTelemetry metrics and logs, OTLP over gRPC | **Not supported.** Only `POST /v1/traces` is served |

PulseRill tracks service health and incidents, sends alerts to Slack, Discord or an HTTPS receiver and checks databases and queues. Run the control plane and gateway together or [deploy separate ingest gateways and ClickHouse shards](docs/scale-out.md). One control plane owns Console sessions, MFA, configuration and alerts.

## Use cases

| You want to | Start with |
| --- | --- |
| Run your own observability server for a few services on one Linux host, with the data on your disk | [Self-hosting with Docker Compose](deploy/README.md) |
| Monitor a Node.js API: requests, errors and latency by route, event loop, memory, database calls | [Node.js monitoring](docs/nodejs-monitoring.md) |
| Store and search OpenTelemetry traces from Node.js, Python, Java or Go, with no PulseRill code in the app | [OpenTelemetry tracing](docs/opentelemetry-tracing.md) |
| Follow one request across services and queues | [Distributed tracing](docs/distributed-tracing.md) |
| Hear in Slack or Discord that a service is failing or, if it sends heartbeats, has gone silent | [Health, incidents and alerts](docs/incident-runbook.md) |

Gateway and database replicas can keep trace ingestion available during a host failure. The Console and alert evaluator require the control host or a restored backup.

## Quick start

Use Linux amd64 with at least 4 GB RAM, Docker Engine 25 or later with Compose, Git, Node 24 with npm, an authenticator app, and ports 80 and 443 free.

**1. Start PulseRill.** The first run builds the image, which takes a few minutes, then asks for a user name and password for the Owner:

```sh
git clone https://github.com/lofingoindia/pulseRill.git ~/pulseRill
cd ~/pulseRill/deploy
./pulserill.sh install localhost
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ~/pulserill-local-ca.crt   # lets Node trust https://localhost
mkdir ~/hello-api   # the example app
```

No release is tagged yet, so this installs the current `main` branch. Once [Releases](https://github.com/lofingoindia/pulseRill/releases) lists a version, check it out before installing: `git checkout v<version>`.

**2. Get an ingest key.** Open `https://localhost` (the browser warns about the local certificate), sign in and set up MFA. Choose **Applications → Create application** and name it `Shop` (any audit reason of 10 or more characters will do). Choose **Services → Add service**, name it `hello-api`, continue to **Create service**, then **Generate ingest key**. Save the *Source environment* block, shown only once, as `~/hello-api/.env`.

**3. Install the SDK.** It is not on the npm registry, so pack it from the checkout:

```sh
cd ~/pulseRill && npm ci --ignore-scripts && npm run build:sdk && npm pack ./sdk
cd ~/hello-api && npm init -y
npm install ~/pulseRill/pulserill-sdk-1.1.1.tgz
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

Within a few seconds **Traces** in the Console shows `GET /hello` with `hello.greet` inside it. Already using OpenTelemetry? Point its exporter at PulseRill instead of steps 3 to 5: [Node.js walkthrough](docs/opentelemetry-tracing.md), [Python, Go and Java](docs/otlp.md#from-an-opentelemetry-sdk).

Next: [Express and Next.js](docs/quickstart.md), and [installing on a server](deploy/README.md) with a real domain. `./pulserill.sh` in `deploy/` also makes backups, updates and rolls back.

## Guides

The [documentation index](docs/README.md) lists every guide. The most used ones:

**Set up**

- [Quickstart](docs/quickstart.md): install, sign in and see a first trace from Express or Next.js in about 10 minutes
- [Self-hosting with Docker Compose](deploy/README.md): requirements, sizing, HTTPS, backup, update, rollback and restore
- [Configuration](docs/configuration.md) and [security](docs/security.md): environment variables, tokens, scopes, privacy and network controls

**Send data**

- [Node.js monitoring](docs/nodejs-monitoring.md): requests, runtime metrics, database calls and heartbeats with the SDK
- [Express, Fastify, Next.js and `node:http`](docs/web-frameworks.md), and the [Node.js and TypeScript SDK](docs/typescript-sdk.md) in full
- [OpenTelemetry tracing walkthrough](docs/opentelemetry-tracing.md) for Node.js, and the [OTLP reference](docs/otlp.md) with Python, Java, Go and the Collector
- [HTTP integration](docs/http-integration.md) from any other language
- [MySQL, PostgreSQL, ClickHouse and Redis](docs/adapters.md) checks
- [RabbitMQ](docs/rabbitmq.md), [BullMQ](docs/bullmq.md) and [scheduled jobs](docs/jobs-and-trace-metadata.md)

**Operate**

- [Health, incidents and alerts](docs/incident-runbook.md): what each status means, and Slack, Discord or webhook alerts
- [Storage and retention](docs/storage-retention.md), and [upgrade and recovery](docs/upgrade-and-recovery.md)
- [Architecture](docs/architecture.md) and the [HTTP API reference](docs/api-reference.md) ([OpenAPI](docs/openapi.json))

Runnable examples: an [orders API](examples/orders-backend/README.md), and two apps with [RabbitMQ and BullMQ](examples/messaging/README.md).

To run it without Docker, see [deployment](docs/deployment.md) and [the Console README](console/README.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

PulseRill is licensed under the [Apache License 2.0](LICENSE). The Console bundles the Inter font under the [SIL Open Font License 1.1](console/src/assets/Inter-LICENSE.txt).
