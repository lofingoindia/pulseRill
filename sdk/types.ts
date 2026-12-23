export type Labels = Partial<{
  route: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  outcome: "success" | "client_error" | "server_error" | "timeout" | "failed";
  operation: string;
  stage: string;
  dependency: string;
  queue: string;
  vhost: string;
  engine: string;
}>;
export type Status = "Healthy" | "Degraded" | "Down" | "Unknown" | "Idle";
export type Capability = {
  name: string;
  state:
    | "available"
    | "unsupported"
    | "permission_denied"
    | "not_configured"
    | "unavailable"
    | "stale";
  source: "client" | "server" | "probe" | "queue" | "process";
  value?: number;
  unit?: "ms" | "count" | "bytes" | "seconds" | "ratio";
};
export type TraceContext = {
  traceId: string;
  spanId: string;
  sampled: boolean;
  /** Process-local sampling draw; never adopted from remote headers or transmitted as proof. */
  samplingDraw?: number;
  depth: number;
  parentId?: string;
  link?: string;
  app?: string;
  environment?: string;
  boundary?: "public" | "internal" | "local";
  captureReason?: "sampled" | "diagnostic";
  /** W3C Level 2 random trace id flag; false only when a remote parent did not set it. */
  random?: boolean;
  /** Incoming W3C tracestate, forwarded unchanged with this trace. */
  traceState?: string;
  /** Incoming W3C baggage, forwarded only to allowlisted origins. */
  baggage?: string;
};
/** Complete one passive leaf observation once; failed includes throws of null/undefined. */
export type OperationCompletion = (
  outcome: "success" | "failed",
  failure?: unknown,
) => void;
/** Owner-known execution facts; no job identifiers, payloads or retry ownership. */
export type JobTiming = {
  attempt?: number;
  queueWaitMs?: number;
  retryDelayMs?: number;
};
export type TraceSpan = {
  traceId: string;
  spanId: string;
  parentId?: string;
  link?: string;
  name: string;
  kind:
    | "server"
    | "client"
    | "database"
    | "worker"
    | "internal"
    | "producer"
    | "consumer";
  start: number;
  durationMs: number;
  error?: "timeout" | "unavailable" | "server_error" | "failed";
  attributes: Labels;
  boundary?: "public" | "internal" | "local";
  captureReason?: "sampled" | "diagnostic" | "error" | "slow";
  producer?: { traceId: string; spanId: string; service: string };
  job?: JobTiming;
  /** W3C tracestate of the span's trace (protocol v2). */
  traceState?: string;
  /** Remote context this span links to instead of adopting it as parent (protocol v2). */
  linked?: { traceId: string; spanId: string; traceState?: string };
  /**
   * Set by the SDK's own instrumentation: what protocol v2 needs to name the
   * span and describe it with OpenTelemetry semantic conventions.
   */
  semconv?: SpanFacts;
  /** Low-cardinality failure identifier (error code or class name), sent as `error.type`. */
  errorType?: string;
};
/**
 * Facts the SDK's instrumentation keeps for protocol v2 semantic conventions:
 * an HTTP exchange (`request()` / `fetch()`) or a Redis command.
 */
export type SpanFacts =
  | {
      type: "http.server" | "http.client";
      method: string;
      url: string;
      status?: number;
      /** The client's `urlPath` option (server spans). */
      urlPath?: UrlPathOption;
    }
  | { type: "redis" };
/**
 * How a server span's `url.path` is exported: `false` leaves it out, a function
 * returns the path to send (or `undefined` to leave it out). By default the
 * SDK sends the path with route parameters and ID-like segments replaced.
 */
export type UrlPathOption =
  | false
  | ((path: string, route: string | undefined) => string | undefined);
/**
 * Trace protocol v2 (OpenTelemetry trace data model). The collector accepts
 * `version: 2` trace packets with these spans; this SDK sends v2 packets. Limits: see `tracesV2Schema` in the collector's protocol.
 */
export type SpanKind = "internal" | "server" | "client" | "producer" | "consumer";
/** Absent means unset; message is kept only with code "error" (≤ 256 chars). */
export type SpanStatus = { code: "unset" | "ok" | "error"; message?: string };
/** Homogeneous arrays only. */
export type AttributeValue =
  | string
  | number
  | boolean
  | string[]
  | number[]
  | boolean[];
export type Attributes = Record<string, AttributeValue>;
export type SpanEvent = {
  name: string;
  /** Epoch milliseconds, like TraceSpanV2.start. */
  time: number;
  attributes?: Attributes;
  droppedAttributesCount?: number;
};
export type SpanLink = {
  traceId: string;
  spanId: string;
  traceState?: string;
  attributes?: Attributes;
  droppedAttributesCount?: number;
};
export type TraceResource = {
  attributes: Attributes;
  droppedAttributesCount?: number;
};
export type TraceSpanV2 = {
  traceId: string;
  spanId: string;
  parentId?: string;
  /** W3C tracestate, ≤ 512 printable ASCII characters. */
  traceState?: string;
  name: string;
  kind: SpanKind;
  /** Epoch milliseconds. */
  start: number;
  durationMs: number;
  status?: SpanStatus;
  attributes?: Attributes;
  events?: SpanEvent[];
  links?: SpanLink[];
  droppedAttributesCount?: number;
  droppedEventsCount?: number;
  droppedLinksCount?: number;
};
export type Metric = {
  name: string;
  labels: Labels | Readonly<Record<string, string>>;
  definitionRevision?: number;
  value?: number;
  count?: number;
  sum?: number;
  buckets?: number[];
};
