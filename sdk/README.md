# @pulserill/sdk

Node.js SDK for the PulseRill observability collector: interval metrics, heartbeats, events and sampled distributed traces (protocol v2, OpenTelemetry span model with semantic-convention names and attributes). No runtime dependencies; Node 22.3 or later. The package is ESM and also loads with `require()` on Node versions that support `require(esm)` (22.12+ by default).

```js
import { MonitorClient } from "@pulserill/sdk";
// or, from CommonJS: const { MonitorClient } = require("@pulserill/sdk");
```

Documentation lives in the `docs/` directory of the PulseRill source repository:

- `docs/typescript-sdk.md`: client options, metrics, spans, `fetch`, export behaviour
- `docs/distributed-tracing.md`: sampling, W3C context, span names and attributes, resource identity
- `docs/rabbitmq.md`, `docs/bullmq.md`, `docs/jobs-and-trace-metadata.md`: queue entries
- `docs/adapters.md`: database and Redis adapters

## License

Apache License 2.0; see `LICENSE` in the package.
