// OTLP/HTTP framing and validation. One insert per export.
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Configuration } from "./config.js";
import type { Credential, OtlpTraces } from "./store.js";
import {
  MonitorError,
  spanV2Schema,
  type AttributeValue,
  type Attributes,
  type Scope,
  type SpanV2,
} from "./protocol.js";
import {
  decodeOtlpSpan,
  scanOtlpTraces,
  type OtlpResource,
  type OtlpScan,
  type OtlpScope,
} from "./otlp-decode.js";
import {
  exportResponse,
  OtlpDecodeError,
  otlpContentTypes,
  otlpEncoding,
  otlpFailure,
  type OtlpEncoding,
} from "./otlp-wire.js";

const gunzipAsync = promisify(gunzip);
export const otlpChunkSpans = 500;

/**
 * A resource attribute as an identity value: characters a PulseRill id does
 * not allow become "-", leading non-alphanumerics are removed and the result
 * is cut to 96 characters (`order service` is the service `order-service`).
 * Empty or absent: undefined.
 */
export function identityValue(value: AttributeValue | undefined) {
  if (typeof value !== "string") return undefined;
  const id = value
    .replace(/[^A-Za-z0-9._:-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 96);
  return id || undefined;
}
type Identity = Scope & { service: string; instance: string };
/** Resource keys that name the identity; a present one is stored canonical. */
const identityKeys = [
  ["service.namespace", "app"],
  ["deployment.environment.name", "environment"],
  ["service.name", "service"],
  ["service.instance.id", "instance"],
] as const;
/**
 * The identity of a resource. app: service.namespace; environment:
 * deployment.environment.name, then deployment.environment; service:
 * service.name; instance: service.instance.id, then k8s.pod.name, then
 * host.name, then "unknown". app and environment fall back to the
 * credential's scope. A missing service.name, or an SDK's default
 * (`unknown_service...`), falls back to a single-service credential's
 * service; a services credential cannot guess it (missing_service_name).
 *
 * The identity is never overwritten by the credential: one that the
 * credential does not cover is refused at admission (scope_denied,
 * source_denied). The stored resource repeats the identity: a present
 * identity key is rewritten to its canonical value (`order service` stored as
 * `order-service`, `unknown_service:node` as the credential's service), so a
 * stored resource never contradicts where its spans are stored (#160).
 */
export function resourceIdentity(
  attributes: Attributes,
  credential: Credential,
): { identity: Identity; attributes: Attributes } | { reason: string } {
  const scope = credential.spec.scopes[0];
  const name = attributes["service.name"];
  const service =
    typeof name === "string" && name.startsWith("unknown_service")
      ? credential.spec.service
      : (identityValue(name) ?? credential.spec.service);
  if (!service) return { reason: "missing_service_name" };
  const identity = {
    app: identityValue(attributes["service.namespace"]) ?? scope.app,
    environment:
      identityValue(attributes["deployment.environment.name"]) ??
      identityValue(attributes["deployment.environment"]) ??
      scope.environment,
    service,
    instance:
      identityValue(attributes["service.instance.id"]) ??
      identityValue(attributes["k8s.pod.name"]) ??
      identityValue(attributes["host.name"]) ??
      "unknown",
  };
  const canonical = { ...attributes };
  for (const [key, field] of identityKeys)
    if (Object.hasOwn(canonical, key)) canonical[key] = identity[field];
  return { identity, attributes: canonical };
}
/** The instrumentation scope, kept as span attributes (scope attributes are not stored). */
const scopeAttributes = ["otel.scope.name", "otel.scope.version"] as const;
function validSpan(
  span: Record<string, unknown> | null,
  scope: OtlpScope,
): SpanV2 | null {
  if (!span) return null;
  const attributes = span.attributes as Attributes;
  [scope.name, scope.version].forEach((value, index) => {
    const key = scopeAttributes[index];
    if (
      value &&
      !Object.hasOwn(attributes, key) &&
      Object.keys(attributes).length < 128
    )
      attributes[key] = value;
  });
  return spanV2Schema.safeParse(span).data ?? null;
}

/** Human-readable details of rejection reasons in partial_success. */
const reasonDetails: Record<string, string> = {
  missing_service_name:
    "the resource has no service.name: set OTEL_SERVICE_NAME (or the service.name resource attribute)",
  scope_denied:
    "service.namespace or deployment.environment.name is not the credential's app and environment",
  source_denied: "the credential may not send traces for the service",
  unknown_source: "the service is not registered",
  source_disabled: "the service is disabled",
  invalid_resource: "the resource could not be decoded",
  invalid_scope: "the instrumentation scope could not be decoded",
  invalid_span: "the span is malformed or outside the protocol v2 limits",
  span_quota: "over HM_MAX_SPANS_PER_SECOND",
  span_window:
    "more spans in one request than HM_MAX_SPANS_PER_SECOND allows in 10 seconds",

};
/** The outcome of one export request, across its chunks. */
class Outcome {
  readonly rejects = new Map<string, number>();
  /** The sources named in a group refusal, per reason (a few, for the message). */
  readonly sources = new Map<string, Set<string>>();
  reject(reason: string, count: number, source?: Identity) {
    if (!count) return;
    this.rejects.set(reason, (this.rejects.get(reason) ?? 0) + count);
    if (source) {
      const names = this.sources.get(reason) ?? new Set<string>();
      if (names.size < 5)
        names.add(`${source.app}/${source.environment}/${source.service}`);
      this.sources.set(reason, names);
    }
  }
  get rejected() {
    return [...this.rejects.values()].reduce((sum, count) => sum + count, 0);
  }
  /** partial_success.error_message: the rejected spans by reason. */
  message(total: number) {
    const reasons = [...this.rejects]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([reason, count]) => {
        const sources = [...(this.sources.get(reason) ?? [])];
        const detail = [reasonDetails[reason], sources.join(", ")]
          .filter(Boolean)
          .join(": ");
        return `${reason} ${count}${detail ? ` (${detail})` : ""}`;
      });
    return `${this.rejected} of ${total} spans rejected: ${reasons.join("; ")}`;
  }
}
type Piece = { resource: OtlpResource; scope: OtlpScope; spans: unknown[] };
/** The request's spans in chunks of at most `size` spans, in request order. */
function* chunks(scan: OtlpScan, size: number) {
  let chunk: Piece[] = [],
    count = 0;
  for (const resource of scan.resources)
    for (const scope of resource.scopes)
      for (let index = 0; index < scope.spans.length; ) {
        const take = Math.min(size - count, scope.spans.length - index);
        chunk.push({
          resource,
          scope,
          spans: scope.spans.slice(index, index + take),
        });
        count += take;
        index += take;
        if (count === size) {
          yield chunk;
          chunk = [];
          count = 0;
        }
      }
  if (chunk.length) yield chunk;
}
export function decodeExport(body: Buffer, encoding: OtlpEncoding, credential: Credential, limit: number) {
  const scan = scanOtlpTraces(body, encoding, limit);
  const outcome = new Outcome();
  const packets: (OtlpTraces & {identity:Identity;invalid:number})[] = [];
  const identities = new Map<
    OtlpResource,
    ReturnType<typeof resourceIdentity>
  >();
  // Never storable by retrying the same request, so not retryable.
  outcome.reject("span_window", scan.excess);
  for (const chunk of chunks(scan, otlpChunkSpans)) {
    const groups = new Map<
      OtlpResource,
      OtlpTraces & { identity: Identity; invalid: number }
    >();
    for (const { resource, scope, spans } of chunk) {
      if (!resource.valid) {
        outcome.reject("invalid_resource", spans.length);
        continue;
      }
      let resolved = identities.get(resource);
      if (!resolved)
        identities.set(
          resource,
          (resolved = resourceIdentity(resource.attributes, credential)),
        );
      if ("reason" in resolved) {
        outcome.reject(resolved.reason, spans.length);
        continue;
      }
      if (!scope.valid) {
        outcome.reject("invalid_scope", spans.length);
        continue;
      }
      let group = groups.get(resource);
      if (!group)
        groups.set(
          resource,
          (group = {
            ...resolved.identity,
            identity: resolved.identity,
            invalid: 0,
            resource: {
              attributes: resolved.attributes,
              droppedAttributesCount: resource.droppedAttributesCount,
            },
            spans: [],
          }),
        );
      for (const source of spans) {
        const span = validSpan(decodeOtlpSpan(scan.encoding, source), scope);
        if (span) group.spans.push(span);
        else group.invalid++;
      }
    }
    packets.push(...groups.values());
  }
  return { packets, outcome, total: scan.spans };
}

/**
 * The body after Content-Encoding (gzip or identity), at most `limit` bytes.
 * Throws an OtlpDecodeError for a body that is not gzip.
 */
export async function decodedBody(
  body: Buffer,
  contentEncoding: string | undefined,
  limit: number,
) {
  const coding = (contentEncoding ?? "").trim().toLowerCase();
  if (coding === "" || coding === "identity") return body;
  if (coding !== "gzip") throw new MonitorError(415, "unsupported_encoding");
  try {
    // Inflation stops at the limit, so a compression bomb costs at most
    // `limit` bytes; it runs on the thread pool, not the storage thread.
    return await gunzipAsync(body, { maxOutputLength: limit });
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE")
      throw new MonitorError(413, "decoded_body_limit");
    throw new OtlpDecodeError("invalid gzip body");
  }
}
/**
 * Registers POST /v1/traces in its own context: a raw body parser, the trace
 * body limit, and failures as google.rpc.Status. The parent's onRequest hook
 * authenticates and rate-limits first, as for every route.
 */
export async function registerOtlp(
  app: FastifyInstance,
  options: {
    ingest: (body:Buffer, encoding:OtlpEncoding, credential:Credential, now:number) => Promise<{rejectedSpans:number; message:string}>;
    config: Configuration;
    authorize: (request: FastifyRequest) => Credential;

    failed: (statusCode: number) => void;
  },
) {
  const { config } = options;
  await app.register(async (otlp) => {
    otlp.removeAllContentTypeParsers();
    otlp.addContentTypeParser(
      "*",
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );
    otlp.setErrorHandler((error, request, reply) => {
      const fastify = (error as { statusCode?: number }).statusCode;
      const [statusCode, code, detail] =
        error instanceof MonitorError
          ? [error.statusCode, error.code]
          : error instanceof OtlpDecodeError
            ? [400, "invalid_otlp", error.message]
            : fastify === 413
              ? [413, "body_limit"]
              : fastify === 415
                ? [415, "unsupported_media_type"]
                : fastify && fastify >= 400 && fastify < 500
                  ? [fastify, "invalid_request"]
                  : [503, "collector_unavailable"];
      options.failed(statusCode);
      const failure = otlpFailure(
        request.headers["content-type"],
        statusCode,
        code,
        detail,
        error instanceof MonitorError ? error.retryAfter : undefined,
      );
      reply.code(failure.statusCode).headers(failure.headers).send(failure.body);
    });
    otlp.post(
      "/v1/traces",
      { bodyLimit: config.otlpDecodedBytes },
      async (request, reply) => {
        // One request is judged at one time (windows, clock skew), however
        // many chunks it takes.
        const now = Date.now();
        const credential = options.authorize(request);
        const encoding = otlpEncoding(request.headers["content-type"]);
        if (!encoding) throw new MonitorError(415, "unsupported_media_type");
        const body = await decodedBody(
          Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
          request.headers["content-encoding"],
          config.otlpDecodedBytes,
        );
        const result = await options.ingest(body, encoding, credential, now);
        return reply
          .code(200)
          .header("content-type", otlpContentTypes[encoding])
          .send(
            exportResponse(
              encoding,
              result.rejectedSpans,
              result.message,
            ),
          );
      },
    );
  });
}
/** The OpenAPI operation of POST /v1/traces (binary bodies are described, not modelled). */
export const otlpOperation = {
  operationId: "post_v1_traces",
  summary: "OTLP/HTTP trace export",
  description:
    "OpenTelemetry OTLP/HTTP ExportTraceServiceRequest (opentelemetry-proto collector/trace/v1). Content-Type application/x-protobuf or application/json (OTLP JSON: lowerCamelCase keys, hex ids, integer enums); Content-Encoding gzip or identity. The response uses the request's Content-Type: 200 ExportTraceServiceResponse (empty on full success, partial_success with rejected_spans and error_message otherwise); every failure is a google.rpc.Status. Spans that cannot be stored (a malformed span, a resource the credential does not cover, a quota) are rejected one by one in partial_success; span quotas are applied per trace. An unavailable or overloaded store returns 503 and Retry-After.",
  security: [{ bearerAuth: [] }],
  "x-credential-role": "ingest",
  parameters: [],
  requestBody: {
    required: true,
    content: Object.fromEntries(
      Object.values(otlpContentTypes).map((type) => [
        type,
        {
          schema: {
            type: type === otlpContentTypes.json ? "object" : "string",
            ...(type === otlpContentTypes.json ? {} : { format: "binary" }),
            description: "ExportTraceServiceRequest",
          },
        },
      ]),
    ),
  },
  responses: Object.fromEntries(
    [
      ["200", "ExportTraceServiceResponse"],
      ["400", "google.rpc.Status: undecodable request"],
      ["401", "google.rpc.Status: missing or invalid credential"],
      ["403", "google.rpc.Status: not an ingest credential"],
      [
        "413",
        "google.rpc.Status: body over HM_MAX_OTLP_DECODED_BYTES, as sent or after decompression",
      ],
      [
        "415",
        "google.rpc.Status: unsupported Content-Type or Content-Encoding",
      ],
      [
        "429",
        "google.rpc.Status: over the request rate, or nothing stored and over an ingest quota; retry after Retry-After",
      ],
      [
        "503",
        "google.rpc.Status: collector or storage unavailable; retry after Retry-After",
      ],
    ].map(([status, description]) => [
      status,
      {
        description,
        content: Object.fromEntries(
          Object.values(otlpContentTypes).map((type) => [
            type,
            {
              schema:
                type === otlpContentTypes.json
                  ? { type: "object" }
                  : { type: "string", format: "binary" },
            },
          ]),
        ),
      },
    ]),
  ),
};
