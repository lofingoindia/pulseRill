# OpenTelemetry tracing with PulseRill: a Node.js walkthrough

Send traces from an Express app to a self-hosted PulseRill server using only OpenTelemetry's own packages, with no PulseRill SDK and no tracing code in the app. The same settings work for [Python, Java and Go](otlp.md#from-an-opentelemetry-sdk), and for the [OpenTelemetry Collector](otlp.md#the-opentelemetry-collector).

## What is supported

| OpenTelemetry | PulseRill |
| --- | --- |
| Traces over OTLP/HTTP, protobuf or JSON | Yes, at `POST /v1/traces` |
| Traces over OTLP/gRPC | **No.** Use `http/protobuf`, or a Collector that receives gRPC and exports HTTP |
| Metrics and logs | **No.** Turn those exporters off, as below |

PulseRill counts requests, errors and latency from the server spans it receives, so a service that sends only traces still has those charts and a health status. Runtime metrics such as event loop delay need the [PulseRill SDK](nodejs-monitoring.md) instead.

## Before you start

- A running PulseRill server ([Docker Compose install](../deploy/README.md), or `localhost` as in the [quickstart](quickstart.md#1-install-the-server)).
- Node.js 22.15 or later, which the current `@opentelemetry/auto-instrumentations-node` requires.

## 1. Register the service

In the Console, choose **Applications → Create application** and name it `Shop` (identity `shop`, environment `production`). Then choose **Services → Add service**, name it `orders`, choose **Create service** and **Generate ingest key**. From the block shown, only the value of `MONITOR_INGEST_TOKEN` is needed here. It is shown once.

## 2. Create the app

```sh
mkdir orders && cd orders && npm init -y
npm install express @opentelemetry/api @opentelemetry/auto-instrumentations-node
```

Save as `app.cjs`:

```js
const express = require("express");

const app = express();
app.get("/orders/:id", (req, res) => res.json({ id: req.params.id }));
app.listen(3000, () => console.log("listening on http://localhost:3000"));
```

The example is CommonJS on purpose. An app that loads its libraries with `import` also needs OpenTelemetry's loader hook, described in its [ESM guide](https://github.com/open-telemetry/opentelemetry-js/blob/main/doc/esm-support.md).

## 3. Point OpenTelemetry at PulseRill

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=https://monitor.example.com
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20<ingest token>"
export OTEL_SERVICE_NAME=orders
export OTEL_RESOURCE_ATTRIBUTES=service.namespace=shop,deployment.environment.name=production
export OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none   # PulseRill takes traces only
```

The exporter adds `/v1/traces` to the endpoint. `service.namespace` is the PulseRill application, and all three names must match what you registered.

For a `localhost` install, use `https://localhost` as the endpoint and let Node trust its certificate, copied out in the [quickstart](quickstart.md#1-install-the-server):

```sh
export NODE_EXTRA_CA_CERTS=~/pulserill-local-ca.crt
```

## 4. Run it and check the trace

```sh
node --require @opentelemetry/auto-instrumentations-node/register app.cjs
```

From a second terminal:

```sh
curl http://localhost:3000/orders/42
```

After a few seconds, **Traces** in the Console shows a trace of `GET /orders/:id` from `orders`. The request also counts in the service's request rate, error rate and latency.

This repository's tests send traces with OpenTelemetry's Node.js SDK and its HTTP exporters. They do not run the zero-code package used here, whose options are in [OpenTelemetry's documentation](https://opentelemetry.io/docs/zero-code/js/).

## Troubleshooting

Set `OTEL_LOG_LEVEL=debug` to see what the exporter does. When PulseRill refuses spans because of their identity, the export itself still succeeds with status 200: the reason is only in the answer's `partial_success` message, such as `3 of 3 spans rejected: scope_denied 3`. So if **Traces** stays empty without an error, look for that message. All codes are in the [OTLP reference](otlp.md#responses).

| What you see | Cause and fix |
| --- | --- |
| Status `401`, `unauthorized` | The token is wrong or revoked, or the header lacks `Bearer%20` in front of it |
| Spans rejected: `scope_denied` | `service.namespace` or `deployment.environment.name` is not the app and environment of the key |
| Spans rejected: `source_denied` | `OTEL_SERVICE_NAME` is not the service the key was issued for |
| Spans rejected: `source_disabled` | Ingestion of the service is suspended in the Console |
| A certificate error on `localhost` | `NODE_EXTRA_CA_CERTS` is not set in the shell that starts the app |
| Status `404` for `/v1/metrics` or `/v1/logs` | The metrics or logs exporter is still on. Set both to `none` |
| Fastify requests have no route | The package no longer includes Fastify. Set up [`@fastify/otel`](https://github.com/fastify/otel) in the app's code, as its README describes |
| The service reads Unknown | It has had no request in the last five minutes, or too few to judge. See [requests, errors and health](otlp.md#requests-errors-and-health) |

A crashed service sends nothing, and silence alone raises no alert for a service that sends only traces. Add an HTTP probe (`HM_PROBES_FILE` in [configuration](configuration.md)) where that matters. The Docker Compose file does not pass this setting on, so there it needs an override file that sets the variable and mounts the probes file.

## Next steps

- [OTLP reference](otlp.md): limits, identity, credentials for a Collector, redaction and what is stored.
- [Distributed tracing](distributed-tracing.md): how traces continue between OpenTelemetry services and the PulseRill SDK.
- [Alerts](incident-runbook.md#where-alerts-go): Slack, Discord or your own HTTPS receiver.
