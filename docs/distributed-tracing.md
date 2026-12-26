# Distributed tracing

See [generic jobs and trace evidence](jobs-and-trace-metadata.md) for `jobRunner`, capture reasons and owner-known attempt timing, and [trace trust](trace-trust.md) for the incoming-context trust model.

## Sampling

Sampling is OpenTelemetry `ParentBased(TraceIdRatioBased)`:

| Span                                                                                 | Decision                                                                                                       |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Has a parent (in-process, an accepted incoming `traceparent`, or a verified message) | Follows the parent's sampled flag. Local rates never veto a sampled parent.                                    |
| Root                                                                                 | Sampled when the 56 low bits of the trace id clear the OpenTelemetry threshold for min(`sampleRate`, collector-negotiated rate), and the process's `maxTracesPerSecond` token bucket (one second of burst) has a token left. |

The root decision is a deterministic function of the trace id, so services with different ratios never split a trace: a trace sampled at ratio p is sampled at any ratio q > p.

SDK `sampleRate` is 0..1, default 1.0. It is not recorded in `tracestate` (OpenTelemetry's `ot=th`), so other tools cannot scale sampled spans back up to request counts; use the HTTP metrics, which count every request. The collector ceiling `HM_MAX_SAMPLE_RATE` defaults to 1, and the default collector policy samples roots at that ceiling, so a fresh install records 100% of traces. Lower the rate in Console settings; acknowledgments apply it to sources, never above their `sampleRate`. [Temporary diagnostic sampling](diagnostic-sampling.md) raises the rate for a finite window when ordinary sampling has been lowered.

SDK `maxTracesPerSecond` (default 100) caps the sampled roots each process starts per second with a token bucket (one second of burst). A root over the cap is left unsampled as a whole trace before any span is recorded or sent, and counted in `stats().rootCapDropped`; spans with a parent are never capped. `Infinity` disables it. See [the SDK guide](typescript-sdk.md).

A context is a parent only while its span runs. Work that outlives the span that created it (a `setInterval`, an event listener, a pool callback) samples independently and starts its own trace once that span has finished; it neither joins the old trace nor inherits an old unsampled decision. `operation(name, "worker", work)` always starts a new trace, linked to the sampled trace it was started from by the `pulserill.link.trace_id` attribute.

Leaf driver operations (`beginOperation`) never start traces: they record a span only inside a sampled parent. Unsampled errors and slow operations still have a separate diagnostic budget of five per source minute. Aggregate counts and latency histograms are recorded for every operation, sampled or not.

## Trace ids

A trace id the SDK makes is the second the trace started (four bytes of Unix time) followed by twelve random bytes. Ids made one after another then sort next to each other, so the collector adds index entries together instead of writing to a different place on disk for each trace. Two things follow:

- Anyone who sees a trace id, for example in a `traceparent` header sent to another company, can read the second the trace started. The rest is random, and sampling uses only that random part.
- Ids made in the same second share their first characters. The Console's trace pages show the end of an id where they show only a part; do the same in your own logs.

The collector accepts any valid trace id. OpenTelemetry SDKs make fully random ones by default. In OpenTelemetry JavaScript, the generator from [`@opentelemetry/id-generator-aws-xray`](https://www.npmjs.com/package/@opentelemetry/id-generator-aws-xray) makes ids of the same form, which reduces the collector's disk writes: pass `idGenerator: new AWSXRayIdGenerator()` to `NodeSDK`. It works without AWS.

## Propagation

| Direction         | Behaviour                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Incoming HTTP     | `monitor.request()` continues a valid `traceparent` (with `tracestate` and `baggage`). `publicEndpoint` links it instead. With `traceTrust` peers, only a verified HMAC proof continues it.                       |
| Outgoing HTTP     | `monitor.fetch` propagates when `propagate: true` or the origin is in `propagateTo`. Baggage goes only to `propagateTo` origins.                                                                                 |
| Custom transports | `client.traceHeaders()` returns `{ traceparent, tracestate? }`.                                                                                                                                                  |
| Queues            | RabbitMQ message headers and BullMQ `opts.telemetry.metadata` carry W3C context by default; the consumer span is a child of the producer span in the same trace. See [RabbitMQ](rabbitmq.md) and [BullMQ](bullmq.md). |

Outside sampled work, `traceHeaders()` and `fetch` send a not-sampled `traceparent`, so the receiver follows the decision instead of starting its own trace. Call `traceHeaders()` inside the span it should continue.

## Span names and attributes

The SDK sends protocol v2 spans named and described with the [OpenTelemetry semantic conventions](https://opentelemetry.io/docs/specs/semconv/) for HTTP, database and messaging spans, so SDK spans and spans from OpenTelemetry instrumentation share one vocabulary. The v1 label names (`route`, `engine`, `queue`, `operation`, …) are not sent; the collector aliases them for its trace filters.

| Span                                   | Kind     | Name                                               | Attributes                                                                                                                                                                                                                         |
| -------------------------------------- | -------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request(route, …)`, `middleware()` (HTTP server) | server   | `{method} {route}`, or `{method}` without a route  | `http.request.method`, `http.route`, `url.path` (path only, never the query string), `url.scheme`, `http.response.status_code`. A 5xx answer or a throw is an error with `error.type` (the status code, or the error code or class name); a 4xx answer is not an error. |
| `fetch(url, init, …)` (HTTP client)    | client   | `{method}`                                         | `http.request.method`, `server.address`, `server.port`, `http.response.status_code`, `pulserill.operation`, `pulserill.dependency`. A 4xx or 5xx answer is an error with `error.type` = the status code; a network failure has `error.type` = its error code (`ECONNREFUSED`, `ENOTFOUND`, …) or class name. The URL itself (`url.full`) is not sent. |
| `operation()`/`beginOperation()`, `"db"` | client | `db.operation.name`                                | `db.system.name` (the `engine` label as an OpenTelemetry well-known value: `postgresql`, `mysql`, `clickhouse`, `microsoft.sql_server`, …; `other_sql` without one), `db.operation.name` (the `operation` label, else the call's name such as `db.query`). |
| `operation()`/`beginOperation()`, `"redis"` | client | `db.operation.name`                             | `db.system.name: "redis"`, `db.operation.name` as above.                                                                                                                                                                          |
| Queue publish (RabbitMQ, BullMQ)       | producer | `publish {queue}`                                  | `messaging.system.name` (`rabbitmq`, `bullmq`), `messaging.operation.type: "send"`, `messaging.operation.name: "publish"`, `messaging.destination.name`.                                                                            |
| Queue process (RabbitMQ, BullMQ, `jobRunner`) | consumer | `process {queue}`                           | `messaging.system.name` (the queue engine), `messaging.operation.type: "process"`, `messaging.operation.name: "process"`, `messaging.destination.name`, `pulserill.job.*`. The span also links the producer's context (with its `tracestate` when it came on the message), as the messaging conventions recommend, even when it continues that context as its parent.                                                          |

Other labels are sent as `pulserill.{label}` (`pulserill.vhost`, `pulserill.stage`, `pulserill.operation` outside databases, …); on spans you create with `span()`, `route` and `method` become `http.route` and `http.request.method` and `queue` becomes `messaging.destination.name`. Any failed span carries `error.type`: the failure's error code or class name, else its error class (`timeout`, `server_error`, …). The status message is the error class: `timeout` for `ETIMEDOUT`, a connect timeout, a `TimeoutError` (such as `AbortSignal.timeout()`) or a 504 answer, `unavailable` for `ECONNREFUSED` and `ENOTFOUND`, also when `fetch()` wraps them, `server_error` for any other 5xx answer, and `failed` for anything else. The SDK does not know collection or table names, so it sends no `db.collection.name`; pass it in `attributes` on `span()` and it is exported unchanged. SDK facts are `pulserill.*` attributes (`pulserill.boundary`, `pulserill.capture_reason`, `pulserill.link.trace_id`, `pulserill.job.*`).

`url.path` is the route template (`/orders/42` under `/orders/:id` is sent as `/orders/:id`) and, without a route, left out (only a `urlPath` hook can supply it, and its result is ID-scrubbed); the `urlPath` client option changes or removes it ([what is exported](web-frameworks.md#what-is-exported)). `http.route` is the template.

## Resource identity

Each trace packet carries an OpenTelemetry resource:

| Attribute                     | Value                                                        |
| ----------------------------- | ------------------------------------------------------------ |
| `service.name`                | `service`                                                    |
| `service.namespace`           | `app`                                                        |
| `service.version`             | `serviceVersion` client option (optional, 1-128 printable characters) |
| `service.instance.id`         | `instance`                                                   |
| `deployment.environment.name` | `environment`                                                |
| `telemetry.sdk.name`          | `pulserill`                                                  |
| `telemetry.sdk.language`      | `nodejs`                                                     |
| `telemetry.sdk.version`       | the SDK package version                                      |

An OpenTelemetry service without the PulseRill SDK uses the same keys, so its spans land on the same app, environment and instance: `OTEL_RESOURCE_ATTRIBUTES=service.namespace=shop,deployment.environment.name=production,service.instance.id=orders-api-1` with `OTEL_SERVICE_NAME=orders-api` (and optionally `service.version`). `service.instance.id` must be unique per running instance. Such a service can export to the collector directly over [OTLP/HTTP](otlp.md) (`POST /v1/traces`), which maps these resource attributes, and joins PulseRill traces through W3C trace context as shown below.

## Limits

`maxSpansPerTrace` (default 1000, 1..10000) caps spans recorded per trace id in each process, including separate requests that continue the same incoming traceparent; the collector can lower it through the `X-Monitor-Span-Limit` response header (`HM_MAX_SPANS`, default 2000, counted across all services). Extra spans are counted in `stats().traceBudgetDropped` while the trace stays sampled. A span holds its slot while its children run, so recorded spans are never orphaned. The SDK records at most 16 nested spans in each process; the collector limits a trace's whole root-to-leaf chain across services to `HM_MAX_TRACE_DEPTH` (see [configuration](configuration.md)). The collector also limits traces per app per minute, payload and attributes, and rejects cycles and inconsistent duplicate span ids.

Sampling cannot promise complete ancestry: quotas, shutdown, out-of-order arrival and drops can omit spans. The waterfall labels missing retained parents and uses measured start/duration. A trace without missing parents can still lack uncollected children.

## Joining an OpenTelemetry trace

A PulseRill service and an OpenTelemetry service share one trace when both use W3C Trace Context (the OpenTelemetry default propagator).

PulseRill calling an OpenTelemetry service:

```ts
const monitor = new MonitorClient({
  ...identity,
  endpoint: process.env.MONITOR_URL!,
  token: process.env.MONITOR_INGEST_TOKEN!,
  instance: process.env.STABLE_INSTANCE_ID!,
  propagateTo: ["https://inventory.internal"],
});
// Sends traceparent, plus tracestate and baggage when present; the OpenTelemetry server span
// becomes a child of this client span.
await monitor.fetch(
  "https://inventory.internal/reserve",
  { method: "POST", body },
  { operation: "reserve", dependency: "inventory" },
);
```

An OpenTelemetry service calling PulseRill:

```ts
// OpenTelemetry side (W3C propagator): the instrumented HTTP client injects traceparent.
// PulseRill side: request() continues it; the server span is a child of the caller's span.
export const handler = monitor.request("/orders/:id", async (request) =>
  Response.json(await readOrder(request)),
);
```

For a route reachable from the internet, do not continue caller-chosen context:

```ts
const monitor = new MonitorClient({
  ...identity,
  endpoint: process.env.MONITOR_URL!,
  token: process.env.MONITOR_INGEST_TOKEN!,
  instance: process.env.STABLE_INSTANCE_ID!,
  publicEndpoint: true, // incoming context becomes a link; new root, own sampling, baggage dropped
});
```

The SDK does not share the active span with `@opentelemetry/api` inside one process: when a service uses both, their spans nest separately, and only `traceparent` headers join them.

A job executed minutes later is a separate execution; producer spans are never held open while work waits. Legacy `jobLink()`/`{ link: originTraceId }` remains unverified correlation. [HTTP integrations](http-integration.md) use the same trace ingestion schema in any language.
