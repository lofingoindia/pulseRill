import { errorMonitor } from "node:events";
import type { IncomingContext, MonitorClient } from "./index.js";
import {
  MessageTraceTrust,
  verifiedMessageAge,
  type QueueIdentity,
} from "./message-trace.js";
import { queueLabels, queueRecorder } from "./queues.js";
import type { Labels, JobTiming } from "./types.js";
import { jobTiming } from "./jobs.js";
import { syncAnswer } from "./callbacks.js";

export type BullJobOptions = {
  telemetry?: { metadata?: string; omitContext?: boolean };
  /** The job's initial delay, as added. */
  delay?: number;
  /** Present when failed attempts are retried with a backoff delay. */
  backoff?: unknown;
};
export type BullJob = {
  name: string;
  opts: BullJobOptions;
  attemptsMade?: number;
  attemptsStarted?: number;
  finishedOn?: number | null;
  delay?: number;
};
const metadataPrefix = "health-monitor-message-v1:";
/** Owner opt-in metadata for addBulk/FlowProducer/Job Scheduler options; never modifies job data. */
export function bullmqMessageMetadata(
  trust: MessageTraceTrust,
  identity: QueueIdentity,
  destinationService: string,
) {
  if (identity.engine !== "bullmq") throw Error("BullMQ identity required");
  const proof = trust.sign(identity, destinationService);
  return proof
    ? Object.freeze({ metadata: metadataPrefix + JSON.stringify(proof) })
    : undefined;
}
const numeric = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 1e15;
function assertSource(
  client: MonitorClient,
  identity: QueueIdentity,
  trust?: MessageTraceTrust,
) {
  if (identity.engine !== "bullmq") throw Error("BullMQ identity required");
  if (
    trust &&
    ["app", "environment", "service"].some(
      (key) =>
        trust.identity[key as "app" | "environment" | "service"] !==
        client.options[key as "app" | "environment" | "service"],
    )
  )
    throw Error("Message trace trust must own the source");
}
function familyLabels(
  identity: QueueIdentity,
  families: Readonly<Record<string, string>> = {},
) {
  const fixed = queueLabels(identity),
    map = new Map<string, Readonly<Labels>>();
  if (Object.keys(families).length > 20) throw Error("BullMQ family limit");
  for (const [name, alias] of Object.entries(families)) {
    if (
      !name ||
      name.length > 160 ||
      /[\r\n]/.test(name) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(alias)
    )
      throw Error("Invalid reviewed BullMQ family");
    map.set(name, Object.freeze({ ...fixed, operation: alias }));
  }
  return (name: unknown) =>
    typeof name === "string" ? (map.get(name) ?? fixed) : fixed;
}

/** Existing Queue.add only. No job data mutation, driver import, connection or retry. */
export function bullmqProducer<
  Handle extends {
    add(
      name: string,
      data: unknown,
      options?: BullJobOptions,
    ): Promise<unknown>;
    opts?: { telemetry?: unknown; defaultJobOptions?: unknown };
  },
>(
  client: MonitorClient,
  queue: Handle,
  identity: QueueIdentity,
  options: {
    trust?: MessageTraceTrust;
    destinationService?: string;
    /** HMAC-signed metadata (with `trust`): producer AND worker must have no other telemetry metadata codec. */
    messageMetadata?: boolean;
    /**
     * W3C context in `opts.telemetry.metadata` (default true), in the same
     * JSON carrier format as bullmq-otel. Skipped when the queue has its own
     * telemetry or the job already carries metadata.
     */
    propagate?: boolean;
    families?: Readonly<Record<string, string>>;
  } = {},
) {
  assertSource(client, identity, options.trust);
  if (options.messageMetadata && queue.opts?.telemetry)
    throw Error("Existing BullMQ telemetry owns metadata");
  const labels = familyLabels(identity, options.families),
    bind = queueRecorder(client, queueLabels(identity));
  const attempted = bind("queue.publish_attempts"),
    accepted = bind("queue.published"),
    failed = bind("queue.publish_failed"),
    duration = bind("queue.publish_duration"),
    dropped = bind("queue.observation_dropped");
  const facade = {
    async add(name: string, data: unknown, original?: BullJobOptions) {
      const start = performance.now();
      attempted();
      let invoked = false,
        completed = false,
        result: unknown,
        failure: unknown;
      const work = async () => {
        let actual = original;
        try {
          const defaults = (
            queue.opts?.defaultJobOptions as BullJobOptions | undefined
          )?.telemetry;
          if (
            !queue.opts?.telemetry &&
            !original?.telemetry?.omitContext &&
            !defaults?.omitContext &&
            !Object.hasOwn(original?.telemetry ?? {}, "metadata") &&
            !Object.hasOwn(defaults ?? {}, "metadata")
          ) {
            const trace = client.traceHeaders();
            // Signed like RabbitMQ: the exact traceparent, even not-sampled,
            // so the consumer follows the producer's decision.
            const proof =
              options.messageMetadata &&
              options.trust &&
              options.destinationService
                ? options.trust.sign(
                    identity,
                    options.destinationService,
                    trace.traceparent,
                  )
                : undefined;
            const metadata = proof
              ? { metadata: metadataPrefix + JSON.stringify(proof) }
              : options.propagate === false
                ? undefined
                : { metadata: JSON.stringify(trace) };
            if (metadata)
              actual = {
                ...original,
                telemetry: {
                  ...defaults,
                  ...original?.telemetry,
                  ...metadata,
                },
              };
          }
        } catch {
          dropped();
        }
        invoked = true;
        try {
          result = await queue.add(name, data, actual);
          completed = true;
          return result;
        } catch (error) {
          failure = error;
          throw error;
        }
      };
      try {
        let value;
        try {
          value = await client.span("queue.publish", "producer", work, {
            attributes: labels(name),
          });
        } catch {
          if (!invoked) value = await work();
          else if (completed) value = result;
          else throw failure;
        }
        accepted();
        return value;
      } catch (error) {
        failed();
        throw error;
      } finally {
        duration(performance.now() - start);
      }
    },
  };
  return facade as Pick<Handle, "add">;
}

/** Wrap the owner's processor BEFORE constructing its Worker. Lifecycle metrics belong to bullmqWorker. */
export function bullmqProcessor<
  Job extends BullJob,
  Args extends unknown[],
  Result,
>(
  client: MonitorClient,
  identity: QueueIdentity,
  processor: (job: Job, ...args: Args) => Promise<Result>,
  options: {
    trust?: MessageTraceTrust;
    /** Continue the producer's W3C context from job telemetry metadata (default true). */
    propagate?: boolean;
    families?: Readonly<Record<string, string>>;
    /** Genuine owner-known eligibility for THIS attempt; never substitute job creation time for retries/flows. */
    eligibleAt?: (job: Job) => number | undefined;
    /** Owner-established intentional delay preceding this attempt. */
    retryDelayMs?: (job: Job) => number | undefined;
  } = {},
) {
  assertSource(client, identity, options.trust);
  const labels = familyLabels(identity, options.families),
    bind = queueRecorder(client, queueLabels(identity));
  const age = bind("queue.producer_age"),
    wait = bind("queue.queue_wait"),
    skew = bind("queue.clock_skew"),
    dropped = bind("queue.observation_dropped");
  return async function (
    this: unknown,
    job: Job,
    ...args: Args
  ): Promise<Result> {
    let message,
      incoming: IncomingContext | undefined,
      timing: JobTiming | undefined,
      attributes = queueLabels(identity);
    try {
      attributes = labels(job.name);
      const metadata = job.opts.telemetry?.metadata;
      if (
        typeof metadata === "string" &&
        metadata.length <= 3000 &&
        metadata.startsWith(metadataPrefix)
      )
        message = options.trust?.verify(
          identity,
          JSON.parse(metadata.slice(metadataPrefix.length)),
        );
      else if (
        options.propagate !== false &&
        typeof metadata === "string" &&
        metadata.length <= 8192 &&
        metadata.startsWith("{")
      ) {
        // W3C carrier (this SDK or bullmq-otel): {"traceparent": ..., ...}.
        const carrier = JSON.parse(metadata) as unknown;
        if (carrier && typeof carrier === "object" && !Array.isArray(carrier))
          incoming = carrier as IncomingContext;
      }
      const elapsed = verifiedMessageAge(message, client.options);
      if (elapsed !== undefined) age(elapsed);
      timing = jobTiming({
        attempt: job.attemptsStarted,
        retryDelayMs: syncAnswer(options.retryDelayMs?.(job)),
      });
      const eligibility = syncAnswer(options.eligibleAt?.(job)),
        now = Date.now();
      if (eligibility !== undefined) {
        if (
          Number.isSafeInteger(eligibility) &&
          eligibility > 0 &&
          eligibility <= now &&
          now - eligibility <= 604800000
        ) {
          wait(now - eligibility);
          timing = { ...timing, queueWaitMs: now - eligibility };
        } else skew();
      }
    } catch {
      dropped();
    }
    let invoked = false,
      completed = false,
      result: Result,
      failure: unknown;
    const work = async () => {
      invoked = true;
      try {
        result = await processor.apply(this, [job, ...args]);
        completed = true;
        return result;
      } catch (error) {
        failure = error;
        throw error;
      }
    };
    try {
      return await client.span("queue.process", "consumer", work, {
        root: true,
        message,
        incoming: message ? undefined : incoming,
        // With message trust configured, an unverified context is only linked.
        requireProof: options.trust !== undefined,
        // A queue is not an HTTP route: a client-wide publicEndpoint never applies.
        publicEndpoint: false,
        attributes,
        job: timing,
      });
    } catch {
      if (!invoked) return work();
      if (completed) return result!;
      throw failure;
    }
  };
}

type WorkerEvents<Job> = {
  active: (job: Job, previous: string) => void;
  completed: (job: Job, result: unknown, previous: string) => void;
  failed: (job: Job | undefined, error: Error, previous: string) => void;
  stalled: (jobId: string, previous: string) => void;
  progress: (job: Job, value: unknown) => void;
  error: (error: Error) => void;
  ready: () => void;
  closing: (message: string) => void;
  closed: () => void;
};
export type BullWorkerHandle = {
  // Accept the owner's overloaded/generic event map without importing or replacing its driver declarations.
  // Only the closed WorkerEvents map below is passed through this structural boundary.
  on(event: never, listener: never): unknown;
  removeListener(event: never, listener: never): unknown;
  listenerCount(event: "error"): number;
};
/** Passive local events. No QueueEvents, Redis request, job lookup, lock or listener reordering. */
export function bullmqWorker(
  client: MonitorClient,
  worker: BullWorkerHandle,
  identity: QueueIdentity,
  options: {
    maxTracked?: number;
    /** Only enable when attached before the owner's first run. Otherwise local active count is unknown. */
    fromStart?: boolean;
  } = {},
) {
  assertSource(client, identity);
  const maximum = options.maxTracked ?? 128;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 128)
    throw Error("Invalid BullMQ observation bound");
  const bind = queueRecorder(client, queueLabels(identity));
  const started = bind("queue.started"),
    delivered = bind("queue.delivered"),
    completed = bind("queue.processed"),
    failed = bind("queue.failed"),
    retry = bind("queue.retries"),
    stalled = bind("queue.stalled"),
    terminal = bind("queue.terminal"),
    duration = bind("queue.processing_duration"),
    retryDelay = bind("queue.retry_delay"),
    active = bind("queue.observed_active"),
    ready = bind("queue.worker_ready"),
    errors = bind("queue.worker_errors"),
    progress = bind("queue.progress_events"),
    lastProgress = bind("queue.last_progress"),
    dropped = bind("queue.observation_dropped");
  // Weak keys never retain job data; at most maximum live observation entries are admitted.
  let entries = new WeakMap<BullJob, number>(),
    tracked = 0,
    exact = options.fromStart === true,
    disposed = false;
  // job.delay as each retryable attempt started, to tell a backoff applied on failure from a carried-over delay.
  const startDelays = new WeakMap<BullJob, unknown>();
  const observe = (work: () => void) => {
    if (!disposed) {
      try {
        work();
      } catch {
        dropped();
      }
    }
  };
  const finish = (job: BullJob | undefined) => {
    const start = job ? entries.get(job) : undefined;
    if (start !== undefined && job) {
      entries.delete(job);
      tracked--;
      duration(performance.now() - start);
    } else exact = false;
    if (exact) active(tracked);
  };
  const listeners: WorkerEvents<BullJob> = {
    active: (job) =>
      observe(() => {
        started();
        delivered();
        if (numeric(job.attemptsMade) && job.attemptsMade > 0) retry();
        if (job.opts?.backoff !== undefined && job.opts.backoff !== null)
          startDelays.set(job, job.delay);
        if (entries.has(job) || tracked >= maximum) {
          exact = false;
          dropped();
          return;
        }
        entries.set(job, performance.now());
        tracked++;
        if (exact) active(tracked);
      }),
    completed: (job) =>
      observe(() => {
        completed();
        finish(job);
      }),
    failed: (job) =>
      observe(() => {
        failed();
        finish(job);
        const startDelay = job ? startDelays.get(job) : undefined;
        if (job) startDelays.delete(job);
        if (job && numeric(job.finishedOn) && job.finishedOn > 0) terminal();
        // bullmq overwrites job.delay only with a computed backoff delay. An
        // immediate retry keeps the original delay (#55), which is not a retry
        // delay. A backoff equal to opts.delay is still a change from the delay
        // the attempt started with (#159).
        else if (
          job &&
          job.opts?.backoff !== undefined &&
          job.opts.backoff !== null &&
          numeric(job.delay) &&
          job.delay > 0 &&
          (job.delay !== (job.opts.delay ?? 0) ||
            (numeric(startDelay) && job.delay !== startDelay))
        )
          retryDelay(job.delay);
      }),
    stalled: () =>
      observe(() => {
        stalled();
        exact = false;
        // Stalled events identify jobs by opaque IDs, not the previous Job object. Do not retain a phantom slot.
        if (tracked) dropped(tracked);
        entries = new WeakMap();
        tracked = 0;
      }),
    progress: (_job, value) =>
      observe(() => {
        progress();
        if (numeric(value)) lastProgress(value);
      }),
    error: () => {
      if (worker.listenerCount("error"))
        observe(() => {
          errors();
          ready(0);
        });
    },
    ready: () => observe(() => ready(1)),
    closing: () => observe(() => ready(0)),
    closed: () =>
      observe(() => {
        ready(0);
        // A forced close may leave owner processors running. Closing the handle does not prove they finished.
        if (tracked) {
          dropped(tracked);
          exact = false;
        } else active(0);
        entries = new WeakMap();
        tracked = 0;
      }),
  };
  // errorMonitor listeners run before the owner's error handlers and do not count as one:
  // an error nobody handles stays unhandled, and one the owner handled is never thrown again.
  const events = (Object.keys(listeners) as (keyof WorkerEvents<BullJob>)[]).map(
    (event) => [event === "error" ? errorMonitor : event, listeners[event]] as const,
  );
  for (const [event, listener] of events) worker.on(event as never, listener as never);
  if (exact) active(0);
  return {
    tracked: () => tracked,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const [event, listener] of events)
        worker.removeListener(event as never, listener as never);
      entries = new WeakMap();
      tracked = 0;
    },
  };
}

export { bullmqAdapter, recordBullSnapshot } from "./bullmq-probe.js";
export type { BullSnapshot, BullQueueHandle } from "./bullmq-probe.js";
