// OTLP/HTTP trace ingest (POST /v1/traces): interoperability with the official
// OpenTelemetry JS SDK and exporters, the status-code matrix, per-span
// rejection in partial_success, resource identity and credential scopes,
// redaction, decompression limits and the protocol v2 changes it brought
// (fractional starts, fetch span names).
import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import {
  context,
  diag,
  DiagLogLevel,
  SpanKind,
  SpanStatusCode,
  trace,
  type HrTime,
} from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter as ProtoExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPTraceExporter as JsonExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  JsonTraceSerializer,
  ProtobufTraceSerializer,
} from "@opentelemetry/otlp-transformer";
import { fixture } from "./fixture.js";
import {
  attrs,
  contentType,
  encode,
  encodings,
  nanos,
  otlpRequest,
  otlpSpan,
  spanId,
  traceId,
  type Encoding,
} from "./otlp-encode.js";
import { createMonitor } from "../src/server.js";
import { createStorageRuntime } from "../src/storage-runtime.js";
import { changeCredential, credentialMetadata } from "../src/management.js";
import { decodeOtlpSpan, scanOtlpTraces } from "../src/otlp-decode.js";
import { ProtoReader } from "../src/otlp-wire.js";
import {
  MonitorError,
  normalizeAttributes,
  normalizeSpanV2,
  redactUrls,
  type SpanV2,
  type TracesBatchV2,
} from "../src/protocol.js";

const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: "test",
  HM_REQUESTS_PER_MINUTE: "1000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
  ...extra,
});
const scopeResource = {
  "service.namespace": "restaurant",
  "deployment.environment.name": "test",
};
const register = (f: ReturnType<typeof fixture>, service: string) =>
  f.store.register({
    ...f.scope,
    service,
    type: "api",
    displayName: service,
    metricNames: ["http.requests"],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
/** An in-process collector with the fixture's sources plus `billing`. */
async function collector(
  extra: Record<string, string> = {},
  mountConsole?: NonNullable<Parameters<typeof createMonitor>[0]>["mountConsole"],
) {
  const f = fixture(env(extra));
  register(f, "billing");
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
    mountConsole,
  });
  const post = (
    body: Buffer | string,
    encoding: Encoding,
    headers: Record<string, string> = {},
    token: string | null = f.ingest.token,
  ) =>
    monitor.app.inject({
      method: "POST",
      url: "/v1/traces",
      headers: {
        "content-type": contentType(encoding),
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...headers,
      },
      payload: body,
    });
  const read = async (path: string, query: Record<string, string> = {}) => {
    const response = await monitor.app.inject({
      url: `${path}?${new URLSearchParams({ ...f.scope, ...query })}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    return { status: response.statusCode, body: response.json() };
  };
  return {
    f,
    monitor,
    post,
    read,
    close: async () => {
      await monitor.close();
      f.destroy();
    },
  };
}
/** The fields of a google.rpc.Status or ExportTraceServiceResponse body. */
function decodeStatus(body: Buffer, encoding: Encoding) {
  if (encoding === "json") return JSON.parse(body.toString()) as { code: number; message: string };
  const r = new ProtoReader(body);
  const status = { code: 0, message: "" };
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1) status.code = r.varint();
    else if (field === 2) status.message = r.string();
    else r.skip(wire);
  }
  return status;
}
function partialSuccess(body: Buffer, encoding: Encoding) {
  if (encoding === "json") {
    const value = JSON.parse(body.toString()).partialSuccess;
    return value
      ? { rejectedSpans: Number(value.rejectedSpans), errorMessage: value.errorMessage as string }
      : null;
  }
  const response = ProtobufTraceSerializer.deserializeResponse(body);
  const value = response.partialSuccess;
  return value
    ? { rejectedSpans: Number(value.rejectedSpans), errorMessage: value.errorMessage ?? "" }
    : null;
}
/** Epoch ms of an SDK time at the microsecond precision the collector keeps. */
const millis = ([seconds, nanoseconds]: HrTime) =>
  Number(BigInt(seconds) * 1000000n + BigInt(Math.floor(nanoseconds / 1000))) / 1000;

test("a successful export logs no warning", async (t) => {
  // A second async onSend hook, as the storage worker adds in production: the
  // response is then still being sent when the route handler ends.
  const c = await collector({}, async (app) => {
    app.addHook("onSend", async (_request, _reply, payload) => payload);
  });
  try {
    // Without a logger every request logs through the app's own log object.
    const warn = t.mock.method(c.monitor.app.log, "warn");
    for (const encoding of encodings) {
      const response = await c.post(
        encode(
          otlpRequest([
            {
              resource: { ...scopeResource, "service.name": "api" },
              spans: [otlpSpan(Date.now())],
            },
          ]),
          encoding,
        ),
        encoding,
      );
      assert.equal(response.statusCode, 200, response.body);
    }
    assert.deepEqual(
      warn.mock.calls.map((call) => call.arguments),
      [],
    );
  } finally {
    await c.close();
  }
});

test("official OpenTelemetry JS exporters (protobuf, gzip protobuf, JSON) are stored and readable through the trace API", async () => {
  const f = fixture(env());
  f.store.close();
  const runtime = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
  });
  const warnings: string[] = [];
  diag.setLogger(
    {
      error: (...args) => warnings.push(args.join(" ")),
      warn: (...args) => warnings.push(args.join(" ")),
      info: () => {},
      debug: () => {},
      verbose: () => {},
    },
    DiagLogLevel.WARN,
  );
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const config = {
      url: endpoint + "/v1/traces",
      headers: { authorization: "Bearer " + f.ingest.token },
    };
    const exporters: [string, SpanExporter][] = [
      ["protobuf", new ProtoExporter(config)],
      // CompressionAlgorithm.GZIP
      ["protobuf+gzip", new ProtoExporter({ ...config, compression: "gzip" as never })],
      ["json", new JsonExporter(config)],
    ];
    for (const [label, exporter] of exporters) {
      const results: number[] = [];
      const finished = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        resource: resourceFromAttributes({
          ...scopeResource,
          "service.name": "api",
          "service.instance.id": "web-1",
          "telemetry.sdk.language": "nodejs",
        }),
        spanProcessors: [
          // What the runbook recommends: batched exports, not one per span.
          new BatchSpanProcessor({
            export: (spans, done) =>
              exporter.export(spans, (result) => {
                results.push(result.code);
                done(result);
              }),
            shutdown: () => exporter.shutdown(),
          }),
          new SimpleSpanProcessor(finished),
        ],
      });
      const tracer = provider.getTracer("orders-instrumentation", "1.2.3");
      const linked = { traceId: traceId(), spanId: spanId(), traceFlags: 1 };
      const root = tracer.startSpan("GET /orders/:id", {
        kind: SpanKind.SERVER,
        attributes: {
          "http.route": "/orders/:id",
          "http.request.method": "GET",
          "http.request.header.cookie": ["session=secret-cookie"],
        },
      });
      const parent = trace.setSpan(context.active(), root);
      const url = "https://user:pw@payments.example/charge?token=abc&x=1";
      const fetch = tracer.startSpan(
        `fetch GET ${url}`,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "url.full": url,
            "http.request.method": "GET",
            "http.request.header.authorization": ["Bearer secret-value"],
          },
          links: [{ context: linked, attributes: { "link.reason": "follows" } }],
        },
        parent,
      );
      fetch.addEvent("retry", { attempt: 2 });
      fetch.end();
      const db = tracer.startSpan(
        "SELECT orders",
        {
          kind: SpanKind.CLIENT,
          attributes: { "db.system.name": "postgres", "db.operation.name": "SELECT" },
        },
        parent,
      );
      db.recordException(Object.assign(new Error("connection reset"), { name: "ResetError" }));
      db.setStatus({ code: SpanStatusCode.ERROR, message: "connection reset" });
      db.end();
      root.end();
      await provider.forceFlush();
      const sent = new Map(finished.getFinishedSpans().map((s) => [s.name, s]));
      await provider.shutdown();
      assert.deepEqual(results, [0], `${label}: one successful export`);
      const id = root.spanContext().traceId;
      const read = async (path: string) => {
        const response = await fetch_(`${endpoint}${path}?${new URLSearchParams(f.scope)}`, {
          headers: { authorization: "Bearer " + f.read.token },
        });
        assert.equal(response.status, 200, `${label} ${path}`);
        return (await response.json()).data;
      };
      const list = await read("/v1/traces");
      const summary = list.find((item: { id: string }) => item.id === id);
      assert.ok(summary, `${label}: trace listed`);
      assert.equal(summary.spans, 3);
      assert.equal(summary.rootName, "GET /orders/:id");
      assert.deepEqual(summary.services, ["api"]);
      assert.equal(summary.errors, 1);
      const spans = (await read(`/v1/traces/${id}`)).spans as {
        name: string;
        [key: string]: any;
      }[];
      const byName = new Map(spans.map((s) => [s.name, s]));
      assert.deepEqual([...byName.keys()].sort(), ["GET /orders/:id", "GET payments.example", "SELECT orders"]);
      for (const [name, original] of [
        ["GET /orders/:id", "GET /orders/:id"],
        ["GET payments.example", `fetch GET ${url}`],
        ["SELECT orders", "SELECT orders"],
      ]) {
        const stored = byName.get(name)!,
          span = sent.get(original)!;
        assert.equal(stored.id, span.spanContext().spanId);
        assert.equal(stored.service, "api");
        assert.equal(stored.instance, "web-1");
        // Sub-millisecond starts and nanosecond-exact durations are kept.
        assert.equal(stored.start, millis(span.startTime), `${label} ${name} start`);
        assert.equal(
          stored.duration,
          Number(
            (BigInt(span.endTime[0]) - BigInt(span.startTime[0])) * 1000000000n +
              BigInt(span.endTime[1] - span.startTime[1]),
          ) / 1e6,
        );
        assert.equal(stored.otel.attributes["otel.scope.name"], "orders-instrumentation");
        assert.equal(stored.otel.attributes["otel.scope.version"], "1.2.3");
      }
      const rootSpan = byName.get("GET /orders/:id")!;
      assert.equal(rootSpan.parent, null);
      assert.equal(rootSpan.otel.kind, "server");
      assert.deepEqual(rootSpan.attributes, { method: "GET", route: "/orders/:id" });
      assert.deepEqual(rootSpan.otel.attributes["http.request.header.cookie"], ["[REDACTED]"]);
      const fetchSpan = byName.get("GET payments.example")!;
      assert.equal(fetchSpan.parent, rootSpan.id);
      assert.equal(fetchSpan.kind, "client");
      assert.equal(
        fetchSpan.otel.attributes["pulserill.original_name"],
        "fetch GET https://[REDACTED]@payments.example/charge?token=[REDACTED]&x=1",
      );
      assert.equal(
        fetchSpan.otel.attributes["url.full"],
        "https://[REDACTED]@payments.example/charge?token=[REDACTED]&x=1",
      );
      assert.deepEqual(fetchSpan.otel.attributes["http.request.header.authorization"], ["[REDACTED]"]);
      assert.deepEqual(
        fetchSpan.otel.events.map((e: { name: string; attributes: unknown }) => [e.name, e.attributes]),
        [["retry", { attempt: 2 }]],
      );
      assert.deepEqual(fetchSpan.otel.links, [
        {
          traceId: linked.traceId,
          spanId: linked.spanId,
          attributes: { "link.reason": "follows" },
          droppedAttributesCount: 0,
        },
      ]);
      const dbSpan = byName.get("SELECT orders")!;
      assert.equal(dbSpan.kind, "database");
      assert.equal(dbSpan.error, "failed");
      assert.deepEqual(dbSpan.otel.status, { code: "error", message: "connection reset" });
      // The engine label maps the synonym; the attribute is stored as sent.
      assert.deepEqual(dbSpan.attributes, { engine: "postgresql", operation: "SELECT" });
      assert.equal(dbSpan.otel.attributes["db.system.name"], "postgres");
      const exception = dbSpan.otel.events.find((e: { name: string }) => e.name === "exception");
      assert.equal(exception.attributes["exception.type"], "ResetError");
      assert.equal(exception.attributes["exception.message"], "connection reset");
    }
    assert.deepEqual(warnings, [], "no partial success or undecodable response");
  } finally {
    diag.disable();
    await runtime.close();
    f.destroy();
  }
});
const fetch_ = globalThis.fetch;

test("the official serializer's protobuf and JSON encodings decode to the same v2 spans", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ "service.name": "api", "process.pid": 7 }),
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const tracer = provider.getTracer("parity", "0.1.0");
  for (let i = 0; i < 50; i++) {
    const span = tracer.startSpan(`op ${i}`, {
      kind: (i % 5) as SpanKind,
      attributes: {
        s: "x".repeat(i * 50),
        n: i,
        d: i + 0.25,
        b: i % 2 === 0,
        a: ["a", "b"],
        big: Number.MAX_SAFE_INTEGER - i,
      },
      links: i % 7 === 0 ? [{ context: { traceId: traceId(), spanId: spanId(), traceFlags: 1 } }] : [],
    });
    if (i % 3 === 0) span.addEvent("event", { k: "v" });
    if (i % 4 === 0) span.setStatus({ code: SpanStatusCode.ERROR, message: "bad" });
    span.end();
  }
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans() as ReadableSpan[];
  const decode = (body: Buffer, encoding: Encoding) => {
    const scan = scanOtlpTraces(body, encoding, 1000);
    return {
      spans: scan.spans,
      resources: scan.resources.map((resource) => ({
        ...resource,
        scopes: resource.scopes.map((scope) => ({
          ...scope,
          spans: scope.spans.map((span) => decodeOtlpSpan(encoding, span)),
        })),
      })),
    };
  };
  const protobuf = decode(
    Buffer.from(ProtobufTraceSerializer.serializeRequest(spans)!),
    "protobuf",
  );
  const json = decode(
    Buffer.from(JsonTraceSerializer.serializeRequest(spans)!),
    "json",
  );
  assert.equal(protobuf.spans, 50);
  assert.deepEqual(json, protobuf);
  const first = protobuf.resources[0].scopes[0].spans[0]!;
  assert.equal(first.start, millis(spans[0].startTime));
  assert.deepEqual(protobuf.resources[0].attributes, { "service.name": "api", "process.pid": 7 });
  await provider.shutdown();
});

test("status codes follow OTLP/HTTP: Status bodies in the request encoding, retryable 429/503 with Retry-After", async () => {
  const c = await collector({ HM_MAX_SPANS_PER_SECOND: "100" });
  try {
    const now = Date.now();
    const valid = (n = 1) =>
      otlpRequest([
        {
          resource: { ...scopeResource, "service.name": "api" },
          spans: Array.from({ length: n }, () => otlpSpan(now)),
        },
      ]);
    for (const encoding of encodings) {
      const expectStatus = async (
        response: Awaited<ReturnType<typeof c.post>>,
        status: number,
        code: string,
      ) => {
        assert.equal(response.statusCode, status, `${encoding} ${code}: ${response.body}`);
        assert.equal(response.headers["content-type"], contentType(encoding));
        const body = decodeStatus(response.rawPayload, encoding);
        assert.ok(body.message.startsWith(code), `${encoding}: ${body.message}`);
        assert.equal(
          response.headers["retry-after"] !== undefined,
          status === 429 || status === 503,
          `${code} Retry-After`,
        );
        return body;
      };
      // An empty request is a full success.
      const empty = await c.post(encoding === "json" ? "{}" : Buffer.alloc(0), encoding);
      assert.equal(empty.statusCode, 200);
      assert.equal(empty.headers["content-type"], contentType(encoding));
      assert.equal(partialSuccess(empty.rawPayload, encoding), null);
      const ok = await c.post(encode(valid(), encoding), encoding);
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.rawPayload.length, encoding === "json" ? 2 : 0);
      const gzipped = await c.post(gzipSync(encode(valid(), encoding)), encoding, {
        "content-encoding": "gzip",
      });
      assert.equal(gzipped.statusCode, 200);
      assert.equal(partialSuccess(gzipped.rawPayload, encoding), null);
      assert.equal(
        (await expectStatus(await c.post(Buffer.from([0x0a, 0xff]), encoding), 400, "invalid_otlp")).code,
        3,
      );
      await expectStatus(
        await c.post(Buffer.from("not gzip"), encoding, { "content-encoding": "gzip" }),
        400,
        "invalid_otlp",
      );
      if (encoding === "json") {
        await expectStatus(await c.post('{"resourceSpans":5}', encoding), 400, "invalid_otlp");
        await expectStatus(await c.post("{", encoding), 400, "invalid_otlp");
      }
      assert.equal(
        (await expectStatus(await c.post(encode(valid(), encoding), encoding, {}, null), 401, "unauthorized")).code,
        16,
      );
      await expectStatus(
        await c.post(encode(valid(), encoding), encoding, {}, "hm_" + "a".repeat(24) + "." + "A".repeat(43)),
        401,
        "unauthorized",
      );
      assert.equal(
        (await expectStatus(await c.post(encode(valid(), encoding), encoding, {}, c.f.read.token), 403, "credential_scope_denied")).code,
        7,
      );
      await expectStatus(
        await c.post(encode(valid(), encoding), encoding, { "content-encoding": "br" }),
        415,
        "unsupported_encoding",
      );
      // The OTLP limit is on the decoded size, compressed or not: a body over
      // HM_MAX_TRACE_BODY_BYTES reaches the decoder (zeros are not OTLP).
      assert.ok(c.f.config.otlpDecodedBytes > c.f.config.traceBodyBytes);
      await expectStatus(
        await c.post(Buffer.alloc(c.f.config.traceBodyBytes + 1), encoding),
        400,
        "invalid_otlp",
      );
      await expectStatus(
        await c.post(Buffer.alloc(c.f.config.otlpDecodedBytes + 1), encoding),
        413,
        "body_limit",
      );
    }
    // Unsupported content types are answered in JSON.
    const text = await c.post("x", "json", { "content-type": "text/plain" });
    assert.equal(text.statusCode, 415);
    assert.equal(text.headers["content-type"], "application/json");
    assert.match(text.json().message, /^unsupported_media_type/);
    // The span window: past it new traces are refused whole in
    // partial_success, never with a retryable 429, even when nothing of the
    // request is stored (#181): a replay could only store fragments (a
    // window boundary between two requests only adds room, so at most one
    // more round).
    let refused;
    for (let i = 0; i < 8 && !refused; i++) {
      const response = await c.post(encode(valid(400), "protobuf"), "protobuf");
      assert.equal(response.statusCode, 200);
      if (partialSuccess(response.rawPayload, "protobuf")?.rejectedSpans === 400)
        refused = response;
    }
    assert.ok(refused, "span window refusal");
    assert.match(
      partialSuccess(refused.rawPayload, "protobuf")!.errorMessage,
      /^400 of 400 spans rejected: span_quota 400 \(over HM_MAX_SPANS_PER_SECOND\)$/,
    );
    assert.equal(refused.headers["retry-after"], undefined);
    // Storage pressure is 503 with Retry-After.
    const ensure = c.f.store.ensureStorage;
    c.f.store.ensureStorage = () => {
      throw new MonitorError(503, "storage_pressure");
    };
    try {
      const response = await c.post(encode(valid(), "json"), "json");
      assert.equal(response.statusCode, 503);
      assert.equal(response.headers["retry-after"], "60");
      assert.deepEqual(response.json(), {
        code: 14,
        message: "storage_pressure: 1 of 1 spans rejected: storage_pressure 1",
      });
    } finally {
      c.f.store.ensureStorage = ensure;
    }
  } finally {
    await c.close();
  }
});

test("per-credential rate limiting answers OTLP exports with a Status and Retry-After", async () => {
  const c = await collector({ HM_REQUESTS_PER_MINUTE: "10" });
  try {
    const statuses: number[] = [];
    let last;
    for (let i = 0; i < 11; i++) {
      last = await c.post("{}", "json");
      statuses.push(last.statusCode);
    }
    assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
    assert.deepEqual(last!.json(), { code: 8, message: "rate_limit" });
    const retry = Number(last!.headers["retry-after"]);
    assert.ok(retry >= 1 && retry <= 60);
  } finally {
    await c.close();
  }
});

/** `count` spans in traces of 100, as a batching exporter sends them. */
const traced = (count: number, now: number) => {
  let trace = "";
  return Array.from({ length: count }, (_, index) => {
    if (index % 100 === 0) trace = traceId();
    return otlpSpan(now, { traceId: trace });
  });
};
test("#165: a large export is stored in chunks, and reads are answered between them", async () => {
  const c = await collector();
  try {
    const now = Date.now(),
      total = 8000;
    const body = encode(
      otlpRequest([
        {
          resource: { ...scopeResource, "service.name": "api" },
          spans: traced(total, now),
        },
      ]),
      "protobuf",
    );
    const stored = () =>
      c.f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count;
    let finished = false;
    const exported = c.post(body, "protobuf").then((response) => {
      finished = true;
      return response;
    });
    // Before #165 the export was one commit: nothing, then everything.
    let partial = 0;
    while (!finished && (partial = stored()) === 0)
      await new Promise((resolve) => setImmediate(resolve));
    assert.ok(partial > 0 && partial < total, `${partial} of ${total} stored mid-export`);
    const read = await c.read("/v1/traces", { limit: "1" });
    assert.equal(read.status, 200);
    assert.equal(finished, false, "the read was answered while the export was still running");
    const response = await exported;
    assert.equal(response.statusCode, 200);
    assert.equal(partialSuccess(response.rawPayload, "protobuf"), null);
    assert.equal(stored(), total);
  } finally {
    await c.close();
  }
});

test("#165: the network front runs at most two OTLP exports at once; reads are answered meanwhile, and every answer is an OTLP response", async () => {
  const f = fixture(env());
  register(f, "billing");
  const token = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" }).token;
  f.store.close();
  const runtime = await createStorageRuntime({ config: f.config, timers: false, background: false });
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const now = Date.now();
    const exports = Array.from({ length: 4 }, (_, index) =>
      fetch_(endpoint + "/v1/traces", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/x-protobuf" },
        body: encode(
          otlpRequest([
            {
              resource: { ...scopeResource, "service.name": index % 2 ? "billing" : "api", "service.instance.id": `pod-${index}` },
              spans: traced(4000, now),
            },
          ]),
          "protobuf",
        ),
      }),
    );
    const read = await fetch_(`${endpoint}/v1/traces?${new URLSearchParams({ ...f.scope, limit: "1" })}`, {
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(read.status, 200);
    const statuses: number[] = [];
    for (const response of await Promise.all(exports)) {
      statuses.push(response.status);
      assert.equal(response.headers.get("content-type"), "application/x-protobuf");
      const body = Buffer.from(await response.arrayBuffer());
      if (response.status === 200) assert.equal(body.length, 0);
      else {
        // Waiting behind the two running exports past the front's queue deadline.
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("retry-after"), "1");
        assert.deepEqual(decodeStatus(body, "protobuf"), { code: 14, message: "storage_capacity" });
      }
    }
    assert.ok(statuses.filter((status) => status === 200).length >= 2, String(statuses));
    const snapshot = await runtime.snapshot();
    // Both slots were used and never more: four exports arrived together.
    assert.equal(snapshot.execution.otlpPeak, 2);
    assert.equal(snapshot.execution.unknown, 0, "no export outlived the front's deadline");
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test("the network front refuses an oversized OTLP body with 413 before the storage owner, as a Status", async () => {
  const f = fixture(env());
  f.store.close();
  const runtime = await createStorageRuntime({ config: f.config, timers: false, background: false });
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    for (const encoding of encodings) {
      // 20 MB, past every configurable trace body limit.
      const response = await fetch_(endpoint + "/v1/traces", {
        method: "POST",
        headers: { authorization: "Bearer " + f.ingest.token, "content-type": contentType(encoding) },
        body: Buffer.alloc(20 * 1024 * 1024),
      });
      assert.equal(response.status, 413);
      assert.equal(response.headers.get("content-type"), contentType(encoding));
      const status = decodeStatus(Buffer.from(await response.arrayBuffer()), encoding);
      assert.deepEqual(status, {
        code: 8,
        message: "body_limit: the request body exceeds HM_MAX_OTLP_DECODED_BYTES",
      });
      // Closing here can reach a reverse proxy as a reset, and its client as a 502.
      assert.notEqual(response.headers.get("connection"), "close");
    }
    assert.equal((await runtime.snapshot()).execution.rejected, 0, "never queued");
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test("a refused upload that stops, or never ends, is closed in bounded time and bytes", async () => {
  const f = fixture(env());
  f.store.close();
  const runtime = await createStorageRuntime({ config: f.config, timers: false, background: false });
  try {
    const { port } = new URL(await runtime.app.listen({ host: "127.0.0.1", port: 0 }));
    const upload = (length: string, chunk?: Buffer) =>
      new Promise<{ answer: string; ms: number; sent: number }>((resolve) => {
        const started = Date.now();
        let answer = "";
        const socket = connect(Number(port), "127.0.0.1");
        const send = () => {
          while (chunk && socket.writable && socket.write(chunk));
        };
        socket.on("data", (data) => (answer += data));
        socket.on("error", () => {});
        socket.on("drain", send);
        socket.on("close", () => resolve({ answer, ms: Date.now() - started, sent: socket.bytesWritten }));
        socket.write(`POST /v1/traces HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n${length}\r\n\r\n`);
        send();
      });
    const stalled = await upload("content-length: 20000000");
    assert.match(stalled.answer, /^HTTP\/1\.1 413 /);
    assert.ok(stalled.ms > 4000 && stalled.ms < 9000, `closed after ${stalled.ms} ms`);
    const data = Buffer.alloc(65536, 32);
    const endless = await upload("transfer-encoding: chunked", Buffer.concat([Buffer.from("10000\r\n"), data, Buffer.from("\r\n")]));
    assert.ok(endless.ms < 9000, `closed after ${endless.ms} ms`);
    assert.ok(endless.sent < 64 * 1024 ** 2, `${endless.sent} bytes`);
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test("a gzip bomb is refused with 413 once inflation reaches the decoded cap", async () => {
  const c = await collector({ HM_MAX_OTLP_DECODED_BYTES: String(4 * 1024 * 1024) });
  try {
    // 256 MiB of zeros compresses to ~255 KiB, inside the 1 MiB wire limit.
    const bomb = gzipSync(Buffer.alloc(256 * 1024 * 1024), { level: 9 });
    assert.ok(bomb.length < c.f.config.traceBodyBytes);
    const before = process.memoryUsage().rss;
    for (const encoding of encodings) {
      const response = await c.post(bomb, encoding, { "content-encoding": "gzip" });
      assert.equal(response.statusCode, 413);
      assert.match(decodeStatus(response.rawPayload, encoding).message, /^decoded_body_limit/);
    }
    assert.ok(
      process.memoryUsage().rss - before < 64 * 1024 * 1024,
      "inflation stopped near the cap",
    );
    // At the cap exactly, a valid request still inflates and is accepted.
    const now = Date.now();
    const request = otlpRequest([
      {
        resource: { ...scopeResource, "service.name": "api" },
        spans: [otlpSpan(now, { attributes: attrs({ pad: "p".repeat(2000) }) })],
      },
    ]);
    const response = await c.post(gzipSync(encode(request, "protobuf")), "protobuf", {
      "content-encoding": "gzip",
    });
    assert.equal(response.statusCode, 200);
  } finally {
    await c.close();
  }
});

test("#164: a batch over the span window stores what fits and reports the rest in partial_success, also when nothing fits (#181)", async () => {
  for (const encoding of encodings) {
    // A 1000-span window (100 spans/s * 10 s).
    const c = await collector({ HM_MAX_SPANS_PER_SECOND: "100" });
    try {
      const now = Date.now();
      const batch = (n: number) =>
        encode(
          otlpRequest([
            {
              resource: { ...scopeResource, "service.name": "api" },
              spans: Array.from({ length: n }, () => otlpSpan(now)),
            },
          ]),
          encoding,
        );
      // Before #164 this was 413 for the whole request (not retryable: lost).
      const first = await c.post(batch(1500), encoding);
      assert.equal(first.statusCode, 200, first.body);
      const partial = partialSuccess(first.rawPayload, encoding)!;
      assert.equal(partial.rejectedSpans, 500);
      assert.match(partial.errorMessage, /^500 of 1500 spans rejected: span_window 500 \(/);
      const stored = () =>
        c.f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count;
      assert.equal(stored(), 1000);
      // The window is full: the next request's new traces are refused whole
      // in partial_success, not with a 429 the exporter would retry.
      const second = await c.post(batch(10), encoding);
      assert.equal(second.statusCode, 200, second.body);
      if (stored() === 1000) {
        const refused = partialSuccess(second.rawPayload, encoding)!;
        assert.equal(refused.rejectedSpans, 10);
        assert.match(refused.errorMessage, /^10 of 10 spans rejected: span_quota 10/);
        assert.equal(second.headers["retry-after"], undefined);
      } // else a new 10-second window began between the two requests.
      // 413 is for bytes only.
      const big = await c.post(Buffer.alloc(c.f.config.otlpDecodedBytes + 1), encoding);
      assert.equal(big.statusCode, 413);
    } finally {
      await c.close();
    }
  }
});

test("#164: 8192 spans (an OpenTelemetry Collector batch) with the default limits are stored whole", async () => {
  const c = await collector();
  try {
    const now = Date.now();
    // 64 traces of 128 spans: a root and its children, as a Collector batches them.
    const spans = Array.from({ length: 64 }, () => {
      const trace = traceId(),
        root = spanId();
      return [
        otlpSpan(now, { traceId: trace, spanId: root }),
        ...Array.from({ length: 127 }, () =>
          otlpSpan(now, { traceId: trace, parentSpanId: root }),
        ),
      ];
    }).flat();
    const body = gzipSync(
      encode(
        otlpRequest([
          { resource: { ...scopeResource, "service.name": "api" }, spans: spans.slice(0, 4096) },
          { resource: { ...scopeResource, "service.name": "billing" }, spans: spans.slice(4096) },
        ]),
        "protobuf",
      ),
    );
    // A Collector forwards many services with one services token.
    const token = c.f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [c.f.scope],
      services: ["api", "billing"],
    }).token;
    const response = await c.post(body, "protobuf", { "content-encoding": "gzip" }, token);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(partialSuccess(response.rawPayload, "protobuf"), null);
    assert.deepEqual(
      c.f.store.all("SELECT service,COUNT(*) AS spans FROM spans GROUP BY service ORDER BY service"),
      [
        { service: "api", spans: 4096 },
        { service: "billing", spans: 4096 },
      ],
    );
    // One request is one batch for the app and one per source.
    assert.deepEqual(
      c.f.store.all("SELECT service,batches FROM source_ingest_quota ORDER BY service"),
      [
        { service: "api", batches: 1 },
        { service: "billing", batches: 1 },
      ],
    );
  } finally {
    await c.close();
  }
});
function varint(value: number) {
  const out: number[] = [];
  while (value >= 0x80) {
    out.push((value % 128) | 0x80);
    value = Math.floor(value / 128);
  }
  out.push(value);
  return Buffer.from(out);
}

test("partial_success: each invalid or refused span is rejected and counted by reason; the others are stored", async () => {
  for (const encoding of encodings) {
    const c = await collector({ HM_MAX_SPANS: "3" });
    try {
      const now = Date.now();
      const id = traceId();
      const good = (fields: Record<string, unknown> = {}) => otlpSpan(now, fields);
      const valid = [
        good(),
        // 30 s ahead of the collector's clock: within HM_TRACE_CLOCK_SKEW_MS.
        good({ startTimeUnixNano: nanos(now + 29000), endTimeUnixNano: nanos(now + 30000) }),
        // Started 10 minutes ago, ended now: judged by its end.
        good({ startTimeUnixNano: nanos(now - 600000), endTimeUnixNano: nanos(now - 1) }),
        // Ended 6.5 minutes ago: OTLP keeps an hour (#168: a Collector's
        // retry queue after an outage), protocol v2 five minutes.
        good({ startTimeUnixNano: nanos(now - 400000), endTimeUnixNano: nanos(now - 399000) }),
      ];
      const invalid = [
        // Longer than one hour.
        good({ startTimeUnixNano: nanos(now - 3700000), endTimeUnixNano: nanos(now - 1) }),
        // End before start.
        good({ startTimeUnixNano: nanos(now - 10), endTimeUnixNano: nanos(now - 20) }),
        good({ traceId: "0".repeat(32) }),
        good({ spanId: "abcd" }),
        good({ name: "" }),
        good({ kind: 9 }),
        good({ events: [{ timeUnixNano: nanos(now), name: "" }] }),
      ];
      const response = await c.post(
        encode(
          otlpRequest([
            {
              resource: { ...scopeResource, "service.name": "api" },
              spans: [
                ...valid,
                ...invalid,
                good({ startTimeUnixNano: nanos(now + 120000), endTimeUnixNano: nanos(now + 121000) }),
                good({ startTimeUnixNano: nanos(now - 3602000), endTimeUnixNano: nanos(now - 3601000) }),
                // Four spans of one trace: the fourth is over HM_MAX_SPANS=3.
                ...[0, 1, 2, 3].map(() => good({ traceId: id })),
              ],
            },
          ]),
          encoding,
        ),
        encoding,
      );
      assert.equal(response.statusCode, 200, response.body);
      const partial = partialSuccess(response.rawPayload, encoding)!;
      assert.equal(partial.rejectedSpans, invalid.length + 3);
      assert.equal(
        partial.errorMessage,
        `10 of 17 spans rejected: clock_skew 1; invalid_span ${invalid.length} (the span is malformed or outside the protocol v2 limits); too_old 1; trace_span_limit 1`,
      );
      assert.equal(
        c.f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count,
        7,
      );
      // Rejects are recorded per source, like protocol v2's.
      assert.deepEqual(
        c.f.store.all("SELECT reason,spans FROM span_rejects WHERE service='api' ORDER BY reason"),
        [
          { reason: "clock_skew", spans: 1 },
          { reason: "invalid_span", spans: invalid.length },
          { reason: "too_old", spans: 1 },
          { reason: "trace_span_limit", spans: 1 },
        ],
      );
    } finally {
      await c.close();
    }
  }
});

test("a retried export accepts the spans already stored with the same content; other content is span_conflict", async () => {
  const c = await collector();
  try {
    const now = Date.now();
    const spans = [otlpSpan(now), otlpSpan(now)];
    const request = (sent: typeof spans) =>
      encode(otlpRequest([{ resource: { ...scopeResource, "service.name": "api" }, spans: sent }]), "protobuf");
    const count = () => c.f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count;
    assert.equal(partialSuccess((await c.post(request(spans), "protobuf")).rawPayload, "protobuf"), null);
    // The identical request again, and a retry of a request that was stored
    // in part (two spans stored, one new): accepted, nothing stored twice.
    for (const sent of [spans, [...spans, otlpSpan(now)]]) {
      const retry = await c.post(request(sent), "protobuf");
      assert.equal(retry.statusCode, 200);
      assert.equal(partialSuccess(retry.rawPayload, "protobuf"), null);
    }
    assert.equal(count(), 3);
    // The same span id with other content is a conflict, and the stored span stays.
    const changed = await c.post(request([{ ...spans[0], name: "GET /other" }]), "protobuf");
    assert.deepEqual(partialSuccess(changed.rawPayload, "protobuf"), {
      rejectedSpans: 1,
      errorMessage: "1 of 1 spans rejected: span_conflict 1",
    });
    assert.equal(count(), 3);
    assert.equal(
      c.f.store.one<{ name: string }>("SELECT name FROM spans WHERE id=?", spans[0].spanId as string)!.name,
      "GET /orders/:id",
    );
  } finally {
    await c.close();
  }
});

test("resources map to app, environment, service and instance; the credential is checked per resource", async () => {
  const c = await collector();
  try {
    const now = Date.now();
    const all = c.f.store.issue({ role: "ingest", owner: "tests", scopes: [c.f.scope], services: "*" });
    const listed = c.f.store.issue({ role: "ingest", owner: "tests", scopes: [c.f.scope], services: ["billing"] });
    register(c.f, "disabled-one");
    c.f.store.run(
      "UPDATE services SET policy=json_set(policy,'$.enabled',json('false')) WHERE id='disabled-one'",
    );
    const group = (resource: Record<string, unknown>, spans = 1) => ({
      resource,
      spans: Array.from({ length: spans }, () => otlpSpan(now)),
    });
    const request = otlpRequest([
      // Identity from the resource.
      group({ ...scopeResource, "service.name": "api", "service.instance.id": "i-1" }),
      // Everything but the service from the credential; instance from k8s, then host.
      group({ "service.name": "billing", "k8s.pod.name": "billing-7f", "host.name": "node-a" }),
      group({ "service.name": "billing", "deployment.environment": "test", "host.name": "node-a" }),
      // Sanitized: runs of characters an id cannot hold become "-".
      group({ ...scopeResource, "service.name": "disabled one" }, 2),
      // Another app or environment is never covered by a scoped credential.
      group({ "service.namespace": "other", "service.name": "api" }, 3),
      group({ "deployment.environment.name": "production", "service.name": "api" }, 4),
      // Registered nowhere.
      group({ ...scopeResource, "service.name": "ghost" }, 5),
      // An SDK's default service name means "not configured".
      group({ "service.name": "unknown_service:node" }, 6),
    ]);
    const send = async (token: string, encoding: Encoding) => {
      const response = await c.post(encode(request, encoding), encoding, {}, token);
      assert.equal(response.statusCode, 200, response.body);
      return partialSuccess(response.rawPayload, encoding);
    };
    // App-wide token: every registered, enabled service of its scope. A
    // services token cannot guess a missing service.name (#168).
    assert.deepEqual(await send(all.token, "json"), {
      rejectedSpans: 2 + 3 + 4 + 5 + 6,
      errorMessage:
        "20 of 23 spans rejected: " +
        "missing_service_name 6 (the resource has no service.name: set OTEL_SERVICE_NAME (or the service.name resource attribute)); " +
        "scope_denied 7 (service.namespace or deployment.environment.name is not the credential's app and environment: other/test/api, restaurant/production/api); " +
        "source_disabled 2 (the service is disabled: restaurant/test/disabled-one); " +
        "unknown_source 5 (the service is not registered: restaurant/test/ghost)",
    });
    assert.deepEqual(
      c.f.store.all("SELECT service,instance FROM spans ORDER BY service,instance"),
      [
        { service: "api", instance: "i-1" },
        { service: "billing", instance: "billing-7f" },
        { service: "billing", instance: "node-a" },
      ],
    );
    // Listed services only; the single-service fixture token still works (api).
    const fresh = () =>
      otlpRequest([
        group({ ...scopeResource, "service.name": "api" }),
        group({ ...scopeResource, "service.name": "billing" }, 2),
      ]);
    for (const [token, rejected] of [
      [listed.token, 1],
      [c.f.ingest.token, 2],
    ] as const) {
      const response = await c.post(encode(fresh(), "protobuf"), "protobuf", {}, token);
      assert.equal(partialSuccess(response.rawPayload, "protobuf")!.rejectedSpans, rejected);
    }
    // A refused group records nothing, as a refused protocol v2 packet;
    // never a source named by the sender.
    assert.deepEqual(c.f.store.all("SELECT service,reason,spans FROM span_rejects"), []);
  } finally {
    await c.close();
  }
});

test("multi-service credentials: issue rules, metadata, rotation and v1/v2 ingest for any covered service", async () => {
  const c = await collector();
  try {
    const issue = (spec: Record<string, unknown>) => {
      try {
        c.f.store.issue({ role: "ingest", owner: "tests", scopes: [c.f.scope], ...spec });
        return "issued";
      } catch (error) {
        return (error as MonitorError).code;
      }
    };
    assert.equal(issue({ services: "*" }), "issued");
    assert.equal(issue({ services: ["api", "billing"] }), "issued");
    assert.equal(issue({ services: ["api", "nope"] }), "unknown_scope");
    assert.equal(issue({ service: "api", services: "*" }), "credential_services_invalid");
    assert.equal(issue({ role: "read", services: "*" }), "credential_services_invalid");
    assert.equal(issue({}), "ingest_scope_required");
    assert.equal(
      issue({ scopes: [c.f.scope, { app: "restaurant", environment: "other" }], services: "*" }),
      "ingest_scope_required",
    );
    assert.throws(() => c.f.store.issue({ role: "ingest", owner: "tests", scopes: [c.f.scope], services: [] }));
    const listed = c.f.store.issue({ role: "ingest", owner: "tests", scopes: [c.f.scope], services: ["billing"] });
    const credential = c.f.store.authenticate("Bearer " + listed.token);
    // The same coverage rule applies to the JSON ingest routes.
    const now = Date.now();
    const packet = (service: string): TracesBatchV2 => ({
      version: 2,
      ...c.f.scope,
      service,
      instance: "node-1",
      boot: crypto.randomUUID(),
      sequence: 1,
      start: now,
      end: now,
      resource: { attributes: {} },
      spans: [{ traceId: traceId(), spanId: spanId(), name: "op", kind: "internal", start: now - 10, durationMs: 1 }],
    });
    assert.equal(c.f.store.ingestTraces(packet("billing"), credential, now).rejectedSpans, 0);
    assert.throws(() => c.f.store.ingestTraces(packet("api"), credential, now), /source_denied/);
    const metadata = credentialMetadata(c.f.store, c.f.scope).credentials.find(
      (item) => item.id === credential.id,
    )!;
    assert.deepEqual(metadata.services, ["billing"]);
    assert.equal("service" in metadata, false);
    // Online management can rotate and disable a multi-service credential.
    const admin = c.f.store.authenticate(
      "Bearer " +
        c.f.store.issue({ role: "admin", owner: "tests", scopes: [c.f.scope], provisioning: true }).token,
    );
    const actor = () => ({ actor: "operator", nonce: randomBytes(16).toString("hex") });
    const revision = (id: string) =>
      c.f.store.one<{ revision: number }>("SELECT revision FROM credentials WHERE id=?", id)!.revision;
    const rotated = changeCredential(
      c.f.store,
      admin,
      { action: "rotate", ...c.f.scope, id: credential.id, revision: revision(credential.id), overlapSeconds: 0, reason: "Approved collector token rotation" },
      actor(),
    );
    assert.ok(rotated.token);
    assert.deepEqual(rotated.credential.services, ["billing"]);
    assert.throws(() => c.f.store.authenticate("Bearer " + listed.token), /unauthorized/);
    const disabled = changeCredential(
      c.f.store,
      admin,
      { action: "disable", ...c.f.scope, id: rotated.credential.id, revision: revision(rotated.credential.id), reason: "Approved collector token pause" },
      actor(),
    );
    assert.equal(disabled.credential.active, false);
  } finally {
    await c.close();
  }
});

test("many values over their limit are redacted once, like a protocol v2 span's, in bounded time", () => {
  const length = 2100;
  const list = (text: string) => ({ kvlistValue: { values: [{ key: "t", value: { stringValue: text } }] } });
  const source = (value: object) => ({
    ...otlpSpan(Date.now()),
    status: { code: 2, message: "m".repeat(length) },
    attributes: Array.from({ length: 128 }, (_, index) => ({ key: "k" + index, value })),
  });
  // Each pattern finds as many candidates as it can.
  for (const part of ["-a b ", '"a":1,', "a=1&"]) {
    const text = ("x://h?" + part.repeat(length)).slice(0, length);
    for (const [name, value] of Object.entries({ text: { stringValue: text }, list: list(text) })) {
      const start = process.cpuUsage();
      for (let index = 0; index < 15; index++) {
        const span = decodeOtlpSpan("json", source(value)) as SpanV2;
        // Left whole: normalizeSpanV2 redacts and cuts it, and need not do so
        // twice. Of a list only the items are cut before, not its JSON text.
        const decoded = span.attributes!.k0 as string;
        assert.ok(name === "text" ? decoded === text : decoded.length > 2048);
        assert.equal(span.status!.message!.length, length);
        const stored = normalizeSpanV2(span);
        assert.ok((stored.attributes.k127 as string).length <= 2048);
        assert.equal(stored.status.message!.length, 256);
      }
      const { user, system } = process.cpuUsage(start);
      assert.ok(user + system < 5e6, `${name} ${part}: ${user + system} microseconds of CPU`);
    }
  }
});

test("a resource's long values are redacted and cut when it is decoded, not for every chunk of its spans", () => {
  const long = "x://u:S3CRET@db " + "a".repeat(3000);
  const body = otlpRequest([
    {
      // An identity key, so its id is taken from the redacted value too.
      resource: { "service.name": "api", "service.instance.id": long, text: long, list: [long] },
      spans: [otlpSpan(Date.now())],
    },
  ]);
  for (const encoding of encodings) {
    const [{ attributes }] = scanOtlpTraces(encode(body, encoding), encoding, 1).resources;
    assert.equal(attributes["service.name"], "api");
    for (const key of ["service.instance.id", "text", "list"]) {
      assert.equal(String(attributes[key]).length, 2048, `${encoding} ${key}`);
      assert.doesNotMatch(String(attributes[key]), /S3CRET/);
    }
  }
});

test("secrets are redacted before storage, for OTLP and protocol v2 spans alike", async () => {
  // The documented key list matches the last key segment, any case, "-" as "_".
  const { attributes } = normalizeAttributes({
    "http.request.header.authorization": ["Bearer a"],
    "http.request.header.proxy-authorization": ["Basic b"],
    "http.request.header.cookie": ["c=1"],
    "http.response.header.set-cookie": ["d=2", "e=3"],
    "rpc.grpc.request.metadata.x-api-key": ["k"],
    "db.password": "p",
    "app.Client_Secret": "s",
    "token": 42,
    "gen_ai.usage.input_tokens": 12,
    "http.request.header.content-type": ["application/json"],
    "url.full": "https://u:p@h.example/p?Token=1&ok=2&X-Amz-Signature=3#access_token=4&state=5",
    "http.url": "http://h.example/p?api_key=1",
    "http.target": "/p?password=1&q=2",
    "url.query": "sig=1&page=2",
    "url.path": "/token/1",
    // #29: a key that ends in a credential name, and credentials in values
    // under any key (one matcher for storage, API and Console).
    "app.db_password": "p",
    "http.request.header.x-auth-token": ["t"],
    "gen_ai.prompt.tokens": 3,
    "error.detail": "upstream sent Authorization: Bearer abcdefgh12345678 back",
    "session.jwt": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
    "process.command_args": ["node", "app.js", "--db-password=hunter2", "--port=3000"],
    "db.connection_string": "postgres://app:pw@db.example:5432/orders?sslmode=require",
  });
  assert.deepEqual(attributes, {
    "http.request.header.authorization": ["[REDACTED]"],
    "http.request.header.proxy-authorization": ["[REDACTED]"],
    "http.request.header.cookie": ["[REDACTED]"],
    "http.response.header.set-cookie": ["[REDACTED]", "[REDACTED]"],
    "rpc.grpc.request.metadata.x-api-key": ["[REDACTED]"],
    "db.password": "[REDACTED]",
    "app.Client_Secret": "[REDACTED]",
    "token": "[REDACTED]",
    "gen_ai.usage.input_tokens": 12,
    "http.request.header.content-type": ["application/json"],
    "url.full":
      "https://[REDACTED]@h.example/p?Token=[REDACTED]&ok=2&X-Amz-Signature=[REDACTED]#access_token=[REDACTED]&state=5",
    "http.url": "http://h.example/p?api_key=[REDACTED]",
    "http.target": "/p?password=[REDACTED]&q=2",
    "url.query": "sig=[REDACTED]&page=2",
    "url.path": "/token/1",
    "app.db_password": "[REDACTED]",
    "http.request.header.x-auth-token": ["[REDACTED]"],
    "gen_ai.prompt.tokens": 3,
    "error.detail": "upstream sent Authorization: Bearer [REDACTED] back",
    "session.jwt": "[REDACTED]",
    "process.command_args": ["node", "app.js", "--db-password=[REDACTED]", "--port=3000"],
    "db.connection_string": "postgres://[REDACTED]@db.example:5432/orders?sslmode=require",
  });
  // A URL in a parameter: the same request reads the same under every key.
  for (const [key, start] of [
    ["url.query", ""],
    ["url.path", "/p?"],
    ["http.target", "/p?"],
    ["http.url", "http://h.example/p?"],
  ])
    assert.deepEqual(
      normalizeAttributes({ [key]: `${start}next=https://u:p@b.example?token=1&q=2` }).attributes,
      { [key]: `${start}next=https://[REDACTED]@b.example?token=[REDACTED]&q=2` },
    );
  // A target may be a whole URL (a proxy request).
  assert.deepEqual(normalizeAttributes({ "http.target": "http://u:p@h.example/p?token=1&q=2" }).attributes, {
    "http.target": "http://[REDACTED]@h.example/p?token=[REDACTED]&q=2",
  });
  assert.equal(
    redactUrls("GET https://a:b@x.example/y?token=t and ftp://c@d.example/?k=v"),
    "GET https://[REDACTED]@x.example/y?token=[REDACTED] and ftp://[REDACTED]@d.example/?k=v",
  );
  const c = await collector();
  try {
    const now = Date.now();
    const response = await c.post(
      encode(
        otlpRequest([
          {
            resource: { ...scopeResource, "service.name": "api", "app.secret": "s3cr3t" },
            spans: [
              otlpSpan(now, {
                name: "GET https://user:pw@x.example/?token=t",
                kind: 3,
                attributes: attrs({ "db.password": "hunter2" }),
                status: { code: 2, message: "refused https://svc:pw@x.example/" },
                events: [{ timeUnixNano: nanos(now - 20), name: "e", attributes: attrs({ cookie: "c" }) }],
                links: [{ traceId: traceId(), spanId: spanId(), attributes: attrs({ "x.token": "t" }) }],
              }),
            ],
          },
        ]),
        "protobuf",
      ),
      "protobuf",
    );
    assert.equal(response.statusCode, 200);
    const stored = c.f.store.one<{ name: string; otel_attributes: string; events: string; links: string }>(
      "SELECT name,otel_attributes,events,links FROM spans",
    )!;
    const resources = c.f.store.all<{ attributes: string }>("SELECT attributes FROM span_resources");
    const everything = JSON.stringify([stored, resources]);
    const status = c.f.store.one<{ message: string }>("SELECT status_message AS message FROM spans")!;
    assert.equal(status.message, "refused https://[REDACTED]@x.example/");
    for (const secret of ["s3cr3t", "hunter2", "pw@", "token=t", '"c"', '"t"'])
      assert.equal(everything.includes(secret), false, secret);
    assert.equal(stored.name, "GET https://[REDACTED]@x.example/?token=[REDACTED]");
  } finally {
    await c.close();
  }
});

test("#29: secrets in span and event names, attribute keys, JSON members, spaced arguments and camelCase keys are redacted", async () => {
  const c = await collector();
  try {
    const now = Date.now();
    const secret = (n: number) => `SECRETVAL${n}abcdefgh`;
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.SECRETVAL1sig";
    const id = traceId();
    const response = await c.post(
      encode(
        otlpRequest([
          {
            resource: {
              ...scopeResource,
              "service.name": "api",
              "process.command_line": `java -jar app.jar --password ${secret(2)} --verbose --api-key  ${secret(3)}`,
              "process.command_args": ["node", "--token", secret(4), "--verbose", "--port", "3000"],
            },
            spans: [
              otlpSpan(now, {
                traceId: id,
                name: `op Bearer ${secret(5)} ${jwt}`,
                attributes: [
                  ...attrs({
                    keyStorePassword: secret(6),
                    "app.clientSecret": secret(7),
                    "app.XApiKey": secret(8),
                    [`Bearer ${secret(9)}`]: "value",
                    "jvm.args": `-Djavax.net.ssl.keyStorePassword=${secret(10)} -Xmx1g`,
                    "gen_ai.request.maxTokens": 7,
                    "app.tokenCount": 3,
                  }),
                  {
                    key: "config",
                    value: {
                      kvlistValue: {
                        values: [
                          { key: "password", value: { stringValue: secret(11) } },
                          { key: "dbPassword", value: { intValue: "123456789" } },
                          { key: "nested", value: { kvlistValue: { values: [{ key: "api_key", value: { stringValue: secret(12) } }] } } },
                          { key: "user", value: { stringValue: "alice" } },
                        ],
                      },
                    },
                  },
                ],
                events: [{ timeUnixNano: nanos(now - 20), name: `retry with Bearer ${secret(13)} and ${jwt}` }],
              }),
            ],
          },
        ]),
        "json",
      ),
      "json",
    );
    assert.equal(response.statusCode, 200, response.body);
    const detail = await c.read(`/v1/traces/${id}`);
    assert.equal(detail.status, 200);
    const text = JSON.stringify(detail.body);
    assert.deepEqual([...new Set(text.match(/SECRETVAL\d+/g) ?? [])], []);
    assert.equal(text.includes("123456789"), false);
    const [span] = detail.body.data.spans;
    assert.equal(span.name, "op Bearer [REDACTED] [REDACTED]");
    assert.equal(span.otel.events[0].name, "retry with Bearer [REDACTED] and [REDACTED]");
    const attributes = span.otel.attributes;
    assert.equal(attributes.keyStorePassword, "[REDACTED]");
    assert.equal(attributes["app.clientSecret"], "[REDACTED]");
    assert.equal(attributes["app.XApiKey"], "[REDACTED]");
    assert.equal(attributes["Bearer [REDACTED]"], "value");
    assert.equal(attributes["jvm.args"], "-Djavax.net.ssl.keyStorePassword=[REDACTED] -Xmx1g");
    // Not credentials: camelCase does not widen the names.
    assert.equal(attributes["gen_ai.request.maxTokens"], 7);
    assert.equal(attributes["app.tokenCount"], 3);
    assert.deepEqual(JSON.parse(attributes.config), {
      password: "[REDACTED]",
      dbPassword: "[REDACTED]",
      nested: { api_key: "[REDACTED]" },
      user: "alice",
    });
    const resource = JSON.stringify(detail.body.data.resources);
    assert.match(resource, /java -jar app\.jar --password \[REDACTED\] --verbose --api-key  \[REDACTED\]/);
    assert.match(resource, /\["node","--token","\[REDACTED\]","--verbose","--port","3000"\]/);
  } finally {
    await c.close();
  }
});

test("a secret that crosses the stored length is redacted before the cut, in every OTLP field and encoding", async () => {
  const c = await collector();
  // The secret starts 20 characters before the cut and may be far longer.
  const across = (limit: number, secret: string, after = "") =>
    "word ".repeat(limit).slice(0, limit - 20) + secret + after;
  const password = (length: number) => `x://u:S3CRET${"s".repeat(length)}@db`;
  const value = (length: number) => across(2048, password(length), " tail");
  const list = (key: string, values: object[]) => ({ key, value: { kvlistValue: { values } } });
  try {
    for (const encoding of encodings) {
      const now = Date.now();
      const id = traceId();
      const response = await c.post(
        encode(
          {
            resourceSpans: [
              {
                resource: { attributes: attrs({ ...scopeResource, "service.name": "api", note: value(40) }) },
                scopeSpans: [
                  {
                    scope: { name: value(41), version: value(42) },
                    spans: [
                      otlpSpan(now, {
                        traceId: id,
                        name: across(512, password(43)),
                        status: { code: 2, message: across(256, password(44)) },
                        attributes: [
                          ...attrs({
                            // Longer than anything kept around the cut could show.
                            "db.query.text": value(100000),
                            jwt: across(2048, `eyJ${"h".repeat(70000)}.S3CRET.${"g".repeat(43)}`),
                            "http.target": across(2048, `/${password(45)}/p?token=S3CRET`),
                            "url.query": across(2048, "&token=S3CRETS3CRETS3CRET"),
                            many: ["short", value(46)],
                            "process.command_args": ["--password", `S3CRET${"s".repeat(3000)}`],
                            mixed: [1, value(47)],
                          }),
                          list("inside", attrs({ text: value(48) })),
                          list("json", attrs({ note: "n".repeat(2020), password: `S3CRET${"s".repeat(3000)}` })),
                          list("key", [{ key: value(49), value: { intValue: "1" } }]),
                          // JSON text inside a list, whose quotes are escaped there.
                          list("body", attrs({ text: '{"password":"S3CRET"}' })),
                        ],
                        events: [
                          { timeUnixNano: nanos(now - 20), name: across(256, password(50)), attributes: attrs({ e: value(51) }) },
                        ],
                        links: [{ traceId: traceId(), spanId: spanId(), attributes: attrs({ l: value(52) }) }],
                      }),
                    ],
                  },
                ],
              },
            ],
          },
          encoding,
        ),
        encoding,
      );
      assert.equal(response.statusCode, 200);
      const { data } = (await c.read(`/v1/traces/${id}`)).body;
      const [span] = data.spans;
      const text = JSON.stringify(data);
      assert.equal(text.includes("S3CRET"), false, `${encoding}: ${text.match(/.{80}S3CRET.{20}/)?.[0]}`);
      // The text before the secret is kept, and the text after it when it fits.
      const stored = "word ".repeat(2048).slice(0, 2028) + "x://[REDACTED]@db tail";
      assert.equal(span.otel.attributes["db.query.text"], stored.slice(0, 2048));
      assert.equal(span.otel.attributes["otel.scope.name"], stored.slice(0, 2048));
      assert.equal(span.name, "word ".repeat(512).slice(0, 492) + "x://[REDACTED]@db");
      assert.equal(span.otel.attributes.body, '{"text":"{\\"password\\":\\"[REDACTED]\\"}"}');
    }
  } finally {
    await c.close();
  }
});

test("texts as long as a whole request are decoded in bounded time, whatever they contain", () => {
  const size = 4194304;
  for (const [name, stringValue] of Object.entries({
    token: "eyJ" + "a".repeat(size),
    bearer: "Bearer " + "a".repeat(size),
    scheme: "a".repeat(size) + "://",
    // Six characters each in JSON text.
    controls: "\0".repeat(size),
    // Escapes that cannot be decoded, in parameters with and without a value.
    names: "x://h?" + "%&".repeat(size / 2),
    parameters: "x://h?" + "%%%=x&".repeat(size / 6),
  })) {
    const text = { stringValue };
    const source = {
      ...otlpSpan(Date.now()),
      name: stringValue,
      attributes: [
        { key: "text", value: text },
        { key: "list", value: { kvlistValue: { values: [{ key: "text", value: text }] } } },
        { key: "key", value: { kvlistValue: { values: [{ key: stringValue, value: text }] } } },
      ],
    };
    const start = process.cpuUsage();
    const span = decodeOtlpSpan("json", source);
    const { user, system } = process.cpuUsage(start);
    assert.ok((span?.attributes as Record<string, string>).text.length <= 2048);
    assert.ok(user + system < 5e6, `${name}: ${user + system} microseconds of CPU`);
  }
  // The same in the longest list, of strings short enough to be kept whole.
  const values = Array(1024).fill({ stringValue: "\0".repeat(2048) });
  const list = { key: "cookie", value: { arrayValue: { values } } };
  const span = decodeOtlpSpan("json", {
    ...otlpSpan(Date.now()),
    attributes: [{ key: "headers", value: { kvlistValue: { values: [list] } } }],
  });
  assert.deepEqual(span?.attributes, { headers: '{"cookie":"[REDACTED]"}' });
  // And in lists near the size of a request: a Buffer in JSON, and a secret one.
  const list4MiB = (item: string) => item.repeat(4e6 / item.length);
  for (const [text, expected] of [
    [`{"type":"Buffer","data":[${list4MiB("255,")}0]}`, /^\{"type":"Buffer","data":\[255,255,/],
    [`{"token":[${list4MiB("255,")}0]}`, /^\{"token":"\[REDACTED\]"\}$/],
    [`{"token":[${list4MiB('"",')}0]}`, /^\{"token":"\[REDACTED\]"\}$/],
    [`{"token":[${list4MiB('"')}`, /^\{"token":"\[REDACTED\]"$/],
  ] as const) {
    const span = decodeOtlpSpan("json", { ...otlpSpan(Date.now()), attributes: attrs({ text }) });
    assert.match((span?.attributes as Record<string, string>).text, expected);
  }
});

test("OTLP JSON: a null field is an absent one; a null request or list element is malformed", async () => {
  const c = await collector();
  try {
    const now = Date.now();
    const full = (): any => ({
      resourceSpans: [
        {
          resource: { attributes: attrs({ ...scopeResource, "service.name": "api" }), droppedAttributesCount: 1 },
          scopeSpans: [
            {
              scope: { name: "lib", version: "1" },
              spans: [
                otlpSpan(now, {
                  traceState: "k=v",
                  parentSpanId: spanId(),
                  attributes: [
                    { key: "a", value: { stringValue: "x" } },
                    { key: "list", value: { arrayValue: { values: [{ stringValue: "y" }] } } },
                    { key: "map", value: { kvlistValue: { values: attrs({ k: 1 }) } } },
                  ],
                  droppedAttributesCount: 1,
                  events: [{ timeUnixNano: nanos(now - 20), name: "e", attributes: attrs({ b: 1 }), droppedAttributesCount: 1 }],
                  droppedEventsCount: 1,
                  links: [{ traceId: traceId(), spanId: spanId(), traceState: "k=v", attributes: attrs({ b: 1 }), droppedAttributesCount: 1 }],
                  droppedLinksCount: 1,
                  status: { code: 2, message: "failed" },
                }),
              ],
            },
          ],
        },
      ],
    });
    /** Every span of a request as decoded, with its resource and scope. */
    const decoded = (request: unknown) =>
      scanOtlpTraces(Buffer.from(JSON.stringify(request)), "json", 100).resources.map((resource) => ({
        ...resource,
        scopes: resource.scopes.map((scope) => ({
          ...scope,
          spans: scope.spans.map((span) => decodeOtlpSpan("json", span)),
        })),
      }));
    const template = JSON.stringify(full());
    // Each field of the request in turn, null and then left out.
    const paths: (string | number)[][] = [];
    const visit = (value: any, path: (string | number)[]) => {
      for (const key of Object.keys(value)) {
        const field = Array.isArray(value) ? Number(key) : key;
        paths.push([...path, field]);
        if (typeof value[key] === "object") visit(value[key], [...path, field]);
      }
    };
    visit(JSON.parse(template), []);
    assert.ok(paths.length > 60, String(paths.length));
    for (const path of paths) {
      const last = path.at(-1)!;
      const change = (apply: (parent: any) => void) => {
        const request = JSON.parse(template);
        apply(path.slice(0, -1).reduce((value: any, key) => value[key], request));
        return request;
      };
      const nulled = change((parent) => (parent[last] = null));
      if (typeof last === "string")
        assert.deepEqual(decoded(nulled), decoded(change((parent) => delete parent[last])), path.join("."));
      else if (path.length <= 4) // a resource or scope group: the request itself is malformed
        assert.throws(() => decoded(nulled), { message: "malformed OTLP JSON" }, path.join("."));
      else
        assert.ok(
          decoded(nulled).some(({ valid, scopes }) => !valid || scopes.some(({ spans }) => spans[0] === null)),
          path.join("."),
        );
    }
    assert.throws(() => decoded(null), { message: "malformed OTLP JSON" });

    const [span] = full().resourceSpans[0].scopeSpans[0].spans;
    const response = await c.post(
      JSON.stringify(
        otlpRequest([
          {
            resource: { ...scopeResource, "service.name": "api" },
            spans: [
              { ...span, parentSpanId: null, traceState: null, status: null, attributes: null, events: null, links: null },
            ],
          },
        ]),
      ),
      "json",
    );
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, "{}");
  } finally {
    await c.close();
  }
});

test("OTLP JSON: a number may be quoted, with a fraction or an exponent", () => {
  const now = Date.now();
  const attribute = (value: object) =>
    (decodeOtlpSpan("json", { ...otlpSpan(now), attributes: [{ key: "n", value }] })?.attributes as { n: unknown })?.n;
  for (const [text, number] of [["1.5", 1.5], ["-2", -2], ["1e3", 1000], ["1.25E-2", 0.0125]] as const)
    assert.equal(attribute({ doubleValue: text }), number);
  for (const [text, number] of [["1e3", 1000], ["1.0", 1], ["-5", -5], ["9007199254740993", "9007199254740993"]] as const)
    assert.equal(attribute({ intValue: text }), number);
  for (const intValue of ["1.5", "", " 1", "1e", "0x10", "1e30", "one"])
    assert.equal(attribute({ intValue }), undefined, intValue);
  for (const doubleValue of ["", " 1", "1.", ".5", "0x10", "one"])
    assert.equal(attribute({ doubleValue }), undefined, doubleValue);
  const span = decodeOtlpSpan("json", { ...otlpSpan(now), kind: "2.0", droppedEventsCount: "1e1" });
  assert.deepEqual([span?.kind, span?.droppedEventsCount], ["server", 10]);
});

test("protocol v2 keeps fractional starts, and the trace list pages over them", async () => {
  const c = await collector();
  try {
    const now = Date.now();
    const starts = [now - 3000.125, now - 2000.5, now - 1000.875];
    const credential = c.f.credential;
    starts.forEach((start, i) =>
      c.f.store.ingestTraces(
        {
          version: 2,
          ...c.f.scope,
          service: "api",
          instance: "node-1",
          boot: "00000000-0000-4000-8000-000000000001",
          sequence: i + 1,
          start: now,
          end: now,
          resource: { attributes: {} },
          spans: [{ traceId: (i + 1).toString(16).padStart(32, "0"), spanId: spanId(), name: "op", kind: "server", start, durationMs: 0.25 }],
        },
        credential,
        now,
      ),
    );
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.read("/v1/traces", { limit: "1", ...(cursor ? { cursor } : {}) });
      assert.equal(page.status, 200, JSON.stringify(page.body));
      seen.push(...page.body.data.map((t: { start: number }) => t.start));
      cursor = page.body.nextCursor ?? undefined;
    } while (cursor);
    assert.deepEqual(seen, [...starts].reverse());
    const detail = await c.read(`/v1/traces/${"1".padStart(32, "0")}`);
    assert.equal(detail.body.data.spans[0].start, starts[0]);
    assert.equal(detail.body.data.spans[0].duration, 0.25);
  } finally {
    await c.close();
  }
});

test("Next.js fetch client spans are named {method} {server.address}; other spans keep their name", async () => {
  const c = await collector();
  try {
    const now = Date.now();
    const spans = [
      ["fetch GET https://api.example:8443/orders/7?expand=1", 3, {}],
      ["fetch POST http://[::1]:3000/x", 3, {}],
      ["fetch GET https://cdn.example/a", 3, { "server.address": "cdn-proxy" }],
      // Next.js's older keys: net.peer.name is server.address (#102).
      ["fetch PUT https://10.0.0.7/v1/carts/9?x=1", 3, { "net.peer.name": "carts.internal", "http.method": "PUT" }],
      // Not a client span, or not the fetch pattern: unchanged.
      ["fetch GET https://api.example/orders", 2, {}],
      ["fetch something", 3, {}],
    ] as const;
    const response = await c.post(
      encode(
        otlpRequest([
          {
            resource: { ...scopeResource, "service.name": "api" },
            spans: spans.map(([name, kind, attributes]) =>
              otlpSpan(now, { name, kind, attributes: attrs(attributes) }),
            ),
          },
        ]),
        "json",
      ),
      "json",
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      c.f.store
        .all<{ name: string; original: string | null }>(
          "SELECT name,json_extract(otel_attributes,'$.\"pulserill.original_name\"') AS original FROM spans ORDER BY start,id",
        )
        .map((row) => [row.name, row.original])
        .sort(),
      [
        ["GET api.example", "fetch GET https://api.example:8443/orders/7?expand=1"],
        ["GET cdn-proxy", "fetch GET https://cdn.example/a"],
        ["POST [::1]", "fetch POST http://[::1]:3000/x"],
        ["PUT carts.internal", "fetch PUT https://10.0.0.7/v1/carts/9?x=1"],
        ["fetch GET https://api.example/orders", null],
        ["fetch something", null],
      ],
    );
  } finally {
    await c.close();
  }
});
