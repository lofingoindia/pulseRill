const sdkMetrics = ["sdk.dropped", "sdk.flush_failed"] as const;
const messagingMetrics = [
  ...sdkMetrics,
  "queue.publish_attempts",
  "queue.published",
  "queue.publish_failed",
  "queue.publish_uncertain",
  "queue.confirmed",
  "queue.publish_duration",
  "queue.confirm_duration",
  "queue.backpressure",
  "queue.channel_ready",
  "queue.connection_ready",
  "queue.blocked",
  "queue.delivered",
  "queue.redelivered",
  "queue.processed",
  "queue.failed",
  "queue.processing_duration",
  "queue.acks",
  "queue.nacks",
  "queue.requeues",
  "queue.terminal",
  "queue.retries",
  "queue.started",
  "queue.stalled",
  "queue.observed_active",
  "queue.worker_ready",
  "queue.worker_errors",
  "queue.progress_events",
  "queue.last_progress",
  "queue.producer_age",
  "queue.queue_wait",
  "queue.retry_delay",
  "queue.clock_skew",
  "queue.observation_dropped",
] as const;
export const profiles = {
  api: {
    name: "Node.js API",
    type: "api",
    metrics: [
      ...sdkMetrics,
      "http.requests",
      "http.errors",
      "http.timeouts",
      "http.duration",
      "http.active",
      "process.rss",
      "process.heap",
      "process.cpu_ms",
      "process.event_loop_ms",
      "process.event_loop_max_ms",
      "process.uptime",
    ],
  },
  worker: {
    name: "Node.js worker",
    type: "worker",
    metrics: [
      ...sdkMetrics,
      "worker.processed",
      "worker.failed",
      "worker.duration",
      "worker.backlog",
      "worker.oldest_due_seconds",
    ],
  },
  mysql: {
    name: "MySQL",
    type: "mysql",
    metrics: [...sdkMetrics, "db.operations", "db.failures", "db.duration"],
  },
  postgresql: {
    name: "PostgreSQL",
    type: "postgresql",
    metrics: [...sdkMetrics, "db.operations", "db.failures", "db.duration"],
  },
  clickhouse: {
    name: "ClickHouse",
    type: "clickhouse",
    metrics: [...sdkMetrics, "db.operations", "db.failures", "db.duration"],
  },
  redis: {
    name: "Redis",
    type: "redis",
    metrics: [
      ...sdkMetrics,
      "redis.commands",
      "redis.failures",
      "redis.duration",
    ],
  },
  rabbitmq: {
    name: "RabbitMQ producer / consumer",
    type: "rabbitmq",
    metrics: messagingMetrics,
  },
  bullmq: {
    name: "BullMQ producer / worker",
    type: "bullmq",
    metrics: messagingMetrics,
  },
  jobs: {
    name: "Existing SQL / scheduled jobs",
    type: "worker",
    metrics: messagingMetrics,
  },
} as const;
export type Profile = keyof typeof profiles;
export const serviceId = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
