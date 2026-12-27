# @pulserill/sdk

Node.js SDK for [PulseRill](https://github.com/lofingoindia/pulseRill), a self-hosted observability service: interval metrics, heartbeats, events and sampled distributed traces (protocol v2, OpenTelemetry span model with semantic-convention names and attributes). No runtime dependencies; Node 22.3 or later. The package is ESM and also loads with `require()` on Node versions that support `require(esm)` (22.12+ by default).

```js
import { MonitorClient } from "@pulserill/sdk";
// or, from CommonJS: const { MonitorClient } = require("@pulserill/sdk");

const monitor = new MonitorClient({
  endpoint: process.env.MONITOR_URL,
  token: process.env.MONITOR_INGEST_TOKEN,
  app: "shop",
  environment: "production",
  service: "orders-api",
  instance: "orders-api-1",
});
const report = () => monitor.heartbeat("Healthy", "process_alive");
report();
setInterval(report, 60000).unref();
```

It needs a running PulseRill collector, which creates the token. Upgrade the collector before the SDK: an older collector may refuse what a newer SDK sends.

- [Quickstart](https://github.com/lofingoindia/pulseRill/blob/main/docs/quickstart.md): from nothing to a first trace
- [Node.js monitoring](https://github.com/lofingoindia/pulseRill/blob/main/docs/nodejs-monitoring.md): requests, runtime metrics, database calls and heartbeats in one small service
- [Node.js and TypeScript SDK](https://github.com/lofingoindia/pulseRill/blob/main/docs/typescript-sdk.md): client options, metrics, spans, `fetch`, export behaviour
- [Web frameworks](https://github.com/lofingoindia/pulseRill/blob/main/docs/web-frameworks.md): Express, Fastify, Node `http`, Next.js
- [Distributed tracing](https://github.com/lofingoindia/pulseRill/blob/main/docs/distributed-tracing.md): sampling, W3C context, span names and attributes, resource identity
- [RabbitMQ](https://github.com/lofingoindia/pulseRill/blob/main/docs/rabbitmq.md), [BullMQ](https://github.com/lofingoindia/pulseRill/blob/main/docs/bullmq.md) and [jobs](https://github.com/lofingoindia/pulseRill/blob/main/docs/jobs-and-trace-metadata.md)
- [MySQL, PostgreSQL, ClickHouse and Redis checks](https://github.com/lofingoindia/pulseRill/blob/main/docs/adapters.md)

## License

Apache License 2.0; see `LICENSE` in the package.
