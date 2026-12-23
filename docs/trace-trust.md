# HTTP trace trust

## Default: W3C Trace Context is continued without a proof

**Trust default change.** Earlier versions started a new root for every incoming request and continued an incoming trace only with an HMAC proof. The SDK now continues a valid incoming W3C `traceparent` by default, with no proof. `monitor.request()` reads `traceparent`, `tracestate` and `baggage` from the request headers. `span(..., { incoming })` takes a WHATWG `Headers`, a Node header object or a bare traceparent string.

Reason: interoperability with OpenTelemetry. An OpenTelemetry-instrumented service sends plain W3C headers and has no way to sign them, so requiring a proof split every mixed trace in two. The continued span follows the parent's sampled flag (OpenTelemetry ParentBased sampling); see [distributed tracing](distributed-tracing.md).

Parsing rules:

| Header        | Rule                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `traceparent` | Version `00` must be exactly 55 characters. Higher versions are parsed best effort. Version `ff`, all-zero trace or span ids and uppercase hex are rejected. |
| `tracestate`  | Kept only with a valid traceparent. At most 32 members; over 512 characters, members longer than 128 characters are removed first, then members from the right. An invalid header is discarded. |
| `baggage`     | Invalid members are removed; at most 64 members and 8192 bytes are kept, skipping whole any member that would not fit. Forwarded only to `propagateTo` origins. |

### Risks and mitigations

A caller that can reach the route can send its own `traceparent`:

| Risk                                                   | Mitigation                                                                                                                                         |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Force sampling of its own requests (sampled flag set)  | Bounded by the collector's per-minute trace limit (`HM_MAX_TRACES_PER_MINUTE`) and the per-trace span budget (`maxSpansPerTrace`, `HM_MAX_SPANS`). |
| Choose the trace id, or join an existing trace         | Mark internet-facing routes with `publicEndpoint`.                                                                                                |
| Inject baggage that is forwarded to third parties      | `monitor.fetch` forwards baggage only to origins in `propagateTo`, never to other origins.                                                         |

With `publicEndpoint`, the incoming context becomes a span **link**: the route starts a new root with its own sampling decision, and incoming baggage is dropped. `publicEndpoint` applies to HTTP routes only: the RabbitMQ, BullMQ and job adapters ignore a client-wide `publicEndpoint` and continue a message's W3C context.

When `monitor.fetch` adds trace headers and the request follows redirects (the default), the SDK follows them itself, hop by hop, as Node's fetch would (same statuses, 20-redirect limit and method rewrites). `traceparent` and `tracestate` go on only to a hop on the first origin or a `propagateTo` origin, `baggage` only to a `propagateTo` origin, and a header dropped at one hop is not sent again on a later hop. Headers the caller set follow the redirect as usual. A `Request` object with its own body, given without `init.body`, and a request with `mode: "no-cors"` are sent untouched, without trace headers, unless `redirect` is `"manual"` or `"error"`. With `mode: "same-origin"` a cross-origin hop is refused before it is sent, as Node's fetch refuses it.

```ts
const monitor = new MonitorClient({
  ...identity,
  endpoint: process.env.MONITOR_URL!,
  token: process.env.MONITOR_INGEST_TOKEN!,
  instance: process.env.STABLE_INSTANCE_ID!,
  // true, false (default) or a function of the request. Name the internal
  // paths and treat every other request as public:
  publicEndpoint: (request) => !new URL(request.url).pathname.startsWith("/internal/"),
});
// Per span:
await monitor.span("webhook.receive", "server", work, {
  incoming: request.headers,
  publicEndpoint: true,
});
```

The function form is evaluated by `monitor.request()` and `monitor.middleware()`. If it throws, the request is treated as public. Name the internal paths and treat the rest as public, not the other way round: routers match more spellings of a path than a string comparison does (Express ignores letter case by default). The middleware treats a request target with no URL that names the same path (dot segments, a backslash, an invalid host or port) as public without asking the function, and accepts no proof for it. Never decide by the host: the host in `request.url` comes from the client's `Host` header, so a caller can claim any (see [web frameworks](web-frameworks.md#incoming-traceparent-continued-by-default)). `span()` uses the per-span option, or the client option only when that is a boolean. Trace context is observability metadata. It never grants business authority; keep the application's normal authentication and authorization.

## Opt-in HMAC mode: TraceTrust

`TraceTrust` authenticates narrowly configured service provenance with a distinct operator-owned per-edge key of at least 32 bytes. Configure it when an incoming traceparent must not be continued without proof. Once `traceTrust` has `peers`, an incoming traceparent without a valid `x-monitor-trace-proof` is linked, not continued; a verified proof continues it. The per-span option `requireProof` overrides this (`true` links unproven context even without peers, `false` continues it). Unproven context's baggage is dropped, as on a public endpoint. The deprecated span option `trusted` has no effect.

In HMAC mode the queue adapters keep their earlier semantics: a message with a verified `x-monitor-message-proof` (or signed BullMQ metadata) starts a consumer span in a new trace that **links** to the producer, and an unsigned W3C context is linked, not continued. Without `trust`, the consumer is the producer's child in the same trace.

Peers must share an application/environment; configure separate keys for other environments and service edges. Never send these keys to a browser or place them in message payloads, logs or telemetry.

```ts
import { MonitorClient, TraceTrust } from "@pulserill/sdk";

const identity = {
  app: "restaurant",
  environment: "production",
  service: "orders-api",
};
const traceTrust = new TraceTrust(identity, {
  destinations: [
    {
      service: "orders-worker",
      origin: "https://orders-worker.internal",
      key: process.env.ORDERS_WORKER_TRACE_KEY!,
    },
  ],
});
const monitor = new MonitorClient({
  ...identity,
  traceTrust,
  endpoint: process.env.MONITOR_URL!,
  token: process.env.MONITOR_INGEST_TOKEN!,
  instance: process.env.STABLE_INSTANCE_ID!,
});
// The proof binds this URL; on a followed redirect only the first hop carries it.
await monitor.fetch(
  "https://orders-worker.internal/work",
  { redirect: "error" },
  { propagate: true, operation: "dispatch", dependency: "orders-worker" },
);
```

Configure the receiver with its own identity and `peers: [{ service: "orders-api", key }]`. `monitor.request()` verifies proofs automatically when its client has peers. Other server integrations call `trust.verifyHttp(request)` and pass the returned opaque capability to `span(..., { root: true, ingress })`. Use the actual endpoint URL, including method/path/query, rather than an untrusted forwarded-host assertion.

### Behind a reverse proxy

A proof binds the URL the caller used. A proxy that terminates TLS, changes the `Host` header or removes a path prefix makes the receiver see another URL, so the proof would not match. Tell the receiver which URL its callers use:

```ts
const traceTrust = new TraceTrust(identity, {
  peers: [{ service: "orders-api", key: process.env.ORDERS_WORKER_TRACE_KEY! }],
  // One URL, or an array of at most 20. Add a path only if the proxy removes it:
  // with "https://gateway.example.com/orders", the caller's /orders/work arrives as /work.
  publicUrl: "https://orders-worker.internal",
});
```

With `publicUrl` set, a proof must be signed for one of these URLs plus the path and query the service received; the `Host` header no longer counts, and `Forwarded` and `X-Forwarded-*` headers are never read, because any client can send them. A proxy that replaces the path in another way than by removing a prefix is not supported. When an otherwise valid proof was signed for another URL, the call is linked, not continued, and the SDK warns once (`PULSERILL_SDK_TRACE_PROOF_URL`).

`monitor.fetch` adds a proof only when propagation is enabled for the request, a `TraceTrust` destination matches the origin and `dependency`, and a span is active. With `redirect: "follow"` (the default) the SDK follows redirects itself and sends the proof on the first hop only, since it binds that URL. This holds for `mode: "same-origin"` too. It never overwrites a caller-set `x-monitor-trace-proof`.

## Cross-language proof

Header `x-monitor-trace-proof` contains `base64url(UTF8(JSON)).base64url(HMAC-SHA256(key,payloadBase64url))`, without padding. The JSON has exactly these keys: `v:1`, `app`, `environment`, `service` (sender), `to` (receiver), `at` (Unix milliseconds), `nonce` (16 random bytes, lowercase hex), `parent` (the exact W3C header), and `binding`. `binding` is lowercase SHA256 hex of `UPPERCASE_METHOD + "\n" + origin + pathname + search`. Sign the transmitted base64url bytes, not a separately serialized JSON object.

The receiver checks the signature in constant time, its exact scope/service, known peer, actual request binding (on `publicUrl` when it is set) and exact parent. Proofs expire after 30 seconds; clock lead is limited to five seconds. Each nonce is consumed once: the receiver keeps every verified nonce, grouped by the second of its `at`, until no proof from that second can pass the age check (at most 36 seconds), so a replay inside the window is always refused. The set is bounded by `maxProofsPerSecond` (default 1000, so 36,000 nonces; measured about 165 bytes each on Node 24, so about 6 MiB at most, and about 6 MiB more for each further 1000 a second), and memory follows the actual rate below that. A receiver that verifies more proofs than that drops whole seconds of nonces, oldest first, and from then on refuses every proof from a dropped second or earlier, because it can no longer tell such a proof from a replay: those requests are linked, not continued, and business work is never blocked. Fresh proofs keep joining as long as no single second carries more than about 36 times `maxProofsPerSecond`; past that, some fresh proofs are linked too. A receiver whose wall clock steps back by more than about 31 seconds can link every proof for roughly the size of the step minus 31 seconds. The SDK warns once (`PULSERILL_SDK_TRACE_PROOF_LIMIT`). See [configuration](configuration.md) for sizing. A minted ingress capability is consumed once inside the SDK and checked against the receiving client's scope.

```ts
const traceTrust = new TraceTrust(identity, {
  peers: [{ service: "storefront", key: process.env.STOREFRONT_TRACE_KEY! }],
  maxProofsPerSecond: 2000, // default 1000
});
```

Stored spans carry `boundary: public|internal|local`; migration 3 marks preexisting spans `legacy`. These are source observations, not business access grants. The collector's ingest scope remains authoritative.

Queue provenance has its own opt-in signed message contract (`MessageTraceTrust`), documented in [RabbitMQ](rabbitmq.md#independent-signed-message-provenance-opt-in) and [BullMQ](bullmq.md). HTTP trust does not grant queue trust. Legacy `jobLink()`/`link` correlation remains unverified.
