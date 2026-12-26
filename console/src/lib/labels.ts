// Plain-language labels for trace filter keys and their known values. The raw
// keys and values stay the API contract; only what people read changes here.

/** Turn an identifier such as `serverError`, `server_error` or `queue-depth` into "Server error". */
export function humanize(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : value;
}

export const filterKeyLabels: Record<string, string> = {
  kind: "Span type",
  error: "Error",
  captureReason: "Why it was kept",
  boundary: "Entry point",
  instance: "Instance",
  route: "Route",
  method: "Method",
  outcome: "Outcome",
  engine: "Queue engine",
  queue: "Queue",
  vhost: "Virtual host",
};

const legacy = "Not recorded (older SDK)";
export const filterValueLabels: Record<string, Record<string, string>> = {
  kind: {
    server: "Incoming request",
    client: "Outgoing call",
    database: "Database query",
    worker: "Background job",
    internal: "Internal step",
  },
  error: {
    timeout: "Timeout",
    unavailable: "Unavailable",
    server_error: "Server error",
    failed: "Failed",
  },
  captureReason: {
    sampled: "Sampled",
    diagnostic: "Diagnostic sample",
    error: "Error",
    slow: "Slow",
    legacy,
  },
  boundary: {
    public: "Public request",
    internal: "From another service",
    local: "Inside the service",
    legacy,
  },
};

/** Filters whose values are fixed enums; other filters show user-defined labels as-is. */
export const enumFilters = new Set(Object.keys(filterValueLabels));

// Own keys only: a server value such as "constructor" or "__proto__" must
// never resolve to something inherited from Object.prototype.
function own(table: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function filterLabel(key: string): string {
  return own(filterKeyLabels, key) ?? humanize(key);
}

export function filterValueLabel(key: string, value: string): string {
  if (!enumFilters.has(key) || !Object.hasOwn(filterValueLabels, key))
    return value;
  return own(filterValueLabels[key], value) ?? humanize(value);
}

/**
 * Plain label for a reported health status. "Unknown" means no fresh
 * heartbeat; it says nothing about traffic, so it reads as what it is.
 */
export const healthLabels: Record<string, string> = {
  Unknown: "No heartbeat",
};

export function healthLabel(status: string): string {
  return own(healthLabels, status) ?? status;
}

/** Plain, sentence-case labels for health and incident reason codes. */
export const reasonLabels: Record<string, string> = {
  telemetry_stale: "No recent heartbeat",
  process_alive: "Process running",
  not_configured: "Not set up",
  api_error_rate: "High error rate",
  api_latency: "Slow responses",
  requests_served: "Serving requests",
  too_few_requests: "Too few requests to tell",
  probe_failed: "Check failed",
  probe_latency: "Slow check",
  http_probe_failed: "HTTP check failed",
  http_probe_succeeded: "HTTP check passed",
  redis_subscriber_missing: "Redis subscriber missing",
  source_disabled: "Ingestion suspended",
  worker_backlog_overdue: "Jobs overdue",
  worker_idle: "Worker idle",
};

export function reasonLabel(reason: string): string {
  return own(reasonLabels, reason) ?? humanize(reason);
}

const alertOutcomeLabels: Record<string, string> = {
  accepted: "Accepted by the receiver",
  rejected: "Rejected, will retry",
  transport_failed: "Receiver unreachable, will retry",
  expired: "Not sent: expired",
  muted: "Not sent: alerts were off",
  no_receiver: "Not sent: no receiver",
  not_announced: "Not sent: the outage was not announced",
};

/** What became of an external alert. A waiting one is only as good as its
 *  receiver: without one it isn't pending, it isn't being sent. */
export function alertOutcomeLabel(
  outcome: string | null,
  receiverConfigured: boolean,
): string {
  const waiting =
    outcome === null ||
    outcome === "rejected" ||
    outcome === "transport_failed";
  if (waiting && !receiverConfigured) return alertOutcomeLabels.no_receiver;
  if (outcome === null) return "Pending";
  return own(alertOutcomeLabels, outcome) ?? humanize(outcome);
}

/** Plain label for how a job span links to the trace that queued it. */
export const linkStateLabels: Record<string, string> = {
  none: "Not linked",
  legacy_unverified: "Not recorded (older SDK)",
  source_reported: "Reported by the service",
};

export function linkStateLabel(state: string): string {
  return own(linkStateLabels, state) ?? humanize(state);
}

/** Headings for groups of OpenTelemetry span attributes (lib/attributes.ts). */
export const attributeGroupLabels = {
  http: "HTTP",
  connection: "Connection",
  database: "Database",
  messaging: "Messaging",
  pulserill: "PulseRill",
  other: "Other",
} as const;

/** Plain label for a queue's observation state. */
export const queueStateLabels: Record<string, string> = {
  observed: "Reported",
  stale: "Stale",
  unobserved: "Not reported",
};

export function queueStateLabel(state: string): string {
  return own(queueStateLabels, state) ?? humanize(state);
}
