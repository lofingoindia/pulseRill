import {
  labelKeys,
  labelsSchema,
  spanFromV1,
  type Attributes,
  type InternalEvent,
  type InternalLink,
  type InternalSpan,
  type Span,
} from "./protocol.js";
import type { Labels } from "../sdk/types.js";

const methods = new Set<unknown>(labelsSchema.shape.method.unwrap().options);
/**
 * The request a server span stands for, by the rules the SDK counts requests
 * with: a 5xx answer or a failed span is an error, a 4xx answer is not.
 */
export function spanRequest(span: InternalSpan, now: number) {
  const method = span.attributes["http.request.method"],
    // Some proxies send the status as text.
    status = Number(span.attributes["http.response.status_code"]);
  return {
    // It ended before its span arrived, whatever the sender's clock says.
    end: Math.min(Math.floor(span.start + span.durationMs), now),
    durationMs: span.durationMs,
    labels: (methods.has(method) ? { method } : {}) as Labels,
    outcome:
      status === 504
        ? "timeout"
        : status >= 500
          ? "server_error"
          : status >= 400
            ? "client_error"
            : span.status.code === "error"
              ? "server_error"
              : "success",
  } as const;
}
export type SpanRow = {
  app: string;
  environment: string;
  service: string;
  instance: string;
  trace: string;
  id: string;
  parent: string | null;
  link: string | null;
  name: string;
  kind: Span["kind"];
  start: number;
  duration: number;
  error: Span["error"] | null;
  attributes: string;
  received: number;
  boundary: "public" | "internal" | "local" | "legacy";
  capture_reason: "sampled" | "diagnostic" | "error" | "slow" | "legacy";
  producer: string | null;
  job: string | null;
  otel_kind: InternalSpan["kind"] | null;
  status_code: InternalSpan["status"]["code"] | null;
  status_message: string | null;
  trace_state: string | null;
  otel_attributes: string | null;
  events: string | null;
  links: string | null;
  dropped_attributes: number;
  dropped_events: number;
  dropped_links: number;
  resource: number | null;
};
export type OtelView = {
  kind: InternalSpan["kind"];
  status: InternalSpan["status"];
  traceState: string | null;
  attributes: Attributes;
  events: InternalEvent[];
  links: InternalLink[];
  droppedAttributesCount: number;
  droppedEventsCount: number;
  droppedLinksCount: number;
  resource: number | null;
};
/**
 * The OpenTelemetry (protocol v2) view of a stored span. v2 rows store it;
 * v1 rows (otel_kind NULL, including rows written before schema 12) derive it
 * from their v1 columns with spanFromV1, which is lossless for v1.
 */
export function otelView(row: SpanRow): OtelView {
  if (row.otel_kind === null) {
    const v1: Span = {
      traceId: row.trace,
      spanId: row.id,
      ...(row.parent ? { parentId: row.parent } : {}),
      ...(row.link ? { link: row.link } : {}),
      name: row.name,
      kind: row.kind,
      start: row.start,
      durationMs: row.duration,
      ...(row.error ? { error: row.error } : {}),
      attributes: JSON.parse(row.attributes),
      ...(row.boundary !== "legacy" ? { boundary: row.boundary } : {}),
      ...(row.capture_reason !== "legacy"
        ? { captureReason: row.capture_reason }
        : {}),
      ...(row.producer ? { producer: JSON.parse(row.producer) } : {}),
      ...(row.job ? { job: JSON.parse(row.job) } : {}),
    };
    const internal = spanFromV1(v1);
    return {
      kind: internal.kind,
      status: internal.status,
      traceState: null,
      attributes: internal.attributes,
      events: internal.events,
      links: internal.links,
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
      resource: null,
    };
  }
  return {
    kind: row.otel_kind,
    status:
      row.status_message !== null
        ? { code: row.status_code ?? "unset", message: row.status_message }
        : { code: row.status_code ?? "unset" },
    traceState: row.trace_state,
    attributes: row.otel_attributes ? JSON.parse(row.otel_attributes) : {},
    events: row.events ? JSON.parse(row.events) : [],
    links: row.links ? JSON.parse(row.links) : [],
    droppedAttributesCount: row.dropped_attributes,
    droppedEventsCount: row.dropped_events,
    droppedLinksCount: row.dropped_links,
    resource: row.resource,
  };
}

export type TraceListQuery = {
  app: string;
  environment: string;
  from: number;
  to: number;
  limit: number;
  cursor?: number;
  cursorId?: string;
  service?: string;
  instance?: string;
  kind?: string;
  error?: string;
  boundary?: string;
  captureReason?: string;
  spanKind?: string;
  attributeKey?: string;
  attributeValue?: string;
  rootName?: string;
  minDurationMs?: number;
  status?: string;
} & Partial<Record<(typeof labelKeys)[number], string>>;
