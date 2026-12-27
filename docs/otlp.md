# OpenTelemetry trace ingest over OTLP/HTTP

`POST /v1/traces` takes trace exports from OpenTelemetry SDKs and the OpenTelemetry Collector (OTLP/HTTP `ExportTraceServiceRequest`). Spans are stored as trace protocol v2 spans: the same admission, span checks, limits, redaction and reads (`GET /v1/traces`, `GET /v1/traces/:id`) as `POST /v1/ingest/traces`. There is no OTLP/gRPC, and no metrics or logs endpoint.

This is the reference. For a first trace step by step, follow the [OpenTelemetry walkthrough](opentelemetry-tracing.md).

## From an OpenTelemetry SDK

Register the service and issue its ingest key in the Console (**Services → Add service**), then set the standard variables. They work for every language below:

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20<ingest token>"
export OTEL_SERVICE_NAME=orders
export OTEL_RESOURCE_ATTRIBUTES=service.namespace=shop,deployment.environment.name=production
export OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none   # PulseRill takes traces only
```

**Python** ([zero-code instrumentation](https://opentelemetry.io/docs/zero-code/python/)), here for a Flask app:

```sh
pip install opentelemetry-distro opentelemetry-exporter-otlp-proto-http
opentelemetry-bootstrap -a install
opentelemetry-instrument flask --app app run
```

**Java** ([agent](https://opentelemetry.io/docs/zero-code/java/agent/getting-started/)):

```sh
curl -LO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar
java -javaagent:opentelemetry-javaagent.jar -jar myapp.jar
```

**Go** ([exporters](https://opentelemetry.io/docs/languages/go/exporters/)); `otlptracehttp` reads the variables itself:

```go
import (
	"context"
	"log"
	"net/http"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/trace"
)

func main() {
	ctx := context.Background()
	exporter, err := otlptracehttp.New(ctx)
	if err != nil {
		log.Fatal(err)
	}
	provider := trace.NewTracerProvider(trace.WithBatcher(exporter))
	defer provider.Shutdown(ctx)
	otel.SetTracerProvider(provider)
	otel.SetTextMapPropagator(propagation.TraceContext{})

	http.HandleFunc("GET /orders/{id}", func(w http.ResponseWriter, r *http.Request) {})
	log.Print(http.ListenAndServe(":8080", otelhttp.NewHandler(http.DefaultServeMux, "http")))
}
```

**Node.js** ([zero-code instrumentation](https://opentelemetry.io/docs/zero-code/js/)); PulseRill's own [SDK](typescript-sdk.md) also sends metrics:

```sh
npm install @opentelemetry/api @opentelemetry/auto-instrumentations-node
node --require @opentelemetry/auto-instrumentations-node/register app.js
```

## Sending

| Setting                                                         | Value                                                                                                     |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`                            | `https://<collector>/v1/traces` (or `OTEL_EXPORTER_OTLP_ENDPOINT=https://<collector>`)                     |
| `OTEL_EXPORTER_OTLP_PROTOCOL`                                   | `http/protobuf` (`application/x-protobuf`) or `http/json` (`application/json`); gRPC is not served       |
| `OTEL_EXPORTER_OTLP_HEADERS`                                    | `authorization=Bearer%20<ingest token>`                                                                   |
| `OTEL_EXPORTER_OTLP_COMPRESSION`                                | `gzip` or none                                                                                            |
| `OTEL_SERVICE_NAME`                                             | the registered service (required with a services credential)                                              |
| `OTEL_RESOURCE_ATTRIBUTES`                                      | `service.namespace=<app>,deployment.environment.name=<environment>,service.instance.id=<unique instance>` |

Use a `BatchSpanProcessor` (the default of the Node and Python SDK setups): a `SimpleSpanProcessor` sends one request per span and soon meets `HM_REQUESTS_PER_MINUTE` (120 per credential by default). The default batch of 512 spans is about 170 KB of protobuf.

The body may be at most `HM_MAX_OTLP_DECODED_BYTES` (default and maximum 4 MiB, the proxy's limit) as sent and after gzip decompression; inflation stops at the limit. An 8192-span batch of ordinary HTTP spans is 1.4–2.7 MB of protobuf, so it fits; the same batch in OTLP JSON is about three times larger and does not.

An OTLP JSON body follows the protobuf JSON mapping as OTLP narrows it (hex ids, integer enums): a `null` field is an absent one, and a number may be quoted, with a fraction or an exponent (`"1.5"`, `"1e3"`).

## Identity

Each resource's spans go to one source, from its resource attributes:

| Resource attribute                                                           | PulseRill                                           |
| ---------------------------------------------------------------------------- | --------------------------------------------------- |
| `service.namespace`                                                          | app (default: the credential's app)                 |
| `deployment.environment.name`, then `deployment.environment`                 | environment (default: the credential's environment) |
| `service.name`                                                               | service                                             |
| `service.instance.id`, then `k8s.pod.name`, then `host.name`                 | instance (default `unknown`)                        |

Values are made into ids: characters an id does not allow become `-` (`order service` is `order-service`). A missing `service.name`, or an SDK default `unknown_service:<process>`, means the single service of a source credential; with a services credential it is refused as `missing_service_name` (set `OTEL_SERVICE_NAME`). The identity is never relabelled to fit the credential: a resource for another app or environment is refused as `scope_denied`, another service as `source_denied`. The stored resource repeats the identity in canonical form, so it never contradicts where its spans are.

A protocol v2 packet carries its identity in the packet; its `resource` may repeat `service.name`, `service.namespace`, `deployment.environment.name` and `service.instance.id` but not contradict them (`422 resource_service_mismatch`, `422 resource_identity_mismatch`). They decide authorization and where spans are stored, so a contradiction is a misconfiguration to fix, not to overwrite silently.

Instance admission bounds the instances a source's spans come from: at most `HM_MAX_INSTANCES` (or the source's `maxInstances`) distinct instances that sent spans in the last five minutes; another is refused as `instance_identity_limit` until one of them has been idle for five minutes, so new instance ids on every restart or deploy keep working. Trace instances, from any credential and route, are counted apart from the instances that send metrics, heartbeats, queues and events, and are not listed in health: a services credential cannot take a source's health instance slots. What the server spans say about requests does count for health, see [requests, errors and health](#requests-errors-and-health).

## Credentials

| Credential                                                                     | May send                                                                                                       |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Source credential (`service`)                                                  | every signal (metrics, heartbeats, queues, events, traces) for its own service only                            |
| Services credential (`services`: a list of services, or `*` for every service of the scope, later ones too) | traces only (`POST /v1/traces`, `POST /v1/ingest/traces` v1 and v2), for the listed services; other signals get `403 source_denied`. Server spans count toward [health](#requests-errors-and-health) |
| read or admin credential                                                       | no ingest (`403 credential_scope_denied`)                                                                       |

A services credential is meant for a Collector that forwards many services. It covers one app and environment. Each source still applies its own checks: a disabled source refuses its spans (`source_disabled`) and the others are stored; an unregistered service is `unknown_source`. The cap of four active credentials per source counts every services credential that lists the source. Issue one online with `POST /v1/credentials` (`action: "issue"`, `services` in place of `service`, and the environment's `revision` from `GET /v1/registrations`); every listed service must be registered and under its cap. Rotation with an overlap checks the cap for every listed service; a disabled source does not block it.

## Requests, errors and health

The collector counts the server spans of `POST /v1/traces` as requests, so a service that sends only traces has a request rate, an error rate, a latency and a health status. It adds them to the metrics the PulseRill SDK sends (`http.requests`, `http.errors`, `http.timeouts` and `http.duration`), in the minute the span ended. The Console draws these when they are among the metrics of the service (Services, the service, Settings).

- Each stored span of kind `SERVER` is one request, HTTP or not (gRPC, for example). A span that was refused, or stored by an earlier attempt of the same export, is not counted. One that was stored and then deleted because its trace is too deep stays counted. If a proxy or a framework adds a second server span to a request under the same `service.name`, both count.
- A 5xx answer is an error, and 504 also a timeout. A 4xx answer is not an error. Without a status of 400 or more, a span with status `ERROR` is one.
- The labels are the method and the outcome. There is no route, so the Performance page shows these requests as "No route", and no instance: the counts are those of the service.
- **A service that sends `http.requests` itself, as the PulseRill SDK does, is not counted from its traces**, because its spans are the same requests. This is decided for the whole service: do not mix instances that send the metric with instances that send only traces. Counting from traces stops with the first such packet and starts an hour after the last one. The SDK sends the metric only when there were requests, so for a service with both, the first requests after more than an hour without any count twice in charts and totals; health does not count them twice.
- **Sampling.** Only received spans can be counted. With head sampling (`OTEL_TRACES_SAMPLER_ARG`, for example) the number of requests is too low, while the error rate and the latency stay right on average. A sampler that prefers failed or slow traces, such as the Collector's tail sampling, makes both too high, and healthy services can look Degraded: count before you sample, or turn the alerts of the environment off. A higher error-rate threshold helps only a service with at least 100 received requests in five minutes, fewer than half of them failed.
- They take about four series for each request method of a service, 2 MB of disk a day when every minute has successful and failed requests, and use the same series ceilings (`HM_MAX_SERIES`, `HM_MAX_APP_SERIES`) and the same metric storage share of the app as sent metrics. When a ceiling refuses them, the spans are stored all the same, but the numbers and health miss those requests. The collector's log says so once an hour per service (`span_requests_uncounted`). They use up no metric points (`HM_MAX_APP_POINTS_PER_MINUTE`): the span and trace quotas bound them.

What health makes of them, over the last five minutes:

| The service | Status |
| --- | --- |
| sends heartbeats, or a probe checks it | as before, and Degraded when its requests fail or are slow ([thresholds](incident-runbook.md)). Each new heartbeat is an observation, so with one an hour that takes up to two hours |
| never sent a heartbeat, and its requests fail or are slow | Degraded, with an incident after three observations (one a minute) |
| never sent a heartbeat, and fewer than half of its requests fail, or fewer than the threshold from 100 requests on | Healthy (`requests_served`) |
| never sent a heartbeat, and has only a few requests, most of them failed | Unknown (`too_few_requests`) |
| never sent a heartbeat, and has no request | Unknown. This opens no incident, because no requests can mean no traffic. An open incident stays open until requests succeed |
| sent heartbeats and stopped, and sends nothing but traces | Unknown, with the incident of [a service that stops reporting](incident-runbook.md#a-service-that-stops-reporting), whatever its requests do |
| sent heartbeats and stopped, but metrics, queues or events still arrive | Unknown, or Degraded when its requests fail or are slow. Successful requests neither make it Healthy nor end an incident |

A service moved from the PulseRill SDK to OpenTelemetry alone has stopped its heartbeats: it keeps that incident, and its requests decide only once its last heartbeat is older than the 1-minute detail, seven days by default.

A service that sends only traces and crashes is not reported. Add an HTTP probe (`HM_PROBES_FILE`, [configuration](configuration.md)) for a service whose silence must raise an alert. In `GET /v1/services`, `signals.fromTraces` is `true` when the numbers come from traces; `freshness` and `instances` stay about heartbeats.

## Responses

Failures are a `google.rpc.Status` in the request's encoding (JSON for any other content type). Its message starts with the PulseRill code.

| Status | Code                                                                                                  | Retry                                            |
| ------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 200    | stored; `partial_success` counts refused spans                                                        | no                                               |
| 400    | `invalid_otlp`: not a decodable request (bad gzip, bad protobuf or JSON)                              | no                                               |
| 401    | `unauthorized`                                                                                        | no                                               |
| 403    | `credential_scope_denied`                                                                             | no                                               |
| 413    | `body_limit`, `decoded_body_limit`: over `HM_MAX_OTLP_DECODED_BYTES`                                  | no; send smaller batches                         |
| 415    | `unsupported_media_type`, `unsupported_encoding`                                                      | no                                               |
| 429    | `rate_limit`, or no span stored and a retry can succeed (`ingest_quota`, `source_ingest_quota`, `instance_identity_limit`: `Retry-After` is when the oldest active instance goes idle) | after `Retry-After` |
| 503    | `storage_pressure`, `storage_capacity` (the storage worker is busy: the export could not start within 1.5 seconds; or [too many large bodies](error-codes.md) were still arriving), `collector_unavailable` | after `Retry-After`  |

A large batch is never refused whole for its span count. Spans that fit are stored and the rest are reported in `partial_success`, for example `20 of 1500 spans rejected: span_conflict 12; too_old 8`; per-source refusals name the sources (`source_disabled 40 (the service is disabled: shop/production/billing)`). Rejection reasons:

| Reason                                                                     | Meaning                                                                                                        |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `missing_service_name`                                                     | no `service.name` and a services credential                                                                    |
| `invalid_resource`, `invalid_scope`, `invalid_span`                        | that part is malformed or outside the protocol v2 limits; the rest is stored                                   |
| `scope_denied`, `source_denied`, `unknown_source`, `source_disabled`       | the resource's source is refused (see Identity and Credentials)                                                |
| `instance_identity_limit`, `source_ingest_quota`                           | the source's instance or batch limits (see Identity)                                                           |
| `span_window`                                                              | spans past `HM_MAX_SPANS_PER_SECOND` × 10 in one request; never stored, retrying them does not help           |
| `span_quota`, `trace_quota`                                                | a new trace while the app's 10-second span window or per-minute trace quota is full: refused whole, with its later spans until `HM_OTLP_MAX_SPAN_AGE_SECONDS` after its last refused span (within the bounds in [error codes](error-codes.md)), never with a 429, even when nothing of the request is stored; a stored trace's spans past twice the window (`span_quota`) |
| `clock_skew`, `too_old`                                                    | ends more than `HM_TRACE_CLOCK_SKEW_MS` ahead, or more than `HM_OTLP_MAX_SPAN_AGE_SECONDS` (1 hour) ago        |
| `span_conflict`                                                            | the span id is already stored with other content                                                               |
| `trace_span_limit`, `trace_cycle_or_depth`                                 | the trace's `HM_MAX_SPANS` or `HM_MAX_TRACE_DEPTH`, counted across every service of the trace; a span the request stored and a later cut in the same request deleted ([distributed tracing](distributed-tracing.md)) is counted here too, unless the cut went past the 1000 spans one storage transaction may cut (shared by the request's resource groups and any requests committed with them) and maintenance deleted it; while such a cut that will empty a trace is pending, a span that repeats or hangs below one it has yet to delete is refused and not stored later ([API reference](api-reference.md)) |
| `ingest_quota`, `storage_pressure`                                         | the app or the collector refuses the rest of the request                                                       |

OTLP has no packet receipt, so a retry is matched span by span: a span already stored with the same content (an earlier attempt of the same export, for example after a 429 or 503 that came after part of the request was stored) is accepted again, neither stored twice nor rejected.

The storage worker stores a request in chunks of 500 spans, so other requests (reads included) are served between chunks, and the network front runs at most two exports at once. `npm run measure:otlp` measures this on your hardware; see [testing and performance](testing-and-performance.md).

## The OpenTelemetry Collector

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:4318
exporters:
  otlp_http/pulserill: # named otlphttp in older releases
    endpoint: https://collector.example # the exporter adds /v1/traces
    encoding: proto # gzip is the default compression
    headers:
      authorization: "Bearer ${env:PULSERILL_INGEST_TOKEN}"
    sending_queue:
      batch:
        flush_timeout: 1s
        min_size: 8192 # spans
        max_size: 8192 # 4096 for both with encoding: json
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlp_http/pulserill]
```

Use a services credential, and keep a batch under the span window (`HM_MAX_SPANS_PER_SECOND` × 10, 20000 by default) and under 4 MiB decoded. `max_size` bounds the batch: without it, larger batches are passed on. Below the span limit a batch of 8192 does not fill within a second, so `flush_timeout: 1s` sends about one request a second, well under `HM_REQUESTS_PER_MINUTE` (120). At a sustained rate over `HM_MAX_SPANS_PER_SECOND`, new traces are refused whole in `partial_success` (`span_quota`), which the exporter does not retry; raise the limit for more. `npm run test:interop` runs this configuration in a real OpenTelemetry Collector (contrib 0.167.0). There is no logs or metrics endpoint, so give PulseRill's exporter a `traces` pipeline only.

## Next.js

Next.js creates a client span per `fetch`, named `fetch GET https://host/path?query`, with pre-1.21 HTTP attributes. PulseRill names such a span `{method} {server.address}` (`GET api.example`), keeps the original name in `pulserill.original_name` and redacts credentials in the URL. For spans in the current conventions, set `NEXT_OTEL_FETCH_DISABLED=1`, register `@opentelemetry/instrumentation-undici` in `instrumentation.ts` and set `OTEL_SEMCONV_STABILITY_OPT_IN=http`. (Not run against a Next.js application here.)

## What is stored

- Attributes in older semantic conventions are stored under the current key unless the span has both: `http.method` → `http.request.method`, `http.status_code` → `http.response.status_code`, `http.url` → `url.full` (and `url.path`), `http.target` → `url.path` and `url.query`, `http.scheme` → `url.scheme`, `http.user_agent` → `user_agent.original`, `net.peer.name` → `server.address`, `net.peer.port` → `server.port`, `net.sock.peer.addr`/`port` → `network.peer.address`/`port`, `net.protocol.version` → `network.protocol.version`, `db.system` → `db.system.name`, `db.operation` → `db.operation.name`, `db.statement` → `db.query.text`, `db.name` → `db.namespace`, `messaging.destination` → `messaging.destination.name`; `next.route` gives `http.route` when the span has none.
- The `engine` label is the canonical engine, and an `engine` filter matches its synonyms: `postgres` and `pg` find `postgresql`, `mssql` and `sqlserver` find `microsoft.sql_server`, `mongo` finds `mongodb`, as in the SDK.
- Secrets are redacted before storage, and before a long text is cut to its limit (2048 characters for an attribute value, 512 for a span name, 256 for an event name or status message). An attribute whose last key segment is a credential name (`authorization`, `cookie`, `password`, `token`, `api_key`, and so on, in any case, with `-` or camelCase read as `_`: `x-api-key`, `keyStorePassword`, and keys ending in `_password`, `_token` and so on) has its whole value replaced. In every other string (attribute values and keys of spans, events, links and resources, span and event names, status messages) these are replaced: credentials in URLs (user info and credential query or fragment parameters, of each URL when several follow without whitespace, but not of one percent-encoded in a parameter), the credential after `Bearer`, `Basic`, `Digest`, `Token` and `ApiKey`, JSON Web Tokens, the value of a credential-named argument (`--password=value`, `--password value`, also as separate `process.command_args` items) and the value of a credential-named JSON member (`{"password":...}`, as a key-value list attribute is stored): a string, a number or a list of them, while the members of an object go by their own names. In a span or event name also the value of a credential-named `name=value` without dashes (`password=value`) is replaced. Anything else is stored as sent: a secret under an ordinary key, one behind an escape of JSON text (`\"` around a name or a value, `\u0026` for `&`, `\/` for `/`), in free text without one of these forms, or in `tracestate`, is not recognized. Do not put secrets in span or event names: a name is meant to be shared by many spans, and only these forms are recognized in it.
- The instrumentation scope is kept as `otel.scope.name` and `otel.scope.version` span attributes; start and end times keep microseconds (fractional milliseconds), so spans that start in the same millisecond keep their order.
