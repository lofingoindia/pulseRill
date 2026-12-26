# Generic jobs and bounded trace evidence

This backend API instruments an existing execution. The source owns scheduling, discovery, claims, leases, transactions, ACKs, retry policy and business idempotency. No queue, broker, timer, connection or payload codec is created. Do not wrap a RabbitMQ/BullMQ execution again with `jobRunner`: its native wrapper already owns execution metrics and a second wrapper would double-count them.

## Generic SDK integration

Compile a runner per reviewed queue identity outside execution loops:

```ts
import { jobRunner } from "@pulserill/sdk/jobs";
const runNotification = jobRunner(workerMonitor, {
  engine: "sql-jobs",
  queue: "notification-due",
});
// The existing owner already claimed this attempt and established these facts.
const result = await runNotification(() => existingOwner.execute(claimedJob), {
  attempt: ownerKnownAttempt, // One-based; omit when unknown.
  eligibleAt: ownerKnownEligibleAt, // Epoch ms, after intentional delay.
  retryDelayMs: precedingRetryDelay,
});
```

The callback returns/throws the exact owner value. Instrumentation failure before/after the callback cannot execute it twice or replace its outcome. No monitoring request is awaited during execution; flushing uses the existing bounded background transport. Business deadlines remain owner-controlled.

The observation accepts `attempt`, `eligibleAt`, `retryDelayMs` and optional correlation `metadata`. Identifiers, results, failure text, payloads and unrelated properties are not exported. Runtime-invalid numbers stay unknown. Attempts are safe integers 1–1,000,000. Timing is finite 0–604,800,000 ms. Eligibility must be a positive safe epoch integer at/before source time and at most seven days old; invalid eligibility increments `queue.clock_skew` without changing work.

| Existing metric                                 | Meaning                                                                          |
| ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `queue.started`                                 | Actual callback starts                                                           |
| `queue.processed`, `queue.failed`               | Resolved/thrown callback outcomes; failure does not establish terminal-job state |
| `queue.processing_duration`                     | Monotonic callback duration, ms                                                  |
| `queue.retries`                                 | Starts with owner-known attempt >1; absent attempts do not fabricate retries     |
| `queue.queue_wait`                              | Time since eligibility of this attempt, excluding intentional delay              |
| `queue.retry_delay`                             | Owner-known intentional delay preceding this attempt                             |
| `queue.producer_age`                            | Verified signed-message creation age, including transit/delay                    |
| `queue.clock_skew`, `queue.observation_dropped` | Invalid eligibility / failed observation                                         |

Register required metrics, fixed engine/queue/vhost labels, diagnostic span `queue.process` and the exact queue tuple. Backlog/oldest-job age is outside the runner; snapshots use [queue APIs](queues.md). A read-only SQL snapshot gains no execution/claim authority.

For producer correlation without trust, pass W3C context as `metadata`: a traceparent string, or the headers object the producer got from `client.traceHeaders()`. The execution span continues that trace as a child of the producer's span and follows its sampled flag.

```ts
// Producer, inside its own span:
const metadata = producerMonitor.traceHeaders(); // { traceparent, tracestate? }
// Worker, later:
await runNotification(() => existingOwner.execute(claimedJob), { metadata });
```

For signed provenance (opt-in), configure recipient-owned `MessageTraceTrust` in `jobRunner(..., {trust})` and supply its signed proof object as `metadata`. With `trust` configured, unsigned W3C metadata is only linked, not continued. Sender proofs bind the actual producer span, app/environment/sender/recipient/engine/queue/vhost, reviewed edge key and finite lifetime. HTTP trust grants no message trust. Legitimate retries re-verify to create separate opaque capabilities and fresh execution roots linked to the producer. Work with an invalid, expired or foreign-scope proof starts a trace that names no producer; a readable traceparent beside the proof is kept as a link. See the [message proof contract](rabbitmq.md#independent-signed-message-provenance-opt-in).

BullMQ trace attempt uses native `attemptsStarted`; `attemptsMade + 1` cannot establish execution-start count after stalls. Missing native attempt metadata stays absent. `eligibleAt(job)` and optional `retryDelayMs(job)` callbacks supply current-attempt facts. RabbitMQ redelivery is not an attempt number or eligibility timestamp; optional `timing(message)` supplies owner-known `attempt`, `queueWaitMs`, `retryDelayMs` under the same bounds. Native lifecycle metric ownership remains unchanged; these fields add no duplicate counters.

## Trace ingestion fields

The TypeScript SDK sends trace protocol v2 only, where these facts are reserved attributes and links:

| Fact            | v2 representation                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| Capture reason  | `pulserill.capture_reason`: `sampled`, `diagnostic`, `error`, `slow`                                      |
| Boundary        | `pulserill.boundary`: `public`, `internal`, `local`                                                       |
| Job timing      | `pulserill.job.attempt`, `pulserill.job.queue_wait_ms`, `pulserill.job.retry_delay_ms`                    |
| Verified producer | A link to the producer span with attribute `service.name`                                               |
| Linked incoming context | A link (with its `traceState`) when context was not continued (`publicEndpoint`, or trust configured) |

Version-1 packets remain accepted for other languages. Successful acknowledgments advertise `data.traceMetadataVersion:1`; a v1 client sends `boundary`, `captureReason`, `producer` and `job` only after observing that value:

| Optional v1 span field | Strict contract                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `captureReason`        | `sampled`, `diagnostic`, `error`, `slow`                                                |
| `producer`             | `{traceId,spanId,service}`: nonzero lowercase 32/16-hex IDs and registered service code |
| `job`                  | Nonempty object of optional bounded `attempt`, `queueWaitMs`, `retryDelayMs`            |

`sampled` means ordinary ratio selection or a sampled parent. `diagnostic` means the extra portion of an active finite diagnostic window, including its children. Error/slow fallback captures otherwise unsampled work, at most five samples/source/minute. A selected failing span can still be `sampled`. Depth, the per-trace span budget, finite SDK buffers, five-minute span duration, transport and collector quotas remain. Capture reasons are source-reported facts, not verified completeness.

Producer evidence comes only from a consumed opaque message capability (opt-in message trust); job observations cannot supply producer identity. A verified attempt has a new trace id, no parent id and a producer link. With the default W3C propagation, the attempt is instead a child span in the producer's trace. Producer spans are not held open while work waits. Timing alone establishes no provenance.

For v1 packets, collector validation requires a worker root and registered exact engine/queue/vhost attributes for job/producer fields. Producer additionally requires `internal` boundary, matching `link`, a different execution trace and service registered in the same app/environment. Invalid packets atomically roll back receipt, instance/quota changes and all spans. The collector authenticates the source; it does not receive or verify broker proofs. Arbitrary fields and `verified:true` assertions are rejected.

## Queries and coverage

`GET /v1/traces` adds `captureReason=sampled|diagnostic|error|slow|legacy` alongside existing filters. Compound capture/label/kind/error filters must match one retained span. Nonmatching retained parents remain in summary/detail. Pagination remains bounded. An admin gateway can forward this filter with a read credential for the exact scope.

`GET /v1/traces/:id?app=...&environment=...` adds `coverage:"retained_only"`. Each span adds `captureReason`, nullable `job`, `linkState` and nullable `producerLink`:

```json
{
  "captureReason": "sampled",
  "job": { "attempt": 2, "queueWaitMs": 30, "retryDelayMs": 1000 },
  "linkState": "source_reported",
  "producerLink": {
    "traceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "spanId": "bbbbbbbbbbbbbbbb",
    "service": "api",
    "evidence": "source_reported",
    "retained": false
  }
}
```

`retained` requires the exact producer app/environment/trace/span/service. One bounded join uses the existing scoped primary key; no recursive trace fetch or broker operation occurs. Out-of-order ingestion can change false to true. Sampling, drops, expiry and retention omit evidence; false does not establish absence of execution. Another app/environment's matching IDs never satisfy the link. Producer identity remains source-reported even with matching retained evidence.

`linkState` is `none`, `legacy_unverified` for a raw `link`, or `source_reported` for extended producer metadata. Missing producer/job fields are null. Additive migration gives unextended/historical rows `captureReason:"legacy"`, inventing no old facts. `partial`/`missingParent` describe missing retained parents only; missing producers are separate. `partial:false` never promises complete executions/children; detail always declares retained-only coverage.

SSE retains coalesced durable-sequence invalidations, followed by API reconciliation, with authorization revalidation on every signal/heartbeat. No payload or token is streamed.

## Verification limits

`tests/jobs.test.ts` covers exact owner outcomes despite telemetry failures, signed retry roots, bounded immutable facts/privacy, strict protocol v2 packets regardless of the acknowledgment, capture reasons, actual HTTP/history/trace/SSE/revocation, atomic rollback, cross-app producer isolation and same-span filters. V1 WAL tests preserve legacy evidence and ownership-before-migration. Native RabbitMQ/BullMQ tests verify producer descriptors and real retry-start numbers against actual engines.

Functional checks do not establish performance/capacity acceptance. Sustained four-mode load, physical storage/fairness/soak and native PostgreSQL/ClickHouse testing are separate qualification steps.
