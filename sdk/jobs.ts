import type { IncomingContext, MonitorClient } from "./index.js";
import {
  MessageTraceTrust,
  verifiedMessageAge,
  type QueueIdentity,
} from "./message-trace.js";
import { queueLabels, queueRecorder } from "./queues.js";
import type { JobTiming } from "./types.js";

/** Copy only finite execution facts. Runtime-invalid facts stay unknown. */
export function jobTiming(value: JobTiming | undefined): JobTiming | undefined {
  if (!value) return undefined;
  const result: JobTiming = {};
  if (
    Number.isSafeInteger(value.attempt) &&
    value.attempt! >= 1 &&
    value.attempt! <= 1000000
  )
    result.attempt = value.attempt;
  for (const key of ["queueWaitMs", "retryDelayMs"] as const)
    if (
      typeof value[key] === "number" &&
      Number.isFinite(value[key]) &&
      value[key]! >= 0 &&
      value[key]! <= 604800000
    )
      result[key] = value[key];
  return Object.keys(result).length ? result : undefined;
}

/** Compile once for an existing SQL/scheduled/custom queue. Never owns claims, retries or acknowledgments. */
export function jobRunner(
  client: MonitorClient,
  identity: QueueIdentity,
  options: { trust?: MessageTraceTrust } = {},
) {
  const labels = queueLabels(identity);
  const queue: QueueIdentity = Object.freeze({
    engine: labels.engine!,
    queue: labels.queue!,
    ...(labels.vhost ? { vhost: labels.vhost } : {}),
  });
  const trust = options.trust;
  if (
    options.trust &&
    ["app", "environment", "service"].some(
      (key) =>
        options.trust!.identity[key as "app" | "environment" | "service"] !==
        client.options[key as "app" | "environment" | "service"],
    )
  )
    throw Error("Message trace trust must own the source");
  const bind = queueRecorder(client, labels),
    started = bind("queue.started"),
    processed = bind("queue.processed"),
    failed = bind("queue.failed"),
    retries = bind("queue.retries"),
    duration = bind("queue.processing_duration"),
    wait = bind("queue.queue_wait"),
    delay = bind("queue.retry_delay"),
    age = bind("queue.producer_age"),
    skew = bind("queue.clock_skew"),
    dropped = bind("queue.observation_dropped");
  return async function run<T>(
    work: () => Promise<T>,
    observation: {
      /** One-based actual execution attempt; omitted when the owner cannot establish it. */
      attempt?: number;
      /** Actual attempt eligibility, after intentional retry/scheduled delay, in epoch milliseconds. */
      eligibleAt?: number;
      /** Owner-known intentional delay preceding this attempt, not producer age. */
      retryDelayMs?: number;
      /**
       * Correlation metadata only, never the business payload: a signed
       * message proof (with trust), or W3C context as a traceparent string or
       * a headers object (`client.traceHeaders()` from the producer).
       */
      metadata?: unknown;
    } = {},
  ): Promise<T> {
    let message, timing: JobTiming | undefined;
    try {
      message = trust?.verify(queue, observation.metadata);
      const elapsed = verifiedMessageAge(message, client.options);
      if (elapsed !== undefined) age(elapsed);
      timing = jobTiming(observation);
      const now = Date.now(),
        eligible = observation.eligibleAt;
      if (eligible !== undefined) {
        if (
          Number.isSafeInteger(eligible) &&
          eligible > 0 &&
          eligible <= now &&
          now - eligible <= 604800000
        )
          timing = { ...timing, queueWaitMs: now - eligible };
        else skew();
      }
      if (timing?.queueWaitMs !== undefined) wait(timing.queueWaitMs);
      if (timing?.retryDelayMs !== undefined) delay(timing.retryDelayMs);
      if (timing?.attempt !== undefined && timing.attempt > 1) retries();
    } catch {
      dropped();
    }
    let invoked = false,
      completed = false,
      result: T,
      failure: unknown;
    const execute = async () => {
      invoked = true;
      started();
      const start = performance.now();
      try {
        result = await work();
        completed = true;
        processed();
        return result;
      } catch (error) {
        failure = error;
        failed();
        throw error;
      } finally {
        duration(performance.now() - start);
      }
    };
    try {
      const metadata = observation.metadata;
      await client.span("queue.process", "worker", execute, {
        root: true,
        message,
        incoming:
          message ||
          !(typeof metadata === "string" ||
            (metadata !== null && typeof metadata === "object"))
            ? undefined
            : (metadata as IncomingContext),
        requireProof: trust !== undefined,
        // A queue is not an HTTP route: a client-wide publicEndpoint never applies.
        publicEndpoint: false,
        attributes: labels,
        job: timing,
      });
    } catch {
      /* Recover the exact owner's outcome below, including monitoring failures. */
    }
    if (!invoked) return execute();
    if (completed) return result!;
    throw failure;
  };
}
