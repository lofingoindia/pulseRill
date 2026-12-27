# BullMQ monitoring and tracing

The optional `@pulserill/sdk/bullmq` entry is implemented against **BullMQ 6.3.12** and **Node Redis 6.3.0**. Its unit tests and **31 actual native checks** pass with **Redis 8.0.5**, including independent worker processes, worker crashes/stall recovery, Redis restart, retries/delays, flows, bulk jobs, v6 Job Schedulers and verified trace links. Sustained mixed-workload performance and Linux production qualification remain separate release gates.

The SDK imports no BullMQ/Redis driver, creates no Queue, Worker, QueueEvents or Redis connection and owns no job execution policy. Applications provide their existing handles. The collector's BullMQ/Redis dependencies are development-only for native testing. SQL-backed scheduled work is observed separately (see [queues](queues.md)).

## Existing Queue submission and Worker events

```ts
import {
  bullmqProducer,
  bullmqProcessor,
  bullmqWorker,
  bullmqAdapter,
  recordBullSnapshot,
} from "@pulserill/sdk/bullmq";

const identity = { engine: "bullmq" as const, queue: "orders" };
const producer = bullmqProducer(apiMonitor, existingQueue, identity, {
  families: { "process-order": "order-processing" },
});
const acceptedJob = await producer.add(
  "process-order",
  originalData,
  originalOptions,
);
// Acceptance means the owner's Queue.add returned, not successful processing.

const processor = bullmqProcessor(workerMonitor, identity, originalProcessor, {
  families: { "process-order": "order-processing" },
  // Optional: return genuine eligibility for this attempt from an owner-known timing contract.
  // eligibleAt: (job) => ownerKnownEligibility(job),
});
// The owner supplies processor while constructing its Worker. Keep its existing
// connection, concurrency, lock, retry, removal, scheduler and error configuration.
// For exact initial local in-flight observations, attach before the owner's first run.
const observer = bullmqWorker(workerMonitor, existingWorker, identity, {
  fromStart: true,
  maxTracked: 128,
});
// During replacement/shutdown:
observer.dispose();
```

The producer preserves the original data reference, owner options, returned Job object and exact business errors. The processor preserves `this`, the actual Job, token/signal/rest arguments, result and thrown error. Monitor failures cannot cause duplicate invocation. When the producer adds trace metadata it passes a copy of the job options; the owner's object is unchanged. No job data, return value, raw error/stack, job ID, lock token or progress object is exported. Raw names are mapped through at most 20 reviewed job-family aliases; unknown names are omitted from trace attributes.

Passive Worker listeners are appended without reordering owner listeners. They observe started/delivered/completed/failed attempts, processing duration from observed active-to-outcome events, known subsequent attempts, native terminal `finishedOn`, observed retry delay (recorded only when the job has a `backoff` option and `job.delay` differs from its original `opts.delay`, because bullmq keeps the original delay on an immediate retry; a backoff delay equal to the original delay is not recorded), stalled events, readiness, progress-event counts and safe numeric progress. `queue.last_progress` is the latest observed nonnegative numeric value; it is not automatically a percentage or a total across jobs. Failed/completed events and retained failed/completed queue counts are different measurements.

At most 128 live attempt timings are admitted; weak keys do not retain Job objects/payloads. Overflow and lost timing observations are counted. Local in-flight gauges are emitted only when `fromStart` is explicitly true and continuity remains complete. A stalled event invalidates that continuity and clears finite timing slots; a forced close does not prove unfinished processors completed. Global active depth comes from the queue snapshot. Disposal removes only the adapter's listeners and makes no driver request. Worker errors are observed through Node's `errorMonitor`, which is not an error handler: they are counted while the owner has an `error` listener, a one-time listener included, and without one the error stays unhandled as it would be without the SDK.

## Queue snapshots and timing

```ts
const probe = bullmqAdapter(existingQueue, identity, {
  intervalSeconds: 30,
  timeoutMs: 2000,
  metricsConfigured: false, // Opt in only when the owner enabled Worker metrics.
});
let previousObservation = 0;
async function ownerScheduledProbe() {
  const snapshot = await probe();
  if (snapshot.observedAt === previousObservation) return;
  previousObservation = snapshot.observedAt;
  recordBullSnapshot(queueMonitor, snapshot);
  queueMonitor.heartbeat(
    snapshot.status,
    snapshot.reason,
    snapshot.capabilities,
  );
}
```

Use an existing scheduler at a 30–60 second cadence. The adapter calls existing bounded getters for waiting, active, delayed, prioritized, completed/failed retained counts and waiting children, plus paused state when supported. **BullMQ v6 pauses through queue metadata and leaves new jobs in the waiting list.** Raw waiting/prioritized counts therefore remain nonzero during a pause. `paused_waiting` includes those two depths when paused, plus any legacy paused-list depth from the public existing backend `getCounts(["paused"])`; no job scan is needed. This gauge overlaps raw waiting/prioritized and must not be added to them as a distinct job total. Missing backend support is Unsupported and missing/invalid input is Unavailable. Queue state transitions between serial reads mean a snapshot is an observation window, not an atomic business transaction. Waiting and active are not renamed to RabbitMQ ready and unacknowledged.

When explicitly configured, the adapter asks `getMetrics("completed" | "failed", 0, 0)` for at most one bucket each and stores the meta lifetime totals as gauges. This uses three existing getters by default and five with built-in metrics. Native measurements found **13/21 additional Redis commands including nested Lua commands**, after subtracting the owner's measurement calls. Passive adapter attachment/disposal added **zero commands and connections**; snapshots added **zero connections**. These counts are version/workload dependent, rather than wire request counts. It never calls `getJobs`, scans job history, enumerates Redis clients or creates QueueEvents. Worker availability and oldest eligible age are Unsupported from these count-only getters; passive per-instance Worker evidence remains distinct.

The total deadline is 100–5,000 ms, default 2,000 ms; the minimum interval is 30 seconds. An existing driver getter may not support cancellation. The adapter then returns Unknown while retaining one outstanding underlying operation until it settles, rather than multiplying abandoned requests. Cached snapshots retain their original observation time; never renew a heartbeat with cached old evidence. An unavailable getter reports Unknown, not a fabricated queue or worker outage.

Enqueue duration measures the submission call. Worker-event duration includes native outcome commit around processing; execution trace spans enclose the actual processor. Producer age includes planned delay/retry/transport and is not queue wait. Queue wait is emitted only when `eligibleAt(job)` returns a genuine owner-known eligibility timestamp for that attempt. A creation timestamp alone cannot establish retry/flow/manual-promotion eligibility. Future, invalid or older-than-seven-day timing is rejected with a clock-skew diagnostic. Delayed jobs are not labeled overdue because they were created long ago.

## Trace propagation (default)

`bullmqProducer` writes W3C context into `opts.telemetry.metadata` as the JSON carrier `{"traceparent":"...","tracestate":"..."}`, the same format `bullmq-otel` uses, so either side can be plain OpenTelemetry. `bullmqProcessor` continues that context: producer and worker share one trace, and the `process {queue}` span (kind `consumer`) is the child of the `publish {queue}` span (kind `producer`), both with OpenTelemetry `messaging.*` attributes (`messaging.system.name: "bullmq"`); see [span names and attributes](distributed-tracing.md#span-names-and-attributes).

The producer adds nothing when the queue has its own `telemetry`, or the job or `defaultJobOptions` already carries `telemetry.metadata` or `omitContext`. Outside sampled work it writes a not-sampled traceparent, so the worker follows the producer's decision. `propagate: false` disables writing (producer) or continuing (processor). The processor reads at most 8,192 metadata characters.

## Signed producer-to-worker execution links (opt-in)

The additive [job/trace metadata contract](jobs-and-trace-metadata.md) records verified producer service/span and native `attemptsStarted` after explicit collector negotiation. Optional `retryDelayMs(job)` reports owner-known preceding delay; `eligibleAt(job)` also supplies trace queue-wait timing. Both are synchronous: a promise returned from either is ignored (no value recorded) and its rejection is swallowed. Unknown facts stay absent; existing Worker lifecycle counters are unchanged.

Use the separate [message proof contract](rabbitmq.md#independent-signed-message-provenance-opt-in) with `engine:"bullmq"`, the reviewed queue alias and optional vhost alias. HTTP trust does not grant queue trust. Configure `MessageTraceTrust` peers/destinations with exact app/environment/service ownership and separate per-edge keys.

For `bullmqProducer`, opt in with `messageMetadata:true`, `trust` and `destinationService`. Both producer and worker must have no conflicting external telemetry codec. Existing Queue telemetry is rejected at adapter construction; existing job/default metadata and `omitContext` are preserved and never overwritten. The supported JobsOptions boundary is:

```ts
{
  telemetry: {
    metadata: "health-monitor-message-v1:" +
      JSON.stringify({
        traceparent: "<valid signed parent>",
        "x-monitor-message-proof": "<expiring signed message proof>",
      }),
  }
}
```

Pass receiver trust to `bullmqProcessor`. Its parser accepts at most 3,000 metadata characters and verifies the signed message contract. A verified message starts a new trace linked to the producer and follows the producer's sampled flag. With `trust` configured, unverified W3C metadata is only linked, not continued; malformed, wrong-scope and expired proofs produce unlinked execution. Business work is never blocked. A legitimate redelivery/retry can reverify the same proof during its finite lifetime. No HTTP or producer span stays open while a job waits.

Owners using addBulk, FlowProducer or v6 Job Schedulers can call `bullmqMessageMetadata(trust, identity, destinationService)` inside their producer context and explicitly apply the returned telemetry options to each reviewed job template. The helper neither invokes those APIs nor changes job data. Register reviewed custom span names in the source's diagnostic allowlist when using them. A scheduler template retains its original proof: executions after that proof expires start unlinked roots unless the owner supplies a new valid scheduling context. The monitor never renews proofs or changes scheduling policy automatically. v6 removed the old `add(...,{repeat})` APIs; use the owner's supported Job Scheduler APIs. Observability grants no authority to pause/resume, retry, remove or administer jobs.

## Native test status

Run the native suite from the repository root on Linux with `redis-server` (exactly Redis 8.0.5) on `PATH`, or `REDIS_SERVER_PATH` set to the executable: `npm run test:bullmq`. It goes through `scripts/run-qualification.sh` with a fixed 1,200-second deadline and writes its report to `.local/qualification/messaging-adapters-bullmq.json`; the npm script takes no other options.

`npm run test:bullmq` runs **31 native child checks** (32 node:test results including the parent). It uses an isolated authenticated Redis owner with AOF/always fsync and actual BullMQ/Node Redis handles. A worker subprocess is killed only after it claims a real job; another worker reclaims it after the actual lease expires. Two other subprocesses consume concurrently. HTTP producer/independent receiver proofs, ACL denial, payload exclusion, locks, retries, delays, flows, bulk submission and Job Scheduler templates are checked through real execution and authenticated collector query APIs. The trace checks keep every root (`sampleRate: 1`), except in the independent worker process: it samples no roots of its own (`sampleRate: 0`), so its span shows that it follows the verified producer's decision.

The fixture starts its own Redis server with its own working directory and relative configuration/data paths. Private credentials/configuration/AOF/logs stay in a fresh owned temporary fixture directory that is removed afterwards; worker credentials are passed through private IPC rather than argv. No shared Redis instance is stopped.

The short worker measurements use four fresh processes and 500 jobs each with identical owner concurrency/lease/durability configuration, alternating disabled/instrumented order. They measure CPU, elapsed time, throughput and RSS endpoints, while measuring no HTTP p95, mixed database work or sustained collector pressure. Do not substitute them for a sustained performance qualification.

Official references: [BullMQ v6 migration](https://docs.bullmq.io/guide/migrations/migrate-from-v5-to-v6), [connections and adapters](https://docs.bullmq.io/guide/connections), [Worker events](https://docs.bullmq.io/guide/events), [stalled jobs](https://docs.bullmq.io/guide/jobs/stalled), [built-in metrics](https://docs.bullmq.io/guide/metrics), [current API](https://docs.bullmq.io/api/index.html). Installed 6.3.12 declarations/runtime are authoritative for the specific signatures tested here.
