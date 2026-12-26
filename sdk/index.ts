import { AsyncLocalStorage } from "node:async_hooks";
import { syncAnswer } from "./callbacks.js";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { endpointBase, nodeTransport, type Transport } from "./transport.js";
export type {
  Transport,
  TransportInit,
  TransportResponse,
} from "./transport.js";
import { buckets, catalog, type MetricName } from "./metrics.js";
import {
  bucketProfiles,
  compileCustomDefinition,
  type CustomDefinition,
  type CustomMetricName,
  type MetricKind,
} from "./custom.js";
import {
  traceStorage,
  liveContext,
  endContext,
  parseTraceparent,
  parseTracestate,
  parseBaggage,
  sampledByRatio,
  formatTraceparent,
  randomFlag,
  traceId,
  spanId,
  traceparent,
  type RemoteParent,
} from "./trace.js";
import type {
  Labels,
  Status,
  Capability,
  Metric,
  TraceSpan,
  TraceContext,
  JobTiming,
  OperationCompletion,
  TraceSpanV2,
  SpanKind,
  SpanStatus,
  SpanEvent,
  SpanLink,
  Attributes,
  AttributeValue,
  TraceResource,
  SpanFacts,
  UrlPathOption,
} from "./types.js";
import { sdkVersion } from "./version.js";
import {
  TraceTrust,
  takeVerifiedIngress,
  type VerifiedIngress,
} from "./trust.js";
import { takeVerifiedMessage, type VerifiedMessage } from "./message-trace.js";
import { queueLabels, type QueueObservation } from "./queues.js";
import { jobTiming } from "./jobs.js";
import { followRedirects } from "./redirect.js";
export { TraceTrust } from "./trust.js";
export type { VerifiedIngress, TraceIdentity } from "./trust.js";
export { bucketProfiles, compileCustomDefinition } from "./custom.js";
export type { CustomDefinition, CustomMetricName } from "./custom.js";
export {
  buckets,
  catalog,
  traceparent,
  parseTraceparent,
  parseTracestate,
  parseBaggage,
  sampledByRatio,
};
export { jobLink } from "./trace.js";
export type {
  MetricName,
  Labels,
  Status,
  Capability,
  TraceContext,
  TraceSpan,
  Metric,
  JobTiming,
  OperationCompletion,
  TraceSpanV2,
  SpanKind,
  SpanStatus,
  SpanEvent,
  SpanLink,
  Attributes,
  AttributeValue,
  TraceResource,
  UrlPathOption,
};
/** Incoming request headers: a WHATWG `Headers`, a Node `IncomingHttpHeaders` object or a bare traceparent. */
export type IncomingContext =
  | string
  | { get(name: string): string | null }
  | Readonly<Record<string, string | string[] | undefined>>;
type Extracted = {
  parent?: RemoteParent;
  traceState?: string;
  baggage?: string;
};
function header(
  source: Exclude<IncomingContext, string>,
  name: string,
): string | undefined {
  const value =
    typeof (source as { get?: unknown }).get === "function"
      ? (source as { get(name: string): string | null }).get(name)
      : (source as Record<string, string | string[] | undefined>)[name];
  // Repeated tracestate/baggage headers combine with "," (RFC 9110 field lines).
  if (Array.isArray(value))
    return value.every((part) => typeof part === "string")
      ? value.join(",")
      : undefined;
  // Message headers can hold any type; only strings carry W3C context.
  return typeof value === "string" ? value : undefined;
}
/** Read W3C trace context and baggage. Invalid parts are ignored independently. */
function extract(incoming: IncomingContext | null | undefined): Extracted {
  try {
    if (!incoming) return {};
    if (typeof incoming === "string")
      return { parent: parseTraceparent(incoming) ?? undefined };
    const parent = parseTraceparent(header(incoming, "traceparent"));
    return {
      parent: parent ?? undefined,
      // tracestate without a valid traceparent is meaningless (W3C).
      traceState: parent
        ? parseTracestate(header(incoming, "tracestate"))
        : undefined,
      baggage: parseBaggage(header(incoming, "baggage")),
    };
  } catch {
    return {};
  }
}

export type MonitorOptions = {
  /**
   * Collector base URL: `https://`, or plain `http://` on a loopback host (or
   * anywhere with `allowInsecureHttp`). It may carry a path prefix, such as
   * `https://gateway.example.com/pulserill`; requests go to
   * `<endpoint>/v1/ingest/<kind>`. No credentials, query or fragment.
   */
  endpoint: string;
  /**
   * Allow a plain `http://` endpoint on a non-loopback host, such as a Docker
   * Compose or Kubernetes service name on a private network. The source token
   * and all telemetry then travel unencrypted: anyone on that network path can
   * read the token and send data as this source. Default false.
   */
  allowInsecureHttp?: boolean;
  token: string;
  app: string;
  environment: string;
  service: string;
  instance: string;
  /**
   * Version of the instrumented service (OpenTelemetry `service.version`), such
   * as `2.4.1` or a commit id: 1-128 printable ASCII characters, no spaces.
   */
  serviceVersion?: string;
  /**
   * Ratio of new traces (roots) to sample, 0..1, default 1. Spans with a parent
   * follow the parent's sampled flag (OpenTelemetry ParentBased sampling), and
   * the decision is a deterministic function of the trace id.
   */
  sampleRate?: number;
  /**
   * Origins (`https://orders.internal:8443`) that `fetch()` propagates trace
   * context and baggage to without `propagate: true`. Baggage is forwarded only
   * to these origins. On a redirect, trace context goes on only to the first
   * origin or a listed one, and baggage only to a listed one.
   */
  propagateTo?: readonly string[];
  /**
   * Treat incoming requests as coming from outside the trust boundary: start a
   * new trace and link the incoming context instead of continuing it.
   * Default false (incoming W3C context is continued). A classifier function
   * must answer synchronously: any result other than `false`, including a
   * promise, counts as public. Decide by the path or a header your proxy
   * sets: the host in `request.url` comes from the client's `Host` header.
   */
  publicEndpoint?:
    | boolean
    | ((request: Pick<Request, "url" | "method" | "headers">) => boolean);
  /**
   * `url.path` on server spans. Default: the route template, and nothing for
   * a request without a route.
   * `false` leaves it out; a function returns the path to send (`undefined`
   * leaves it out; a throw leaves it out). The query string is never sent.
   */
  urlPath?: UrlPathOption;
  /** Spans recorded per trace in this process, 1..10000, default 1000. Extra spans are counted and dropped. */
  maxSpansPerTrace?: number;
  /**
   * Sampled new traces this process may start per second, 1..1000000, default
   * 100 (the collector's default 6000 traces a minute per app); `Infinity`
   * disables the cap. A token bucket allows a one-second burst. It applies only
   * to new local roots that the ratio (or a diagnostic window) sampled; a
   * capped root runs unsampled, as a whole trace, and is counted in
   * `stats().rootCapDropped`. Continued traces (a parent span, an incoming
   * traceparent, a message context) follow the parent's decision and are never
   * capped.
   */
  maxTracesPerSecond?: number;
  /** Explicit owner opt-in ceiling for finite collector-approved investigations. Defaults to ordinary ceiling. */
  diagnosticSampleRate?: number;
  maxDiagnosticSeconds?: number;
  maxSeries?: number;
  maxPending?: number;
  timeoutMs?: number;
  flushMs?: number;
  timers?: boolean;
  runtimeMetrics?: boolean;
  /**
   * Custom exporter transport. Any fetch-compatible function works, including
   * the global `fetch`.
   */
  transport?: Transport;
  /**
   * `"gzip"` compresses trace packets of 1 KiB or more (default: none). For
   * the built-in transport only, and a collector that accepts it: when one
   * answers a compressed packet with 400 or 415, the SDK sends that packet
   * again uncompressed and compresses none after it.
   */
  compression?: "gzip";
  traceTrust?: TraceTrust;
  /**
   * Called on every export failure with `{ kind, status?, code? }`; never with
   * payloads, URLs or credentials. Exceptions it throws, and rejections of a
   * promise it returns, are ignored. When set,
   * the SDK emits no process warnings; otherwise each distinct failure
   * (kind, status, code) is warned about once per process.
   */
  onError?: (event: ExportErrorEvent) => void;
  customDefinitions?: readonly CustomDefinition[];
};
/** Options of `MonitorClient.span()`. */
export type SpanOptions<T> = {
  /**
   * Span attributes: the v1 labels and any other keys (such as
   * `http.response.status_code`). The object is read when the span ends, so
   * values set on it while the work runs are exported.
   */
  attributes?: Labels & { readonly [key: string]: AttributeValue | undefined };
  /**
   * Incoming W3C context: request headers or a traceparent string. A valid
   * traceparent is continued (its sampled flag is followed); tracestate is
   * kept and baggage is forwarded only to `propagateTo` origins.
   */
  incoming?: IncomingContext | null;
  /** Link the incoming context instead of continuing it (untrusted callers). */
  publicEndpoint?: boolean;
  /**
   * Continue `incoming` only with an HMAC proof (link it otherwise).
   * Defaults to true when `traceTrust` has peers.
   */
  requireProof?: boolean;
  /** @deprecated Has no effect. */
  trusted?: boolean;
  ingress?: VerifiedIngress;
  message?: VerifiedMessage;
  root?: boolean;
  link?: string;
  job?: JobTiming;
  errorResult?: (value: T) => boolean | TraceSpan["error"];
};
type Packet = {
  kind: string;
  body: string;
  /** Monotonic, like retryAt and every other age and cooldown: a wall-clock step must not hold or expire packets. */
  at: number;
  attempts: number;
  unconfirmed: boolean;
  retryAt: number;
  /** Spans in a trace packet: bounds what its acknowledgment may report. */
  spans?: number;
  /**
   * The parts of a trace packet that timed out, this one among them: the
   * collector answers the first (under that packet's sequence) with 409
   * batch_conflict if it stored the packet.
   */
  timedOutParts?: Packet[];
  /** Spans too large for any part when `timedOutParts` were cut. */
  oversized?: number;
};
/**
 * Why a recorded span was not delivered. `buffer_full` and `queue_full`: spans
 * came faster than export carried them; `too_large`: past the packet limit;
 * `too_long`: past one hour; `invalid`: an attribute could not be read, or the
 * span had an empty name or an unknown kind;
 * `rejected`: the collector refused its whole packet; `expired`: its packet
 * ran out of attempts or time; `stopped`: it ended after shutdown began.
 */
export type SpanDropReason =
  | "buffer_full"
  | "queue_full"
  | "too_large"
  | "too_long"
  | "invalid"
  | "rejected"
  | "expired"
  | "stopped";
export type ShutdownReport = {
  state: "drained" | "incomplete";
  pendingPackets: number;
  /** Subset of pending packets whose attempt has no completed acknowledgment. */
  unconfirmedPackets: number;
  droppedDuringShutdown: number;
  deadlineReached: boolean;
  transportBusy: boolean;
};
/** `now`: the operation's wall-clock reading, shared by all its series. */
type OperationRecorder = (value?: number, now?: number) => void;
type OperationRecorders = {
  attributes: Labels;
  count?: OperationRecorder;
  failures: OperationRecorder;
  duration: OperationRecorder;
  processed?: OperationRecorder;
};
type Identity = {
  version: number;
  app: string;
  environment: string;
  service: string;
  instance: string;
  boot: string;
  sequence: number;
  start: number;
  end: number;
};
/**
 * Marks work under an unsampled trace head, so its descendants inherit the
 * head's decision instead of each drawing again and reporting a parentless
 * trace. It carries no identifiers: nothing is propagated, linked or retained,
 * and the public `traceStorage` contract is unchanged. Module-private and
 * shared by every client in the process, like `traceStorage`.
 */
type UnsampledScope = {
  readonly app: string;
  readonly environment: string;
  /** Set when the head finishes: work it scheduled (timers, listeners) samples on its own. */
  ended: boolean;
};
const unsampledStorage = new AsyncLocalStorage<UnsampledScope>();
// Spans retained per trace id in this process, shared by every context of that
// trace: also by separate subtrees that continue the same incoming traceparent.
// The collector rejects spans past its advertised per-trace limit, so retention
// stops at the limit. Aggregates still count every operation.
type TraceBudget = { used: number };
const traceBudgets = new WeakMap<TraceContext, TraceBudget>();
/** Bounded: the oldest trace ids are forgotten first. */
const maxTrackedTraces = 10000;
const traceIdBudgets = new Map<string, TraceBudget>();
// One iterator for good: a new one per eviction steps over the hole of every
// entry deleted since the map was last rehashed.
const oldestTraces = traceIdBudgets.keys();
function traceBudget(trace: string): TraceBudget {
  let budget = traceIdBudgets.get(trace);
  if (!budget) {
    if (traceIdBudgets.size >= maxTrackedTraces)
      traceIdBudgets.delete(oldestTraces.next().value!);
    budget = { used: 0 };
    traceIdBudgets.set(trace, budget);
  }
  return budget;
}
const safeCode = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
/** Reasons a collector gives for v2 spans it dropped one by one. */
const spanRejectReasons = new Set([
  "clock_skew",
  "too_old",
  "span_conflict",
  "trace_span_limit",
  "trace_cycle_or_depth",
  "trace_quota",
  "span_quota",
]);
/** Reasons a collector gives for metric entries it dropped one by one. */
const metricRejectReasons = new Set([
  "label_not_registered",
  "custom_sample_limit",
  "custom_storage_reservation",
  "custom_series_limit",
  "series_limit",
  "unknown_metric",
]);
const credential = /^hm_[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/;
const credentialRule =
  'token must be "hm_", 24 lowercase hex characters, "." and 43 base64url characters';
function integerOption(name: string, value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
}
/** Event-loop sampling interval: fine enough to avoid aliasing periodic stalls. */
const loopResolutionMs = 20;
const emptyOperationLabels: Labels = Object.freeze({});
const ignoreOperation: OperationCompletion = () => {};
/** The status a `request()` handler answered with; undefined when it returned no Response. */
function responseStatus(response: unknown): number | undefined {
  try {
    const status = (response as { status?: unknown } | null | undefined)?.status;
    return typeof status === "number" ? status : undefined;
  } catch {
    return undefined; // Never replace the handler's result with a getter's error.
  }
}
/** A 4xx answer is the client's error, not the server span's; no answer is the server's. */
const serverErrorResult = (response: unknown) => {
  const status = responseStatus(response);
  return status === 504
    ? "timeout"
    : status === undefined || status >= 500
      ? "server_error"
      : false;
};
/** Spans buffered before export; more are dropped and counted. */
const maxBufferedSpans = 2048;
/** Longest span protocol v2 accepts: a stream or long poll up to an hour keeps its span. */
const maxSpanMs = 3600000;
/**
 * v2 packet bounds: the collector accepts 1000 spans and 1 MiB
 * (HM_MAX_TRACE_BODY_BYTES). Every request counts against the credential's
 * HM_REQUESTS_PER_MINUTE, so trace packets use all of that: a packet is sent
 * early once a full one is buffered, and an early send carries full packets
 * only. A collector or proxy that refuses a larger packet (413) gets packets
 * of the generic 256 KiB request bound instead, which every other packet keeps;
 * so does a link where one times out, until it shows it carries 1 MiB in time.
 */
const packetSpans = 1000;
/** Smaller trace packets are not worth compressing. */
const minGzipBytes = 1024;
const tracePacketBytes = 1048576;
const packetBytes = 262144;
function failureClass(failure: unknown): TraceSpan["error"] {
  // The code error.type exports: never a DOMException's numeric legacy code
  // (AbortSignal.timeout()), and also the one fetch() wraps in `cause`.
  const code = errorType(failure);
  let name: unknown;
  try {
    name = (failure as { name?: unknown } | null | undefined)?.name;
  } catch {
    /* Unsafe getters are ignored. */
  }
  return name === "TimeoutError" ||
    ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "")
    ? "timeout"
    : ["ECONNREFUSED", "ENOTFOUND"].includes(code ?? "")
      ? "unavailable"
      : "failed";
}
/**
 * The OpenTelemetry `error.type` of a thrown failure: its error code (also the
 * `cause` code that fetch() wraps), else its class name. Never its message or
 * stack. Undefined when neither is a safe low-cardinality code.
 */
function errorType(failure: unknown): string | undefined {
  try {
    const value = failure as
      | { code?: unknown; name?: unknown; cause?: { code?: unknown } }
      | null
      | undefined;
    for (const candidate of [value?.code, value?.cause?.code, value?.name])
      if (typeof candidate === "string" && safeCode.test(candidate))
        return candidate;
  } catch {
    /* Unsafe getters are ignored. */
  }
  return undefined;
}
/** A caller's attributes as they are when the span ends: the object may be reused before the export. */
function snapshot(attributes: Labels = {}): Labels {
  try {
    return { ...attributes };
  } catch {
    return attributes; // A getter that throws: the export counts the span as invalid.
  }
}
/** The method fetch() sends: it uppercases these six, and sends any other as given. */
function fetchMethod(method: unknown = "GET") {
  if (typeof method !== "string") return "_OTHER";
  const upper = method.toUpperCase();
  return ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"].includes(upper)
    ? upper
    : method;
}
const redisFacts: SpanFacts = Object.freeze({ type: "redis" });
/**
 * Timed-out transport calls (that ignored abort) after which export pauses
 * until one settles, or until the oldest has been outstanding for
 * abandonedRecoveryMs (then it is no longer waited on).
 */
const maxAbandonedTransports = 4;
const abandonedRecoveryMs = 60000;
/** The first trace leaves this long after its first span, later ones at the regular interval. */
const firstTraceMs = 1000;
/** Pause before the next scheduled send after a flush failed in the SDK itself, so a lasting fault is no busy loop. */
const failedFlushPauseMs = 1000;
/**
 * An export failure, without payloads, URLs or credentials. `kind` is
 * `rejected` (the collector refused the packet for good; it was dropped),
 * `throttled` (trace quota; retried later), `unavailable` (collector or network
 * failure; retried), `timeout` (no answer within `timeoutMs`; retried) or
 * `expired` (dropped after three attempts or four minutes). `rejected` with
 * code `route_limit` (once per `middleware()`) means `middleware()` hit its route label
 * cap: later routes share the label `other`; nothing was dropped. `rejected`
 * with code `callback_failed` (once per callback) means a `urlPath` or
 * middleware `route` callback threw or returned a promise: the SDK used its
 * fallback (no `url.path`, failing closed; the route label `unmatched`); nothing was dropped.
 * `rejected` with code `metric_refused` (once per metric) means `record()` got
 * an unknown metric or a label that is not allowed: that sample was dropped.
 * `rejected` with code `span_refused` (once per client) means a span with an
 * empty name or an unknown kind was not recorded; its work ran as usual.
 * `rejected` with code `queue_full` (once per client) means the export queue
 * or span buffer filled up and telemetry was dropped; see `stats()`.
 */
export type ExportErrorEvent = {
  kind: "rejected" | "throttled" | "unavailable" | "timeout" | "expired";
  /** HTTP status of the collector's answer, when there was one. */
  status?: number;
  /** The collector's error code (see error-codes.md), or a Node error code. */
  code?: string;
  /**
   * `label_not_registered`: label values the collector dropped metrics for
   * (at most 16). Add each to the service registration to have it stored.
   */
  rejectedLabels?: { metric: string; label: string; value: string | null }[];
  /** `route_limit`, `callback_failed`, `metric_refused`, `span_refused` and `queue_full` only: what happened, in words. */
  message?: string;
};
// eslint-disable-next-line no-control-regex
const controlChar = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** The collector's `rejectedLabels`, checked: at most 16 well-formed entries, none with a control character (they end up in a warning). */
function labelRejects(raw: unknown): NonNullable<ExportErrorEvent["rejectedLabels"]> {
  if (!Array.isArray(raw)) return [];
  const labels: NonNullable<ExportErrorEvent["rejectedLabels"]> = [];
  for (const entry of raw.slice(0, 16)) {
    const { metric, label, value } = (entry ?? {}) as Record<string, unknown>;
    if (
      typeof metric === "string" &&
      typeof label === "string" &&
      (value === null || typeof value === "string") &&
      !controlChar.test(metric + label + (value ?? "")) &&
      metric.length <= 128 &&
      label.length <= 128 &&
      (value === null || value.length <= 256)
    )
      labels.push({ metric, label, value });
  }
  return labels;
}
/** Distinct failures already warned about in this process (bounded). */
const warned = new Set<string>();
function warnOnce(event: ExportErrorEvent) {
  const key = `${event.kind}:${event.status ?? ""}:${event.code ?? ""}`;
  if (warned.has(key) || warned.size >= 32) return;
  warned.add(key);
  const detail = [
    event.status !== undefined ? `HTTP ${event.status}` : "",
    event.code ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  try {
    process.emitWarning(
      `PulseRill SDK export ${event.kind}${detail ? ` (${detail})` : ""}. ` +
        (event.kind === "rejected" && event.status === 200 && event.code === "trace_quota"
          ? "The collector's per-minute trace quota was full: spans of traces past it were dropped; the rest of the packet was stored. " +
            "Lower sampleRate or maxTracesPerSecond on each instance, or raise the collector's HM_MAX_TRACES_PER_MINUTE. "
          : event.kind === "rejected" && event.status === 200 && event.code === "span_quota"
          ? "The collector's per-second span quota was full: the spans past it were dropped; the rest of the packet was stored. " +
            "Lower sampleRate or maxTracesPerSecond on each instance, or raise the collector's HM_MAX_SPANS_PER_SECOND. "
          : event.kind === "rejected" && event.status === 200
          ? `Some ${event.rejectedLabels ? "metric entries" : "entries"} were dropped; the rest of the packet was stored. ` +
            (event.rejectedLabels?.length
              ? `Not registered: ${event.rejectedLabels
                  .slice(0, 3)
                  .map((l) => `${l.metric} ${l.label}=${l.value ?? "(missing)"}`)
                  .join(", ")}. `
              : "")
          : event.kind === "rejected" || event.kind === "expired"
            ? "The packet was dropped. "
            : "It will be retried. ") +
        "Later failures like this are not warned again; see stats() or pass onError.",
      { code: "PULSERILL_SDK_EXPORT" },
    );
  } catch {
    /* Warnings are best effort. */
  }
}
/** A Node-style error code (ECONNREFUSED) of a transport failure, never its message. */
function errorName(failure: unknown) {
  try {
    const code = (failure as { code?: unknown } | null)?.code;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)
      ? code
      : undefined;
  } catch {
    return undefined;
  }
}
const spanKinds = new Set([
  "server",
  "client",
  "database",
  "worker",
  "internal",
  "producer",
  "consumer",
]);

export class MonitorClient {
  private metrics = new Map<string, Metric>();
  private custom = new Map<CustomMetricName, Readonly<CustomDefinition>>();
  /** Custom metrics the collector refused, by the UTC minute index they stay muted in. */
  private customMuted = new Map<CustomMetricName, number>();
  /** Custom samples recorded per metric in the current wall-clock minute. */
  private customUsage = new Map<
    string,
    { minute: number; samples: number }
  >();
  private pending: Packet[] = [];
  private spans: TraceSpan[] = [];
  private sequence: Record<string, number> = {};
  private intervalStart = Date.now();
  /** UTC minute index of `intervalStart`: the hot path compares against it. */
  private intervalMinute = Math.floor(this.intervalStart / 60000);
  private flushing: Promise<void> | null = null;
  private flushingMetrics = false;
  private shutdownPromise: Promise<void> | null = null;
  private shutdownSummary: ShutdownReport | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** Set for good by the first span; see spanPressure(). */
  private firstTimer?: ReturnType<typeof setTimeout>;
  private scheduledAt = Infinity;
  /** No scheduled send before this (monotonic), after a flush that failed. */
  private pausedUntil = 0;
  private activePacket?: Packet;
  private traceBatchRoots = 6000;
  /** Trace packet byte bound: 1 MiB until a collector or proxy refuses that (413) or one times out. */
  private traceBytes = tracePacketBytes;
  /** traceBytes is 256 KiB after a timeout, not a 413: an accepted packet fast enough for 1 MiB restores it. */
  private slowTraces = false;
  /** Buffered spans that make a full packet, from the last collection's average span size. */
  private pressureSpans = packetSpans;
  /** Serialized form of the first buffered spans: the tail a collection left buffered. */
  private spanTexts: string[] = [];
  private maxSpansPerTrace: number;
  private readonly propagateTo: ReadonlySet<string>;
  /** The `urlPath` option, guarded so a throw or promise never escapes (#173). */
  private readonly urlPathRule: UrlPathOption | undefined;
  private readonly resource: string;
  private runtimeTimer?: ReturnType<typeof setInterval>;
  private delay?: ReturnType<typeof monitorEventLoopDelay>;
  /** The collector drops a metric name it does not know alone; 1.0 refuses the whole packet. */
  private dropsUnknownMetrics = false;
  private cpu = process.cpuUsage();
  private dropped = 0;
  private failed = 0;
  private reportedDropped = 0;
  private reportedFailed = 0;
  private transportBusy = false;
  /** Compress trace packets: the `compression` option, until a collector refuses one. */
  private gzip = false;
  /** Timed-out transport calls that never settled (the transport ignored abort). */
  /** Calls that timed out and ignored abort, oldest first, by when they were given up. */
  private abandonedCalls = new Set<{ at: number }>();
  private transportTimeouts = 0;
  private retryAt = 0;
  private consecutiveFailures = 0;
  private bindings = new Map<string, (value?: number) => void>();
  private operations = new Map<string, OperationRecorders>();
  private defaultOperations: Partial<
    Record<"db" | "worker" | "redis", OperationRecorders>
  > = {};
  private diagnosticMinute = 0;
  private diagnostics = 0;
  private stopped = false;
  private activeHttp = 0;
  private controller?: AbortController;
  readonly boot = randomUUID();
  readonly endpoint: string;
  private negotiatedSampleRate = 1;
  private traceBudgetDropped = 0;
  private readonly maxTracesPerSecond: number;
  private rootTokens: number;
  private rootRefilledAt = performance.now();
  private rootCapDropped = 0;
  private rejectedSpans = 0;
  private droppedSpans: Record<SpanDropReason, number> = {
    buffer_full: 0,
    queue_full: 0,
    too_large: 0,
    too_long: 0,
    invalid: 0,
    rejected: 0,
    expired: 0,
    stopped: 0,
  };
  private warnedQueueFull = false;
  private warnedSpanRefused = false;
  private readonly ordinaryCeiling: number;
  private readonly diagnosticCeiling: number;
  private readonly maxDiagnosticSeconds: number;
  private samplingRevision: number | undefined;
  private queueObservations?: Map<string, QueueObservation>;
  private diagnostic?: {
    revision: number;
    rate: number;
    deadline: number;
    expiresAt: number;
  };
  /** Install a rotated source secret without restarting or discarding batches. */
  updateCredential(token: string) {
    if (!credential.test(token))
      throw new Error(`Invalid monitor credential: ${credentialRule}`);
    this.options.token = token;
    this.retryAt = 0;
    this.consecutiveFailures = 0;
  }
  /** True inside an unsampled trace head of this application/environment. */
  private inheritsUnsampled(active: TraceContext | undefined) {
    if (active) return false;
    const scope = unsampledStorage.getStore();
    return (
      scope !== undefined &&
      !scope.ended &&
      scope.app === this.options.app &&
      scope.environment === this.options.environment
    );
  }
  get sampleRate() {
    if (this.diagnostic) {
      if (performance.now() < this.diagnostic.deadline)
        return this.diagnostic.rate;
      this.diagnostic = undefined;
    }
    return Math.min(this.ordinaryCeiling, this.negotiatedSampleRate);
  }
  set sampleRate(value: number) {
    if (!Number.isFinite(value) || value < 0 || value > 1)
      throw new Error("sampleRate must be a number from 0 to 1");
    this.negotiatedSampleRate = value;
  }
  constructor(readonly options: MonitorOptions) {
    // Credential rotation must work with frozen/shared caller configuration.
    this.options = { ...options };
    // Every error names the option and its allowed values. Independent
    // options first, then the ones whose range depends on them.
    const sampleRate = options.sampleRate ?? 1;
    if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1)
      throw new Error("sampleRate must be a number from 0 to 1");
    this.ordinaryCeiling = sampleRate;
    this.diagnosticCeiling = options.diagnosticSampleRate ?? sampleRate;
    if (
      !Number.isFinite(this.diagnosticCeiling) ||
      this.diagnosticCeiling < sampleRate ||
      this.diagnosticCeiling > 1
    )
      throw new Error(
        `diagnosticSampleRate must be a number from sampleRate (${sampleRate}) to 1`,
      );
    this.maxDiagnosticSeconds = options.maxDiagnosticSeconds ?? 900;
    integerOption("maxDiagnosticSeconds", this.maxDiagnosticSeconds, 60, 3600);
    this.endpoint = endpointBase(
      options.endpoint,
      "endpoint",
      options.allowInsecureHttp === true,
    );
    if (!credential.test(options.token))
      throw new Error(`Invalid monitor credential: ${credentialRule}`);
    for (const key of ["app", "environment", "service", "instance"] as const)
      if (typeof options[key] !== "string" || !safeCode.test(options[key]))
        throw new Error(
          `${key} must be 1-96 characters of letters, digits, ".", "_", ":" or "-", starting with a letter or digit`,
        );
    if (
      options.traceTrust &&
      ["app", "environment", "service"].some(
        (key) =>
          options.traceTrust!.identity[
            key as "app" | "environment" | "service"
          ] !== options[key as "app" | "environment" | "service"],
      )
    )
      throw new Error(
        "traceTrust must be created for this client's app, environment and service",
      );
    this.sampleRate = sampleRate;
    this.maxSpansPerTrace = options.maxSpansPerTrace ?? 1000;
    integerOption("maxSpansPerTrace", this.maxSpansPerTrace, 1, 10000);
    this.maxTracesPerSecond = options.maxTracesPerSecond ?? 100;
    const cap = this.maxTracesPerSecond;
    if (cap !== Infinity && (!Number.isSafeInteger(cap) || cap < 1 || cap > 1000000))
      throw new Error(
        "maxTracesPerSecond must be an integer from 1 to 1000000, or Infinity for no cap",
      );
    this.rootTokens = this.maxTracesPerSecond;
    // A security default: a string such as "true" from env config must not
    // quietly mean "trust incoming context".
    if (
      options.publicEndpoint !== undefined &&
      typeof options.publicEndpoint !== "boolean" &&
      typeof options.publicEndpoint !== "function"
    )
      throw new Error("publicEndpoint must be true, false or a function");
    if (options.urlPath !== undefined && options.urlPath !== false && typeof options.urlPath !== "function")
      throw new Error("urlPath must be false or a function");
    const urlPath = options.urlPath;
    this.urlPathRule =
      typeof urlPath === "function"
        ? (path, route) => this.callback("urlPath", () => urlPath(path, route))
        : urlPath;
    if ((options.propagateTo?.length ?? 0) > 100)
      throw new Error("propagateTo allows at most 100 origins");
    this.propagateTo = new Set(
      (options.propagateTo ?? []).map((value) => {
        let url: URL | undefined;
        try {
          url = new URL(value);
        } catch {
          /* Reported below. */
        }
        if (
          !url ||
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          url.pathname !== "/"
        )
          throw new Error(
            "propagateTo entries must be origins such as https://orders.internal:8443 (no path, query or credentials)",
          );
        return url.origin;
      }),
    );
    if (
      options.serviceVersion !== undefined &&
      (typeof options.serviceVersion !== "string" ||
        !/^[\x21-\x7e]{1,128}$/.test(options.serviceVersion))
    )
      throw new Error(
        "serviceVersion must be 1-128 printable ASCII characters without spaces",
      );
    // OpenTelemetry service resource: PulseRill's app is the service namespace.
    this.resource = JSON.stringify({
      attributes: {
        "service.name": options.service,
        "service.namespace": options.app,
        ...(options.serviceVersion
          ? { "service.version": options.serviceVersion }
          : {}),
        "service.instance.id": options.instance,
        "deployment.environment.name": options.environment,
        "telemetry.sdk.name": "pulserill",
        "telemetry.sdk.language": "nodejs",
        "telemetry.sdk.version": sdkVersion,
      },
    });
    for (const [index, definition] of (
      options.customDefinitions ?? []
    ).entries()) {
      let compiled: Readonly<CustomDefinition>;
      try {
        compiled = compileCustomDefinition(definition);
      } catch (error) {
        throw new Error(
          `customDefinitions[${index}]: ${(error as Error).message}`,
        );
      }
      if (this.custom.size >= 32)
        throw new Error("customDefinitions allows at most 32 definitions");
      if (this.custom.has(compiled.name))
        throw new Error(
          `customDefinitions[${index}]: duplicate name ${compiled.name}`,
        );
      if (
        ["app", "environment", "service"].some(
          (key) =>
            compiled[key as "app" | "environment" | "service"] !==
            options[key as "app" | "environment" | "service"],
        )
      )
        throw new Error(
          `customDefinitions[${index}]: app, environment and service must match the client's`,
        );
      this.custom.set(compiled.name, compiled);
    }
    integerOption("maxSeries", options.maxSeries ?? 200, 1, 1000);
    integerOption("maxPending", options.maxPending ?? 12, 1, 32);
    integerOption("timeoutMs", options.timeoutMs ?? 2000, 100, 5000);
    integerOption("flushMs", options.flushMs ?? 15000, 10000, 60000);
    if (options.onError !== undefined && typeof options.onError !== "function")
      throw new Error("onError must be a function");
    if (options.compression !== undefined && options.compression !== "gzip")
      throw new Error('compression must be "gzip" or unset');
    if (options.compression && options.transport)
      throw new Error("compression works with the built-in transport only: unset transport or compression");
    this.gzip = options.compression === "gzip";
    if (options.timers !== false) {
      this.timer = setInterval(() => {
        this.flush().catch(() => {
          this.failed++;
        });
      }, options.flushMs ?? 15000);
      this.timer.unref();
    }
    if (options.runtimeMetrics) this.startRuntimeMetrics();
  }
  private identity(kind: string, start = Date.now(), end = start): Identity {
    const sequence = (this.sequence[kind] = (this.sequence[kind] ?? 0) + 1);
    return {
      version: 1,
      app: this.options.app,
      environment: this.options.environment,
      service: this.options.service,
      instance: this.options.instance,
      boot: this.boot,
      sequence,
      start,
      end,
    };
  }
  private enqueue(kind: string, body: object) {
    const limit = this.options.maxPending ?? 12;
    // Reserve finite capacity for operational signals before traces fill the
    // shared queue. Never evict a packet with an outstanding/uncertain attempt.
    // Checked before serializing: during an outage most trace packets land here.
    const traceLimit = Math.max(1, limit - 3);
    if (kind === "traces" && this.pending.filter((p) => p.kind === "traces").length >= traceLimit) {
      this.dropped++;
      this.queueFull();
      return;
    }
    this.enqueueText(kind, JSON.stringify(body), false);
  }
  private enqueueText(kind: string, text: string, checked = true, spans?: number) {
    const limit = this.options.maxPending ?? 12;
    if (
      checked &&
      kind === "traces" &&
      this.pending.filter((p) => p.kind === "traces").length >=
        Math.max(1, limit - 3)
    ) {
      this.dropped++;
      this.queueFull(spans);
      return;
    }
    if (Buffer.byteLength(text) > (kind === "traces" ? tracePacketBytes : packetBytes)) {
      this.dropped++;
      this.droppedSpans.too_large += spans ?? 0;
      return;
    }
    if (this.pending.length >= limit) {
      const removable = this.pending.findIndex((p) => p !== this.activePacket && !p.unconfirmed && p.kind === "traces");
      this.dropped++;
      if (removable < 0) return this.queueFull(spans);
      this.queueFull(this.pending.splice(removable, 1)[0]!.spans);
    }
    this.pending.push({
      kind,
      body: text,
      at: performance.now(),
      attempts: 0,
      unconfirmed: false,
      retryAt: 0,
      ...(spans === undefined ? {} : { spans }),
    });
  }
  private rotate(now = Date.now()) {
    if (!this.metrics.size) {
      this.intervalStart = now;
      this.intervalMinute = Math.floor(now / 60000);
      return;
    }
    // Never before the interval's start: a wall clock stepped back must not
    // produce an interval the collector refuses (end < start).
    const end = Math.max(
      this.intervalStart,
      Math.min(now, (Math.floor(this.intervalStart / 60000) + 1) * 60000),
    );
    const metrics = [...this.metrics.values()];
    this.enqueue("metrics", {
      ...this.identity("metrics", this.intervalStart, end),
      metrics,
    });
    this.metrics = new Map();
    this.intervalStart = now;
    this.intervalMinute = Math.floor(now / 60000);
  }
  private recordKey(
    name: MetricName | CustomMetricName,
    key: string,
    labels: Metric["labels"],
    value: number,
    type: MetricKind,
    definition?: Readonly<CustomDefinition>,
    // A caller recording several series for one event reads the clock once.
    now = Date.now(),
  ) {
    if (
      this.stopped ||
      !Number.isFinite(value) ||
      (value < 0 && !definition?.signed) ||
      value < -1e15 ||
      value > 1e15 ||
      (type === "counter" && !Number.isSafeInteger(value))
    ) {
      this.dropped++;
      return;
    }
    const minute = Math.floor(now / 60000);
    // Forward only: an operation that began before the boundary and ends after
    // another one rotated carries an earlier timestamp; it joins the current
    // interval instead of moving the interval back.
    if (minute > this.intervalMinute) this.rotate(now);
    let metric = this.metrics.get(key);
    // The collector counts maxSamplesPerMinute per metric across all its
    // series (counter value, histogram count, one per gauge series per packet)
    // and drops the entries past it. Track the same per wall-clock minute so
    // this process does not send samples the collector must drop.
    let usage: { minute: number; samples: number } | undefined;
    let samples = 0;
    if (definition) {
      if (this.customMuted.get(name as CustomMetricName) === minute) {
        this.dropped++;
        return;
      }
      usage = this.customUsage.get(name);
      if (usage?.minute !== minute)
        this.customUsage.set(name, (usage = { minute, samples: 0 }));
      samples =
        type === "counter" ? value : type === "histogram" || !metric ? 1 : 0;
      if (usage.samples + samples > definition.maxSamplesPerMinute) {
        this.dropped++;
        return;
      }
    }
    if (!metric) {
      // Two series stay free for sdk.dropped and sdk.flush_failed, so a full
      // window still reports what it dropped (not in a tiny budget).
      const max = this.options.maxSeries ?? 200;
      const limit = name.startsWith("sdk.") || max < 8 ? max : max - 2;
      if (this.metrics.size >= limit) {
        this.dropped++;
        return;
      }
      metric = {
        name,
        labels,
        ...(definition ? { definitionRevision: definition.revision } : {}),
      };
      if (type === "histogram") {
        metric.count = 0;
        metric.sum = 0;
        metric.buckets = Array(
          (definition?.bucketProfile
            ? bucketProfiles[definition.bucketProfile]
            : buckets
          ).length + 1,
        ).fill(0) as number[];
      } else metric.value = 0;
      this.metrics.set(key, metric);
    }
    if (type === "histogram") {
      const boundaries = definition?.bucketProfile
        ? bucketProfiles[definition.bucketProfile]
        : buckets;
      if (
        metric.count! >=
          (definition?.maxSamplesPerMinute ?? Number.MAX_SAFE_INTEGER) ||
        metric.sum! + value > 1e15
      ) {
        this.dropped++;
        return;
      }
      let index = 0;
      while (index < boundaries.length && value > boundaries[index]) index++;
      metric.buckets![index]++;
      metric.count!++;
      metric.sum! += value;
      if (usage) usage.samples += samples;
    } else if (type === "counter") {
      if (
        !Number.isSafeInteger(metric.value! + value) ||
        metric.value! + value > (definition?.maxSamplesPerMinute ?? 1e15)
      ) {
        this.dropped++;
        return;
      }
      metric.value! += value;
      if (usage) usage.samples += samples;
    } else {
      metric.value = value;
      if (usage) usage.samples += samples;
    }
  }
  bind(name: MetricName, labels: Labels = {}) {
    // Bind fixed route/stage labels once outside the hot path. No caller data is accepted as a label.
    const { key, safe } = this.series(name, labels);
    const existing = this.bindings.get(key);
    if (existing) return existing;
    const type = catalog[name];
    const record = (value = 1) => this.recordKey(name, key, safe, value, type);
    if (this.bindings.size < (this.options.maxSeries ?? 200))
      this.bindings.set(key, record);
    return record;
  }
  /**
   * Like bind(), for the SDK's own instrumentation only: takes the clock
   * reading of the event, so one operation reads the wall clock once. Never
   * handed to callers (an extra argument from e.g. forEach would be a time).
   */
  private bindAt(name: MetricName, labels: Labels) {
    const { key, safe } = this.series(name, labels);
    const type = catalog[name];
    return (value = 1, now = Date.now()) =>
      this.recordKey(name, key, safe, value, type, undefined, now);
  }
  /** Validated series key and frozen labels for a catalog metric. */
  private series(name: MetricName, labels: Labels) {
    if (!Object.hasOwn(catalog, name))
      throw new Error("Unknown monitor metric");
    const safe: Labels = {};
    if (
      Object.keys(labels).some(
        (key) =>
          ![
            "route",
            "method",
            "outcome",
            "operation",
            "stage",
            "dependency",
            "queue",
            "vhost",
            "engine",
          ].includes(key),
      )
    )
      throw new Error("Unknown monitor label");
    for (const label of [
      "route",
      "method",
      "outcome",
      "operation",
      "stage",
      "dependency",
      "queue",
      "vhost",
      "engine",
    ] as const) {
      const value = labels[label];
      if (value !== undefined) {
        if (
          ["engine", "queue", "vhost"].includes(label) &&
          !safeCode.test(value)
        )
          throw Error("Unsafe queue label");
        if (
          typeof value !== "string" ||
          !value.length ||
          value.length > 160 ||
          /[?@\r\n]/.test(value)
        )
          throw new Error("Unsafe monitor label");
        (safe as Record<string, string>)[label] = value;
      }
    }
    return { key: name + JSON.stringify(safe), safe: Object.freeze(safe) };
  }
  /**
   * Records a built-in metric. Never throws: an unknown name or a label that
   * is not allowed is counted in `stats().dropped` and reported once per
   * metric (`onError` code `metric_refused`, else a warning). Custom metrics
   * are recorded with `bindCustom()`.
   */
  record(name: MetricName, value: number, labels: Labels = {}) {
    try {
      this.bind(name, labels)(value);
    } catch {
      this.dropped++;
      this.recordRefused(name);
    }
  }
  bindCustom(
    name: CustomMetricName,
    labels: Readonly<Record<string, string>> = {},
  ) {
    const definition = this.custom.get(name);
    if (!definition?.enabled)
      throw new Error("Custom metric is not enabled locally");
    const keys = Object.keys(definition.labels).sort();
    if (
      Object.keys(labels).length !== keys.length ||
      keys.some((key) => !definition.labels[key].includes(labels[key]))
    )
      throw new Error("Custom metric requires approved fixed labels");
    const fixed = Object.freeze(
      Object.fromEntries(keys.map((key) => [key, labels[key]])),
    );
    const key = name + JSON.stringify(fixed);
    const existing = this.bindings.get(key);
    if (existing) return existing;
    const record = (value = 1) =>
      this.recordKey(name, key, fixed, value, definition.kind, definition);
    if (this.bindings.size >= (this.options.maxSeries ?? 200))
      throw new Error("SDK binding limit");
    this.bindings.set(key, record);
    return record;
  }
  heartbeat(
    status: Status,
    reason: string,
    capabilities: Capability[] = [],
    dependencies: string[] = [],
  ) {
    if (
      this.stopped ||
      !safeCode.test(reason) ||
      capabilities.length > 40 ||
      dependencies.length > 20
    ) {
      this.dropped++;
      return;
    }
    this.enqueue("heartbeat", {
      ...this.identity("heartbeat"),
      status,
      reason,
      capabilities,
      dependencies,
      // V1 collectors reject unknown heartbeat fields. Advertise only after negotiated V2 support.
      ...(this.samplingRevision !== undefined
        ? { sampling: this.samplingSnapshot() }
        : {}),
    });
  }
  /** Cold snapshot path. Coalesces exact tuples into the existing bounded background transport. */
  queueObservation(observation: QueueObservation) {
    try {
      if (this.stopped) return;
      queueLabels(observation);
      if (
        !Number.isSafeInteger(observation.observedAt) ||
        observation.observedAt > Date.now() + 5000 ||
        observation.observedAt < Date.now() - 86400000 ||
        observation.capabilities.length > 32 ||
        new Set(observation.capabilities.map((value) => value.name)).size !==
          observation.capabilities.length
      )
        throw Error();
      const capabilities = observation.capabilities.map((value) => {
        if (
          !safeCode.test(value.name) ||
          ![
            "available",
            "unsupported",
            "permission_denied",
            "not_configured",
            "unavailable",
            "stale",
          ].includes(value.state) ||
          !["client", "server", "probe", "queue", "process"].includes(
            value.source,
          ) ||
          (value.value !== undefined &&
            (value.state !== "available" ||
              !Number.isFinite(value.value) ||
              value.value < 0 ||
              value.value > 1e15)) ||
          (value.unit !== undefined &&
            !["ms", "count", "bytes", "seconds", "ratio"].includes(value.unit))
        )
          throw Error();
        return {
          name: value.name,
          state: value.state,
          source: value.source,
          ...(value.value !== undefined ? { value: value.value } : {}),
          ...(value.unit !== undefined ? { unit: value.unit } : {}),
        };
      });
      const key = JSON.stringify([
        observation.engine,
        observation.queue,
        observation.vhost ?? "",
      ]);
      const queue = (this.queueObservations ??= new Map());
      if (!queue.has(key) && queue.size >= 20) throw Error();
      if ((queue.get(key)?.observedAt ?? -1) >= observation.observedAt) return;
      queue.set(key, {
        engine: observation.engine,
        queue: observation.queue,
        ...(observation.vhost ? { vhost: observation.vhost } : {}),
        observedAt: observation.observedAt,
        capabilities,
      });
    } catch {
      this.dropped++;
    }
  }
  event(
    code: string,
    severity: "info" | "warning" | "critical",
    durationMs?: number,
  ) {
    if (this.stopped || !safeCode.test(code)) {
      this.dropped++;
      return;
    }
    this.enqueue("events", {
      ...this.identity("events"),
      events: [
        { code, severity, ...(durationMs !== undefined ? { durationMs } : {}) },
      ],
    });
  }
  /**
   * Root decision for a new trace id: ordinary ratio, or the diagnostic
   * window's, then the maxTracesPerSecond cap. A capped root is an unsampled root.
   */
  private rootDecision(trace: string): {
    sampled: boolean;
    captureReason: "sampled" | "diagnostic";
  } {
    const ordinary = Math.min(this.ordinaryCeiling, this.negotiatedSampleRate);
    if (sampledByRatio(trace, ordinary))
      return this.admitRoot()
        ? { sampled: true, captureReason: "sampled" }
        : { sampled: false, captureReason: "sampled" };
    const rate = this.sampleRate;
    return rate > ordinary && sampledByRatio(trace, rate) && this.admitRoot()
      ? { sampled: true, captureReason: "diagnostic" }
      : { sampled: false, captureReason: "sampled" };
  }
  /**
   * Token bucket of sampled new local roots: capacity maxTracesPerSecond (a
   * one-second burst), refilled from the monotonic clock. No timer.
   */
  private admitRoot() {
    const rate = this.maxTracesPerSecond;
    if (rate === Infinity) return true;
    const now = performance.now();
    // Clamped at 0 so a clock that steps back cannot leave a debt.
    this.rootTokens = Math.max(
      0,
      Math.min(rate, this.rootTokens + ((now - this.rootRefilledAt) * rate) / 1000),
    );
    this.rootRefilledAt = now;
    if (this.rootTokens >= 1) {
      this.rootTokens--;
      return true;
    }
    this.rootCapDropped++;
    return false;
  }
  /** Inbound links are public by the client option, or per call. */
  private isPublic(
    request?: Pick<Request, "url" | "method" | "headers">,
    override?: boolean,
  ) {
    // Per call, only an explicit `false` trusts the caller.
    if (override !== undefined) return override !== false;
    const rule = this.options.publicEndpoint;
    // Validated in the constructor; anything but false/undefined is public.
    if (typeof rule !== "function") return rule !== undefined && rule !== false;
    if (!request) return false;
    try {
      const verdict: unknown = rule(request);
      if (verdict === false) return false;
      // Only an explicit `false` trusts the caller. Anything else, such as an
      // async classifier's promise, is public (fail closed); its rejection is
      // swallowed so it never reaches the host process.
      if (typeof (verdict as PromiseLike<unknown> | undefined)?.then === "function")
        Promise.resolve(verdict).catch(() => {});
      return true;
    } catch {
      // A failing classifier must not let untrusted context in.
      return true;
    }
  }
  /**
   * Runs `work` inside a span and returns its result. `name` is any non-empty
   * text (cut at 512 characters): keep it low-cardinality, such as
   * `load user`, and put ids in attributes.
   */
  async span<T>(
    name: string,
    kind: TraceSpan["kind"],
    work: () => Promise<T>,
    options: SpanOptions<T> = {},
  ): Promise<T> {
    return this.runSpan(name, kind, work, options, false);
  }
  /**
   * `fresh`: start a new local root even inside active work (worker operations).
   * `facts`: the SDK instrumentation's semantic-convention facts (never from callers).
   */
  private async runSpan<T>(
    name: string,
    kind: TraceSpan["kind"],
    work: () => Promise<T>,
    options: SpanOptions<T>,
    fresh: boolean,
    facts?: SpanFacts,
  ): Promise<T> {
    if (this.stopped || !this.validSpan(name, kind)) return work();
    const stored = traceStorage.getStore();
    // A finished span's context can linger in timers and listeners created
    // inside it; it is never a parent again.
    const active = liveContext(stored);
    const verified = options.message
      ? undefined
      : takeVerifiedIngress(options.ingress, this.options);
    const message = takeVerifiedMessage(options.message, this.options);
    const incoming = message ? {} : extract(options.incoming);
    const publicEndpoint = this.isPublic(undefined, options.publicEndpoint);
    let remote: RemoteParent | undefined = verified && {
      traceId: verified.traceId,
      spanId: verified.spanId,
      sampled: verified.sampled,
      flags: verified.sampled ? 0x01 : 0,
    };
    let linked: TraceSpan["linked"];
    // Untrusted: a public endpoint, or HMAC mode without a verified proof.
    // Its context is only linked and its baggage is never adopted.
    const untrusted =
      publicEndpoint ||
      (!verified &&
        (options.requireProof ?? this.options.traceTrust?.verifies) === true);
    if (!remote && incoming.parent) {
      if (untrusted)
        linked = {
          traceId: incoming.parent.traceId,
          spanId: incoming.parent.spanId,
          ...(incoming.traceState ? { traceState: incoming.traceState } : {}),
        };
      else remote = incoming.parent;
    }
    const parent =
      !fresh &&
      !options.root &&
      kind !== "server" &&
      !remote &&
      !message &&
      active?.app === this.options.app &&
      active.environment === this.options.environment
        ? active
        : undefined;
    // Descendants of an unsampled head inherit its decision: no IDs.
    const inherited =
      !fresh &&
      !options.root &&
      kind !== "server" &&
      !remote &&
      !message &&
      this.inheritsUnsampled(active);
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > 16) return work();
    let trace = parent?.traceId ?? remote?.traceId;
    let sampled: boolean;
    let captureReason: "sampled" | "diagnostic" = parent?.captureReason ?? "sampled";
    if (inherited) sampled = false;
    else if (parent) sampled = parent.sampled;
    else if (remote) sampled = remote.sampled;
    else if (message) sampled = message.sampled;
    else {
      // Rate 0 needs no trace id: unsampled work stays allocation-free.
      if (this.sampleRate > 0) {
        trace = traceId();
        ({ sampled, captureReason } = this.rootDecision(trace));
      } else sampled = false;
    }
    const baggage = untrusted
      ? parent?.baggage
      : (parent?.baggage ?? incoming.baggage);
    // tracestate belongs to the incoming traceparent it arrived with.
    const traceState =
      parent?.traceState ??
      (remote && incoming.parent?.traceId === remote.traceId
        ? incoming.traceState
        : undefined);
    const budget = parent
      ? traceBudgets.get(parent)
      : sampled && trace
        ? traceBudget(trace)
        : undefined;
    const recorded = sampled && (!budget || budget.used < this.maxSpansPerTrace);
    if (sampled && !recorded) this.traceBudgetDropped++;
    let job: JobTiming | undefined;
    try {
      if (kind === "worker" || kind === "consumer")
        job = jobTiming(options.job);
    } catch {
      this.dropped++;
    }
    const boundary =
      remote || message
        ? "internal"
        : options.root || kind === "server"
          ? "public"
          : "local";
    // No span object or ALS entry for ordinary unsampled work. A remote parent,
    // baggage or configured outbound propagation still needs a context.
    const context: TraceContext | undefined =
      sampled ||
      parent ||
      remote ||
      message ||
      baggage ||
      this.options.traceTrust?.propagates
        ? {
            traceId: trace ?? traceId(),
            // A sampled span that is not recorded (over the trace budget)
            // propagates its nearest recorded ancestor's id, so downstream
            // children attach to a span that was exported.
            spanId:
              sampled && !recorded
                ? (parent?.spanId ?? remote?.spanId ?? spanId())
                : spanId(),
            sampled,
            depth,
            parentId: parent?.spanId ?? remote?.spanId,
            link: message?.traceId ?? options.link,
            app: this.options.app,
            environment: this.options.environment,
            boundary,
            captureReason,
            random: parent
              ? parent.random
              : remote
                ? (remote.flags & randomFlag) === randomFlag
                : true,
            ...(traceState ? { traceState } : {}),
            ...(baggage ? { baggage } : {}),
          }
        : undefined;
    // A recorded span holds its slot while its children run, so it is never orphaned.
    if (context) {
      const shared = budget || { used: 0 };
      if (recorded) shared.used++;
      traceBudgets.set(context, shared);
    }
    const start = Date.now(),
      monotonicStart = performance.now();
    let error: TraceSpan["error"], failureType: string | undefined;
    // Every unsampled span without a context marks its own execution, so
    // descendants stay unsampled while it (not only the head) runs.
    const mark: UnsampledScope | undefined =
      !context && !parent
        ? {
            app: this.options.app,
            environment: this.options.environment,
            ended: false,
          }
        : undefined;
    try {
      const run =
        context || stored ? () => traceStorage.run(context, work) : work;
      const result = await (mark ? unsampledStorage.run(mark, run) : run());
      try {
        const resultError = options.errorResult?.(result);
        // Checked only for a truthy answer, so the common `false` costs
        // nothing. An async classifier's promise is not an answer: it never
        // marks the span failed, and its rejection never reaches the host.
        if (
          resultError &&
          typeof (resultError as unknown as PromiseLike<unknown>).then ===
            "function"
        )
          Promise.resolve(resultError).catch(() => {});
        else if (resultError)
          error =
            typeof resultError === "string" &&
            ["timeout", "unavailable", "server_error", "failed"].includes(
              resultError,
            )
              ? resultError
              : "failed";
      } catch {
        this.dropped++;
      }
      return result;
    } catch (failure) {
      error = failureClass(failure);
      failureType = errorType(failure);
      throw failure;
    } finally {
      if (mark) mark.ended = true;
      if (context) endContext(context);
      const durationMs = performance.now() - monotonicStart;
      // A client 4xx is an error span but not worth an unsampled diagnostic
      // slot: those are kept for server errors, network failures and throws.
      const clientRefusal =
        facts?.type === "http.client" &&
        !failureType &&
        facts.status !== undefined &&
        facts.status < 500;
      const retainedError = clientRefusal && !sampled ? undefined : error;
      // Unsampled, without a kept error and fast: reserveSpan would refuse it.
      const retainedReason =
        sampled || retainedError || durationMs > 1000
          ? this.reserveSpan(
              recorded,
              captureReason,
              durationMs,
              retainedError,
              sampled ? undefined : context && traceBudgets.get(context),
              sampled && !recorded,
            )
          : undefined;
      if (retainedReason) {
        this.spans.push({
          traceId: context?.traceId ?? trace ?? traceId(),
          spanId: context?.spanId ?? spanId(),
          parentId: context?.parentId,
          link: context?.link ?? message?.traceId ?? options.link,
          name: name.slice(0, maxV2Name),
          kind,
          start,
          durationMs,
          error,
          attributes: snapshot(options.attributes),
          boundary,
          captureReason: retainedReason,
          ...(message && (kind === "worker" || kind === "consumer")
            ? {
                producer: {
                  traceId: message.traceId,
                  spanId: message.producerSpanId,
                  service: message.producerService,
                },
              }
            : {}),
          ...(job ? { job } : {}),
          ...(context?.traceState ? { traceState: context.traceState } : {}),
          // OpenTelemetry messaging: a process span links the creation
          // context even when that context is also its parent (#174).
          ...(linked
            ? { linked }
            : (kind === "consumer" || kind === "worker") && remote
              ? {
                  linked: {
                    traceId: remote.traceId,
                    spanId: remote.spanId,
                    ...(incoming.parent?.traceId === remote.traceId && incoming.traceState
                      ? { traceState: incoming.traceState }
                      : {}),
                  },
                }
              : {}),
          ...(facts ? { semconv: facts } : {}),
          ...(failureType ? { errorType: failureType } : {}),
        });
      }
    }
  }
  /** Whether a span can be recorded: any name but an empty one, and a known kind. Counts and reports a refusal. */
  private validSpan(name: unknown, kind: TraceSpan["kind"]) {
    if (typeof name === "string" && name && spanKinds.has(kind)) return true;
    this.dropped++;
    this.droppedSpans.invalid++;
    if (!this.warnedSpanRefused) {
      this.warnedSpanRefused = true;
      this.notice(
        "span_refused",
        `PulseRill did not record a span: its name must be a non-empty string and its kind one of ${[...spanKinds].join(", ")}. ` +
          "The work itself ran as usual. Later refusals are only counted, in stats().droppedSpans.invalid.",
        "PULSERILL_SDK_SPAN",
      );
    }
    return false;
  }
  /** Shared bounded sampled/error/slow admission; unsampled success allocates no span. */
  /** `budget` is the trace slot still to claim; a span() that reserved at start passes none. */
  private reserveSpan(
    sampled: boolean,
    reason: TraceSpan["captureReason"],
    durationMs: number,
    error: TraceSpan["error"],
    budget?: TraceBudget,
    overBudget = false,
  ): TraceSpan["captureReason"] {
    if (this.stopped) {
      if (sampled || error || durationMs > 1000) {
        this.dropped++;
        if (!overBudget) this.droppedSpans.stopped++;
      }
      return;
    }
    // A sampled trace past its per-trace budget is already counted; its spans
    // are never re-admitted as diagnostics.
    if (overBudget) return;
    if (budget && budget.used >= this.maxSpansPerTrace) return;
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== this.diagnosticMinute) {
      this.diagnosticMinute = minute;
      this.diagnostics = 0;
    }
    const diagnostic =
      !sampled && (error || durationMs > 1000) && this.diagnostics < 5;
    if (!sampled && !diagnostic) return;
    if (this.spans.length >= maxBufferedSpans || !(durationMs <= maxSpanMs)) {
      this.spanDropped(durationMs);
      return;
    }
    if (diagnostic) this.diagnostics++;
    if (budget) budget.used++;
    this.spanPressure();
    return sampled ? reason : error ? "error" : "slow";
  }
  /** Counts a recorded span that ended but cannot be buffered. */
  private spanDropped(durationMs: number) {
    this.dropped++;
    if (this.stopped) this.droppedSpans.stopped++;
    else if (!(durationMs <= maxSpanMs)) this.droppedSpans.too_long++;
    else this.queueFull(1, "buffer_full");
  }
  /** Preserve synchronous client returns and throws; queue publish never becomes a Promise. */
  spanSync<T>(
    name: string,
    kind: TraceSpan["kind"],
    work: () => T,
    attributes: Labels = {},
  ): T {
    if (this.stopped || !this.validSpan(name, kind)) return work();
    const active = liveContext();
    const parent =
      active?.app === this.options.app &&
      active.environment === this.options.environment
        ? active
        : undefined;
    const inherited = this.inheritsUnsampled(active);
    const depth = (parent?.depth ?? 0) + 1;
    let trace = parent?.traceId;
    let sampled: boolean;
    let captureReason: "sampled" | "diagnostic" = parent?.captureReason ?? "sampled";
    if (inherited) sampled = false;
    else if (parent) sampled = parent.sampled;
    else {
      // Rate 0 needs no trace id: unsampled work stays allocation-free.
      if (this.sampleRate > 0) {
        trace = traceId();
        ({ sampled, captureReason } = this.rootDecision(trace));
      } else sampled = false;
    }
    const budget = parent
      ? traceBudgets.get(parent)
      : sampled && trace
        ? traceBudget(trace)
        : undefined;
    const recorded = sampled && (!budget || budget.used < this.maxSpansPerTrace);
    if (sampled && !recorded) this.traceBudgetDropped++;
    if (!sampled || depth > 16) {
      // An inherited child runs inside the head's mark, which cannot end
      // while synchronous work runs: it needs no mark of its own.
      if (sampled || parent || inherited) return work();
      const mark: UnsampledScope = {
        app: this.options.app,
        environment: this.options.environment,
        ended: false,
      };
      try {
        return unsampledStorage.run(mark, work);
      } finally {
        mark.ended = true;
      }
    }
    const context: TraceContext = {
      traceId: trace!,
      // Not recorded (over budget): propagate the recorded parent's id.
      spanId: recorded ? spanId() : (parent?.spanId ?? spanId()),
      sampled,
      depth,
      parentId: parent?.spanId,
      app: this.options.app,
      environment: this.options.environment,
      boundary: "local",
      captureReason,
      random: parent ? parent.random : true,
      ...(parent?.traceState ? { traceState: parent.traceState } : {}),
      ...(parent?.baggage ? { baggage: parent.baggage } : {}),
    };
    const shared = budget || { used: 0 };
    if (recorded) shared.used++;
    traceBudgets.set(context, shared);
    const start = Date.now(),
      monotonic = performance.now();
    let error: TraceSpan["error"], failureType: string | undefined;
    try {
      return traceStorage.run(context, work);
    } catch (failure) {
      error = failureClass(failure);
      failureType = errorType(failure);
      throw failure;
    } finally {
      endContext(context);
      const durationMs = performance.now() - monotonic;
      if (!recorded) {
        /* Over the per-trace budget: counted above. */
      } else if (
        !this.stopped &&
        this.spans.length < maxBufferedSpans &&
        durationMs <= maxSpanMs
      ) {
        // Span pressure sends a full packet, as for every other span.
        this.spanPressure();
        this.spans.push({
          traceId: context.traceId,
          spanId: context.spanId,
          parentId: context.parentId,
          name: name.slice(0, maxV2Name),
          kind,
          start,
          durationMs,
          error,
          attributes: snapshot(attributes),
          boundary: "local",
          captureReason,
          ...(context.traceState ? { traceState: context.traceState } : {}),
          ...(failureType ? { errorType: failureType } : {}),
        });
      } else this.spanDropped(durationMs);
    }
  }
  /**
   * The HTTP metric recorders of one route label, bound once per method and
   * outcome: `http.requests` carries the outcome, the others the route and
   * method only. A method outside the standard seven gets no method label.
   */
  private httpSeries(route: string | undefined) {
    const variants = new Map<string, HttpSeries>();
    return (method: string, outcome: HttpOutcome): HttpSeries => {
      const known = metricMethods.has(method) ? (method as Labels["method"]) : undefined;
      const key = (known ?? "") + outcome;
      let found = variants.get(key);
      if (!found) {
        const labels: Labels = {};
        if (route !== undefined) labels.route = route;
        if (known) labels.method = known;
        found = {
          requests: this.bindAt("http.requests", { ...labels, outcome }),
          errors: this.bindAt("http.errors", labels),
          duration: this.bindAt("http.duration", labels),
          timeouts: this.bindAt("http.timeouts", labels),
        };
        variants.set(key, found);
      }
      return found;
    };
  }
  /**
   * Wraps a WHATWG `Request` handler in a server span. Extra arguments (such as
   * a Next.js route handler's `{ params }`) are passed through unchanged.
   */
  request<T extends Response, A extends unknown[] = [], R extends Request = Request>(
    route: string,
    handler: (request: R, ...rest: A) => T | Promise<T>,
  ) {
    this.bindAt("http.requests", { route }); // Rejects an unsafe route here, not per request.
    const series = this.httpSeries(route),
      active = this.bindAt("http.active", {}),
      attributes = Object.freeze({ route });
    // Not async: one promise layer less per request. A synchronous throw
    // still becomes a rejection, as from an async function.
    return (request: R, ...rest: A): Promise<T> => {
      try {
        const start = performance.now();
        // Read once per request; protocol v2 derives method, path and scheme from it.
        const facts: SpanFacts = {
          type: "http.server",
          method: request.method,
          url: request.url,
          urlPath: this.urlPathRule,
        };
        return this.runSpan(
          "http.request",
          "server",
          async () => {
            // Counted only once the handler runs: a request getter that throws
            // before it rejects the call without leaving a request active.
            active(++this.activeHttp);
            let status: number | undefined,
              failed = false,
              timedOut = false;
            try {
              const response = await handler(request, ...rest);
              facts.status = status = responseStatus(response);
              failed = status === undefined;
              return response;
            } catch (error) {
              failed = true;
              timedOut = failureClass(error) === "timeout";
              throw error;
            } finally {
              // One wall-clock reading for every series of this request.
              const now = Date.now();
              const http = series(
                request.method,
                timedOut ? "timeout" : httpOutcome(status, failed),
              );
              if (failed || status! >= 500) http.errors(1, now);
              if (timedOut || status === 504) http.timeouts(1, now);
              http.requests(1, now);
              http.duration(performance.now() - start, now);
              active(--this.activeHttp, now);
            }
          },
          {
            root: true,
            ingress: this.options.traceTrust?.verifies
              ? this.options.traceTrust.verifyHttp(request)
              : undefined,
            incoming: request.headers,
            publicEndpoint: this.isPublic(request),
            attributes,
            errorResult: serverErrorResult,
          },
          false,
          facts,
        );
      } catch (error) {
        return Promise.reject(error);
      }
    };
  }
  /**
   * Express, Connect or `node:http` middleware: one server span and the HTTP
   * metrics per request. Register it before the routes:
   * `app.use(monitor.middleware())`. Express never runs it for a route
   * registered earlier, so registered last it records only 404s, silently.
   * The route is read when the response finishes (`req.baseUrl` +
   * `req.route.path` in Express), unless `options.route` returns one.
   */
  middleware(options: MiddlewareOptions = {}) {
    if (options.route !== undefined && typeof options.route !== "function")
      throw new Error("route must be a function");
    const routeOption = options.route;
    const route =
      routeOption && ((request: NodeRequest) => this.callback("route", () => routeOption(request)));
    if (
      options.publicEndpoint !== undefined &&
      typeof options.publicEndpoint !== "boolean"
    )
      throw new Error("publicEndpoint must be true or false");
    const active = this.bindAt("http.active", {});
    // Recorders per raw route, so a request neither cleans a route it has
    // seen nor rebuilds metric keys. Metric labels hold at most `maxRoutes`
    // templates; later ones share "other", and requests with no route (or a
    // catch-all such as `OPTIONS *`) share "unmatched". Spans keep the route.
    const recorders = new Map<string, HttpRoute>();
    const labels = new Map<string, HttpRoute["series"]>();
    // Each route can take several series (method x outcome, duration, errors),
    // so it gets eight of the window's series budget.
    const maxRoutes = Math.max(1, Math.floor((this.options.maxSeries ?? 200) / 8));
    let templates = 0;
    const custom = options.route !== undefined;
    const routeFor = (raw: string | undefined): HttpRoute => {
      const key = raw ?? "";
      let found = recorders.get(key);
      if (!found) {
        const route = raw === undefined ? undefined : cleanRoute(raw, custom);
        // A label cannot hold `?`: an optional Express 4 parameter is named without it.
        let label =
          route === undefined || catchAll.test(route) ? unmatchedRoute : route.replace(/\?/g, "");
        let series = labels.get(label);
        if (!series && label !== unmatchedRoute) {
          if (templates < maxRoutes) templates++;
          else {
            series = labels.get((label = otherRoute));
            if (!series) this.routeLimit(maxRoutes);
          }
        }
        if (!series) labels.set(label, (series = this.httpSeries(label)));
        found = { route, series };
        if (recorders.size < 4 * maxRoutes) recorders.set(key, found);
      }
      return found;
    };
    return (
      request: NodeRequest,
      response: NodeResponse,
      next?: (error?: unknown) => void,
    ): void => {
      // A request already inside this SDK's middleware gets no second span.
      if ((request as { [traced]?: true })[traced]) return void next?.();
      try {
        Object.defineProperty(request, traced, { value: true });
      } catch {
        /* A frozen request is traced without the mark. */
      }
      const start = performance.now();
      const method = typeof request.method === "string" ? request.method : "GET";
      // Only the path and scheme are exported, so no URL is parsed here.
      const facts: SpanFacts = {
        type: "http.server",
        method,
        url: serverUrl(request),
        urlPath: this.urlPathRule,
      };
      // Read by the span when it ends; the route is only known then.
      const attributes: { route?: string; "pulserill.aborted"?: true } = {};
      const rule = this.options.publicEndpoint;
      const verifies = this.options.traceTrust?.verifies === true;
      const classifies = typeof rule === "function" && options.publicEndpoint === undefined;
      // Left out for a target whose URL would name another path than the
      // router's: such a request is public, and no proof is checked for it.
      const web =
        (verifies || classifies) && sameAsUrl(requestTarget(request))
          ? { url: nodeUrl(request), method, headers: nodeHeaders(request.headers) }
          : undefined;
      // Express's route and mount parameters, recorded as assigned and named
      // only when the response ends.
      const watch = options.route ? undefined : watchRoute(request);
      let thrown: { error: unknown } | undefined;
      const work = () =>
        new Promise<{ status?: number }>((resolve, reject) => {
          // Counted here, so a request read that throws before leaves none active.
          active(++this.activeHttp);
          let settled = false;
          const end = (closed: boolean) => {
            if (settled) return;
            settled = true;
            const http = routeFor(
              options.route
                ? customRoute(request, route!)
                : watch && expressRoute(watch, request),
            );
            if (http.route !== undefined) attributes.route = http.route;
            // A response closed before it finished. The client went away (a
            // closed stream, an abandoned long poll) only if its side of the
            // socket ended or reset; a server that destroyed the socket (an
            // error after the headers, a server timeout) failed the request.
            const socket = request.socket as
              | { readableEnded?: unknown; errored?: unknown }
              | null
              | undefined;
            const reset = (socket?.errored as { code?: unknown } | null | undefined)?.code;
            const failure = !closed
              ? undefined
              : (response.errored ??
                (socket?.readableEnded === true || (typeof reset === "string" && peerGone.has(reset))
                  ? undefined
                  : ((socket?.errored as Error | null | undefined) ?? prematureClose())));
            const status =
              !closed || response.headersSent ? response.statusCode : undefined;
            facts.status = status;
            if (closed && !failure) attributes["pulserill.aborted"] = true;
            const series = http.series(method, httpOutcome(status, !!failure));
            // One wall-clock reading for every series of this request.
            const now = Date.now();
            if (failure || status! >= 500) series.errors(1, now);
            if (status === 504) series.timeouts(1, now);
            series.requests(1, now);
            series.duration(performance.now() - start, now);
            active(--this.activeHttp, now);
            if (failure)
              reject(failure instanceof Error ? failure : prematureClose());
            else resolve({ status });
          };
          response.once("finish", () => end(false));
          response.once("close", () => end(!response.writableFinished));
          // Over before this middleware ran (an earlier one outlived the client
          // or answered): neither event comes any more, so end it here, once
          // the router has named the route.
          const over = response.destroyed || response.writableFinished;
          try {
            next?.();
          } catch (error) {
            thrown = { error };
          }
          if (over) end(!response.writableFinished);
        });
      this.runSpan(
        "http.request",
        "server",
        work,
        {
          root: true,
          ingress: verifies && web ? this.options.traceTrust!.verifyHttp(web) : undefined,
          incoming: request.headers,
          publicEndpoint: classifies && !web ? true : this.isPublic(web, options.publicEndpoint),
          attributes,
          errorResult: (result) =>
            result.status === 504
              ? "timeout"
              : result.status! >= 500
                ? "server_error"
                : false,
        },
        false,
        facts,
      ).catch(() => {
        /* The span records a failed response; the host never sees it. */
      });
      // A synchronous throw from the next handler stays the host's to handle.
      if (thrown) throw thrown.error;
    };
  }
  async operation<T>(
    name: string,
    family: "db" | "worker" | "redis",
    work: () => Promise<T>,
    labels: Labels = emptyOperationLabels,
  ): Promise<T> {
    let recorders: OperationRecorders | undefined;
    try {
      recorders = this.operationRecorders(family, labels);
    } catch {
      this.dropped++;
      return work();
    }
    const start = performance.now();
    try {
      // A worker run is its own unit of work: it starts a new trace instead of
      // joining whatever context scheduled it, such as a startup span or a
      // request that created an interval. It links the sampled trace it was
      // started from, even one that has finished.
      const from = family === "worker" ? traceStorage.getStore() : undefined;
      const result = await this.runSpan(
        name,
        family === "db"
          ? "database"
          : family === "worker"
            ? "worker"
            : "client",
        work,
        family === "worker"
          ? {
              attributes: recorders.attributes,
              link:
                from?.sampled &&
                from.app === this.options.app &&
                from.environment === this.options.environment
                  ? from.traceId
                  : undefined,
            }
          : { attributes: recorders.attributes },
        family === "worker",
        family === "redis" ? redisFacts : undefined,
      );
      recorders.processed?.();
      return result;
    } catch (error) {
      recorders.failures();
      throw error;
    } finally {
      recorders.count?.();
      recorders.duration(performance.now() - start);
    }
  }
  private operationRecorders(
    family: "db" | "worker" | "redis",
    labels: Labels,
  ): OperationRecorders {
    // The common unlabelled case skips building and hashing a key per call.
    if (labels === emptyOperationLabels) {
      const cached = this.defaultOperations[family];
      if (cached) return cached;
    }
    // Metadata serialization/binding remains in the caller's fail-safe guard.
    const key =
      family +
      (labels === emptyOperationLabels ? "{}" : JSON.stringify(labels));
    let recorders = this.operations.get(key);
    if (!recorders) {
      const attributes =
        labels === emptyOperationLabels ? labels : Object.freeze({ ...labels });
      recorders = {
        attributes,
        count:
          family === "worker"
            ? undefined
            : this.bindAt(
                family === "db" ? "db.operations" : "redis.commands",
                attributes,
              ),
        failures: this.bindAt(
          family === "db"
            ? "db.failures"
            : family === "redis"
              ? "redis.failures"
              : "worker.failed",
          attributes,
        ),
        duration: this.bindAt(
          family === "db"
            ? "db.duration"
            : family === "redis"
              ? "redis.duration"
              : "worker.duration",
          attributes,
        ),
        processed:
          family === "worker"
            ? this.bindAt("worker.processed", attributes)
            : undefined,
      };
      if (labels === emptyOperationLabels)
        this.defaultOperations[family] = recorders;
      else if (this.operations.size < (this.options.maxSeries ?? 200))
        this.operations.set(key, recorders);
    }
    return recorders;
  }
  /** Observe a leaf driver call without changing its execution context or initiating it. */
  beginOperation(
    name: string,
    family: "db" | "redis",
    labels: Labels = emptyOperationLabels,
  ): OperationCompletion {
    if (this.stopped) return ignoreOperation;
    const start = Date.now(),
      monotonicStart = performance.now();
    try {
      if (typeof name !== "string" || !name || (family !== "db" && family !== "redis"))
        throw Error("Invalid leaf operation");
      const recorders = this.operationRecorders(family, labels);
      const active = liveContext();
      const parent =
        active?.app === this.options.app &&
        active.environment === this.options.environment
          ? active
          : undefined;
      // A leaf driver call is recorded inside a trace only; on its own it
      // feeds metrics (and error/slow diagnostics) but never starts a trace.
      const sampled = parent?.sampled === true;
      const captureReason = parent?.captureReason ?? "sampled";
      const depth = (parent?.depth ?? 0) + 1;
      let completed = false;
      return (outcome, failure) => {
        if (completed) return;
        completed = true;
        if (this.stopped) {
          if (sampled && depth <= 16) this.droppedSpans.stopped++;
          return;
        }
        try {
          const durationMs = performance.now() - monotonicStart;
          // The end on the wall clock read at the start: one wall-clock read
          // per operation. It can trail Date.now() by up to ~1 ms (flooring)
          // plus any clock slew or step during the call; intervals only move
          // forward (#161), so a late value joins the current interval.
          const now = start + Math.floor(durationMs);
          let error: TraceSpan["error"], failureType: string | undefined;
          if (outcome === "failed") {
            recorders.failures(1, now);
            error = failureClass(failure);
            failureType = errorType(failure);
          }
          recorders.count?.(1, now);
          recorders.duration(durationMs, now);
          if (depth > 16) return;
          // Unsampled, successful and fast: nothing can be retained
          // (reserveSpan would refuse it), so skip the admission bookkeeping.
          if (!sampled && !error && durationMs <= 1000) return;
          const budget = parent && traceBudgets.get(parent);
          const overBudget =
            sampled && !!budget && budget.used >= this.maxSpansPerTrace;
          if (overBudget) this.traceBudgetDropped++;
          const retainedReason = this.reserveSpan(
            sampled,
            captureReason,
            durationMs,
            error,
            budget,
            overBudget,
          );
          if (retainedReason)
            this.spans.push({
              traceId: parent?.traceId ?? traceId(),
              spanId: spanId(),
              parentId: parent?.spanId,
              name: name.slice(0, maxV2Name),
              kind: family === "db" ? "database" : "client",
              start,
              durationMs,
              error,
              attributes: recorders.attributes,
              boundary: "local",
              captureReason: retainedReason,
              ...(parent?.traceState ? { traceState: parent.traceState } : {}),
              ...(family === "redis" ? { semconv: redisFacts } : {}),
              ...(failureType ? { errorType: failureType } : {}),
            });
        } catch {
          this.dropped++;
        }
      };
    } catch {
      this.dropped++;
      return ignoreOperation;
    }
  }
  /**
   * fetch() with a client span. Trace context is propagated when
   * `propagate: true`, or by default to a `propagateTo` origin: `traceparent`
   * and `tracestate` always, `baggage` only to `propagateTo` origins. Headers
   * the caller set are never removed or replaced. With a matching TraceTrust
   * destination an HMAC proof is added (on the first hop only when the SDK
   * follows redirects itself).
   */
  private activeContext() {
    const active = liveContext();
    return active?.app === this.options.app &&
      active.environment === this.options.environment
      ? active
      : undefined;
  }
  /**
   * W3C headers for the current trace, to put on an outgoing message or request
   * that monitor.fetch() and the queue adapters don't cover. Outside sampled
   * work this is a not-sampled traceparent, so the receiver follows the
   * decision instead of starting its own trace. Baggage is not included.
   */
  traceHeaders(): { traceparent: string; tracestate?: string } {
    const context = this.activeContext();
    return {
      // traceparent()'s default would read another app's context: pass it explicitly.
      traceparent: context
        ? traceparent(context)!
        : formatTraceparent(traceId(), spanId(), false),
      ...(context?.traceState ? { tracestate: context.traceState } : {}),
    };
  }
  async fetch(
    input: string | URL,
    init: RequestInit = {},
    options: { propagate?: boolean; operation: string; dependency: string },
  ) {
    // A Request input (untyped JS callers) carries its own method and URL.
    const request = (input as unknown) instanceof Request ? (input as unknown as Request) : undefined;
    const facts: SpanFacts = {
      type: "http.client",
      method: fetchMethod(init?.method ?? request?.method),
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (request?.url ?? ""),
    };
    const send = async (request: RequestInit) => {
      const response = await fetch(input, request);
      facts.status = response.status;
      return response;
    };
    return this.runSpan(
      "http.client",
      "client",
      async () => {
        let origin: string | undefined;
        try {
          origin = new URL(request?.url ?? input).origin;
        } catch {
          /* fetch() reports the invalid URL itself. */
        }
        const allowlisted = origin !== undefined && this.propagateTo.has(origin);
        if (!(options.propagate ?? allowlisted)) return send(init);
        let headers: Headers;
        const added: string[] = [];
        // fetch(Request, init): init values win only when actually given.
        const effective = request
          ? {
              ...init,
              method: init?.method ?? request.method,
              redirect: init?.redirect ?? request.redirect,
              mode: init?.mode ?? request.mode,
              headers: init?.headers ?? request.headers,
            }
          : init;
        try {
          headers = this.propagationHeaders(
            request?.url ?? input,
            effective,
            options.dependency,
            allowlisted,
            added,
          );
        } catch {
          // Monitoring never changes the business request: send it untouched.
          this.dropped++;
          return send(init);
        }
        if (!added.length || (effective.redirect ?? "follow") !== "follow")
          return send({ ...init, headers });
        // A Request's own body can't be read twice, so a 307/308 could not
        // be resent faithfully; and a "no-cors" answer after a cross-origin
        // hop is opaque, which user code cannot build. Send these untouched.
        if ((request?.body && init.body == null) || effective.mode === "no-cors")
          return send(init);
        // Follow redirects here so trace context and baggage never reach a
        // hop outside the first origin and propagateTo (#156).
        return followRedirects(
          async (target, hop) => {
            const response = await fetch(target, hop);
            facts.status = response.status;
            return response;
          },
          input,
          { ...init, headers },
          added,
          (url, header) =>
            header !== "x-monitor-trace-proof" &&
            (this.propagateTo.has(url.origin) ||
              (header !== "baggage" && url.origin === origin)),
        );
      },
      {
        attributes: {
          operation: options.operation,
          dependency: options.dependency,
        },
        // A client span fails on any 4xx or 5xx answer (OpenTelemetry HTTP).
        errorResult: (response) =>
          response.status === 504
            ? "timeout"
            : response.status >= 500
              ? "server_error"
              : response.status >= 400
                ? "failed"
                : false,
      },
      false,
      facts,
    );
  }
  /** Headers for an outgoing request: the caller's own, plus trace context it didn't set. */
  private propagationHeaders(
    input: string | URL,
    init: RequestInit,
    dependency: string,
    allowlisted: boolean,
    added: string[] = [],
  ) {
    const headers = new Headers(init.headers);
    // Another tracer (or the caller) owns propagation for this request.
    if (headers.has("traceparent")) return headers;
    const context = this.activeContext();
    const trace = this.traceHeaders();
    headers.set("traceparent", trace.traceparent);
    added.push("traceparent");
    if (trace.tracestate && !headers.has("tracestate")) {
      headers.set("tracestate", trace.tracestate);
      added.push("tracestate");
    }
    if (context?.baggage && allowlisted && !headers.has("baggage")) {
      headers.set("baggage", context.baggage);
      added.push("baggage");
    }
    // HMAC proof binds the URL: when the SDK follows redirects itself it
    // sends the proof on the first hop only (#177).
    const proof = context
        ? this.options.traceTrust?.signHttp(
            input,
            init.method ?? "GET",
            dependency,
            trace.traceparent,
          )
        : undefined;
    if (proof && !headers.has("x-monitor-trace-proof")) {
      headers.set("x-monitor-trace-proof", proof["x-monitor-trace-proof"]);
      added.push("x-monitor-trace-proof");
    }
    return headers;
  }
  workerSnapshot(
    snapshot: {
      backlog?: number;
      oldestDueSeconds?: number;
      terminal?: number;
      nextRun?: number;
      lastStart?: number;
      lastSuccess?: number;
    },
    stage?: string,
  ) {
    const labels = stage ? { stage } : {};
    const fields = {
      backlog: "worker.backlog",
      oldestDueSeconds: "worker.oldest_due_seconds",
      terminal: "worker.terminal",
      nextRun: "worker.next_run",
      lastStart: "worker.last_start",
      lastSuccess: "worker.last_success",
    } as const;
    for (const [field, metric] of Object.entries(fields)) {
      const value = snapshot[field as keyof typeof snapshot];
      if (value !== undefined) this.record(metric, value, labels);
    }
  }
  stats() {
    const retryAt = this.nextRetryAt();
    return {
      dropped: this.dropped,
      flushFailures: this.failed,
      pending: this.pending.length,
      /** Spans in the pending trace packets; `spans` counts those still buffered. */
      pendingSpans: this.pending.reduce((sum, packet) => sum + (packet.spans ?? 0), 0),
      series: this.metrics.size,
      queueSnapshots: this.queueObservations?.size ?? 0,
      spans: this.spans.length,
      /** Sampled spans not recorded because their trace reached maxSpansPerTrace. */
      traceBudgetDropped: this.traceBudgetDropped,
      /** New local roots that sampling (ratio or diagnostic window) chose but maxTracesPerSecond left unsampled, as whole traces. */
      rootCapDropped: this.rootCapDropped,
      /** Spans the collector acknowledged but dropped one by one (v2 rejectedSpans). */
      rejectedSpans: this.rejectedSpans,
      /**
       * Recorded spans that were not delivered, by reason. Not among them:
       * traceBudgetDropped, rootCapDropped and rejectedSpans. `dropped` counts
       * a lost packet once, whatever it held, so the two do not add up.
       */
      droppedSpans: { ...this.droppedSpans },
      transportBusy: this.transportBusy,
      /** Transport calls that did not answer within timeoutMs. */
      transportTimeouts: this.transportTimeouts,
      /** Of those, calls still waited on because the transport ignored abort. One outstanding 60 s after its timeout is given up on and leaves this count when export next runs, though the call itself may still be pending. */
      abandonedTransports: this.abandonedCalls.size,
      /** True while export waits on the transport (a call in flight, or too many abandoned calls). */
      transportBlocked:
        this.transportBusy ||
        (this.abandonedCalls.size >= maxAbandonedTransports &&
          performance.now() - this.abandonedCalls.values().next().value!.at < abandonedRecoveryMs),
      pendingBytes: this.pending.reduce((bytes, packet) => bytes + Buffer.byteLength(packet.body), 0),
      /** When export may resume after a failure (epoch ms); 0 or past when nothing waits. */
      retryAt: retryAt && Math.round(Date.now() + retryAt - performance.now()),
      quotaThrottledPackets: this.pending.filter(
        (packet) => packet.retryAt > performance.now(),
      ).length,
      shutdown: this.shutdownSummary ? { ...this.shutdownSummary } : null,
    };
  }
  /** Cold-path source evidence. Getter expiry is monotonic and needs neither a timer nor collector access. */
  samplingSnapshot() {
    const appliedRate = this.sampleRate;
    return {
      ordinaryCeiling: this.ordinaryCeiling,
      diagnosticCeiling: this.diagnosticCeiling,
      maxDiagnosticSeconds: this.maxDiagnosticSeconds,
      ordinaryRate: Math.min(this.ordinaryCeiling, this.negotiatedSampleRate),
      appliedRate,
      revision: this.samplingRevision ?? 0,
      expiresAt: this.diagnostic?.expiresAt ?? null,
    };
  }
  /**
   * A metrics acknowledgment may report entries the collector refused (a
   * label value the registration does not list; for custom metrics also the
   * per-metric minute quota, a series ceiling, or a definition whose daily
   * growth does not fit at the service's active instances) while accepting
   * the rest of the packet: count their samples as dropped, report each
   * reason once per answer (onError), and stop sending each named custom
   * metric until the next UTC minute. Built-in metrics are never muted. A
   * definition can start fitting again at any time (instances stop sending,
   * the operator makes room) and the SDK cannot see that, so it tries again
   * each minute; a refused entry costs the collector no storage and no
   * points. Missing or invalid fields mean none.
   */
  private applyMetricsAck(data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const { rejectedSamples, rejectedMetricNames, rejectReasons, rejectedLabels } =
      data as Record<string, unknown>;
    if (
      typeof rejectedSamples === "number" &&
      Number.isSafeInteger(rejectedSamples) &&
      rejectedSamples > 0
    ) {
      this.dropped += rejectedSamples;
      // A dropped entry is never silent (#180): each documented reason goes
      // to onError (else a one-time warning), an unregistered label with its
      // value; anything else is folded into one code.
      let other = !rejectReasons || typeof rejectReasons !== "object" || Array.isArray(rejectReasons);
      let reported = false;
      if (!other)
        for (const [code, count] of Object.entries(rejectReasons as object).slice(0, 8)) {
          if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0)
            continue;
          if (!metricRejectReasons.has(code)) {
            other = true;
            continue;
          }
          const labels =
            code === "label_not_registered" ? labelRejects(rejectedLabels) : [];
          reported = true;
          this.report({
            kind: "rejected",
            status: 200,
            code,
            ...(labels.length ? { rejectedLabels: labels } : {}),
          });
        }
      if (other || !reported) this.report({ kind: "rejected", status: 200, code: "metric_rejected" });
    }
    if (!Array.isArray(rejectedMetricNames)) return;
    const minute = Math.floor(Date.now() / 60000);
    for (const name of rejectedMetricNames.slice(0, 64))
      if (typeof name === "string" && this.custom.has(name as CustomMetricName))
        this.customMuted.set(name as CustomMetricName, minute);
  }
  /**
   * A v2 trace acknowledgment may report spans the collector dropped one by
   * one (the rest were stored): count them and report each reason once per
   * answer, so a partial refusal is visible in stats() and onError.
   */
  private applyTracesAck(data: unknown, spans: number) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const { rejectedSpans, rejectReasons } = data as Record<string, unknown>;
    if (
      typeof rejectedSpans !== "number" ||
      !Number.isSafeInteger(rejectedSpans) ||
      rejectedSpans <= 0
    )
      return;
    // Never more than the packet held.
    this.rejectedSpans += Math.min(rejectedSpans, spans);
    this.reportRejectReasons(rejectReasons, spanRejectReasons, "span_rejected");
  }
  /**
   * Report each reason of a partial refusal once per answer. Only the
   * collector's documented reasons get their own event (and warning slot);
   * anything else is folded into one code.
   */
  private reportRejectReasons(
    rejectReasons: unknown,
    known: ReadonlySet<string>,
    otherCode: string,
  ) {
    if (
      !rejectReasons ||
      typeof rejectReasons !== "object" ||
      Array.isArray(rejectReasons)
    )
      return;
    let other = false;
    for (const [code, count] of Object.entries(rejectReasons).slice(0, 8)) {
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0)
        continue;
      if (known.has(code)) this.report({ kind: "rejected", status: 200, code });
      else other = true;
    }
    if (other) this.report({ kind: "rejected", status: 200, code: otherCode });
  }
  private applySampling(data: unknown, elapsed: number) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const value = data as Record<string, unknown>,
      raw = value.sampling;
    if (raw === undefined) {
      const rate = value.sampleRate;
      if (
        typeof rate === "number" &&
        Number.isFinite(rate) &&
        rate >= 0 &&
        rate <= 1
      )
        this.sampleRate = Math.min(this.ordinaryCeiling, rate);
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const control = raw as {
      revision: number;
      ordinaryRate: number;
      diagnosticRate: number | null;
      expiresAt: number | null;
      serverTime: number;
      maxDurationSeconds: number;
    };
    if (
      !Number.isSafeInteger(control.revision) ||
      control.revision < 0 ||
      !Number.isFinite(control.ordinaryRate) ||
      control.ordinaryRate < 0 ||
      control.ordinaryRate > 1 ||
      !Number.isSafeInteger(control.serverTime) ||
      control.serverTime < 0 ||
      !Number.isSafeInteger(control.maxDurationSeconds) ||
      control.maxDurationSeconds < 60 ||
      control.maxDurationSeconds > 3600 ||
      (this.samplingRevision !== undefined &&
        control.revision < this.samplingRevision)
    )
      return;
    const previous = this.samplingRevision;
    if (control.diagnosticRate === null && control.expiresAt === null) {
      this.sampleRate = Math.min(this.ordinaryCeiling, control.ordinaryRate);
      this.samplingRevision = control.revision;
      this.diagnostic = undefined;
      return;
    }
    if (
      control.revision < 1 ||
      typeof control.diagnosticRate !== "number" ||
      !Number.isFinite(control.diagnosticRate) ||
      control.diagnosticRate < control.ordinaryRate ||
      control.diagnosticRate > 1 ||
      !Number.isSafeInteger(control.expiresAt) ||
      control.expiresAt === null ||
      control.expiresAt <= control.serverTime ||
      control.expiresAt - control.serverTime > control.maxDurationSeconds * 1000
    )
      return;
    this.sampleRate = Math.min(this.ordinaryCeiling, control.ordinaryRate);
    this.samplingRevision = control.revision;
    // Expired/cleared revisions can never be resurrected or extended by repeating an old acknowledgment.
    void this.sampleRate;
    if (previous === control.revision && !this.diagnostic) return;
    const remaining = Math.max(
      0,
      Math.min(
        control.expiresAt - control.serverTime - elapsed,
        this.maxDiagnosticSeconds * 1000,
      ),
    );
    const deadline = performance.now() + remaining;
    const actualDeadline =
      previous === control.revision && this.diagnostic
        ? Math.min(this.diagnostic.deadline, deadline)
        : deadline;
    this.diagnostic = {
      revision: control.revision,
      rate: Math.min(this.diagnosticCeiling, control.diagnosticRate),
      deadline: actualDeadline,
      expiresAt:
        Date.now() +
        Math.max(0, Math.floor(actualDeadline - performance.now())),
    };
    if (remaining === 0) this.diagnostic = undefined;
  }
  flush(): Promise<void> {
    return this.startFlush(true);
  }
  /**
   * Metrics windows rotate only on the regular cadence, explicit flush() and
   * shutdown. Span-pressure and retry sends deliver traces and pending packets
   * without cutting the metrics window into extra packets.
   */
  private startFlush(metrics: boolean): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.flushing) {
      if (this.flushingMetrics || !metrics) return this.flushing;
      // Work recorded before flush() must not wait for the next interval.
      const active = this.flushing;
      return active.catch(() => {}).then(() => this.startFlush(true));
    }
    this.flushingMetrics = metrics;
    // Publish the shared promise before calling any caller-supplied transport.
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const completion = new Promise<void>((accept, fail) => {
      resolve = accept;
      reject = (reason) => {
        this.pausedUntil = performance.now() + failedFlushPauseMs;
        fail(reason);
      };
    });
    this.flushing = completion.finally(() => {
      this.flushing = null;
      if (!this.transportBlocked() && this.pending.length)
        this.scheduleSend(Math.max(0, this.nextRetryAt() - performance.now()));
      else if (this.spans.length >= this.pressureSpans && this.traceSlots() > 0)
        this.scheduleSend(0);
    });
    // Capture this interval synchronously. Work recorded immediately after
    // flush() belongs to the next interval, including shutdown's final drain.
    try {
      this.collect(metrics);
      void this.send().then(resolve, reject);
    } catch (error) {
      reject(error);
    }
    return this.flushing;
  }
  private scheduleSend(delay: number) {
    if (this.stopped || this.options.timers === false) return;
    delay = Math.max(delay, this.pausedUntil - performance.now());
    const at = performance.now() + delay;
    if (this.retryTimer && this.scheduledAt <= at) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.scheduledAt = at;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.scheduledAt = Infinity;
      this.startFlush(false).catch(() => {
        this.failed++;
      });
    }, Math.max(1, delay));
    this.retryTimer.unref();
  }
  private collect(metrics = true) {
    if (metrics) this.collectMetrics();
    this.collectSpans(metrics);
  }
  private collectMetrics() {
    if (this.queueObservations?.size) {
      this.enqueue("queues", {
        ...this.identity("queues"),
        queues: [...this.queueObservations.values()],
      });
      this.queueObservations.clear();
    }
    if (!this.stopped && this.dropped > this.reportedDropped)
      this.record("sdk.dropped", this.dropped - this.reportedDropped);
    if (!this.stopped && this.failed > this.reportedFailed)
      this.record("sdk.flush_failed", this.failed - this.reportedFailed);
    this.reportedDropped = this.dropped;
    this.reportedFailed = this.failed;
    this.rotate();
  }
  /** Free places in the trace queue (maxPending − 3; the rest is kept for operational packets). */
  private traceSlots() {
    return (
      Math.max(1, (this.options.maxPending ?? 12) - 3) -
      this.pending.filter((p) => p.kind === "traces").length
    );
  }
  /**
   * Called before a span is buffered: starts a span-pressure send once that
   * span completes a full packet and the trace queue has a place for it. The
   * first span also arms one flush, so that a new setup shows its first trace
   * after a second instead of an interval; a full packet sent sooner replaces it.
   */
  private spanPressure() {
    if (!this.firstTimer && this.options.timers !== false) {
      this.firstTimer = setTimeout(() => {
        this.flush().catch(() => {
          this.failed++;
        });
      }, firstTraceMs);
      this.firstTimer.unref();
    }
    if (this.spans.length >= this.pressureSpans - 1 && this.traceSlots() > 0) {
      clearTimeout(this.firstTimer);
      this.scheduleSend(0);
    }
  }
  /** A v2 trace packet of already serialized spans, with a new identity unless one is given. */
  private tracePacket(spans: string[], identity = this.identity("traces")) {
    const head = JSON.stringify({ ...identity, version: 2 }).slice(0, -1);
    return `${head},"resource":${this.resource},"spans":[${spans.join(",")}]}`;
  }
  /**
   * Cuts the buffered spans into packets. With `all` false (span-pressure and
   * retry sends) only full packets are queued, and no more than the trace
   * queue has places for; the rest stays buffered (up to maxBufferedSpans,
   * later spans are dropped and counted) for the next send, at the latest the
   * regular interval, which sends everything.
   */
  private collectSpans(all: boolean) {
    if (!this.spans.length) return;
    let slots = this.traceSlots();
    // During an outage the trace queue is full: skip serializing what would be dropped.
    if (slots <= 0) {
      if (!all) return;
      // Counted as one refused packet, like a refused queued packet.
      this.dropped++;
      this.queueFull(this.spans.length);
      this.spans.length = 0;
      this.spanTexts = [];
      return;
    }
    const spans = this.spans.splice(0, maxBufferedSpans);
    const texts = this.spanTexts;
    this.spanTexts = [];
    // Each span is serialized once, also when it stays buffered as the tail;
    // packets are cut by span count, distinct traces and bytes, so one
    // oversized span cannot cost a whole packet.
    const overhead = 1024 + this.resource.length;
    let body: string[] = [];
    let tail: TraceSpan[] = [];
    let bytes = overhead;
    let roots = new Set<string>();
    let serialized = 0;
    let serializedBytes = 0;
    const enqueue = () => {
      if (!body.length) return;
      this.enqueueText("traces", this.tracePacket(body), true, body.length);
      slots--;
      body = [];
      tail = [];
      bytes = overhead;
      roots = new Set();
    };
    let index = 0;
    for (; index < spans.length; index++) {
      const span = spans[index]!;
      let text = texts[index];
      if (text === undefined)
        try {
          text = JSON.stringify(toV2(span));
        } catch {
          this.dropped++;
          this.droppedSpans.invalid++;
          continue;
        }
      const size = Buffer.byteLength(text) + 1;
      serialized++;
      serializedBytes += size;
      if (size + overhead > this.traceBytes) {
        this.dropped++;
        this.droppedSpans.too_large++;
        continue;
      }
      if (
        body.length >= packetSpans ||
        bytes + size > this.traceBytes ||
        (!roots.has(span.traceId) && roots.size >= this.traceBatchRoots)
      ) {
        enqueue();
        // The queue is full: leave this span and the rest buffered.
        if (!all && slots <= 0) break;
      }
      body.push(text);
      tail.push(span);
      bytes += size;
      roots.add(span.traceId);
    }
    // The next span-pressure send starts once the buffer holds a full packet
    // of spans this size: enough to fill it past its byte bound.
    if (serialized)
      this.pressureSpans = Math.max(
        1,
        Math.min(
          packetSpans,
          Math.floor((this.traceBytes - overhead) / (serializedBytes / serialized)) + 1,
        ),
      );
    if (index < spans.length) this.spans.push(...spans.slice(index));
    else if (all || body.length >= packetSpans) enqueue();
    else {
      this.spans.push(...tail);
      this.spanTexts = body;
    }
  }
  /**
   * A trace packet larger than 256 KiB was refused as too large (413) by a
   * collector or proxy, or got no answer in time (a slow link or a stall):
   * its spans go out again in place, in packets of at most 256 KiB, the
   * queued packets cut at the larger size (none attempted yet) too, instead
   * of each meeting the same refusal or timeout, and later packets are cut
   * that small: for good after a 413, after a timeout until an accepted
   * packet's pace would carry 1 MiB in half of timeoutMs.
   */
  private recut(packet: Packet, timedOut: boolean) {
    this.traceBytes = packetBytes;
    this.slowTraces = timedOut;
    this.split(packet, timedOut);
    for (const larger of this.pending.filter(
      (queued) => queued.kind === "traces" && Buffer.byteLength(queued.body) > packetBytes,
    ))
      this.split(larger, false);
    // The queue keeps its bounds: the newest trace packets that no longer
    // fit are dropped and counted, as when they are queued.
    const limit = this.options.maxPending ?? 12;
    for (let last = this.pending.length - 1; last >= 0; last--)
      if (
        this.pending[last]!.kind === "traces" &&
        (this.traceSlots() < 0 || this.pending.length > limit)
      ) {
        this.dropped++;
        this.queueFull(this.pending.splice(last, 1)[0]!.spans);
      }
  }
  /**
   * Replaces a queued trace packet with packets of at most 256 KiB. They take
   * its place in the trace sequence, the first its sequence, and the later
   * queued trace packets (none attempted yet) move up, so a gap
   * in the stored sequence is only a missing packet. The collector may have stored
   * a packet that timed out: it then refuses the first part as
   * batch_conflict, and none of the parts is sent (dropParts).
   */
  private split(packet: Packet, timedOut: boolean) {
    const { spans, resource: _resource, ...identity } = JSON.parse(packet.body) as Identity & {
      resource: unknown;
      spans: unknown[];
    };
    const overhead = 1024 + this.resource.length;
    const parts: Packet[] = [];
    let texts: string[] = [];
    let bytes = overhead;
    let oversized = 0;
    const cut = () => {
      if (!texts.length) return;
      parts.push({
        kind: "traces",
        body: this.tracePacket(texts, { ...identity, sequence: identity.sequence + parts.length }),
        at: packet.at,
        attempts: 0,
        unconfirmed: false,
        retryAt: 0,
        spans: texts.length,
        ...(timedOut ? { timedOutParts: parts } : {}),
      });
      texts = [];
      bytes = overhead;
    };
    for (const span of spans) {
      const text = JSON.stringify(span);
      const size = Buffer.byteLength(text) + 1;
      if (size + overhead > packetBytes) {
        this.dropped++;
        oversized++;
        continue;
      }
      if (bytes + size > packetBytes) cut();
      texts.push(text);
      bytes += size;
    }
    cut();
    this.droppedSpans.too_large += oversized;
    if (timedOut && parts[0]) parts[0].oversized = oversized;
    const index = this.pending.indexOf(packet);
    if (index < 0) return;
    this.pending.splice(index, 1, ...parts);
    this.renumber(index + parts.length, parts.length - 1);
  }
  /**
   * The collector stored the timed-out packet that `parts` were cut from (it
   * refused the first, under that packet's sequence, as batch_conflict): its
   * spans are stored, so none of the parts is sent, and the later queued
   * trace packets move back to follow it.
   */
  private dropParts(parts: Packet[]) {
    // Its spans that found no place since are stored too: take them back.
    this.droppedSpans.too_large -= parts[0]?.oversized ?? 0;
    for (const part of parts)
      if (!this.pending.includes(part)) this.droppedSpans.queue_full -= part.spans ?? 0;
    this.pending = this.pending.filter((queued) => !parts.includes(queued));
    this.renumber(0, 1 - parts.length);
  }
  /** Moves the queued trace packets from `index` on (none attempted yet) by `shift` in the trace sequence. */
  private renumber(index: number, shift: number) {
    for (const later of this.pending.slice(index))
      if (later.kind === "traces")
        later.body = later.body.replace(
          /"sequence":(\d+)/,
          (_match, sequence: string) => `"sequence":${Number(sequence) + shift}`,
        );
    this.sequence.traces = (this.sequence.traces ?? 0) + shift;
  }
  private async send(deadline = performance.now() + 5000) {
    const transport: Transport = this.options.transport ?? nodeTransport;
    // At most one pass through the queue per flush, at most 5s total wall time.
    const batchSize = this.pending.length;
    const attempted = new Set<Packet>();
    for (
      let i = 0;
      i < batchSize && this.pending.length && performance.now() < deadline;
      i++
    ) {
      if (this.transportBlocked() || performance.now() < this.retryAt) break;
      const kinds = new Set<string>();
      const packet = this.pending.find((candidate) => {
        if (kinds.has(candidate.kind)) return false;
        kinds.add(candidate.kind);
        // Preserve each kind's sequence. A cooling trace packet cannot prevent
        // independent metrics/heartbeat, or allow a newer trace to skip it.
        return (
          !attempted.has(candidate) &&
          (performance.now() - candidate.at > 240000 ||
            candidate.attempts >= 3 ||
            performance.now() >= candidate.retryAt)
        );
      });
      if (!packet) break;
      if (performance.now() - packet.at > 240000 || packet.attempts >= 3) {
        this.pending.splice(this.pending.indexOf(packet), 1);
        this.dropped++;
        this.droppedSpans.expired += packet.spans ?? 0;
        this.report({ kind: "expired" });
        continue;
      }
      attempted.add(packet);
      const gzip = this.gzip && packet.kind === "traces" && packet.body.length >= minGzipBytes;
      let errorCode: string | undefined;
      let retryAfterMs = 0;
      let settled = false,
        abandoned: { at: number } | undefined;
      this.activePacket = packet;
      const controller = (this.controller = new AbortController());
      // Frees the single transport slot, but only for the attempt that holds it:
      // a late settlement of an abandoned attempt never touches a newer one.
      const release = () => {
        if (this.controller !== controller) return;
        this.transportBusy = false;
        if (this.activePacket === packet) this.activePacket = undefined;
        this.controller = undefined;
      };
      const timeoutMs = this.options.timeoutMs ?? 2000;
      const started = performance.now();
      const timeout = setTimeout(
        () => controller.abort(),
        Math.max(1, Math.min(timeoutMs, deadline - started)),
      );
      packet.attempts++;
      packet.unconfirmed = true;
      try {
        this.transportBusy = true;
        const expired = new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => reject(new Error("monitor_transport_timeout")),
            { once: true },
          );
        });
        const operation = (async () => {
          const samplingStart = performance.now();
          const response = await transport(
            `${this.endpoint}/v1/ingest/${packet.kind}`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${this.options.token}`,
                "Content-Type": "application/json",
              },
              body: packet.body,
              signal: controller.signal,
              ...(gzip ? { gzip } : {}),
            },
          );
          const rootLimit = abandoned
            ? NaN
            : Number(response.headers.get("x-monitor-trace-limit"));
          const spanLimit = abandoned
            ? NaN
            : Number(response.headers.get("x-monitor-span-limit"));
          // Optional collector advice: distinct traces per minute and spans per
          // trace. An abandoned attempt's late answer may be older than newer advice.
          if (Number.isSafeInteger(rootLimit) && rootLimit >= 1 && rootLimit <= 60000)
            this.traceBatchRoots = rootLimit;
          if (Number.isSafeInteger(spanLimit) && spanLimit >= 1 && spanLimit <= 10000)
            this.maxSpansPerTrace = Math.min(
              spanLimit,
              this.options.maxSpansPerTrace ?? 1000,
            );
          // A 400 without it may be a collector rolled back to 1.0.
          if (!abandoned && (response.ok || response.status === 400))
            this.dropsUnknownMetrics =
              response.headers.get("x-monitor-unknown-metrics") === "dropped";
          const retrySeconds = Number(response.headers.get("retry-after"));
          if (Number.isFinite(retrySeconds) && retrySeconds > 0)
            retryAfterMs = Math.min(60000, retrySeconds * 1000);
          // Acknowledgments carry sampling policy; refusals carry `{ error: code }`.
          if (response.body) {
            const reader = response.body.getReader(),
              decoder = new TextDecoder();
            let text = "",
              bytes = 0;
            try {
              while (true) {
                const next = await reader.read();
                if (next.done) break;
                bytes += next.value.byteLength;
                if (bytes > 4096) break;
                text += decoder.decode(next.value, { stream: true });
              }
              if (bytes <= 4096) {
                const metadata = JSON.parse(text || "{}");
                // An abandoned attempt's late answer changes nothing: its
                // packet was already retried or dropped.
                if (response.ok && !abandoned) {
                  this.applySampling(
                    metadata.data,
                    performance.now() - samplingStart,
                  );
                  if (packet.kind === "metrics")
                    this.applyMetricsAck(metadata.data ?? metadata);
                  else if (packet.kind === "traces")
                    this.applyTracesAck(metadata.data ?? metadata, packet.spans ?? 0);
                }
                else if (
                  typeof metadata?.error === "string" &&
                  safeCode.test(metadata.error)
                )
                  errorCode = metadata.error;
              }
            } catch {
              /* Acknowledgment metadata is optional; accepted telemetry remains accepted. */
            } finally {
              await reader.cancel().catch(() => {});
            }
          }
          return response;
        })().finally(() => {
          settled = true;
          if (abandoned) this.abandonedCalls.delete(abandoned);
          release();
          if (!this.flushing && this.pending.length) this.scheduleSend(Math.max(0, this.nextRetryAt() - performance.now()));
        });
        const response = await Promise.race([operation, expired]);
        packet.unconfirmed = false;
        const status = response.status;
        if (gzip && (status === 400 || status === 415)) {
          // An older collector, or a proxy, that takes no gzip: the same
          // packet goes again at once, uncompressed, as if never attempted.
          this.gzip = false;
          packet.attempts--;
          attempted.delete(packet);
          i--;
          continue;
        }
        if (
          this.slowTraces &&
          response.ok &&
          packet.kind === "traces" &&
          // A small packet can pass in one burst on a link that 1 MiB still
          // overruns, so only a packet of at least 128 KiB measures the pace.
          Buffer.byteLength(packet.body) >= 131072 &&
          ((performance.now() - started) * tracePacketBytes) / Buffer.byteLength(packet.body) <
            timeoutMs / 2
        ) {
          // At this pace a 1 MiB packet uploads well within timeoutMs: the
          // timeout was a stalled collector, not a slow link.
          this.traceBytes = tracePacketBytes;
          this.slowTraces = false;
        }
        if (
          status === 413 &&
          packet.kind === "traces" &&
          errorCode !== "trace_packet_quota" &&
          Buffer.byteLength(packet.body) > packetBytes
        ) {
          // Too large for this collector (a lowered HM_MAX_TRACE_BODY_BYTES)
          // or a proxy in front of it: not lost, sent again in smaller packets.
          this.consecutiveFailures = 0;
          this.retryAt = 0;
          this.recut(packet, false);
        } else if (
          status === 409 &&
          errorCode === "batch_conflict" &&
          packet.timedOutParts?.[0] === packet
        ) {
          this.consecutiveFailures = 0;
          this.retryAt = 0;
          this.dropParts(packet.timedOutParts);
        } else if (
          response.ok ||
          [400, 401, 403, 404, 409, 413, 422].includes(status) ||
          // Terminal for this packet only: the collector will never accept
          // these bytes, and other packets are unaffected (not an outage).
          (status === 429 &&
            (errorCode === "trace_span_limit" ||
              errorCode === "custom_sample_limit"))
        ) {
          this.consecutiveFailures = 0;
          this.retryAt = 0;
          if (!response.ok) {
            this.dropped++;
            this.droppedSpans.rejected += packet.spans ?? 0;
            this.report({ kind: "rejected", status, code: errorCode });
          }
          const index = this.pending.indexOf(packet);
          if (index >= 0) this.pending.splice(index, 1);
        } else if (
          status === 429 &&
          (errorCode === "trace_quota" || errorCode === "span_quota")
        ) {
          // Trace-only quotas (per minute; v2 spans per 10 s window): hold
          // only this trace packet until Retry-After and retry the same
          // bytes. Not terminal (the usual three-attempt / four-minute
          // expiry still applies), and other signals keep flowing.
          this.failed++;
          this.report({ kind: "throttled", status, code: errorCode });
          const delay = Math.max(retryAfterMs, Math.min(30000, 1000 * 2 ** (packet.attempts - 1)));
          packet.retryAt =
            performance.now() + (retryAfterMs ? delay : Math.round(delay * (0.5 + Math.random() * 0.5)));
        } else if (
          status === 429 &&
          retryAfterMs &&
          (errorCode === "rate_limit" ||
            errorCode === "ingest_quota" ||
            errorCode === "source_ingest_quota")
        ) {
          // A per-minute budget that says when it reopens: nothing of this
          // credential passes until then, so pause all export that long (at
          // least a second), without the outage floor. Such a refusal stores
          // nothing and says nothing about the packet, so it costs no attempt
          // (the four-minute expiry still bounds it).
          this.failed++;
          packet.attempts--;
          this.report({ kind: "unavailable", status, code: errorCode });
          this.retryAt = performance.now() + Math.max(1000, retryAfterMs);
          break;
        } else {
          this.report({ kind: "unavailable", status, code: errorCode });
          this.transportFailed(retryAfterMs);
          break;
        }
      } catch (failure) {
        if (!settled && controller.signal.aborted) {
          // The transport ignored the abort. Give up on it and free the slot,
          // so one hung call cannot stop every later export; at most
          // maxAbandonedTransports such calls stay outstanding.
          abandoned = { at: performance.now() };
          this.abandonedCalls.add(abandoned);
          this.transportTimeouts++;
          release();
          if (packet.kind === "traces" && Buffer.byteLength(packet.body) > packetBytes) {
            // Maybe too large to upload in time (1 MiB in two seconds needs
            // about 4 Mbit/s), not an outage: its spans go again at once in
            // the 256 KiB packets an older SDK sent, until an accepted packet
            // shows that the link carries 1 MiB in time (a stall, a cut-short
            // pass).
            this.recut(packet, true);
            continue;
          }
          this.report({ kind: "timeout" });
        } else this.report({ kind: "unavailable", code: errorName(failure) });
        this.transportFailed();
        break;
      } finally {
        clearTimeout(timeout);
      }
    }
  }
  /** One attempt at a time, and a bound on hung calls that ignored abort. */
  private transportBlocked() {
    if (this.transportBusy) return true;
    if (this.abandonedCalls.size < maxAbandonedTransports) return false;
    // Calls that never settle would stop export for good. Once the oldest has
    // been outstanding for abandonedRecoveryMs, stop waiting on it and try
    // again (#50). A transport that never settles can then leave about one
    // call per retry cooldown behind, each holding what that transport keeps.
    const oldest = this.abandonedCalls.values().next().value!;
    if (performance.now() - oldest.at < abandonedRecoveryMs) return true;
    this.abandonedCalls.delete(oldest);
    return false;
  }
  /**
   * A middleware's routes past the label cap now share `other` (called once
   * per middleware): tell `onError` (`rejected`, code `route_limit`; nothing
   * is dropped), else warn.
   */
  private routeLimit(limit: number) {
    const message =
      `PulseRill middleware() labels at most ${limit} route${limit === 1 ? "" : "s"} (maxSeries / 8, at least 1); later routes share the ` +
      `route label "other" in HTTP metrics. Their spans keep the real route. Raise maxSeries to label more.`;
    this.notice("route_limit", message, "PULSERILL_SDK_ROUTE_LIMIT");
  }
  /** Callbacks that already failed once (reported once each). */
  private failedCallbacks = new Set<string>();
  /**
   * The answer of an option callback typed as synchronous. A throw, or a
   * promise (an async callback from JS or cast code, whose rejection is
   * swallowed), is no answer, so the caller falls back to its default; it
   * never reaches the host process (#173), and each callback's first failure
   * is reported (`onError` code `callback_failed`, else a warning).
   */
  private callback<T>(name: string, run: () => T): T | undefined {
    try {
      const raw = run();
      const answer = syncAnswer(raw);
      if (answer !== undefined || raw === undefined) return answer;
      this.callbackFailed(name, "returned a promise; it must answer synchronously");
    } catch {
      this.callbackFailed(name, "threw");
    }
    return undefined;
  }
  private callbackFailed(name: string, how: string) {
    if (this.failedCallbacks.has(name)) return;
    this.failedCallbacks.add(name);
    const message =
      `PulseRill ${name} callback ${how}. The SDK used its default instead ` +
      `(${name === "route" ? 'the route label "unmatched"' : "no url.path"}); later failures are not reported.`;
    this.notice("callback_failed", message, "PULSERILL_SDK_CALLBACK");
  }
  /** Metrics `record()` already reported as refused (bounded). */
  private refusedMetrics = new Set<string>();
  /**
   * `record()` dropped a sample before export: say which metric and why, once
   * per metric. Never the label names or values, which may hold user data.
   */
  private recordRefused(name: unknown) {
    const known = typeof name === "string" && /^[\w.:-]{1,64}$/.test(name);
    const metric = known ? `"${name}"` : "a metric with an invalid name";
    if (this.refusedMetrics.has(metric) || this.refusedMetrics.size >= 32) return;
    this.refusedMetrics.add(metric);
    const why = !known
      ? "only built-in metric names are accepted"
      : Object.hasOwn(catalog, name)
        ? "a label name or value is not allowed for built-in metrics"
        : name.startsWith("custom.")
          ? "record() takes built-in metrics only; define it in customDefinitions and record it with bindCustom()"
          : "it is not a built-in metric";
    const message =
      `PulseRill record() dropped a sample of ${metric}: ${why}. ` +
      "Later drops of this metric are counted in stats().dropped but not reported.";
    this.notice("metric_refused", message, "PULSERILL_SDK_METRIC");
  }
  /**
   * Data was lost because the span buffer or the packet queue is full: count
   * the spans among it and say so once (`onError` code `queue_full`, else a
   * warning).
   */
  private queueFull(spans = 0, reason: "queue_full" | "buffer_full" = "queue_full") {
    this.droppedSpans[reason] += spans;
    if (this.warnedQueueFull) return;
    this.warnedQueueFull = true;
    this.notice(
      "queue_full",
      "PulseRill dropped telemetry because its export queue is full: the collector is unreachable, slow or refusing data, or this process records more than it can send. " +
        "Lower sampleRate or maxTracesPerSecond if it happens with a healthy collector. Later drops are only counted, in stats().dropped and, for spans, stats().droppedSpans.",
      "PULSERILL_SDK_QUEUE_FULL",
    );
  }
  /** One of the SDK's own events: `onError` with words, else a warning. */
  private notice(code: string, message: string, warning: string) {
    if (this.options.onError) return this.report({ kind: "rejected", code, message });
    try {
      process.emitWarning(message, { code: warning });
    } catch {
      /* A warning must never break the caller. */
    }
  }
  /** Tell the owner about an export failure: `onError`, else a one-time warning. */
  private report(event: ExportErrorEvent) {
    const handler = this.options.onError;
    if (handler) {
      try {
        const result: unknown = handler({ ...event });
        // An async handler's rejection must not crash the host process.
        if (typeof (result as PromiseLike<unknown> | undefined)?.then === "function")
          Promise.resolve(result).catch(() => {});
      } catch {
        /* A failing handler never breaks export. */
      }
      return;
    }
    warnOnce(event);
  }
  private nextRetryAt() {
    const kinds = new Set<string>();
    let next = Infinity;
    for (const packet of this.pending) {
      if (kinds.has(packet.kind)) continue;
      kinds.add(packet.kind);
      next = Math.min(
        next,
        packet.attempts >= 3 || performance.now() - packet.at > 240000
          ? 0
          : packet.retryAt,
      );
    }
    return Math.max(this.retryAt, Number.isFinite(next) ? next : 0);
  }
  private transportFailed(retryAfterMs = 0) {
    this.failed++;
    this.consecutiveFailures = Math.min(this.consecutiveFailures + 1, 6);
    const delay = Math.min(30000, 1000 * 2 ** (this.consecutiveFailures - 1));
    // Automatic draining must not compress the former 15-second export cadence
    // into three immediate outage attempts. Retain the finite attempt/age limits
    // and honor collector-wide overload advice without sleeping business work.
    this.retryAt = performance.now() + Math.max(15000, retryAfterMs, Math.round(delay * (0.5 + Math.random() * 0.5)));
  }
  startRuntimeMetrics() {
    if (this.stopped || this.runtimeTimer) return;
    this.delay = monitorEventLoopDelay({ resolution: loopResolutionMs });
    this.delay.enable();
    this.runtimeTimer = setInterval(() => {
      try {
        this.recordRuntime();
      } catch {
        // process.memoryUsage() throws when the process is out of file descriptors.
        this.dropped++;
      }
    }, 15000);
    this.runtimeTimer.unref();
  }
  private recordRuntime() {
    const memory = process.memoryUsage(),
      cpu = process.cpuUsage(this.cpu);
    this.cpu = process.cpuUsage();
    this.record("process.rss", memory.rss);
    this.record("process.heap", memory.heapUsed);
    // CPU is microseconds; retain integer milliseconds because protocol counters are integer deltas.
    this.record("process.cpu_ms", Math.round((cpu.user + cpu.system) / 1000));
    // Node records the whole interval between sampling ticks; the lag is what exceeds the resolution.
    const mean = this.delay!.mean / 1e6;
    this.record(
      "process.event_loop_ms",
      Number.isFinite(mean) ? Math.max(0, mean - loopResolutionMs) : 0,
    );
    // One sample per interval, its longest stall. The mean hides a stall, and
    // of a gauge only the last value of a minute is stored.
    if (this.dropsUnknownMetrics)
      this.record(
        "process.event_loop_max_ms",
        Math.max(0, this.delay!.max / 1e6 - loopResolutionMs),
      );
    this.record("process.uptime", process.uptime());
    this.delay!.reset();
  }
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.runtimeTimer) clearInterval(this.runtimeTimer);
    this.delay?.disable();
    this.stopped = true;
    const deadline = performance.now() + 5000,
      droppedAtStart = this.dropped;
    // Assign the shared promise before invoking caller-provided transport code.
    this.shutdownPromise = Promise.resolve().then(() =>
      this.drain(deadline, droppedAtStart),
    );
    return this.shutdownPromise;
  }
  private async drain(deadline: number, droppedAtStart: number) {
    try {
      if (this.flushing) await this.flushing;
      // Resolve the active packet before rotating final buffers into the bounded queue.
      // The stopped guard keeps those buffers stable while the active flush finishes.
      this.collect();
      while (
        this.pending.length &&
        !this.transportBlocked() &&
        performance.now() < deadline
      ) {
        const cooldown = Math.max(0, this.nextRetryAt() - performance.now());
        if (cooldown) {
          if (cooldown >= deadline - performance.now()) break;
          await new Promise<void>((resolve) => setTimeout(resolve, cooldown));
        }
        await this.send(deadline);
      }
    } finally {
      this.controller?.abort();
      const droppedDuringShutdown = this.dropped - droppedAtStart;
      this.shutdownSummary = {
        state:
          this.pending.length || droppedDuringShutdown
            ? "incomplete"
            : "drained",
        pendingPackets: this.pending.length,
        unconfirmedPackets: this.pending.filter((packet) => packet.unconfirmed)
          .length,
        droppedDuringShutdown,
        deadlineReached:
          performance.now() >= deadline && this.pending.length > 0,
        transportBusy: this.transportBusy || this.abandonedCalls.size > 0,
      };
    }
  }
}

/** Collector normalization limits: 128 keys, string values cut at 2048 chars. */
const maxV2Attributes = 128,
  maxV2Value = 2048,
  maxV2Name = 512;
const hexTraceId = /^[0-9a-f]{32}$/;
/** The parts of a Node `IncomingMessage` (and Express request) the middleware reads. */
export type NodeRequest = {
  method?: string;
  url?: string;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  socket?: object | null;
  /** Express: the full URL even inside mounted routers. */
  originalUrl?: string;
  /** Express: the matched mount path of the router that answered. */
  baseUrl?: string;
  /** Express: the route that answered. */
  route?: { path?: unknown } | null;
  /** Express: the route parameters. */
  params?: Readonly<Record<string, unknown>> | null;
};
/** The parts of a Node `ServerResponse` the middleware reads. */
export type NodeResponse = {
  statusCode: number;
  writableFinished?: boolean;
  /** Whether its connection is already gone. */
  destroyed?: boolean;
  /** Whether the status line was sent (the status is then the client's answer). */
  headersSent?: boolean;
  /** The error the server destroyed the response with, if any. */
  errored?: unknown;
  once(event: "finish" | "close", listener: () => void): unknown;
};
export type MiddlewareOptions = {
  /**
   * The route template for a request, read when its response finishes, such
   * as `/tenants/:tenant/orders/:id`. Default: Express's matched route.
   */
  route?: (request: NodeRequest) => string | undefined;
  /**
   * Overrides the client's `publicEndpoint` for these requests: `true` links
   * an incoming `traceparent` instead of continuing it.
   */
  publicEndpoint?: boolean;
};
type HttpSeries = Record<
  "requests" | "errors" | "duration" | "timeouts",
  (value?: number, now?: number) => void
>;
/** HTTP metric outcome: the response's status class. */
type HttpOutcome = "success" | "client_error" | "server_error" | "timeout";
/** A route as exported on spans, and its HTTP metric series per method and outcome. */
type HttpRoute = {
  route: string | undefined;
  series: (method: string, outcome: HttpOutcome) => HttpSeries;
};
/** Methods the metric `method` label accepts (the collector's enum). */
const metricMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** Metric route label for requests with no route (404s, `OPTIONS *`, plain `node:http`). */
const unmatchedRoute = "unmatched";
/** Metric route label once a middleware has seen its route cap. */
const otherRoute = "other";
/** A catch-all route (`*`, `/*splat`, `(.*)`) names no endpoint: every path matches it. */
const catchAll = /^\/?(?:\*\w*|\{\*\w+\}|\(\.\*\))$/;
function httpOutcome(status: number | undefined, failed: boolean): HttpOutcome {
  if (status === 504) return "timeout";
  if (failed || status! >= 500) return "server_error";
  // No status: the client went away before the response started.
  return status === undefined || status >= 400 ? "client_error" : "success";
}
/**
 * A route as it is exported (`http.route`, the span name and the metric
 * label): 1..160 characters, no `@` or control characters; `undefined`
 * otherwise. A `custom` route (the `route` option) was computed per request
 * and may hold the raw URL, so it is cut at `?`/`#` and scrubbed like a path;
 * a declared template keeps its literal words and its `?` (an optional
 * parameter such as `/:lang?/products`).
 */
function cleanRoute(route: string, custom = false): string | undefined {
  const cut = custom ? route.search(/[?#]/) : -1;
  const path = cut === -1 ? route : route.slice(0, cut);
  const clean = custom ? scrubPath(path) : path;
  return clean.length > 0 && clean.length <= 160 && !/[@\u0000-\u001f\u007f]/.test(clean)
    ? clean
    : undefined;
}
/** A server span's URL. Only its path and scheme are exported, so the host is left out. */
function serverUrl(request: NodeRequest) {
  const target = requestTarget(request);
  if (!target.startsWith("/")) return nodeUrl(request);
  const scheme = (request.socket as { encrypted?: unknown } | null | undefined)
    ?.encrypted
    ? "https"
    : "http";
  return `${scheme}://localhost${target}`;
}
/** The request target as received (Express keeps it in `originalUrl` inside routers). */
function requestTarget(request: NodeRequest) {
  return typeof request.originalUrl === "string"
    ? request.originalUrl
    : typeof request.url === "string"
      ? request.url
      : "/";
}
/**
 * The request's URL. An origin-form target (`//x/y`) is a path and
 * never a host, and the `Host` header gives an origin and never a path.
 */
function nodeUrl(request: NodeRequest) {
  const target = requestTarget(request);
  const scheme = (request.socket as { encrypted?: unknown } | null | undefined)
    ?.encrypted
    ? "https"
    : "http";
  let origin = `${scheme}://localhost`;
  try {
    const host = header(request.headers, "host");
    if (host) origin = new URL(`${scheme}://${host}`).origin;
  } catch {
    /* An unusable Host header. */
  }
  try {
    return target.startsWith("/")
      ? new URL(origin + target).href
      : new URL(target, origin).href;
  } catch {
    return `${origin}/`;
  }
}
/**
 * Whether the URL of a target names the path that routers match. They match
 * the target as sent, while URL parsing resolves dot segments, reads a
 * backslash as a slash and removes tabs and line breaks. An absolute-form
 * target must have a plain host, which every parser ends at the same place.
 */
function sameAsUrl(target: string) {
  const query = target.indexOf("?");
  const path = query === -1 ? target : target.slice(0, query);
  if (/[\\\t\r\n]|\/(?:\.|%2e){1,2}(?:[/#]|$)/i.test(path)) return false;
  return (
    path.startsWith("/") ||
    path === "*" ||
    (/^https?:\/\/[\w.:[\]-]+(?:\/|$)/i.test(path) && URL.canParse(target))
  );
}
function nodeHeaders(source: NodeRequest["headers"]) {
  const headers = new Headers();
  for (const name in source) {
    const value = source[name];
    for (const part of Array.isArray(value) ? value : [value])
      if (typeof part === "string")
        try {
          headers.append(name, part);
        } catch {
          /* An invalid header is left out. */
        }
  }
  return headers;
}
function customRoute(
  request: NodeRequest,
  custom: NonNullable<MiddlewareOptions["route"]>,
): string | undefined {
  try {
    const route: unknown = custom(request);
    return typeof route === "string" && route ? route : undefined;
  } catch {
    return undefined;
  }
}
/**
 * What the middleware saw of Express's routing on one request: the mounts
 * entered so far, as a stack of (`req.baseUrl`, `req.params`) pairs, and a
 * copy of that stack when the route was set.
 */
type RouteWatch = {
  params: unknown;
  route: unknown;
  base: unknown;
  /** Flat (`baseUrl`, `params`) pairs; each `baseUrl` extends the one before. */
  stack: unknown[];
  /** `stack` when the route was last set. */
  chain: unknown[];
  /** The params accessor is installed, so mount values can be named. */
  watched: boolean;
  /** The stack outgrew `maxMountDepth`: no route is trusted. */
  overflow: boolean;
};
const watchSlot = Symbol("pulserill.route");
type Watched = { [watchSlot]?: RouteWatch; baseUrl?: unknown };
/** Nested mounts tracked per request (real apps nest a handful). */
const maxMountDepth = 32;
/**
 * A mount's `req.params` is assigned while `req.baseUrl` is still its
 * parent's, and every layer at one level assigns it again. So the stack keeps
 * one entry per `baseUrl`: the last assignment at a level replaces the entry,
 * a longer `baseUrl` pushes one, and leaving a router pops back to its level.
 * Its size is the mount depth, not the number of layers.
 */
function logParams(watch: RouteWatch, base: unknown, params: unknown) {
  const at = typeof base === "string" ? base : "";
  const stack = watch.stack;
  while (stack.length) {
    const top = stack[stack.length - 2] as string;
    if (top.length <= at.length && at.startsWith(top)) break;
    stack.length -= 2;
  }
  if (stack.length && stack[stack.length - 2] === at) stack[stack.length - 1] = params;
  else if (stack.length < 2 * maxMountDepth) stack.push(at, params);
  else watch.overflow = true;
}
// One shared accessor pair for every request: a getter or setter made per
// request would give each request object its own shape, which slows every
// property read Express makes afterwards. A receiver without the slot (a
// copy of the request's descriptors) reads and writes a plain property.
const paramsAccessor: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get(this: Watched & { [plainParams]?: unknown }) {
    const watch = this[watchSlot];
    return watch ? watch.params : this[plainParams];
  },
  set(this: Watched & { [plainParams]?: unknown }, next: unknown) {
    const watch = this[watchSlot];
    if (!watch) return void (this[plainParams] = next);
    watch.params = next;
    logParams(watch, this.baseUrl, next);
  },
};
const routeAccessor: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get(this: Watched & { [plainRoute]?: unknown }) {
    const watch = this[watchSlot];
    return watch ? watch.route : this[plainRoute];
  },
  set(this: Watched & { [plainRoute]?: unknown }, next: unknown) {
    const watch = this[watchSlot];
    if (!watch) return void (this[plainRoute] = next);
    watch.route = next;
    watch.base = this.baseUrl;
    watch.chain = watch.stack.slice();
  },
};
const plainParams = Symbol("pulserill.params");
const plainRoute = Symbol("pulserill.route.plain");
let warnedMount = false;
function insideMount() {
  if (warnedMount) return;
  warnedMount = true;
  try {
    process.emitWarning(
      "PulseRill middleware() runs inside a mounted router or sub-app, so routes there have no name " +
        "(the mount's values cannot be told from route words). Register it on the top-level app, " +
        "or pass the route option.",
      { code: "PULSERILL_SDK_MOUNTED_MIDDLEWARE" },
    );
  } catch {
    /* A warning must never break a request. */
  }
}
/** Records Express's route and parameter assignments on this request. */
function watchRoute(request: NodeRequest): RouteWatch | undefined {
  const watch: RouteWatch = {
    params: request.params,
    route: request.route,
    base: undefined,
    // A middleware mounted on a path (`app.use("/api", middleware())`) starts
    // at that mount; the app's next layer sets params at "" again, so a route
    // seen from the top is still named. Inside a mounted router or sub-app the
    // chain never returns to "", and the route is not trusted.
    stack: [typeof request.baseUrl === "string" ? request.baseUrl : "", request.params],
    chain: [],
    watched: false,
    overflow: false,
  };
  // Used as a route handler (`router.get("/x", middleware(), handler)`): the
  // route is already set, at the router's own mount.
  if (request.route !== undefined) {
    watch.base = typeof request.baseUrl === "string" ? request.baseUrl : "";
    watch.chain = watch.stack.slice();
  }
  try {
    Object.defineProperty(request, watchSlot, { value: watch });
  } catch {
    return undefined; // A frozen request: no route.
  }
  try {
    Object.defineProperty(request, "params", paramsAccessor);
    watch.watched = true;
  } catch {
    /* Not redefinable: mount values cannot be named, so no route is trusted. */
  }
  try {
    Object.defineProperty(request, "route", routeAccessor);
  } catch {
    /* Not redefinable: the route is never seen. */
  }
  return watch;
}
/**
 * The matched Express route: the mount path with each mount parameter named
 * where that mount matched it, then the route's own path. `undefined` without
 * a route, for a RegExp or array route path, or when the mounts were not all
 * seen (fails closed rather than export a mount value).
 */
function expressRoute(watch: RouteWatch, request: NodeRequest): string | undefined {
  const path = (watch.route as { path?: unknown } | null | undefined)?.path;
  if (typeof path !== "string") return undefined;
  const base = watch.base;
  if (typeof base !== "string" || !base) return path || undefined;
  if (!watch.watched || watch.overflow) return undefined;
  // Code that deleted or replaced `req.params` hid later mount values.
  if (Object.getOwnPropertyDescriptor(request, "params")?.get !== paramsAccessor.get) return undefined;
  // The route was set inside the router or sub-app the middleware runs in:
  // that mount's values were assigned before the middleware saw them.
  if (watch.chain[0] !== "") {
    insideMount();
    return undefined;
  }
  const mounts = mountTemplate(base, watch.chain);
  return mounts === undefined ? undefined : mounts + path;
}
/**
 * Names the parameters in an Express mount path (`req.baseUrl` holds values,
 * not the pattern). `chain` holds each mount level's `baseUrl` with the
 * parameters of the mount that extended it, so mount i matched the segments
 * between its `baseUrl` and the next one (#194). A value is named at its
 * rightmost whole-segment match in its own mount, so a mount's own value is
 * named even when an outer mount had the same name and value; a value with
 * no segment of its own is named inside the segment holding it
 * (`/:tenant-:region`). A literal word equal to a value inherited through
 * `mergeParams` is named too: a wrong name, never a raw value. Other ID-like
 * segments become `{id}`. `undefined` if the chain does not cover `base`.
 */
function mountTemplate(base: string, chain: readonly unknown[]) {
  if (chain[0] !== "") return undefined;
  const mounts: { from: number; to: number; params: unknown }[] = [];
  for (let i = 0; i < chain.length; i += 2) {
    const from = chain[i];
    const to = i + 2 < chain.length ? chain[i + 2] : base;
    if (typeof from !== "string" || typeof to !== "string") return undefined;
    if (from === to && i + 2 >= chain.length) break; // The route's own level.
    if (to.length <= from.length || !to.startsWith(from) || to[from.length] !== "/")
      return undefined;
    mounts.push({ from: from.split("/").length, to: to.split("/").length, params: chain[i + 1] });
  }
  const parts = base.split("/");
  const named = new Array<boolean>(parts.length).fill(false);
  let opaque = false;
  const values = (params: unknown) =>
    params && typeof params === "object"
      ? Object.entries(params as Record<string, unknown>).filter(
          (entry): entry is [string, string] => {
            // A wildcard's array of segments cannot be placed: fail closed.
            if (entry[1] !== undefined && typeof entry[1] !== "string") opaque = true;
            return typeof entry[1] === "string" && entry[1] !== "";
          },
        )
      : [];
  /** Values named in an outer mount; `mergeParams` hands them to inner ones. */
  const placed = new Set<string>();
  // Values with no segment of their own: parts of a compound segment.
  const unplaced = mounts.map(() => [] as [string, string][]);
  mounts.forEach(({ from, to, params }, m) => {
    for (const [key, value] of values(params)) {
      let j = to - 1;
      for (; j >= from; j--)
        if (
          !named[j] &&
          (parts[j] === value || (parts[j].includes("%") && decodeSegment(parts[j]) === value))
        ) {
          parts[j] = ":" + key;
          named[j] = true;
          break;
        }
      if (j >= from) placed.add(key + "\u0000" + value);
      else if (!placed.has(key + "\u0000" + value)) unplaced[m].push([key, value]);
    }
  });
  if (opaque) return undefined;
  // Several parameters in one segment: name each value inside it, longest
  // first, through placeholders so a later value cannot match a name.
  for (const [m, { from, to }] of mounts.entries()) {
    const found = unplaced[m]
      .filter(([, value]) => value.length > 1)
      .sort((x, y) => y[1].length - x[1].length);
    if (!found.length) continue;
    const seen = new Set<string>();
    for (let j = from; j < to; j++) {
      if (named[j]) continue;
      let segment = decodeSegment(parts[j]);
      const keys: string[] = [];
      for (const [key, value] of found)
        if (segment.includes(value)) {
          segment = segment.split(value).join(`\u0000${keys.length}\u0000`);
          keys.push(key);
          seen.add(key);
        }
      if (!keys.length) continue;
      parts[j] = withoutMatrix(segment).replace(/\u0000(\d+)\u0000/g, (_, k: string) => ":" + keys[Number(k)]);
      named[j] = true;
    }
    // A value found nowhere (one spanning several segments, a RegExp mount's
    // capture) could still be in the path: fail closed.
    if (found.some(([key]) => !seen.has(key))) return undefined;
  }
  for (let j = 1; j < parts.length; j++)
    if (!named[j]) parts[j] = scrubSegment(parts[j]);
  return parts.join("/");
}
function decodeSegment(part: string) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
/** Socket error codes that mean the client reset or dropped the connection. */
const peerGone = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED"]);
function prematureClose() {
  return Object.assign(new Error("The response closed before it finished"), {
    code: "ERR_STREAM_PREMATURE_CLOSE",
  });
}
/** Marks a request the middleware already traces, so a second one only calls `next`. */
const traced = Symbol("pulserill.middleware");
const uuidSegment = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Path segments that look like identifiers or secrets rather than route
 * words: numbers and anything with 4+ digits (order and invoice numbers,
 * phone numbers), UUIDs, long hex, email addresses, 16+ characters with a
 * digit and 24+ with mixed case (tokens). Percent-escapes are decoded first,
 * so they hide no ID.
 */
function idLike(raw: string) {
  const segment = raw.includes("%") ? decodeSegment(raw) : raw;
  return (
    /^\d+$/.test(segment) ||
    /(?:\d\D*){4}/.test(segment) ||
    uuidSegment.test(segment) ||
    /^[0-9a-f]{16,}$/i.test(segment) ||
    /@|%40/i.test(segment) ||
    (segment.length >= 16 && /\d/.test(segment) && /[a-z]/i.test(segment)) ||
    (segment.length >= 24 && /[a-z]/.test(segment) && /[A-Z]/.test(segment))
  );
}
/** A path segment without its matrix parameters (`cart;jsessionid=8F3A` is `cart`). */
function withoutMatrix(segment: string) {
  const cut = segment.search(/;|%3b/i);
  return cut === -1 ? segment : segment.slice(0, cut);
}
/** A segment as exported: never its matrix parameters, and `{id}` for an ID. */
function scrubSegment(segment: string) {
  if (!segment) return segment;
  const word = withoutMatrix(segment);
  return !word || idLike(word) ? "{id}" : word;
}
/**
 * The default `url.path`: the route itself when there is one, so it holds no
 * value and keeps the template's own words (`/reports/2024/:id`). Without a
 * route, the path with its ID-like segments as `{id}` and no `;name=value`
 * (matrix) parameters.
 */
export function scrubPath(path: string, route?: string) {
  return route || path.split("/").map(scrubSegment).join("/");
}
/**
 * `url.path` for a server span. By default only with a known route, as that
 * route: without one nothing tells a tenant or
 * customer name from a route word, so the path is left out (#182). A
 * `urlPath` function's answer is cut at `?`/`#` and its ID-like segments
 * scrubbed too (#195).
 */
function exportedPath(
  path: string,
  route: string | undefined,
  rule: UrlPathOption | undefined,
): AttributeValue | undefined {
  if (rule === false) return undefined;
  if (rule === undefined)
    return route === undefined ? undefined : attributeValue(scrubPath(path, route));
  try {
    const custom: unknown = rule(path, route);
    if (typeof custom !== "string") return undefined;
    const cut = custom.search(/[?#]/);
    return attributeValue(scrubPath(cut === -1 ? custom : custom.slice(0, cut)));
  } catch {
    return undefined;
  }
}
/** A protocol v2 attribute value, or undefined when the collector would reject it. */
function attributeValue(value: unknown): AttributeValue | undefined {
  if (typeof value === "string")
    return value.length > maxV2Value ? value.slice(0, maxV2Value) : value;
  if (
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  return undefined;
}
/** HTTP methods the OpenTelemetry HTTP conventions know; any other is `_OTHER`. */
const httpMethods = new Set([
  "CONNECT",
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "TRACE",
]);
/** Engine labels that differ from their OpenTelemetry `db.system.name` value. */
const dbSystems: Readonly<Record<string, string>> = Object.freeze({
  postgres: "postgresql",
  pg: "postgresql",
  mssql: "microsoft.sql_server",
  sqlserver: "microsoft.sql_server",
  mongo: "mongodb",
});
/** Where each v1 label goes in protocol v2 when no semantic convention claimed it. */
const v1LabelKeys: Readonly<Record<string, string>> = Object.freeze({
  route: "http.route",
  method: "http.request.method",
  queue: "messaging.destination.name",
  engine: "pulserill.engine",
  operation: "pulserill.operation",
  dependency: "pulserill.dependency",
  stage: "pulserill.stage",
  vhost: "pulserill.vhost",
  outcome: "pulserill.outcome",
});
const nonEmpty = (value: AttributeValue | undefined) =>
  typeof value === "string" && value ? value : undefined;
/**
 * A buffered span in protocol v2 (OpenTelemetry span model), named and
 * described with OpenTelemetry semantic conventions: HTTP server and client,
 * database and Redis, messaging. database -> client, worker -> consumer, the
 * v1 labels renamed to their semantic-convention keys or to pulserill.*, SDK
 * facts as pulserill.* attributes, the error class as an error status with
 * `error.type`. The collector aliases the v1 label names for its filters.
 */
function toV2(span: TraceSpan): TraceSpanV2 {
  // SDK attributes first, so the 128-key cap never cuts them; then caller
  // attributes, which are untyped at runtime: keep only what protocol v2
  // accepts, so one bad value never rejects a packet.
  const attributes: Attributes = {};
  const source = span.attributes as Record<string, unknown>;
  const label = (key: string) =>
    Object.hasOwn(source, key) ? attributeValue(source[key]) : undefined;
  const facts = span.semconv;
  const kind: SpanKind =
    span.kind === "database"
      ? "client"
      : span.kind === "worker"
        ? "consumer"
        : span.kind;
  let name = span.name,
    failure = span.errorType ?? span.error;
  // v1 labels that a semantic convention below already carries.
  let usedEngine = false,
    usedOperation = false,
    usedRoute = false;
  if (facts?.type === "http.server" || facts?.type === "http.client") {
    const method = httpMethods.has(facts.method) ? facts.method : "_OTHER";
    attributes["http.request.method"] = method;
    const original = attributeValue(facts.method);
    if (method === "_OTHER" && typeof original === "string")
      attributes["http.request.method_original"] = original;
    if (facts.status !== undefined) {
      attributes["http.response.status_code"] = facts.status;
      if (span.error && facts.status >= 400) failure = String(facts.status);
    }
    let url: URL | undefined;
    try {
      url = new URL(facts.url);
    } catch {
      /* No URL facts. */
    }
    name = method === "_OTHER" ? "HTTP" : method;
    if (facts.type === "http.server") {
      const raw = nonEmpty(label("route"));
      const route = raw === undefined ? undefined : cleanRoute(raw);
      // A route that cleans to nothing is not copied raw below either.
      usedRoute = true;
      if (route) {
        attributes["http.route"] = route;
        name += " " + route;
      }
      if (url) {
        // Path only: the query string is never exported.
        const path = exportedPath(url.pathname, route, facts.urlPath);
        if (path !== undefined) attributes["url.path"] = path;
        attributes["url.scheme"] = url.protocol.slice(0, -1);
      }
    } else if (url) {
      attributes["server.address"] = attributeValue(
        url.hostname.replace(/^\[(.*)\]$/, "$1"),
      )!;
      attributes["server.port"] =
        Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    }
  } else if (span.kind === "database" || facts?.type === "redis") {
    const engine = nonEmpty(label("engine"));
    usedEngine = usedOperation = true;
    attributes["db.system.name"] = engine
      ? Object.hasOwn(dbSystems, engine)
        ? dbSystems[engine]
        : engine
      : facts?.type === "redis"
        ? "redis"
        : "other_sql";
    // The reviewed operation label, else the instrumented call's own name.
    const operation = nonEmpty(label("operation")) ?? span.name;
    attributes["db.operation.name"] = operation;
    name = operation;
  } else if (
    span.kind === "producer" ||
    span.kind === "consumer" ||
    span.kind === "worker"
  ) {
    const queue = nonEmpty(label("queue")),
      engine = nonEmpty(label("engine"));
    if (queue) {
      if (engine) {
        attributes["messaging.system.name"] = engine;
        usedEngine = true;
      }
      attributes["messaging.operation.type"] =
        span.kind === "producer" ? "send" : "process";
      // The queue adapters' own spans: `{operation} {destination}`.
      const operation =
        span.name === "queue.publish"
          ? "publish"
          : span.name === "queue.process"
            ? "process"
            : undefined;
      if (operation) {
        attributes["messaging.operation.name"] = operation;
        name = `${operation} ${queue}`;
      }
    }
  }
  if (span.error) attributes["error.type"] = failure!;
  if (span.boundary) attributes["pulserill.boundary"] = span.boundary;
  if (span.captureReason)
    attributes["pulserill.capture_reason"] = span.captureReason;
  if (span.job?.attempt !== undefined)
    attributes["pulserill.job.attempt"] = span.job.attempt;
  if (span.job?.queueWaitMs !== undefined)
    attributes["pulserill.job.queue_wait_ms"] = span.job.queueWaitMs;
  if (span.job?.retryDelayMs !== undefined)
    attributes["pulserill.job.retry_delay_ms"] = span.job.retryDelayMs;
  // A legacy link carries only a trace id, which a v2 link cannot hold.
  if (
    span.link &&
    !span.producer &&
    typeof span.link === "string" &&
    hexTraceId.test(span.link)
  )
    attributes["pulserill.link.trace_id"] = span.link;
  let kept = Object.keys(attributes).length;
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    if (
      (key === "engine" && usedEngine) ||
      (key === "operation" && usedOperation) ||
      (key === "route" && usedRoute)
    )
      continue;
    const target = Object.hasOwn(v1LabelKeys, key) ? v1LabelKeys[key] : key;
    if (Object.hasOwn(attributes, target)) continue;
    if (kept >= maxV2Attributes) break;
    if (!target || target.length > 128) continue;
    const value = attributeValue(source[key]);
    if (value === undefined) continue;
    attributes[target] = value;
    kept++;
  }
  const links: SpanLink[] = [];
  if (span.producer)
    links.push({
      traceId: span.producer.traceId,
      spanId: span.producer.spanId,
      attributes: { "service.name": span.producer.service },
    });
  if (span.linked)
    links.push({
      traceId: span.linked.traceId,
      spanId: span.linked.spanId,
      ...(span.linked.traceState ? { traceState: span.linked.traceState } : {}),
    });
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentId ? { parentId: span.parentId } : {}),
    ...(span.traceState ? { traceState: span.traceState } : {}),
    // Protocol v2 rejects names past 512 characters.
    name: name.length > maxV2Name ? name.slice(0, maxV2Name) : name,
    kind,
    start: span.start,
    durationMs: span.durationMs,
    ...(span.error ? { status: { code: "error", message: span.error } } : {}),
    attributes,
    ...(links.length ? { links } : {}),
  };
}
