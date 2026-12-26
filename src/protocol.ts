import { z } from "zod";

import { buckets, catalog, type MetricName } from "../sdk/metrics.js";
import {
  bucketProfiles,
  compileCustomDefinition,
  type CustomDefinition,
  type MetricKind,
} from "../sdk/custom.js";
export { buckets, catalog };
export type { MetricName };
export const metricNames = Object.keys(catalog) as [
  MetricName,
  ...MetricName[],
];
export const code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/);
export const status = z.enum([
  "Healthy",
  "Degraded",
  "Down",
  "Unknown",
  "Idle",
]);
export type HealthStatus = z.infer<typeof status>;
const finite = z.number().finite().min(0).max(1e15);
const count = finite.int().max(Number.MAX_SAFE_INTEGER);
export const labelsSchema = z
  .object({
    route: z.string().max(160),
    method: z.enum([
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "HEAD",
      "OPTIONS",
    ]),
    outcome: z.enum([
      "success",
      "client_error",
      "server_error",
      "timeout",
      "failed",
    ]),
    operation: code,
    stage: code,
    dependency: code,
    queue: code,
    vhost: code,
    engine: code,
  })
  .partial()
  .strict();
export const labelKeys = Object.freeze(
  Object.keys(labelsSchema.shape),
) as readonly (keyof z.infer<typeof labelsSchema>)[];
/** Query-only empty vhost selects observations with no vhost label. */
export const queryLabelsSchema = labelsSchema.extend({
  vhost: z.union([code, z.literal("")]).optional(),
});
export const builtinMetricSchema = z
  .object({
    name: z.enum(metricNames),
    labels: labelsSchema.default({}),
    value: finite.optional(),
    count: count.optional(),
    sum: finite.optional(),
    buckets: z
      .array(count)
      .length(buckets.length + 1)
      .optional(),
  })
  .strict();
export const customName = z.string().regex(/^custom\.[a-z][a-z0-9._]{0,55}$/);
export const customLabels = z.record(
  z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  code,
);
export const customDefinitionSchema = z
  .object({ app: code, environment: code })
  .extend({
    service: code,
    name: customName,
    kind: z.enum(["counter", "gauge", "histogram"]),
    unit: z.enum(["ms", "seconds", "bytes", "count", "ratio"]),
    description: z
      .string()
      .min(1)
      .max(240)
      .regex(/^[^\r\n]+$/),
    labels: z.record(
      z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
      z.array(code).min(1).max(20),
    ),
    bucketProfile: z
      .enum(["duration-ms", "duration-seconds", "bytes", "count", "ratio"])
      .optional(),
    updateBehavior: z.enum(["interval_delta", "latest", "samples"]),
    signed: z.boolean().default(false),
    maxSeries: z.number().int().min(1).max(200),
    maxSamplesPerMinute: z.number().int().min(1).max(100000),
    expectedCadenceSeconds: z.number().int().min(15).max(3600),
    enabled: z.boolean(),
  })
  .strict();
export const customMutationSchema = z
  .object({
    definition: customDefinitionSchema,
    revision: z.number().int().min(0),
    reason: z.string().trim().min(10).max(240),
  })
  .strict();
export const customMetricSchema = z
  .object({
    name: customName,
    labels: customLabels,
    definitionRevision: z.number().int().min(1),
    value: z.number().finite().min(-1e15).max(1e15).optional(),
    count: count.optional(),
    sum: finite.optional(),
    buckets: z.array(count).min(2).max(17).optional(),
  })
  .strict();
/**
 * An entry under a built-in name this release does not know, as a newer SDK
 * may send. It is counted and dropped, so its labels and buckets are free; a
 * known or `custom.` name never matches, so those stay as strict as above.
 */
export const unknownMetricSchema = builtinMetricSchema.extend({
  name: z
    .string()
    .max(96)
    .regex(
      new RegExp(
        `^(?!custom\\.)(?!(?:${metricNames.join("|").replaceAll(".", "\\.")})$)[a-z][a-z0-9_]*(?:\\.[a-z0-9_]+)+$`,
      ),
    ),
  labels: z
    .record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().max(160))
    .default({}),
  buckets: z.array(count).optional(),
});
export const metricSchema = z.union([
  builtinMetricSchema,
  customMetricSchema,
  unknownMetricSchema,
]);
export type Metric = z.infer<typeof metricSchema>;
export function validateCustomDefinition(definition: CustomDefinition) {
  try {
    return compileCustomDefinition(definition);
  } catch {
    throw new MonitorError(422, "invalid_custom_definition");
  }
}
export const identitySchema = z
  .object({
    version: z.literal(1),
    app: code,
    environment: code,
    service: code,
    instance: code,
    boot: z.string().uuid(),
    sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    start: z.number().int().min(0),
    end: z.number().int().min(0),
  })
  .strict();
export type Identity = z.infer<typeof identitySchema>;
export const metricsSchema = identitySchema
  .extend({ metrics: z.array(metricSchema).min(1).max(1000) })
  .strict();
export type MetricsBatch = z.infer<typeof metricsSchema>;
export const capabilitySchema = z
  .object({
    name: code,
    state: z.enum([
      "available",
      "unsupported",
      "permission_denied",
      "not_configured",
      "unavailable",
      "stale",
    ]),
    source: z.enum(["client", "server", "probe", "queue", "process"]),
    value: finite.optional(),
    unit: z.enum(["ms", "count", "bytes", "seconds", "ratio"]).optional(),
  })
  .strict();
export const queueIdentitySchema = z
  .object({ engine: code, queue: code, vhost: code.optional() })
  .strict();
export const queueObservationSchema = queueIdentitySchema
  .extend({
    observedAt: z.number().int().min(0),
    capabilities: z.array(capabilitySchema).max(32),
  })
  .strict();
export const queuesSchema = identitySchema
  .extend({ queues: z.array(queueObservationSchema).min(1).max(20) })
  .strict();
export type QueueBatch = z.infer<typeof queuesSchema>;
export const queueIntegrationSchema = queueIdentitySchema
  .extend({
    displayName: z.string().trim().min(1).max(80),
    role: z.enum(["producer", "consumer", "observer"]).default("observer"),
    capabilities: z.array(code).max(32),
    metrics: z.array(z.enum(metricNames)).max(32).default([]),
  })
  .strict();
export const heartbeatSchema = identitySchema
  .extend({
    status,
    reason: code,
    capabilities: z.array(capabilitySchema).max(40).default([]),
    dependencies: z.array(code).max(20).default([]),
    sampling: z
      .object({
        ordinaryCeiling: z.number().min(0).max(1),
        diagnosticCeiling: z.number().min(0).max(1),
        maxDiagnosticSeconds: z.number().int().min(60).max(3600),
        ordinaryRate: z.number().min(0).max(1),
        appliedRate: z.number().min(0).max(1),
        revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        expiresAt: z.number().int().min(0).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type Heartbeat = z.infer<typeof heartbeatSchema>;
export const eventsSchema = identitySchema
  .extend({
    events: z
      .array(
        z
          .object({
            code,
            severity: z.enum(["info", "warning", "critical"]),
            durationMs: finite.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();
export const captureReasonSchema = z.enum([
  "sampled",
  "diagnostic",
  "error",
  "slow",
  "legacy",
]);
export const spanSchema = z
  .object({
    traceId: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .refine((x) => !/^0+$/.test(x)),
    spanId: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .refine((x) => !/^0+$/.test(x)),
    parentId: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .refine((x) => !/^0+$/.test(x))
      .optional(),
    link: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .refine((x) => !/^0+$/.test(x))
      .optional(),
    name: code,
    kind: z.enum(["server", "client", "database", "worker", "internal"]),
    start: z.number().int().min(0),
    durationMs: finite.max(300000),
    error: z
      .enum(["timeout", "unavailable", "server_error", "failed"])
      .optional(),
    attributes: labelsSchema.default({}),
    boundary: z.enum(["public", "internal", "local"]).optional(),
    captureReason: z
      .enum(["sampled", "diagnostic", "error", "slow"])
      .optional(),
    producer: z
      .object({
        traceId: z
          .string()
          .regex(/^[0-9a-f]{32}$/)
          .refine((x) => !/^0+$/.test(x)),
        spanId: z
          .string()
          .regex(/^[0-9a-f]{16}$/)
          .refine((x) => !/^0+$/.test(x)),
        service: code,
      })
      .strict()
      .optional(),
    job: z
      .object({
        attempt: z.number().int().min(1).max(1000000).optional(),
        queueWaitMs: finite.max(604800000).optional(),
        retryDelayMs: finite.max(604800000).optional(),
      })
      .strict()
      .refine((x) => Object.keys(x).length > 0)
      .optional(),
  })
  .strict();
export type Span = z.infer<typeof spanSchema>;
export const tracesSchema = identitySchema
  .extend({ spans: z.array(spanSchema).min(1).max(128) })
  .strict();
export type TracesBatch = z.infer<typeof tracesSchema>;

// ---------------------------------------------------------------------------
// Trace protocol v2: the OpenTelemetry trace data model on the same packet
// envelope. Only POST /v1/ingest/traces accepts `version: 2`; every other
// packet kind stays version 1. A packet has exactly one version: the schema is
// selected by `version` and spans are strict, so a v1-shaped span inside a v2
// packet (or the reverse) is rejected as a whole.
//
// Two layers of limits, following OpenTelemetry's attribute-limit convention:
//  * Hard safety caps (below, enforced by the schema, rejected with 400): they
//    only stop hostile packets.
//  * Normal limits (traceLimitsV2, applied by normalizeSpanV2/normalizeResource
//    on the collector): over-limit data is truncated, not rejected, and the
//    discarded amount is added to the matching dropped*Count.
// ---------------------------------------------------------------------------
export const traceLimitsV2 = Object.freeze({
  /** Spans per v2 packet (v1 stays at 128). */
  spansPerPacket: 1000,
  /** Attributes kept per map (span, event, link, resource); the rest are dropped and counted. */
  attributes: 128,
  /** String attribute values (and each string in an array) are cut to this many UTF-16 code units. */
  attributeValueLength: 2048,
  /** Events and links kept per span; the rest are dropped and counted. */
  events: 128,
  links: 128,
  /** status.message is cut to this many UTF-16 code units. */
  statusMessageLength: 256,
  /** Longest span duration in ms (v1 stays at 300000). */
  durationMs: 3600000,
});
export const traceSafetyCapsV2 = Object.freeze({
  attributes: 1024,
  attributeKeyLength: 128,
  attributeValueLength: 65536,
  arrayValues: 1024,
  events: 1024,
  links: 1024,
  nameLength: 512,
  eventNameLength: 256,
  traceStateLength: 512,
  statusMessageLength: 65536,
});
const caps = traceSafetyCapsV2;
const traceIdV2 = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .refine((x) => !/^0+$/.test(x));
const spanIdV2 = z
  .string()
  .regex(/^[0-9a-f]{16}$/)
  .refine((x) => !/^0+$/.test(x));
/** W3C tracestate: printable ASCII, at most 512 characters. */
const traceStateV2 = z
  .string()
  .max(caps.traceStateLength)
  .regex(/^[\x20-\x7e]*$/);
const droppedCount = z.number().int().min(0).max(4294967295);
const attributeString = z.string().max(caps.attributeValueLength);
const attributeNumber = z.number().finite();
export const attributeValueSchema = z.union([
  attributeString,
  attributeNumber,
  z.boolean(),
  z.array(attributeString).max(caps.arrayValues),
  z.array(attributeNumber).max(caps.arrayValues),
  z.array(z.boolean()).max(caps.arrayValues),
]);
export const attributesSchema = z
  .record(
    z.string().min(1).max(caps.attributeKeyLength),
    attributeValueSchema,
  )
  .refine((x) => Object.keys(x).length <= caps.attributes)
  .meta({
    maxProperties: caps.attributes,
    description:
      "Free-form attributes. Hard caps (rejected): 1024 keys, key 1-128 chars, string 65536 chars, array 1024 homogeneous values. Normalized by the collector (not rejected): the first 128 keys are kept and string values are truncated to 2048 chars; dropped keys are added to droppedAttributesCount.",
  });
export const spanKindV2 = z.enum([
  "internal",
  "server",
  "client",
  "producer",
  "consumer",
]);
export const spanStatusSchema = z
  .object({
    code: z.enum(["unset", "ok", "error"]),
    message: z.string().max(caps.statusMessageLength).optional(),
  })
  .strict()
  .meta({
    description:
      "Absent means unset. message is kept only with code error and truncated to 256 chars.",
  });
export const spanEventSchema = z
  .object({
    name: z.string().min(1).max(caps.eventNameLength),
    /** Epoch milliseconds, like the span's start. */
    time: z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER),
    attributes: attributesSchema.optional(),
    droppedAttributesCount: droppedCount.optional(),
  })
  .strict();
export const spanLinkSchema = z
  .object({
    traceId: traceIdV2,
    spanId: spanIdV2,
    traceState: traceStateV2.optional(),
    attributes: attributesSchema.optional(),
    droppedAttributesCount: droppedCount.optional(),
  })
  .strict();
export const spanV2Schema = z
  .object({
    traceId: traceIdV2,
    spanId: spanIdV2,
    parentId: spanIdV2.optional(),
    traceState: traceStateV2.optional(),
    name: z.string().min(1).max(caps.nameLength),
    kind: spanKindV2,
    // Epoch ms; fractional (sub-millisecond) starts are kept.
    start: z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER),
    // One hour (v1 stays at 5 minutes).
    durationMs: finite.max(traceLimitsV2.durationMs),
    status: spanStatusSchema.optional(),
    attributes: attributesSchema.optional(),
    events: z
      .array(spanEventSchema)
      .max(caps.events)
      .optional()
      .meta({
        description:
          "Hard cap 1024 (rejected). The collector keeps the first 128 and adds the rest to droppedEventsCount. Exceptions are events named exception with exception.type, exception.message and exception.stacktrace attributes (OpenTelemetry semantic conventions).",
      }),
    links: z
      .array(spanLinkSchema)
      .max(caps.links)
      .optional()
      .meta({
        description:
          "Hard cap 1024 (rejected). The collector keeps the first 128 and adds the rest to droppedLinksCount.",
      }),
    droppedAttributesCount: droppedCount.optional(),
    droppedEventsCount: droppedCount.optional(),
    droppedLinksCount: droppedCount.optional(),
  })
  .strict();
export type SpanV2 = z.infer<typeof spanV2Schema>;
export const resourceSchema = z
  .object({
    attributes: attributesSchema,
    droppedAttributesCount: droppedCount.optional(),
  })
  .strict()
  .meta({
    description:
      "Batch-level OpenTelemetry resource. The identity fields stay authoritative; a service.name attribute, when present, must equal service.",
  });
export const tracesV2Schema = identitySchema
  .extend({
    version: z.literal(2),
    resource: resourceSchema,
    spans: z.array(spanV2Schema).min(1).max(traceLimitsV2.spansPerPacket),
  })
  .strict()
  .meta({
    description:
      "Trace protocol v2 (OpenTelemetry span model). start, event time: epoch ms; durationMs: ms, at most 3600000. A packet has one version; v1 spans are not accepted in a v2 packet. Spans are checked one by one: a span that ends more than 5 minutes ago or more than HM_TRACE_CLOCK_SKEW_MS ahead, repeats a stored span id, exceeds the per-trace span limit, or makes a parent cycle or a chain deeper than HM_MAX_TRACE_DEPTH is dropped and counted in rejectedSpans/rejectReasons; the other spans are stored. Trace quotas are judged per trace: a new trace id past HM_MAX_TRACES_PER_MINUTE (trace_quota) or arriving while the app and environment's HM_MAX_SPANS_PER_SECOND x 10 window is full (span_quota) is dropped whole, and its later spans (later packets, later minutes) are dropped too for 5 minutes after its last refused one (a restart forgets them, and each app and environment remembers a bounded number); a trace with stored spans is not charged again and keeps its later spans up to twice the span window, past which its spans are dropped one by one. These drops are answered 200, never 429, so a packet is not replayed for them. Spans are checked parents first within a packet. Depth counts from the highest stored ancestor, so a trace keeps its first HM_MAX_TRACE_DEPTH levels in any arrival order: a span dropped for a cycle or depth stays dropped for the trace's lifetime with every span below it, and spans stored earlier below it, or past the limit once a late ancestor arrives, are deleted (counted in diagnostics, not in this ack).",
  });
export type TracesBatchV2 = z.infer<typeof tracesV2Schema>;
/** The traces ingest body: one packet, one version. */
export const tracesPacketSchema = z.discriminatedUnion("version", [
  tracesSchema,
  tracesV2Schema,
]);
export type TracesPacket = z.infer<typeof tracesPacketSchema>;

export type AttributeValue = z.infer<typeof attributeValueSchema>;
export type Attributes = Record<string, AttributeValue>;
/** v1-derived links can lack a span id: v1 only carried the linked trace id. */
export type InternalLink = {
  traceId: string;
  spanId?: string;
  traceState?: string;
  attributes: Attributes;
  droppedAttributesCount: number;
};
export type InternalEvent = {
  name: string;
  time: number;
  attributes: Attributes;
  droppedAttributesCount: number;
};
/**
 * The collector's internal span model (protocol v2, normalized). Both wire
 * versions map to it: v2 through normalizeSpanV2, v1 through spanFromV1.
 */
export type InternalSpan = {
  traceId: string;
  spanId: string;
  parentId?: string;
  traceState?: string;
  name: string;
  kind: z.infer<typeof spanKindV2>;
  start: number;
  durationMs: number;
  status: { code: "unset" | "ok" | "error"; message?: string };
  attributes: Attributes;
  events: InternalEvent[];
  links: InternalLink[];
  droppedAttributesCount: number;
  droppedEventsCount: number;
  droppedLinksCount: number;
};
/**
 * Attribute keys that carry v1-only span facts. v2 has no boundary,
 * captureReason, producer or job fields: the SDK may report these as
 * attributes, and v1 spans map to them.
 */
export const reservedAttributes = Object.freeze({
  boundary: "pulserill.boundary",
  captureReason: "pulserill.capture_reason",
  jobAttempt: "pulserill.job.attempt",
  jobQueueWaitMs: "pulserill.job.queue_wait_ms",
  jobRetryDelayMs: "pulserill.job.retry_delay_ms",
});
const maxDropped = 4294967295;
const addDropped = (a: number | undefined, b: number) =>
  Math.min(maxDropped, (a ?? 0) + b);
/** Cut a string to at most `length` UTF-16 code units without splitting a surrogate pair. */
export function truncate(value: string, length: number) {
  if (value.length <= length) return value;
  // Never split a surrogate pair.
  const code = value.charCodeAt(length - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? length - 1 : length);
}
// ---------------------------------------------------------------------------
// Secret redaction (protocol v2 and OTLP; v1 attributes are registered labels).
// One matcher, applied before storage, so storage, the API and the Console
// agree and a secret is never written; the key stays so the redaction is
// visible:
// - an attribute whose last key segment (lowercase, "-" and camelCase read
//   as "_") is, or ends in "_" and, a credential name (secretKeys) has its
//   whole value replaced (`http.request.header.authorization`,
//   `db_password`, `keyStorePassword`);
// - in every other string (attribute values and keys of spans, events, links
//   and resources, span and event names, status messages): credentials
//   inside URLs (user info and credential query parameters), the credential
//   of an Authorization scheme (`Bearer ...`), JSON Web Tokens, the value of
//   a credential-named argument (`--password=...`, `--password ...`) and of
//   a credential-named JSON member (`{"password":...}`, as a key-value list
//   attribute is stored), a list of values too;
// - in span and event names also the value of a credential-named `name=value`.
// ---------------------------------------------------------------------------
export const redacted = "[REDACTED]";
export const secretKeys: ReadonlySet<string> = new Set([
  "authorization",
  "proxy_authorization",
  "cookie",
  "set_cookie",
  "password",
  "passwd",
  "secret",
  "client_secret",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth_token",
  "api_key",
  "apikey",
  "x_api_key",
  "private_key",
]);
const longestSecretKey = Math.max(...[...secretKeys].map((key) => key.length));
/** Query parameters that carry credentials, besides secretKeys (signed URLs). */
const secretParameters: ReadonlySet<string> = new Set([
  ...secretKeys,
  "sig",
  "signature",
  "x_amz_signature",
  "x_amz_credential",
  "x_amz_security_token",
  "x_goog_signature",
  "x_goog_credential",
  "awsaccesskeyid",
]);
const secretName = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replaceAll("-", "_");
/** Whether a name (an attribute's last key segment, a flag) names a credential. */
function namesSecret(name: string) {
  const normalized = secretName(name);
  if (secretKeys.has(normalized)) return true;
  const separator = normalized.lastIndexOf("_");
  // A suffix of one or more segments: db_password, x_auth_token. One longer
  // than every credential name ends the search, however long the name is.
  for (
    let index = separator;
    index > 0 && normalized.length - index - 1 <= longestSecretKey;
    index = normalized.lastIndexOf("_", index - 1)
  )
    if (secretKeys.has(normalized.slice(index + 1))) return true;
  return false;
}
// Not the scheme of a URL (`Token postgresql://...`): its password would stay.
const authorizationValue =
  /\b(Bearer|Basic|Digest|Token|ApiKey)(\s+)[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-]|:\/\/)/gi;
// The tail is optional, and checked in the replacement, so a run of "eyJ"
// without one is passed over once instead of being scanned from every "eyJ".
const webToken = /\beyJ[A-Za-z0-9_-]{4,}(\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*)?/g;
// `--name=value` or `--name value` (a value that is not the next flag).
const secretArgument =
  /(^|\s)(--?)([A-Za-z][A-Za-z0-9_.-]*)(=|\s+(?=[^\s-]))(\S+)/g;
// `"name": value` with a string or scalar value (nested objects are scanned
// member by member). One cut short runs to the end. The lookahead passes over a
// quote that ends a string.
const secretMember =
  /"(?!\s*[,:}\]])([^"\\]{1,128})"(\s*:\s*)(?:"(?:[^"\\]|\\.)*"?|[^\s,{}[\]]+)/g;
// The same with a list, and what can follow in it: a string, or anything up to
// the next string, list or object. See redactLists.
const listStart = /"(?!\s*[,:}\]])([^"\\]{1,128})"\s*:\s*\[/g;
const listPart = /[^"{}[\]]+|"(?:[^"\\]|\\.)*"?/y;
const namesSecretPath = (name: string) =>
  namesSecret(name.slice(name.lastIndexOf(".") + 1));
/** Whether an argument is a bare credential-named flag (`--password`). */
const secretFlag = (argument: string) => {
  const flag = /^--?([A-Za-z][A-Za-z0-9_.-]*)$/.exec(argument);
  return !!flag && namesSecretPath(flag[1]);
};
/** Credentials inside free text (see the matcher above). */
export const redactText = (text: string) => redactParts(text, redactUrls);
/** The same, with the credentials in its URL parts replaced by `urls`. */
function redactParts(text: string, urls: (text: string) => string) {
  if (!text.includes('"')) return redactPlain(text, urls);
  // First, while the quotes are as sent: the other rules can take a quote with
  // the secret before it, and a member's value has no end then.
  let value = text.replace(secretMember, redactMember);
  if (value.includes("[")) value = redactLists(value);
  // In JSON a URL or an argument ends with its string: at a quote without a
  // backslash of its own. In any other text a quote can be part of it, so it
  // runs on to the next whitespace.
  return /:\/\/|-/.test(value) && isJson(value)
    ? value
        .split(/(?<=(?<!\\)(?:\\\\)*)"/)
        .map((string) => redactPlain(string, urls))
        .join('"')
    : redactPlain(value, urls);
}
/**
 * Credential-named members with a list of strings and scalars as their value,
 * or one cut short. A list with an object or a list in it is left to the members
 * in it. Read part by part, since a pattern for a whole list overflows the stack
 * in one of a few MiB.
 */
function redactLists(text: string) {
  let result = "",
    kept = 0;
  listStart.lastIndex = 0;
  for (let start; (start = listStart.exec(text)); ) {
    const list = listStart.lastIndex - 1;
    let end = list + 1;
    listPart.lastIndex = end;
    while (listPart.test(text)) end = listPart.lastIndex;
    const closed = text[end] === "]";
    // The next list starts after what was read, whatever this one is called.
    listStart.lastIndex = closed ? end + 1 : end;
    if (!(closed || end === text.length) || !namesSecretPath(start[1])) continue;
    result += `${text.slice(kept, list)}"${redacted}"`;
    kept = end + 1;
  }
  return result + text.slice(kept);
}
function isJson(text: string) {
  if (!/^\s*[{[]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
const redactMember = (match: string, name: string, separator: string) =>
  namesSecretPath(name) ? `"${name}"${separator}"${redacted}"` : match;
function redactPlain(text: string, urls: (text: string) => string) {
  let value = text;
  // Before the rules that run on to the next whitespace: these can take the
  // word before a credential along and leave the credential.
  if (/bearer|basic|digest|token|apikey/i.test(value))
    value = value.replace(authorizationValue, `$1$2${redacted}`);
  if (value.includes("eyJ"))
    value = value.replace(webToken, (match, tail) => (tail ? redacted : match));
  value = urls(value);
  if (value.includes("-"))
    value = value.replace(secretArgument, (match, start, dashes, name, separator) =>
      namesSecretPath(name)
        ? `${start}${dashes}${name}${separator}${redacted}`
        : match,
    );
  return value;
}
/**
 * A span or event name: as redactText, and the value of a credential-named
 * `name=value` also without dashes. Not in other texts, where it can be code
 * (`WHERE token=?`). The name is a lookbehind for the reason in redactUrls.
 */
const redactName = (text: string) =>
  redactText(text).replace(
    /(?<=([A-Za-z][A-Za-z0-9_.-]*))=[^\s&;,]+/g,
    (match, name) => (namesSecretPath(name) ? `=${redacted}` : match),
  );
// Credential names are ASCII, so only those escapes are decoded.
// decodeURIComponent throws at a malformed one, which is slow to catch for
// every name of a long query.
const secretParameter = (name: string) =>
  secretParameters.has(
    secretName(
      name.replace(/%([0-7][0-9a-f])/gi, (_match, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      ),
    ),
  );
/** The user info of a URL, up to its last "@", as URL parsers read it. */
const redactUserInfo = (text: string) =>
  text.includes("@")
    ? text.replace(/:\/\/[^\s/?#]*@/g, `://${redacted}@`)
    : text;
/** Each parameter, from its credential name on or that of a further URL in it. */
const redactQuery = (query: string) =>
  query
    .split("&")
    .map((pair) => {
      if (!pair.includes("=")) return redactUserInfo(pair);
      for (const { 0: name, index } of pair.matchAll(/(?<=^|[?#])[^=?#]+(?==)/g))
        if (secretParameter(name))
          return `${redactUserInfo(pair.slice(0, index))}${name}=${redacted}`;
      return redactUserInfo(pair);
    })
    .join("&");
/** Credentials inside every URL in a text (user info, credential parameters). */
export const redactUrls = (text: string) =>
  text.includes("://")
    ? text.replace(
        // The scheme is a lookbehind, so a long run of its characters is
        // scanned from "://" once instead of from every letter. A match also
        // runs over further URLs, in a list (`http://a,http://b?x=1`) or in a
        // parameter.
        /(?<=[a-z][a-z0-9+.-]*)(:\/\/[^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi,
        (_match, start: string, query = "", fragment = "") =>
          redactUserInfo(start) +
          // A fragment can carry parameters too (OAuth implicit grants).
          [query, fragment]
            .map((part) => (part ? part[0] + redactQuery(part.slice(1)) : ""))
            .join(""),
      )
    : text;
function redactValue(key: string, value: AttributeValue): AttributeValue {
  if (namesSecretPath(key))
    return Array.isArray(value) ? value.map(() => redacted) : redacted;
  if (Array.isArray(value))
    return typeof value[0] === "string"
      ? (value as string[]).map((item, index, items) =>
          // An argument list (process.command_args): `--password`, `value`.
          index > 0 && !item.startsWith("-") && secretFlag(items[index - 1])
            ? redacted
            : redactText(item),
        )
      : value;
  if (typeof value !== "string") return value;
  if (key === "url.query") return redactParts(value, redactQuery);
  // A target is a path with an optional query.
  const query =
    key === "http.target" || key === "url.path" ? value.indexOf("?") : -1;
  return query >= 0
    ? `${redactText(value.slice(0, query))}?${redactParts(value.slice(query + 1), redactQuery)}`
    : redactText(value);
}
/**
 * An attribute's value as stored: secrets redacted, then long strings cut. A
 * secret across the cut would lose the part that identifies it.
 */
export function storedValue(key: string, raw: AttributeValue): AttributeValue {
  const value = redactValue(key, raw);
  return typeof value === "string"
    ? truncate(value, traceLimitsV2.attributeValueLength)
    : Array.isArray(value) && typeof value[0] === "string"
      ? (value as string[]).map((item) =>
          truncate(item, traceLimitsV2.attributeValueLength),
        )
      : value;
}
/**
 * Keep the first 128 attributes, redact secrets and cut long strings; returns
 * how many keys were dropped.
 */
export function normalizeAttributes(attributes: Attributes = {}) {
  const entries = Object.entries(attributes);
  // fromEntries defines own properties, so a "__proto__" key stays plain data.
  const kept: Attributes = Object.fromEntries(
    entries
      .slice(0, traceLimitsV2.attributes)
      .map(([key, value]) => [
        truncate(redactText(key), traceSafetyCapsV2.attributeKeyLength),
        storedValue(key, value),
      ]),
  );
  return {
    attributes: kept,
    dropped: Math.max(0, entries.length - traceLimitsV2.attributes),
  };
}
export function normalizeResource(resource: TracesBatchV2["resource"]) {
  const { attributes, dropped } = normalizeAttributes(resource.attributes);
  return {
    attributes,
    droppedAttributesCount: addDropped(resource.droppedAttributesCount, dropped),
  };
}
/** The original name of a renamed span (see storedName). */
export const originalNameAttribute = "pulserill.original_name";
const fetchName = /^fetch ([A-Z]+) ([a-z][a-z0-9+.-]*:\/\/\S+)$/i;
const urlHost = /^[^:]+:\/\/(?:[^\s/?#@]*@)?(\[[^\]\s]*\]|[^\s/?#:]+)/;
/**
 * The stored name of a v2 span: credentials redacted, and a Next.js fetch
 * client span (`fetch GET https://host/path?query`) named like an
 * OpenTelemetry HTTP client span, `{method} {server.address}` (the URL's host
 * when the attribute is missing), so one dependency is one name instead of
 * one name per URL. The original is kept in `original`.
 */
function storedName(span: SpanV2, attributes: Attributes) {
  const name = truncate(redactName(span.name), traceSafetyCapsV2.nameLength);
  const fetch = span.kind === "client" ? fetchName.exec(name) : null;
  if (!fetch) return { name };
  const address = attributes["server.address"];
  const host =
    typeof address === "string" && address ? address : urlHost.exec(fetch[2])?.[1];
  return host
    ? {
        name: truncate(`${fetch[1].toUpperCase()} ${host}`, traceSafetyCapsV2.nameLength),
        original: name,
      }
    : { name };
}
/**
 * Older semantic-convention keys and their current names (the OpenTelemetry
 * HTTP and database migration guides). Next.js and
 * @opentelemetry/instrumentation-http without
 * OTEL_SEMCONV_STABILITY_OPT_IN=http still send the old ones.
 */
const renamedKeys: Readonly<Record<string, string>> = Object.freeze({
  "http.method": "http.request.method",
  "http.status_code": "http.response.status_code",
  "http.url": "url.full",
  "http.scheme": "url.scheme",
  "http.user_agent": "user_agent.original",
  "net.peer.name": "server.address",
  "net.peer.port": "server.port",
  "net.sock.peer.addr": "network.peer.address",
  "net.sock.peer.port": "network.peer.port",
  "net.protocol.version": "network.protocol.version",
  "db.system": "db.system.name",
  "db.operation": "db.operation.name",
  "db.statement": "db.query.text",
  "db.name": "db.namespace",
  "messaging.destination": "messaging.destination.name",
});
const urlPath = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*([^?#\s]*)/i;
/**
 * A v2 span's attributes in the current semantic conventions, so filters,
 * labels, span names and the Console read one vocabulary: an old key is
 * renamed in place unless its current key is also present (then both are kept
 * as sent); `http.target` becomes `url.path` and `url.query`, `http.url` also
 * gives `url.path` (no query), and `next.route` gives `http.route` when the
 * span has none. Values are unchanged.
 */
export function currentConventions(attributes: Attributes): Attributes {
  const has = (key: string) => Object.hasOwn(attributes, key);
  const entries: [string, AttributeValue][] = [];
  let changed = false;
  for (const [key, value] of Object.entries(attributes)) {
    const renamed = Object.hasOwn(renamedKeys, key) ? renamedKeys[key] : undefined;
    if (renamed && !has(renamed)) {
      entries.push([renamed, value]);
      if (key === "http.url" && !has("url.path") && !has("http.target")) {
        const path = typeof value === "string" ? urlPath.exec(value) : null;
        if (path) entries.push(["url.path", path[1] || "/"]);
      }
      changed = true;
    } else if (key === "http.target" && typeof value === "string" && !has("url.path")) {
      const query = value.indexOf("?");
      entries.push(["url.path", query < 0 ? value : value.slice(0, query)]);
      if (query >= 0 && query < value.length - 1 && !has("url.query"))
        entries.push(["url.query", value.slice(query + 1)]);
      changed = true;
    } else entries.push([key, value]);
  }
  const route = attributes["next.route"];
  if (typeof route === "string" && route && !has("http.route")) {
    entries.push(["http.route", route]);
    changed = true;
  }
  // fromEntries defines own properties, so a "__proto__" key stays plain data.
  return changed ? Object.fromEntries(entries) : attributes;
}
/** Apply the v2 normal limits to a schema-valid span (pure; the input is not changed). */
export function normalizeSpanV2(span: SpanV2): InternalSpan {
  const attributes = normalizeAttributes(
    currentConventions(span.attributes ?? {}),
  );
  const named = storedName(span, attributes.attributes);
  if (named.original !== undefined) {
    if (
      Object.keys(attributes.attributes).length < traceLimitsV2.attributes ||
      Object.hasOwn(attributes.attributes, originalNameAttribute)
    )
      attributes.attributes[originalNameAttribute] = truncate(
        named.original,
        traceLimitsV2.attributeValueLength,
      );
    else attributes.dropped++;
  }
  const events = span.events ?? [],
    links = span.links ?? [];
  const status = span.status ?? { code: "unset" as const };
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentId ? { parentId: span.parentId } : {}),
    ...(span.traceState !== undefined ? { traceState: span.traceState } : {}),
    name: named.name,
    kind: span.kind,
    start: span.start,
    durationMs: span.durationMs,
    // OpenTelemetry: a description is only meaningful for an error status.
    status:
      status.code === "error" && status.message !== undefined
        ? {
            code: "error",
            message: truncate(
              redactText(status.message),
              traceLimitsV2.statusMessageLength,
            ),
          }
        : { code: status.code },
    attributes: attributes.attributes,
    events: events.slice(0, traceLimitsV2.events).map((event) => {
      const normalized = normalizeAttributes(event.attributes);
      return {
        name: truncate(redactName(event.name), traceSafetyCapsV2.eventNameLength),
        time: event.time,
        attributes: normalized.attributes,
        droppedAttributesCount: addDropped(
          event.droppedAttributesCount,
          normalized.dropped,
        ),
      };
    }),
    links: links.slice(0, traceLimitsV2.links).map((link) => {
      const normalized = normalizeAttributes(link.attributes);
      return {
        traceId: link.traceId,
        spanId: link.spanId,
        ...(link.traceState !== undefined
          ? { traceState: link.traceState }
          : {}),
        attributes: normalized.attributes,
        droppedAttributesCount: addDropped(
          link.droppedAttributesCount,
          normalized.dropped,
        ),
      };
    }),
    droppedAttributesCount: addDropped(
      span.droppedAttributesCount,
      attributes.dropped,
    ),
    droppedEventsCount: addDropped(
      span.droppedEventsCount,
      Math.max(0, events.length - traceLimitsV2.events),
    ),
    droppedLinksCount: addDropped(
      span.droppedLinksCount,
      Math.max(0, links.length - traceLimitsV2.links),
    ),
  };
}
const v1DatabaseSystems = new Set(["mysql", "postgresql", "redis", "clickhouse"]);
/**
 * Map a v1 span to the internal (v2) model. Pure and lossless except where v1
 * has no v2 equivalent: `database` becomes `client` with db.system.name when
 * the system is derivable (engine label, or the redis.command span), and a v1
 * `link` without a producer becomes a link without a span id.
 */
export function spanFromV1(span: Span): InternalSpan {
  const attributes: Attributes = { ...span.attributes } as Attributes;
  if (span.kind === "database") {
    const system =
      span.attributes.engine && v1DatabaseSystems.has(span.attributes.engine)
        ? span.attributes.engine
        : span.name === "redis.command"
          ? "redis"
          : undefined;
    if (system) attributes["db.system.name"] = system;
  }
  if (span.boundary) attributes[reservedAttributes.boundary] = span.boundary;
  if (span.captureReason)
    attributes[reservedAttributes.captureReason] = span.captureReason;
  if (span.job?.attempt !== undefined)
    attributes[reservedAttributes.jobAttempt] = span.job.attempt;
  if (span.job?.queueWaitMs !== undefined)
    attributes[reservedAttributes.jobQueueWaitMs] = span.job.queueWaitMs;
  if (span.job?.retryDelayMs !== undefined)
    attributes[reservedAttributes.jobRetryDelayMs] = span.job.retryDelayMs;
  const links: InternalLink[] = span.producer
    ? [
        {
          traceId: span.producer.traceId,
          spanId: span.producer.spanId,
          attributes: { "service.name": span.producer.service },
          droppedAttributesCount: 0,
        },
      ]
    : span.link
      ? [{ traceId: span.link, attributes: {}, droppedAttributesCount: 0 }]
      : [];
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentId ? { parentId: span.parentId } : {}),
    name: span.name,
    kind:
      span.kind === "database"
        ? "client"
        : span.kind === "worker"
          ? "consumer"
          : span.kind,
    start: span.start,
    durationMs: span.durationMs,
    status: span.error
      ? { code: "error", message: span.error }
      : { code: "unset" },
    attributes,
    events: [],
    links,
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}
/**
 * The v1 job columns of a v2 span; the inverse of spanFromV1 for producer,
 * job and link. A consumer span's first link that names its service
 * (`service.name`) in another trace is its producer, and the
 * `pulserill.job.*` attributes are its job facts. Without a producer, a
 * `pulserill.link.trace_id` attribute is the legacy trace-only link. Values
 * the v1 fields would refuse give nothing.
 */
export function storedJobFields(span: InternalSpan) {
  const consumer = span.kind === "consumer";
  const producerLink = consumer
    ? span.links.find(
        (link) =>
          link.spanId !== undefined &&
          typeof link.attributes["service.name"] === "string",
      )
    : undefined;
  const producer = spanSchema.shape.producer.safeParse(
    producerLink && producerLink.traceId !== span.traceId
      ? {
          traceId: producerLink.traceId,
          spanId: producerLink.spanId,
          service: producerLink.attributes["service.name"],
        }
      : undefined,
  ).data;
  const fact = (key: string) =>
    consumer && typeof span.attributes[key] === "number"
      ? (span.attributes[key] as number)
      : undefined;
  const facts = Object.fromEntries(
    (
      [
        ["attempt", fact(reservedAttributes.jobAttempt)],
        ["queueWaitMs", fact(reservedAttributes.jobQueueWaitMs)],
        ["retryDelayMs", fact(reservedAttributes.jobRetryDelayMs)],
      ] as const
    ).filter(([, value]) => value !== undefined),
  );
  const job = Object.keys(facts).length
    ? spanSchema.shape.job.safeParse(facts).data
    : undefined;
  const link = producer
    ? producer.traceId
    : spanSchema.shape.link.safeParse(span.attributes["pulserill.link.trace_id"])
        .data;
  return { producer, job, link };
}
/**
 * The v1 label each v2 span attribute gives, so the label filters, facets and
 * indexes work unchanged for both versions. For each label the first key
 * present with a value the label accepts wins: the OpenTelemetry semantic
 * convention, then the older convention key that plain OpenTelemetry and
 * Next.js still emit, then `pulserill.<label>` (where the SDK puts a label no
 * convention carries). `outcome` has no convention: v1 only ever sets it
 * from the caller's label, never from the span's error, and v2 does the same.
 * `http.target`, `http.url`, `url.path` and server addresses are concrete
 * values, not route templates or registered dependency names, so they give
 * no label.
 */
const labelAliases: Readonly<
  Record<(typeof labelKeys)[number], readonly string[]>
> = Object.freeze({
  route: ["http.route", "next.route"],
  method: ["http.request.method", "http.method"],
  outcome: [],
  operation: ["db.operation.name", "db.operation"],
  stage: [],
  dependency: [],
  queue: ["messaging.destination.name", "messaging.destination"],
  vhost: [],
  engine: ["messaging.system.name", "messaging.system", "db.system.name", "db.system"],
});
/**
 * Engine names that mean one engine, under its label: OpenTelemetry's
 * db.system.name value, as the SDK maps them (sdk/index.ts dbSystems:
 * postgres and pg to postgresql, mssql and sqlserver to microsoft.sql_server,
 * mongo to mongodb). Only labels are mapped; the attribute is stored as sent.
 */
const engineGroups: Readonly<Record<string, readonly string[]>> = Object.freeze({
  postgresql: ["postgres", "pg"],
  "microsoft.sql_server": ["mssql", "sqlserver"],
  mongodb: ["mongo"],
});
const engineLabels: ReadonlyMap<string, string> = new Map(
  Object.entries(engineGroups).flatMap(([label, names]) =>
    [label, ...names].map((name) => [name, label] as const),
  ),
);
/** The engine label of an engine name (postgres: postgresql). */
export const engineLabel = (name: string) => engineLabels.get(name.toLowerCase()) ?? name;
/**
 * The label values one engine filter matches: its group's label and every
 * synonym, so `engine=postgres` finds v2 spans (labelled postgresql) and v1
 * spans whose registered label is postgres or pg.
 */
export function engineFilterValues(name: string) {
  const label = engineLabel(name);
  return Object.hasOwn(engineGroups, label)
    ? [label, ...engineGroups[label]]
    : [name];
}
/** The v1 labels of a v2 span, from its attributes (see labelAliases). */
export function labelsFromAttributes(attributes: Attributes) {
  const labels: Record<string, string> = {};
  for (const label of labelKeys)
    for (const key of [...labelAliases[label], "pulserill." + label]) {
      let value = Object.hasOwn(attributes, key) ? attributes[key] : undefined;
      if (label === "engine" && typeof value === "string")
        value = engineLabel(value);
      if (
        typeof value === "string" &&
        labelsSchema.shape[label].safeParse(value).success
      ) {
        labels[label] = value;
        break;
      }
    }
  return labels as Metric["labels"];
}
const v1Errors = new Set<string>(["timeout", "unavailable", "server_error", "failed"]);
const boundaries = new Set<string>(["public", "internal", "local"]);
const captureReasons = new Set<string>(["sampled", "diagnostic", "error", "slow"]);
/**
 * The columns today's span table can hold for an internal span. Kinds and
 * errors map back onto the v1 vocabulary that the trace filters and Console
 * read; the inverse of spanFromV1 for kind, error, boundary and captureReason.
 */
export function storedSpanFields(span: InternalSpan) {
  const reserved = (key: string, allowed: Set<string>) => {
    const value = span.attributes[key];
    return typeof value === "string" && allowed.has(value) ? value : "legacy";
  };
  const database =
    typeof span.attributes["db.system.name"] === "string" ||
    typeof span.attributes["db.system"] === "string";
  return {
    kind: (span.kind === "client"
      ? database
        ? "database"
        : "client"
      : span.kind === "producer"
        ? "client"
        : span.kind === "consumer"
          ? "worker"
          : span.kind) as Span["kind"],
    error: (span.status.code === "error"
      ? span.status.message && v1Errors.has(span.status.message)
        ? span.status.message
        : "failed"
      : null) as NonNullable<Span["error"]> | null,
    boundary: reserved(reservedAttributes.boundary, boundaries) as
      | NonNullable<Span["boundary"]>
      | "legacy",
    captureReason: reserved(reservedAttributes.captureReason, captureReasons) as
      | NonNullable<Span["captureReason"]>
      | "legacy",
  };
}
export const registrationSchema = z
  .object({
    app: code,
    environment: code,
    service: code,
    type: z.enum([
      "api",
      "worker",
      "mysql",
      "postgresql",
      "clickhouse",
      "redis",
      "http",
      "process",
      "rabbitmq",
      "bullmq",
    ]),
    displayName: z.string().min(1).max(80),
    metricNames: z.array(z.enum(metricNames)).max(metricNames.length),
    labels: z
      .partialRecord(
        z.enum([
          "route",
          "method",
          "outcome",
          "operation",
          "stage",
          "dependency",
          "queue",
          "vhost",
          "engine",
        ]),
        z.array(z.string().min(1).max(160)).max(100),
      )
      .default({}),
    dependencies: z.array(code).max(20).default([]),
    expectedCadenceSeconds: z.number().int().min(15).max(86400).default(60),
    diagnostics: z
      .object({
        reasons: z.array(code).max(40),
        events: z.array(code).max(40),
        spans: z.array(code).max(40),
        capabilities: z.array(code).max(60),
      })
      .strict()
      .optional(),
    queues: z.array(queueIntegrationSchema).max(20).optional(),
  })
  .strict();
export type Registration = z.infer<typeof registrationSchema>;
export function validateQueueRegistration(source: Registration) {
  const keys = new Set<string>();
  for (const queue of source.queues ?? []) {
    const key = JSON.stringify([queue.engine, queue.queue, queue.vhost ?? ""]);
    if (
      keys.has(key) ||
      new Set(queue.capabilities).size !== queue.capabilities.length ||
      new Set(queue.metrics).size !== queue.metrics.length
    )
      throw new MonitorError(422, "invalid_queue_registration");
    keys.add(key);
    if (
      queue.metrics.some((metric) => !source.metricNames.includes(metric)) ||
      (queue.metrics.length &&
        (!["engine", "queue"].every((label) =>
          source.labels[label as "engine" | "queue"]?.includes(
            queue[label as "engine" | "queue"],
          ),
        ) ||
          (queue.vhost !== undefined &&
            !source.labels.vhost?.includes(queue.vhost))))
    )
      throw new MonitorError(422, "queue_metric_not_registered");
  }
}
export const scopeSchema = z.object({ app: code, environment: code }).strict();
export type Scope = z.infer<typeof scopeSchema>;
export const credentialSchema = z
  .object({
    role: z.enum(["ingest", "read", "admin"]),
    scopes: z.array(scopeSchema).min(1).max(100),
    service: code.optional(),
    /**
     * Ingest only, instead of `service`: the listed services of the one
     * scope, or "*" for all of them (today's and later ones). For an
     * OpenTelemetry Collector that forwards many services with one token; it
     * sends traces only (see mayIngest).
     */
    services: z
      .union([z.literal("*"), z.array(code).min(1).max(100)])
      .optional(),
    owner: code,
    provisioning: z.boolean().optional(),
    authority: z.literal("installation").optional(),
  })
  .strict();
export type CredentialSpec = z.infer<typeof credentialSchema>;
/** The signals an ingest credential sends; one per ingest route. */
export type IngestKind = "metrics" | "heartbeat" | "queues" | "events" | "traces";
/** Whether an ingest credential lists `service` (a services credential). */
export function listsService(spec: CredentialSpec, service: string) {
  return (
    spec.services === "*" ||
    (Array.isArray(spec.services) && spec.services.includes(service))
  );
}
/**
 * Whether an ingest credential may send `kind` for `service` of its scope.
 * A single-service credential sends every kind for its own service. A
 * services credential sends traces only, for each service it lists: it never
 * reports heartbeats, metrics, queues or events, so a leaked Collector token
 * cannot change health or incidents. The scope (app and environment) is
 * checked separately (permits).
 */
export function mayIngest(
  spec: CredentialSpec,
  service: string,
  kind: IngestKind,
) {
  if (spec.role !== "ingest") return false;
  if (spec.service !== undefined) return spec.service === service;
  return kind === "traces" && listsService(spec, service);
}
export const sourcePolicySchema = z
  .object({
    enabled: z.boolean(),
    maxSeries: z.number().int().min(1).max(1000),
    maxInstances: z.number().int().min(1).max(100),
    maxBatchesPerMinute: z.number().int().min(1).max(1000),
    maxPointsPerMinute: z.number().int().min(1).max(50000),
  })
  .strict();
const managementFields = {
  ...scopeSchema.shape,
  revision: z.number().int().min(0),
  reason: z.string().trim().min(10).max(240),
};
export const registrationMutationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...managementFields,
      kind: z.literal("application"),
      displayName: z.string().trim().min(1).max(80),
    })
    .strict(),
  z
    .object({
      ...managementFields,
      kind: z.literal("environment"),
      displayName: z.string().trim().min(1).max(80),
    })
    .strict(),
  z
    .object({
      ...managementFields,
      kind: z.literal("service"),
      registration: registrationSchema,
    })
    .strict(),
  z
    .object({
      ...managementFields,
      kind: z.literal("policy"),
      service: code,
      policy: sourcePolicySchema,
    })
    .strict(),
]);
export const credentialMutationSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...managementFields,
      action: z.enum(["disable", "enable", "hide"]),
      id: z.string().regex(/^[a-f0-9]{24}$/),
    })
    .strict(),
  z
    .object({
      ...managementFields,
      action: z.literal("issue"),
      // Exactly one: a source credential, or a services (Collector)
      // credential that sends traces only (see credentialSchema).
      service: code.optional(),
      services: z
        .union([z.literal("*"), z.array(code).min(1).max(100)])
        .optional(),
      owner: code,
    })
    .strict(),
  z
    .object({
      ...managementFields,
      action: z.literal("rotate"),
      id: z.string().regex(/^[a-f0-9]{24}$/),
      overlapSeconds: z.number().int().min(0).max(900),
    })
    .strict(),
  z
    .object({
      ...managementFields,
      action: z.literal("revoke"),
      id: z.string().regex(/^[a-f0-9]{24}$/),
    })
    .strict(),
]);
export const defaultDiagnostics = {
  reasons: [
    "connected",
    "unavailable",
    "probe_failed",
    "probe_timeout",
    "http_probe_succeeded",
    "http_probe_failed",
    "worker_idle",
    "worker_active",
    "worker_failed",
    "transport_ready",
    "transport_idle",
    "transport_degraded",
    "not_configured",
    "process_alive",
    "read_only_snapshot",
    "scheduler_stale",
    "worker_backlog_overdue",
    "probe_busy",
    "amqp_listener_unavailable",
    "broker_alarm",
  ],
  events: [
    "worker_failed",
    "provider_failed",
    "timeout",
    "unavailable",
    "recovered",
    "telemetry_dropped",
  ],
  spans: [
    "http.request",
    "http.client",
    "db.query",
    "worker.run",
    "worker.stage",
    "redis.command",
    "internal.operation",
    "queue.publish",
    "queue.process",
  ],
  capabilities: [
    "connectivity",
    "backlog_capped",
    "mail_delivery_incidents",
    "payment_reconciliation_incidents",
    "probe_latency",
    "connections",
    "active_queries",
    "server_queries_total",
    "slow_queries_total",
    "connection_failures_total",
    "query_digests",
    "digest_executions_total",
    "digest_execution_ms_total",
    "database_statistics",
    "commits_total",
    "rollbacks_total",
    "blocks_read_total",
    "blocks_hit_total",
    "deadlocks_total",
    "wait_statistics",
    "waiting_connections",
    "io_statistics",
    "server_io_reads_total",
    "server_io_writes_total",
    "server_metrics",
    "active_merges",
    "tracked_memory",
    "asynchronous_metrics",
    "resident_memory",
    "uptime",
    "replication_delay",
    "query_log",
    "query_window_executions",
    "query_window_execution_ms",
    "query_window_read_bytes",
    "query_window_failures",
    "connected_clients",
    "used_memory",
    "evictions_total",
    "cache_hits_total",
    "cache_misses_total",
    "cache_hit_rate",
    "server_statistics",
    "command_statistics",
    "commands_total",
    "command_cpu_ms_total",
    "command_failures_total",
    "subscriber_readiness",
    "publisher_readiness",
    "backlog",
    "oldest_due_seconds",
    "queue_statistics",
    "scheduler_cursor",
    "source_incidents",
    "broker_statistics",
    "broker_connections",
    "broker_channels",
    "broker_published_total",
    "broker_confirmed_total",
    "broker_delivered_total",
    "broker_redelivered_total",
    "broker_dead_lettered_total",
    "memory_alarm",
    "disk_alarm",
  ],
};
export const policySchema = z
  .object({
    minuteDays: z.number().int().min(1),
    fiveMinuteDays: z.number().int().min(1),
    hourlyDays: z.number().int().min(1),
    traceHours: z.number().int().min(1),
    eventDays: z.number().int().min(1),
    incidentDays: z.number().int().min(1),
    sampleRate: z.number().min(0).max(1),
    staleSeconds: z.number().int().min(30).max(86400),
    failureObservations: z.number().int().min(2).max(10),
    recoveryObservations: z.number().int().min(2).max(10),
    errorRate: z.number().min(0.001).max(0.5),
    latencyMs: z.number().min(5).max(30000),
    backlogAgeSeconds: z.number().int().min(60).max(86400),
    probeSeconds: z.number().int().min(15).max(3600),
    alertsEnabled: z.boolean(),
  })
  .strict();
export const settingsMutationSchema = z
  .object({
    ...scopeSchema.shape,
    revision: z.number().int().min(0),
    reason: z.string().trim().min(10).max(240),
    policy: policySchema,
  })
  .strict();
const diagnosticFields = {
  ...scopeSchema.shape,
  service: code,
  revision: z.number().int().min(0),
  reason: z.string().trim().min(10).max(240),
};
export const diagnosticMutationSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...diagnosticFields,
      action: z.literal("start"),
      rate: z.number().min(0).max(1),
      durationSeconds: z.number().int().min(60).max(3600),
    })
    .strict(),
  z.object({ ...diagnosticFields, action: z.literal("stop") }).strict(),
]);
export const diagnosticPolicySchema = scopeSchema.extend({
  service: code,
  revision: z.number().int().min(0),
  rate: z.number().nullable(),
  durationSeconds: z.number().int(),
  startedAt: z.number().int().nullable(),
  expiresAt: z.number().int().nullable(),
  changed: z.number().int().nullable(),
  actor: z
    .string()
    .regex(/^[a-zA-Z0-9._:-]{1,96}$/)
    .nullable(),
  reason: z.string().nullable(),
});

export class MonitorError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    /** Extra fields of the error body, declared in the route contract. */
    public details?: { capacity: CustomCapacity },
    /** Seconds until a retry can succeed (Retry-After), when known. */
    public retryAfter?: number,
  ) {
    super(code);
  }
}
/** Why a custom definition does not fit, sent with 409 custom_storage_reservation. */
export type CustomCapacity = {
  /** The per-definition daily growth bound: HM_MAX_CUSTOM_DAILY_MB. */
  dailyLimitBytes: number;
  /** This definition's estimated daily growth: maxSeries series at the active instances. */
  requestedDailyBytes: number;
  /** One series of this definition at the active instances. */
  seriesDailyBytes: number;
  /** The service's active instances the estimate counts (at least one). */
  instances: number;
  /** Series of this definition's shape that fit now (0 when none does). */
  seriesFit: number;
};
export function canonicalLabels(labels: Metric["labels"]) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)),
    ),
  );
}
/**
 * The first label of a custom entry its definition does not allow: a key
 * outside the definition (with its value), a missing key (value null), or a
 * value outside the key's allowlist. Undefined when every label is allowed.
 */
export function unregisteredCustomLabel(
  metric: Metric,
  custom: CustomDefinition,
) {
  const labels = metric.labels as Record<string, string>;
  for (const [label, value] of Object.entries(labels))
    if (!Object.hasOwn(custom.labels, label)) return { label, value };
  for (const [label, allowed] of Object.entries(custom.labels))
    if (!Object.hasOwn(labels, label)) return { label, value: null };
    else if (!allowed.includes(labels[label]))
      return { label, value: labels[label] };
  return undefined;
}
/** Shape and definition checks; the caller checks the labels (ingest drops an entry with an unregistered label on its own). */
export function validateMetric(metric: Metric, custom?: CustomDefinition) {
  const type: MetricKind | undefined =
    custom?.kind ?? catalog[metric.name as MetricName];
  if (!type) throw new MonitorError(422, "metric_not_registered");
  if (custom) {
    if (
      !("definitionRevision" in metric) ||
      metric.definitionRevision !== custom.revision ||
      !custom.enabled
    )
      throw new MonitorError(422, "custom_definition_stale_or_disabled");
    if (
      metric.value !== undefined &&
      metric.value < 0 &&
      !(type === "gauge" && custom.signed)
    )
      throw new MonitorError(422, "invalid_metric");
  }
  if (type === "histogram") {
    if (
      !metric.buckets ||
      metric.value !== undefined ||
      metric.count === undefined ||
      metric.sum === undefined ||
      metric.buckets.length !==
        (custom?.bucketProfile ? bucketProfiles[custom.bucketProfile] : buckets)
          .length +
          1 ||
      metric.buckets.reduce((a, b) => a + b, 0) !== metric.count
    )
      throw new MonitorError(422, "invalid_histogram");
  } else if (
    metric.value === undefined ||
    metric.buckets ||
    metric.count !== undefined ||
    metric.sum !== undefined ||
    (type === "counter" && !Number.isSafeInteger(metric.value))
  ) {
    throw new MonitorError(422, "invalid_metric");
  }
}
export function percentile(
  counts: number[],
  p: number,
  boundaries: readonly number[] = buckets,
): number | null {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const target = total * p;
  let accumulated = 0;
  for (let i = 0; i < counts.length; i++) {
    if (accumulated + counts[i] >= target) {
      if (i >= boundaries.length) return boundaries[boundaries.length - 1];
      const lower = i === 0 ? 0 : boundaries[i - 1];
      return (
        lower + ((boundaries[i] - lower) * (target - accumulated)) / counts[i]
      );
    }
    accumulated += counts[i];
  }
  return null;
}
