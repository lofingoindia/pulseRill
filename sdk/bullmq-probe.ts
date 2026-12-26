import type { MonitorClient } from "./index.js";
import type { AdapterSnapshot } from "./adapters.js";
import type { Capability } from "./types.js";
import type { QueueIdentity } from "./message-trace.js";
import {
  queueLabels,
  recordQueueObservation,
  type QueueObservation,
} from "./queues.js";

const states = [
  "waiting",
  "active",
  "delayed",
  "prioritized",
  "failed",
  "completed",
  "waiting-children",
] as const;
type BullState = (typeof states)[number];
export type BullQueueHandle = {
  getJobCounts(...states: BullState[]): Promise<Record<string, number>>;
  isPaused?(): Promise<boolean>;
  /** Public v6 backend getter: count any legacy paused-list jobs omitted by JobType's union. */
  getBackend?(): { getCounts(states: string[]): Promise<number[]> };
  getMetrics?(
    state: "completed" | "failed",
    start: number,
    end: number,
  ): Promise<{ meta: { count: number } }>;
};
export type BullSnapshot = AdapterSnapshot & {
  observedAt: number;
  queue: QueueObservation;
};
const boundedCount = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 1e15;
const count = (name: string, value: unknown): Capability => {
  const available = boundedCount(value);
  return {
    name,
    source: "queue",
    state: available ? "available" : "unavailable",
    ...(available ? { value, unit: "count" } : {}),
  };
};
/** At most five existing-handle getters per 30–60 second tick. No QueueEvents, client inventory or job scan. */
export function bullmqAdapter(
  queue: BullQueueHandle,
  identity: QueueIdentity,
  options: {
    intervalSeconds?: number;
    timeoutMs?: number;
    /** Only opt in when the owner actually enabled Worker metrics. Both queries retain at most one bucket. */
    metricsConfigured?: boolean;
  } = {},
) {
  queueLabels(identity);
  if (identity.engine !== "bullmq") throw Error("BullMQ identity required");
  const fixed = Object.freeze({
    engine: identity.engine,
    queue: identity.queue,
    ...(identity.vhost ? { vhost: identity.vhost } : {}),
  });
  const interval = options.intervalSeconds ?? 30,
    timeout = options.timeoutMs ?? 2000;
  if (!Number.isSafeInteger(interval) || interval < 30 || interval > 3600)
    throw Error(
      "Invalid BullMQ probe bound: intervalSeconds must be an integer from 30 to 3600",
    );
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 5000)
    throw Error(
      "Invalid BullMQ probe bound: timeoutMs must be an integer from 100 to 5000",
    );
  let busy = false,
    nextAt = 0,
    cached: BullSnapshot | undefined;
  const unknown = (
    observedAt: number,
    reason: string,
    durationMs = 0,
  ): BullSnapshot => ({
    status: "Unknown",
    reason,
    observedAt,
    durationMs,
    capabilities: [
      { name: "connectivity", source: "probe", state: "unavailable" },
    ],
    queue: {
      ...fixed,
      observedAt,
      capabilities: [
        { name: "queue_statistics", source: "queue", state: "unavailable" },
      ],
    },
  });
  return async (): Promise<BullSnapshot> => {
    if (cached && performance.now() < nextAt) return cached;
    if (busy) return cached ?? unknown(Date.now(), "probe_busy");
    busy = true;
    const observedAt = Date.now(),
      start = performance.now(),
      controller = new AbortController();
    nextAt = start + interval * 1000;
    const snapshot: BullSnapshot = {
      status: "Healthy",
      reason: "connected",
      observedAt,
      durationMs: 0,
      capabilities: [
        {
          name: "connectivity",
          source: "probe",
          state: "available",
          value: 1,
          unit: "count",
        },
      ],
      queue: { ...fixed, observedAt, capabilities: [] },
    };
    const check = () => {
      if (controller.signal.aborted) throw Error("probe_timeout");
    };
    const expired = new Promise<void>((accept) =>
      controller.signal.addEventListener("abort", () => accept(), {
        once: true,
      }),
    );
    const timer = setTimeout(() => controller.abort(), timeout);
    const work = async () => {
      try {
        const counts = await queue.getJobCounts(...states);
        check();
        for (const state of states)
          snapshot.queue.capabilities.push(
            count(
              state === "waiting-children"
                ? "waiting_children"
                : state === "failed" || state === "completed"
                  ? state + "_retained"
                  : state,
              counts[state],
            ),
          );
        let isPaused: boolean | undefined;
        if (queue.isPaused) {
          const paused = await queue.isPaused();
          if (typeof paused === "boolean") isPaused = paused;
          check();
          snapshot.queue.capabilities.push(
            typeof paused === "boolean"
              ? count("paused", paused ? 1 : 0)
              : count("paused", undefined),
          );
        } else
          snapshot.queue.capabilities.push({
            name: "paused",
            source: "queue",
            state: "unsupported",
          });
        if (queue.getBackend) {
          const legacy = await queue.getBackend().getCounts(["paused"]);
          check();
          // v6 pauses through meta rather than renaming wait. Include prioritized eligible jobs
          // and a possible legacy paused list. Raw waiting remains the driver's count, not zero.
          const eligible =
            isPaused === true &&
            boundedCount(counts.waiting) &&
            boundedCount(counts.prioritized)
              ? counts.waiting + counts.prioritized
              : isPaused === false
                ? 0
                : undefined;
          snapshot.queue.capabilities.push(
            count(
              "paused_waiting",
              eligible !== undefined && boundedCount(legacy[0])
                ? eligible + legacy[0]
                : undefined,
            ),
          );
        } else
          snapshot.queue.capabilities.push({
            name: "paused_waiting",
            source: "queue",
            state: "unsupported",
          });
        for (const state of ["completed", "failed"] as const) {
          const name = "metrics_" + state + "_total";
          if (options.metricsConfigured && queue.getMetrics) {
            const metrics = await queue.getMetrics(state, 0, 0);
            check();
            snapshot.queue.capabilities.push(count(name, metrics.meta.count));
          } else
            snapshot.queue.capabilities.push({
              name,
              source: "queue",
              state: options.metricsConfigured
                ? "unsupported"
                : "not_configured",
            });
        }
        snapshot.queue.capabilities.push(
          {
            name: "oldest_eligible_age",
            source: "queue",
            state: "unsupported",
          },
          { name: "workers", source: "queue", state: "unsupported" },
        );
      } catch {
        snapshot.status = "Unknown";
        snapshot.reason = controller.signal.aborted
          ? "probe_timeout"
          : "probe_failed";
        snapshot.capabilities = [
          { name: "connectivity", source: "probe", state: "unavailable" },
        ];
      } finally {
        busy = false;
      }
    };
    await Promise.race([work(), expired]);
    clearTimeout(timer);
    if (controller.signal.aborted)
      cached = unknown(observedAt, "probe_timeout", performance.now() - start);
    else {
      snapshot.durationMs = performance.now() - start;
      cached = snapshot;
    }
    return cached;
  };
}
const emitted = new WeakMap<MonitorClient, WeakSet<BullSnapshot>>();
export function recordBullSnapshot(
  client: MonitorClient,
  snapshot: BullSnapshot,
) {
  let seen = emitted.get(client);
  if (!seen) {
    seen = new WeakSet();
    emitted.set(client, seen);
  }
  if (seen.has(snapshot)) return;
  seen.add(snapshot);
  recordQueueObservation(client, snapshot.queue);
}
