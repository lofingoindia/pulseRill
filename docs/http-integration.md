# HTTP integration: send metrics and traces from any language

For traces alone, an [OpenTelemetry SDK](otlp.md#from-an-opentelemetry-sdk) is less work than this protocol.

`POST /v1/ingest/traces` accepts trace protocol v2 (the OpenTelemetry span model: kinds `internal`, `server`, `client`, `producer`, `consumer`, status, attributes, links, tracestate and a batch `resource`), up to 1000 spans per packet; the TypeScript SDK sends only v2. Version-1 trace packets remain accepted, with the optional `captureReason`, `producer` and `job` fields described in [job/trace metadata HTTP contracts](jobs-and-trace-metadata.md). See [OpenAPI](openapi.json) for both schemas.

A trace packet may be sent with `Content-Encoding: gzip`, usually about a tenth of the size. `HM_MAX_TRACE_BODY_BYTES` (1 MiB) applies to the body as sent (`413 body_limit`) and after decompression (`413 decoded_body_limit`); a body that is not gzip gets `400 invalid_request`, and any other encoding `415 unsupported_encoding`. The receipt covers the decompressed packet, so a retry may be sent with or without compression. No other `/v1/ingest` route decompresses.

Other languages can also use [authenticated queue snapshot ingestion](queues.md), with exact reviewed engine/queue/vhost aliases, the ordinary version-1 envelope and bounded background delivery.

V2 ingestion acknowledgments also deliver an optional [bounded temporary diagnostic sampling policy](diagnostic-sampling.md). Other languages can negotiate it using immutable source ceilings and a monotonic local expiry; it adds no monitoring request to normal business execution. Existing V1 batches remain valid.

Provision an application/environment/service and a dedicated ingest token. Use a stable bounded instance name and a new boot UUID for each process start. Locally aggregate requests and latencies; never send one monitoring HTTP request per business request. Every 15–60 seconds, create an immutable version-1 batch, enqueue it in a bounded memory queue and send from a background thread/task. Monitoring failure must not change business HTTP responses, transactions or job outcomes.

```json
{
  "version": 1,
  "app": "hotel",
  "environment": "production",
  "service": "booking-api",
  "instance": "booking-1",
  "boot": "62a7853b-47c4-41a0-b462-7722682cbbcc",
  "sequence": 1,
  "start": 1791532800000,
  "end": 1791532815000,
  "metrics": [
    {
      "name": "http.requests",
      "value": 12,
      "labels": { "route": "/bookings/:id" }
    },
    {
      "name": "http.errors",
      "value": 1,
      "labels": { "route": "/bookings/:id" }
    },
    {
      "name": "http.duration",
      "count": 12,
      "sum": 180,
      "buckets": [0, 4, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      "labels": { "route": "/bookings/:id" }
    }
  ]
}
```

The timestamps above are illustrative: replace them with a current UTC minute-bounded interval. POST JSON to `/v1/ingest/metrics`. Use the same identity schema with `status`, `reason`, `capabilities`, `dependencies` for heartbeats; `events` for safe events; `spans` for tracing. Consult [OpenAPI](openapi.json) for strict fields and [API reference](api-reference.md) for semantic constraints.

Recommended source defaults mirror the SDK: two-second timeout, three attempts with bounded backoff, four-minute expiry, at most 12 packets and 200 series, no disk spool. Retry identical bytes after an ambiguous timeout, never reassign the original interval to a new sequence. Drop permanently invalid batches on 400/401/403/404/409/413/422 and expose a safe local diagnostic. On 429/503, preserve only the finite queue and continue serving business traffic.

Use HTTPS remotely. Keep the token in server-side secret storage. Never forward authorization/cookies, SQL text, query parameters, request bodies, provider payloads, personal data or baggage to the collector. Normalize routes before incrementing counters. Distinguish database **client latency** from optional server statistics; distinguish queue backlog from processed counters. Missing capabilities are `unsupported`, `permission_denied`, `not_configured`, `unavailable` or `stale`, not zero.

W3C `traceparent` version 00 has a nonzero 32-hex trace id, nonzero 16-hex current span id and 2-hex flags. Continue a valid incoming traceparent by default and follow its sampled flag (OpenTelemetry ParentBased sampling); for internet-facing routes, record it as a span link and start a new root instead, as the SDK's `publicEndpoint` does. Sample roots deterministically from the trace id (TraceIdRatioBased) at the collector-negotiated rate, so services agree on each trace. Allocate a new span id at each participating boundary. Forward baggage only to explicitly approved internal origins, never to third parties. HMAC proofs ([trace trust](trace-trust.md)) are an opt-in alternative for authenticated continuation. Legacy raw `link` is unverified correlation. Document sampled/dropped coverage instead of claiming complete traces.
