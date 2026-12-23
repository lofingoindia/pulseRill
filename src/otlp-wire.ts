// OTLP/HTTP wire helpers with no dependencies, so the public network front can
// answer in OTLP's own response format without loading the collector.
//
// Field numbers follow opentelemetry-proto (collector/trace/v1/trace_service.proto)
// and google/rpc/status.proto.

/** The two OTLP/HTTP encodings; the response always uses the request's. */
export type OtlpEncoding = "protobuf" | "json";
export const otlpContentTypes: Record<OtlpEncoding, string> = {
  protobuf: "application/x-protobuf",
  json: "application/json",
};
/** The OTLP encoding a Content-Type header names (parameters ignored), if any. */
export function otlpEncoding(contentType: string | undefined) {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  return type === otlpContentTypes.protobuf
    ? "protobuf"
    : type === otlpContentTypes.json
      ? "json"
      : undefined;
}

/** Thrown for a body that is not a decodable ExportTraceServiceRequest (HTTP 400). */
export class OtlpDecodeError extends Error {}

/** Minimal protobuf reader over one buffer; every read is bounds-checked. */
export class ProtoReader {
  pos: number;
  constructor(
    readonly buf: Buffer,
    start = 0,
    readonly end = buf.length,
  ) {
    this.pos = start;
  }
  done() {
    return this.pos >= this.end;
  }
  /** A varint as a number; exact up to 2^53, larger values are rejected. */
  varint() {
    let result = 0,
      scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new OtlpDecodeError("truncated varint");
      const byte = this.buf[this.pos++];
      result += (byte & 0x7f) * scale;
      if (byte < 0x80) {
        if (result > Number.MAX_SAFE_INTEGER)
          throw new OtlpDecodeError("varint out of range");
        return result;
      }
      scale *= 128;
    }
    throw new OtlpDecodeError("varint too long");
  }
  /** A varint as a bigint (int64 values). */
  varint64() {
    let result = 0n,
      shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new OtlpDecodeError("truncated varint");
      const byte = this.buf[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return BigInt.asIntN(64, result);
      shift += 7n;
    }
    throw new OtlpDecodeError("varint too long");
  }
  tag() {
    // One-byte tags (fields 1-15) are the common case.
    const first = this.pos < this.end ? this.buf[this.pos] : 0x80;
    const tag = first < 0x80 ? (this.pos++, first) : this.varint();
    const field = Math.floor(tag / 8),
      wire = tag & 7;
    if (field === 0) throw new OtlpDecodeError("field number 0");
    return { field, wire };
  }
  /** The bounds of a length-delimited field's payload; advances past it. */
  bytes() {
    const length = this.varint();
    const start = this.pos;
    if (length > this.end - start)
      throw new OtlpDecodeError("truncated length-delimited field");
    this.pos = start + length;
    return { start, end: this.pos };
  }
  /** A nested message reader; advances past it. */
  message() {
    const { start, end } = this.bytes();
    return new ProtoReader(this.buf, start, end);
  }
  string() {
    const { start, end } = this.bytes();
    // Invalid UTF-8 becomes U+FFFD, as the OTLP specification recommends.
    return this.buf.toString("utf8", start, end);
  }
  fixed64() {
    if (this.end - this.pos < 8) throw new OtlpDecodeError("truncated fixed64");
    const value = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return value;
  }
  double() {
    if (this.end - this.pos < 8) throw new OtlpDecodeError("truncated double");
    const value = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return value;
  }
  skip(wire: number) {
    if (wire === 0) this.varint64();
    else if (wire === 1) this.advance(8);
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.advance(4);
    // Groups (3, 4) are not used by any OTLP message.
    else throw new OtlpDecodeError(`unsupported wire type ${wire}`);
  }
  private advance(count: number) {
    if (this.end - this.pos < count) throw new OtlpDecodeError("truncated field");
    this.pos += count;
  }
  /** Throws unless the field has the expected wire type. */
  expect(wire: number, expected: number) {
    if (wire !== expected) throw new OtlpDecodeError("wrong wire type");
  }
}

function varintBytes(value: number) {
  const out: number[] = [];
  while (value >= 0x80) {
    out.push((value % 128) | 0x80);
    value = Math.floor(value / 128);
  }
  out.push(value);
  return out;
}
function lengthDelimited(field: number, payload: Buffer) {
  return Buffer.concat([
    Buffer.from([...varintBytes(field * 8 + 2), ...varintBytes(payload.length)]),
    payload,
  ]);
}
const maxMessageLength = 2048;
/** Messages are developer-facing and short; long ones are cut on a character boundary. */
function shortMessage(message: string) {
  return message.length > maxMessageLength
    ? message.slice(0, maxMessageLength - 1) + "…"
    : message;
}

/**
 * ExportTraceServiceResponse. Without rejected spans the response is empty
 * (full success); with them it carries partial_success { rejected_spans,
 * error_message }.
 */
export function exportResponse(
  encoding: OtlpEncoding,
  rejectedSpans: number,
  errorMessage: string,
) {
  if (encoding === "json")
    return Buffer.from(
      JSON.stringify(
        rejectedSpans
          ? {
              partialSuccess: {
                // int64 is a decimal string in the protobuf JSON mapping.
                rejectedSpans: String(rejectedSpans),
                errorMessage: shortMessage(errorMessage),
              },
            }
          : {},
      ),
    );
  if (!rejectedSpans) return Buffer.alloc(0);
  return lengthDelimited(
    1,
    Buffer.concat([
      Buffer.from([0x08, ...varintBytes(rejectedSpans)]),
      lengthDelimited(2, Buffer.from(shortMessage(errorMessage))),
    ]),
  );
}

/** gRPC status codes for google.rpc.Status.code (informational in OTLP/HTTP). */
function grpcCode(httpStatus: number) {
  switch (httpStatus) {
    case 400:
    case 415:
      return 3; // INVALID_ARGUMENT
    case 401:
      return 16; // UNAUTHENTICATED
    case 403:
      return 7; // PERMISSION_DENIED
    case 404:
      return 5; // NOT_FOUND
    case 413:
    case 429:
      return 8; // RESOURCE_EXHAUSTED
    case 503:
      return 14; // UNAVAILABLE
    default:
      return 13; // INTERNAL
  }
}

/** A google.rpc.Status body for an OTLP failure response (any 4xx or 5xx). */
export function statusBody(
  encoding: OtlpEncoding,
  httpStatus: number,
  message: string,
) {
  const code = grpcCode(httpStatus),
    text = shortMessage(message);
  if (encoding === "json") return Buffer.from(JSON.stringify({ code, message: text }));
  return Buffer.concat([
    Buffer.from([0x08, ...varintBytes(code)]),
    lengthDelimited(2, Buffer.from(text)),
  ]);
}

/**
 * Seconds until the window of a retryable refusal (429, 503) ends: OTLP's,
 * and the per-minute 429s of the native ingest routes (v1 `trace_quota`).
 */
export function otlpRetryAfter(code: string, now = Date.now()) {
  const until = (window: number) =>
    Math.max(1, Math.ceil((window - (now % window)) / 1000));
  switch (code) {
    case "rate_limit":
    case "ingest_quota":
    case "source_ingest_quota":
    case "trace_quota":
      return until(60000);
    case "storage_capacity":
    case "storage_not_started":
      return 1;
    case "storage_pressure":
      return 60;
    default:
      return 5;
  }
}
const failureMessages: Record<string, string> = {
  invalid_otlp: "the body is not a valid OTLP ExportTraceServiceRequest",
  unsupported_media_type:
    "Content-Type must be application/x-protobuf or application/json",
  unsupported_encoding: "Content-Encoding must be gzip or identity",
  body_limit: "the request body exceeds HM_MAX_OTLP_DECODED_BYTES",
  decoded_body_limit:
    "the decompressed body exceeds HM_MAX_OTLP_DECODED_BYTES",
};
/**
 * An OTLP failure response: a google.rpc.Status in the request's encoding
 * (JSON when the request's Content-Type is not an OTLP one), with
 * Retry-After (`retryAfter` seconds, by default the code's window) on the
 * retryable statuses 429 and 503. The message starts with the PulseRill
 * error code.
 */
export function otlpFailure(
  contentType: string | undefined,
  statusCode: number,
  code: string,
  detail?: string,
  retryAfter = otlpRetryAfter(code),
) {
  const encoding = otlpEncoding(contentType) ?? "json";
  const retryable = statusCode === 429 || statusCode === 503;
  return {
    statusCode,
    headers: {
      "content-type": otlpContentTypes[encoding],
      ...(retryable ? { "retry-after": String(retryAfter) } : {}),
    },
    body: statusBody(
      encoding,
      statusCode,
      [code, detail ?? failureMessages[code]].filter(Boolean).join(": "),
    ),
  };
}
/** Whether a request is an OTLP trace export (answered with OTLP failures). */
export const isOtlpExport = (method: string, url: string) =>
  method === "POST" && url.split("?")[0] === "/v1/traces";
