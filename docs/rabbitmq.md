# RabbitMQ integration and signed message traces

See [job/trace metadata contracts](jobs-and-trace-metadata.md) for negotiated producer service/span evidence and optional `timing(message)` owner-known execution facts. `timing` is synchronous: a promise returned from it is ignored and its rejection is swallowed. Redelivery does not establish an attempt number or eligibility timestamp.

The optional `@pulserill/sdk/rabbitmq` entry observes existing owner-created AMQP handles. It imports no RabbitMQ driver and starts no connection, channel, consumer, queue or timer. Native qualification used RabbitMQ **4.3.6**, Erlang OTP **27.3.4.19** (the `rabbitmq:4.3.6-management` image) and amqplib **2.2.0**. Other drivers may supply the documented structural handles; that alone does not qualify their behavior.

Register the publisher, consumer and broker-monitor sources through the [online admin API](online-management.md). Enable the required `queue.*` names, fixed `engine`, `queue` and optional `vhost` label values, and diagnostic span codes `queue.publish` / `queue.process`. Register broker capabilities/reasons used by the adapter. Raw queue/vhost names may contain characters excluded from telemetry labels: map them to reviewed aliases. Never use customer IDs, delivery tags, message IDs, routing payloads or job data as labels. The broker source type is `rabbitmq`; a mixed API/worker source can keep its existing immutable type and enable queue metrics.

## Owner-created publisher and consumer handles

```ts
import type { ConsumeMessage } from "amqplib";
import {
  rabbitmqPublisher,
  rabbitmqConsumer,
  rabbitmqAcknowledgements,
  rabbitmqConnection,
} from "@pulserill/sdk/rabbitmq";

const queue = {
  engine: "rabbitmq" as const,
  queue: "orders",
  vhost: "production",
};
// connection/channel are the application's already-created handles.
const publisher = rabbitmqPublisher(producerMonitor, channel, queue, {
  confirms: true, // Only set for an actual owner-created ConfirmChannel.
  queueName: "orders.raw",
  maxPending: 128,
  confirmDeadlineMs: 30000,
});
const connectionObserver = rabbitmqConnection(
  producerMonitor,
  connection,
  queue,
);
const acceptedByBuffer = publisher.sendToQueue(
  "orders.raw",
  originalBuffer,
  {
    persistent: true,
  },
  originalConfirmCallback,
);
// Keep the application's existing handling of false, drain and confirms.

const reportAck = rabbitmqAcknowledgements(workerMonitor, queue);
const handler = rabbitmqConsumer(workerMonitor, queue, async (message: ConsumeMessage | null) => {
  // The broker cancelled the consumer (its queue was deleted): consume again or stop.
  if (!message) return resumeConsuming();
  const result = await originalBusinessHandler(message);
  // If this is the owner's existing success policy:
  consumerChannel.ack(message);
  reportAck("ack"); // Report only after the real owner operation succeeds.
  return result;
});
// Pass handler into the owner's existing consumer callback/error policy.
// Report a NACK/reject after the owner calls it, with its actual requeue choice.
// reportAck("nack", { requeue: true });

// Alongside the owner's existing deadline scheduler:
publisher.sweep();
// During owner shutdown/replacement, before closing its handles:
publisher.dispose();
connectionObserver.dispose();
```

The facade preserves Buffer identity, synchronous boolean returns, the driver's exact option/callback declarations, callback argument count/receiver and business errors. Trace headers are added to a cloned options/header object; original objects remain unchanged. Existing `traceparent` or message-proof headers are never replaced. Calls to an unregistered raw queue/exchange/routing key bypass observation. The facade never changes declarations, bindings, routing, prefetch, retries, dead-letter configuration, ACK/NACK policy or connection recovery. It adds no `error` listener, so the owner's error handling remains responsible for its handles.

`queue.published` means the driver's publish invocation returned. A false return is buffer backpressure; it does not mean broker rejection. `queue.confirmed` means a native confirmation callback accepted the publication; it does not prove consumer processing. amqplib 2.2.0's native `message nacked` callback increments `queue.publish_failed`. Synchronous invocation failures also increment that counter without claiming broker durability. A transport close, unknown confirmation error or expired observation increments `queue.publish_uncertain`; the owner decides whether/how to retry. No monitor retry occurs. Publish duration measures the invocation; confirm duration measures the finite observed confirmation delay. Pending observation is capped at 128; excess is counted as `queue.observation_dropped` while original owner callbacks continue.

`queue.delivered`, `redelivered`, `processed`, `failed` and `processing_duration` describe wrapper executions and handler results. A `null` message (amqplib's signal that the broker cancelled the consumer) goes to your handler as it is and records nothing; handle it there, as without the SDK. Handler success is separate from ACK success. `acks`, `nacks` and `requeues` are explicit owner reports. The adapter does not guess how many deliveries an `allUpTo` acknowledgment covered; supply a known `count`. `terminal` requires an explicit owner report and does not infer a configured dead-letter route from a reject. Broker `terminal_ready` is an independently observed allowlisted dead-letter queue depth.

## Trace propagation (default)

`rabbitmqPublisher` puts W3C `traceparent` and `tracestate` into the message headers, unless the caller already set `traceparent` or `x-monitor-message-proof` (a caller-set `tracestate` is also kept). `rabbitmqConsumer` continues that context: one trace, and the `process {queue}` span (kind `consumer`) is the child of the `publish {queue}` span (kind `producer`), both with OpenTelemetry `messaging.*` attributes (`messaging.system.name: "rabbitmq"`; the vhost is `pulserill.vhost`); see [span names and attributes](distributed-tracing.md#span-names-and-attributes). Outside sampled work the publisher sends a not-sampled traceparent, so the consumer follows the producer's decision. Either side can be a plain OpenTelemetry AMQP instrumentation using W3C headers. `propagate: false` disables adding (publisher) or continuing (consumer) the context.

## Bounded broker reads

```ts
import {
  rabbitmqAdapter,
  recordRabbitSnapshot,
} from "@pulserill/sdk/rabbitmq";

const probe = rabbitmqAdapter({
  metricsUrl: "https://rabbit-metrics.internal",
  managementUrl: "https://rabbit-management.internal",
  username: process.env.RABBIT_MONITOR_USER!,
  password: process.env.RABBIT_MONITOR_PASSWORD!,
  queues: [
    {
      name: "orders.raw",
      alias: "orders",
      vhost: "/",
      vhostAlias: "production",
    },
  ],
  intervalSeconds: 30,
  timeoutMs: 2000,
});
let previousObservation = 0;
async function ownerScheduledProbe() {
  const snapshot = await probe();
  // Cached evidence keeps its original time; never heartbeat it as fresh evidence.
  if (snapshot.observedAt === previousObservation) return;
  previousObservation = snapshot.observedAt;
  recordRabbitSnapshot(brokerMonitor, snapshot);
  brokerMonitor.heartbeat(
    snapshot.status,
    snapshot.reason,
    snapshot.capabilities,
  );
}
// Invoke from an existing bounded scheduler, normally every 30–60 seconds.
```

Use a separate monitoring credential with the minimum Management tag/read scope appropriate to the deployment. The native fixture verified exact queue reads using a `management` user with configure/write/read resource permissions `^$`, and rejection/concealment of mutations and another vhost. A monitoring credential never needs queue write/configure permissions. Review actual deployment tags/permissions independently.

The adapter reads existing aggregate `/metrics`, the Management AMQP-listener health endpoint and at most **five exact allowlisted** queue paths with a narrow `columns` projection. It never requests full queue inventories, per-object/detailed metric endpoints, message contents or `/get`, and never enables plugins. URLs must be HTTPS or loopback HTTP without embedded credentials, query or fragment; a path prefix (for example a Management `path_prefix`) is kept. `allowInsecureHttp: true` allows plain HTTP to other hosts on a private network; Management credentials then travel unencrypted. Management Basic credentials are sent only to Management `/api/` requests, never to the separately configured metrics endpoint. An authenticated metrics proxy requires an explicitly endpoint-scoped owner transport; do not copy Management credentials to it.

All reads are serial under a 100–5,000 ms total deadline (default 2,000 ms), with at most 256 KiB decoded response bytes, no redirects and one outstanding operation even if a transport ignores cancellation. The minimum interval is 30 seconds. Cached snapshots retain their original `observedAt`; `recordRabbitSnapshot` emits the same object only once. Source flushes remain independent from the business path.

Missing plugins, denied permissions and unavailable monitoring transport report capability states and **Unknown** rather than inventing a broker outage. A native AMQP-listener health failure can report Down; observed disk/memory alarms report Degraded. Connection/channel gauges describe the observed existing handle; they are not a complete broker-health proof. Ready and unacknowledged depths are distinct. Consumers are measured only when provided by the native response. Oldest-message age is unsupported without a separately approved source observation; no queue peek is performed.

`queue.broker_*_total` values are server lifetime-counter snapshots stored as **gauges**, separate from source interval counters. Differences need reset-aware interpretation after broker restart. `queue.producer_age` measures signed producer-to-handler elapsed time in milliseconds, including transport/delay/retry; it is not queue eligibility wait time.

## Independent signed message provenance (opt-in)

```ts
import { MessageTraceTrust } from "@pulserill/sdk/message-trace";

const producerTrust = new MessageTraceTrust(producerMonitor.options, {
  destinations: [
    { ...queue, service: "orders-worker", key: process.env.QUEUE_TRACE_KEY! },
  ],
});
const workerTrust = new MessageTraceTrust(workerMonitor.options, {
  peers: [
    { ...queue, service: "orders-api", key: process.env.QUEUE_TRACE_KEY! },
  ],
});
// Construct publisher with trust:producerTrust, destinationService:"orders-worker".
// Construct consumer with { trust:workerTrust }.
```

Configure separate 32–512 byte trace keys per reviewed service/engine/queue/vhost edge. HTTP trust never grants queue trust. Each trust object permits at most 20 peers and 20 destinations. The default lifetime is one hour; both ends may explicitly configure 60 seconds through seven days for delayed work. Message trust is opt-in and keeps its semantics: a verified message starts a **new trace** linked to the producer and follows the producer's sampled flag; each retry/redelivery is a separate attempt. With `trust` configured on the consumer, the W3C context of a message without a valid proof (unsigned, invalid or expired) is only linked, not continued: the execution is a new trace that names no producer. Business work is never blocked. Producer/consumer spans never remain open across queue waiting time.

For another language, write AMQP headers `traceparent` and `x-monitor-message-proof`. The proof is `base64url(UTF8(JSON)).base64url(HMAC-SHA256(key, "health-monitor-message-v1\n" + payloadBase64url))`, without padding. Its JSON must contain exactly `v:1`, `app`, `environment`, `service` (sender), `to` (receiver), `engine`, `queue` (reviewed alias), `vhost` (alias or empty string), `at` (Unix milliseconds), `expires` (Unix milliseconds) and `parent` (exact W3C header). Sign the transmitted base64url bytes; serialization order is not independently canonicalized. Match the exact application/environment/recipient/engine/aliases/known sender and parent. Verify the HMAC in constant time, expiry, a maximum five-second future clock lead and the receiver's configured maximum lifetime.

Verification returns an opaque single-use in-process capability. Legitimate redelivery may verify the original proof again within its lifetime. There is deliberately no one-shot message replay cache: this proof grants trace provenance, not business authorization, exactly-once delivery, deduplication or acknowledgment authority. Preserve the application's business authentication/idempotency policy. Never export raw headers, proof/key, payload, message IDs or handler results. Legacy `jobLink()` remains unverified compatibility correlation.

## Reproduce native qualification

```sh
npm ci
npm run test:rabbitmq
```

On Linux the native fixture starts a disposable RabbitMQ container on loopback ports with private credentials, vhosts and queues, and owns its lifecycle. It must not stop an existing broker. The runner writes its report to `.local/qualification/messaging-adapters-rabbitmq.json`.

The 26 native checks cover real confirms/NACKs, exact ACK behavior, requeue/redelivery, owner retry and dead-letter routing, prefetch, restart and transport uncertainty, independent queue depths, missing plugin/Management failure, large inventory bounds, signed fresh attempt traces through HTTP ingestion/history, collector unavailability, payload exclusion and real memory-alarm blocked/unblocked recovery. These functional/short local measurements do not satisfy the full matched mixed-workload and sustained performance gates, which remain open.

Official reference points: [confirms and acknowledgments](https://www.rabbitmq.com/docs/confirms), [aggregate metrics](https://www.rabbitmq.com/docs/prometheus), [Management permissions](https://www.rabbitmq.com/docs/management), [Erlang compatibility](https://www.rabbitmq.com/docs/which-erlang), [amqplib 2.2.0 source](https://github.com/amqp-node/amqplib/tree/v2.2.0).
