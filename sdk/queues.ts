import type { MonitorClient } from "./index.js";
import type { MetricName } from "./metrics.js";
import type { Capability, Labels } from "./types.js";
import type { QueueIdentity } from "./message-trace.js";

export type QueueObservation = QueueIdentity & {
  observedAt: number;
  capabilities: Capability[];
};
export function queueLabels(identity: QueueIdentity): Readonly<Labels> {
  const code = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
  if (
    typeof identity.engine !== "string" ||
    !code.test(identity.engine) ||
    typeof identity.queue !== "string" ||
    !code.test(identity.queue) ||
    (identity.vhost !== undefined &&
      (typeof identity.vhost !== "string" || !code.test(identity.vhost)))
  )
    throw Error("Invalid registered queue identity");
  return Object.freeze({
    engine: identity.engine,
    queue: identity.queue,
    ...(identity.vhost ? { vhost: identity.vhost } : {}),
  });
}
/** Compile once. Observation failures cannot change business work. */
export function queueRecorder(client: MonitorClient, labels: Readonly<Labels>) {
  return (metric: MetricName) => {
    const record = client.bind(metric, labels);
    return (value = 1) => {
      try {
        record(value);
      } catch {
        /* Telemetry is best effort. */
      }
    };
  };
}
const snapshotMetrics = {
  ready: "queue.ready",
  unacknowledged: "queue.unacknowledged",
  consumers: "queue.consumers",
  terminal_ready: "queue.terminal_ready",
  waiting: "queue.waiting",
  active: "queue.active",
  delayed: "queue.delayed",
  prioritized: "queue.prioritized",
  waiting_children: "queue.waiting_children",
  paused_waiting: "queue.paused_waiting",
  paused: "queue.paused",
  completed_retained: "queue.completed_retained",
  failed_retained: "queue.failed_retained",
  metrics_completed_total: "queue.metrics_completed_total",
  metrics_failed_total: "queue.metrics_failed_total",
} as const;
export function recordQueueObservation(
  client: MonitorClient,
  observation: QueueObservation,
) {
  const labels = queueLabels(observation);
  client.queueObservation(observation);
  for (const capability of observation.capabilities) {
    const metric =
      snapshotMetrics[capability.name as keyof typeof snapshotMetrics];
    if (
      metric &&
      capability.state === "available" &&
      capability.value !== undefined
    )
      client.record(metric, capability.value, labels);
  }
}
