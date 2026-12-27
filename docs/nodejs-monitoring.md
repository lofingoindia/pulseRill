# Node.js monitoring with PulseRill

Monitor a Node.js API or worker on your own server: request rate, errors and latency per route, event loop, memory and CPU, database call timings, distributed traces and health alerts. This guide adds all of that to one plain `node:http` service with the PulseRill SDK. For a first install from nothing, start with the [quickstart](quickstart.md).

## SDK or OpenTelemetry?

PulseRill takes data from a Node.js process in two ways. Use one of them for a service, not both: they would record the same requests.

| | PulseRill SDK (this guide) | [OpenTelemetry](opentelemetry-tracing.md) |
| --- | --- | --- |
| Traces | Yes. The middleware records requests; you wrap other work | Yes. Instrumentations record HTTP, database and other libraries by themselves |
| Request rate, errors, latency | Yes, per route, counting every request | Yes, counted from the received server spans, without the route |
| Event loop, memory, CPU | Yes, with `runtimeMetrics: true` | No. PulseRill does not take OpenTelemetry metrics |
| Custom metrics | [Yes](custom-metrics.md) | No |
| Heartbeat, and an alert when the service goes silent | Yes | No. A crash is noticed only with an [HTTP probe](configuration.md) |
| Runtime dependencies in your app | None | The OpenTelemetry packages |

Neither way sends logs: PulseRill has no log ingestion. Keep your logger as it is.

## Before you start

- A running PulseRill server ([Docker Compose install](../deploy/README.md), or `localhost` as in the [quickstart](quickstart.md#1-install-the-server)).
- Node.js 22.13 or later for the example, which uses `node:sqlite`. The SDK itself needs 22.3 or later. Packing it, below, needs Node.js 24.12 or later in the 24.x line.
- A service registered in the Console with **Services → Add service**, the integration profile **Node.js API**, and its ingest key. Save the *Source environment* block, shown only once, as `.env` in your app.

The SDK is not on the npm registry yet. Pack it from a PulseRill checkout and install the archive by its path:

```sh
# In the PulseRill checkout:
npm ci --ignore-scripts && npm run build:sdk && npm pack ./sdk   # writes pulserill-sdk-<version>.tgz
# In your app:
npm install /path/to/pulserill-sdk-<version>.tgz
```

## 1. Create one client per process

Save as `monitor.mjs`:

```js
import { MonitorClient } from "@pulserill/sdk";

export const monitor = new MonitorClient({
  endpoint: process.env.MONITOR_URL,
  token: process.env.MONITOR_INGEST_TOKEN,
  app: process.env.MONITOR_APP,
  environment: process.env.MONITOR_ENVIRONMENT,
  service: process.env.MONITOR_SERVICE,
  instance: process.env.MONITOR_INSTANCE,
  runtimeMetrics: true, // event loop, memory, CPU and uptime of this process
  onError: (event) => console.warn("pulserill:", event),
});

// Without a recent heartbeat the service reads Unknown.
const report = () => monitor.heartbeat("Healthy", "process_alive");
report();
setInterval(report, 60000).unref();
```

Give each running copy of the service its own stable `MONITOR_INSTANCE`.

## 2. Record requests and database calls

Save as `server.mjs`:

```js
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { monitor } from "./monitor.mjs";

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT); INSERT INTO orders VALUES (1, 'tea')");
const byId = db.prepare("SELECT id, item FROM orders WHERE id = ?");

// Plain node:http has no router, so name the route yourself. Return a
// template, never the raw URL: ids would make a new route for each order.
const isOrder = (url) => /^\/orders\/\d+$/.test(url);
const traced = monitor.middleware({ route: (req) => (isOrder(req.url) ? "/orders/:id" : undefined) });

const server = createServer((req, res) =>
  traced(req, res, async () => {
    if (!isOrder(req.url)) return res.writeHead(404).end();
    const id = Number(req.url.split("/")[2]);
    // Recorded as a child span and in the db.* metrics. The SQL is not sent.
    const order = await monitor.operation("db.query", "db", async () => byId.get(id), {
      operation: "orders.select",
      engine: "sqlite",
    });
    res.writeHead(order ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(order ?? { error: "not_found" }));
  }),
);
server.listen(3000, () => console.log("listening on http://localhost:3000"));

process.once("SIGTERM", () =>
  server.close(async () => {
    await monitor.shutdown(); // sends the last spans and metrics
    process.exit(0);
  }),
);
```

With Express, one `app.use(monitor.middleware())` finds the routes by itself. That and the setup for Fastify and Next.js are in [web frameworks](web-frameworks.md).

## 3. Run it and check the Console

```sh
node --env-file=.env server.mjs
```

Against a `localhost` install, put `NODE_EXTRA_CA_CERTS=~/pulserill-local-ca.crt` in front, with the certificate copied out in the [quickstart](quickstart.md#1-install-the-server). Then send a request from a second terminal:

```sh
curl http://localhost:3000/orders/1
```

| Where in the Console | What you see |
| --- | --- |
| **Services** | The service, Healthy after its first heartbeat |
| **Traces** | `GET /orders/:id` with the database call inside it |
| **Performance** | Requests, errors and latency by route |
| The service's **Metrics** tab | Event loop delay, memory (RSS and heap), CPU and uptime |

The first trace arrives about a second after the request. Request metrics follow within about 15 seconds, and runtime metrics within about 30 seconds of the start. If nothing shows up, the `onError` line in the app's log names the reason; the [troubleshooting table](quickstart.md#7-troubleshooting) lists the usual ones.

The **Node.js API** profile does not include the `db.*` metrics, so the Console does not offer them at first. Tick them under **Edit registration** in the service's settings; they are stored either way.

## Next steps

- **Get told about failures:** send incidents to [Slack, Discord or your own HTTPS receiver](incident-runbook.md#where-alerts-go).
- **Trace calls to other services:** use `monitor.fetch()` with `propagateTo`, described in [distributed tracing](distributed-tracing.md#propagation).
- **Check your databases:** run a [MySQL, PostgreSQL, ClickHouse or Redis probe](adapters.md) from your app.
- **Watch queues and jobs:** [RabbitMQ](rabbitmq.md), [BullMQ](bullmq.md) and [scheduled jobs](jobs-and-trace-metadata.md).
- **Prepare for production:** set the [sampling and quota options](quickstart.md#5-sampling-and-production-settings), and `publicEndpoint` on routes the [internet can reach](web-frameworks.md#incoming-traceparent-continued-by-default).

## What the SDK does not do

- It does not collect logs, CPU profiles or heap snapshots.
- It does not patch libraries. Database and HTTP client calls are recorded only where you wrap them.
- It runs in Node.js only, not in browsers or the Next.js Edge runtime.
