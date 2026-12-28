import { spanRow } from "../src/trace-row.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {
  AttributeValue as SdkAttributeValue,
  SpanEvent as SdkSpanEvent,
  SpanLink as SdkSpanLink,
  TraceResource as SdkTraceResource,
  TraceSpanV2 as SdkTraceSpanV2,
} from "../sdk/types.js";
import { configuration } from "../src/config.js";
import {
  normalizeAttributes,
  normalizeSpanV2,
  spanFromV1,
  storedSpanFields,
  tracesPacketSchema,
  tracesSchema,
  tracesV2Schema,
  traceLimitsV2,
  type AttributeValue,
  type Span,
  type SpanV2,
  type TracesBatch,
  type TracesBatchV2,
} from "../src/protocol.js";
import { createMonitor } from "../src/server.js";
import { createStorageRuntime } from "../src/storage-runtime.js";
import { fixture, metricBatch } from "./fixture.js";

// Compile-time: the SDK's v2 types and the collector's schema describe the
// same wire shape, in both directions.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameSpan: Same<SpanV2, SdkTraceSpanV2> = true;
const sameValue: Same<AttributeValue, SdkAttributeValue> = true;
const sameEvent: Same<NonNullable<SpanV2["events"]>[number], SdkSpanEvent> =
  true;
const sameLink: Same<NonNullable<SpanV2["links"]>[number], SdkSpanLink> = true;
const sameResource: Same<TracesBatchV2["resource"], SdkTraceResource> = true;
void [sameSpan, sameValue, sameEvent, sameLink, sameResource];

const hex = (n: number, width: number) =>
  (n + 1).toString(16).padStart(width, "0");
function identity(now = Date.now(), sequence = 1, boot: string = randomUUID()) {
  const { metrics: _metrics, ...base } = metricBatch(now);
  return { ...base, sequence, boot };
}
function v2Packet(
  spans: SpanV2[],
  now = Date.now(),
  sequence = 1,
  boot?: string,
): TracesBatchV2 {
  return {
    ...identity(now, sequence, boot),
    version: 2,
    resource: {
      attributes: { "service.name": "api", "service.version": "1.2.3" },
    },
    spans,
  };
}
function v1Packet(now = Date.now()): TracesBatch {
  const traceId = "1".repeat(32);
  return {
    ...identity(now),
    spans: [
      {
        traceId,
        spanId: "a".repeat(16),
        name: "http.request",
        kind: "server",
        start: now - 50,
        durationMs: 12.5,
        attributes: { route: "/orders/:id" },
        boundary: "public",
        captureReason: "sampled",
      },
      {
        traceId,
        spanId: "b".repeat(16),
        parentId: "a".repeat(16),
        link: "2".repeat(32),
        name: "db.query",
        kind: "database",
        start: now - 40,
        durationMs: 3,
        error: "timeout",
        attributes: {},
      },
    ],
  };
}
/** One span of every kind, with every v2 field. */
function fullSpans(now: number): SpanV2[] {
  const traceId = "c".repeat(32),
    root = "1".repeat(16);
  const child = (n: number, extra: Partial<SpanV2>): SpanV2 => ({
    traceId,
    spanId: hex(n + 1, 16),
    parentId: root,
    name: `child ${n}`,
    kind: "internal",
    start: now - 40,
    durationMs: 1,
    ...extra,
  });
  return [
    {
      traceId,
      spanId: root,
      traceState: "vendor=opaque,other=1",
      name: "GET /orders/:id",
      kind: "server",
      start: now - 50,
      durationMs: 25.5,
      status: { code: "ok", message: "ignored without an error" },
      attributes: {
        "http.request.method": "GET",
        "http.response.status_code": 200,
        "url.scheme": "https",
        sampled: true,
        "list.strings": ["a", "b"],
        "list.numbers": [1, 2.5],
        "list.booleans": [true, false],
        "list.empty": [],
      },
      events: [
        {
          name: "exception",
          time: now - 45,
          attributes: {
            "exception.type": "TypeError",
            "exception.message": "boom",
            "exception.stacktrace": "TypeError: boom\n    at handler",
          },
        },
      ],
      links: [
        {
          traceId: "d".repeat(32),
          spanId: "e".repeat(16),
          traceState: "vendor=1",
          attributes: { "messaging.operation.type": "process" },
          droppedAttributesCount: 1,
        },
      ],
      droppedAttributesCount: 2,
      droppedEventsCount: 3,
      droppedLinksCount: 4,
    },
    child(1, {
      kind: "client",
      name: "SELECT orders",
      attributes: { "db.system.name": "postgresql" },
      status: { code: "error", message: "timeout" },
    }),
    child(2, {
      kind: "client",
      name: "GET payments",
      status: { code: "error", message: "connection refused" },
    }),
    child(3, { kind: "producer", name: "orders publish" }),
    child(4, { kind: "consumer", name: "orders process" }),
    child(5, { kind: "internal", name: "render", status: { code: "unset" } }),
  ];
}

test("protocol v1 trace packets validate and store exactly as before", async () => {
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const now = Date.now(),
      packet = v1Packet(now);
    assert.deepEqual(tracesPacketSchema.parse(packet), tracesSchema.parse(packet));
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: packet,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.duplicate, false);
    const rows = f.store.memoryTraces!.rows.map(row=>{
      const {trace,id,parent,link,name,kind,start,duration,error,attributes,boundary,capture_reason,producer,job} = spanRow(row);
      return {trace,id,parent,link,name,kind,start,duration,error,attributes,boundary,capture_reason,producer,job};
    }).sort((a,b)=>a.id.localeCompare(b.id));
    assert.deepEqual(rows, [
      {
        trace: "1".repeat(32),
        id: "a".repeat(16),
        parent: null,
        link: null,
        name: "http.request",
        kind: "server",
        start: now - 50,
        duration: 12.5,
        error: null,
        attributes: '{"route":"/orders/:id"}',
        boundary: "public",
        capture_reason: "sampled",
        producer: null,
        job: null,
      },
      {
        trace: "1".repeat(32),
        id: "b".repeat(16),
        parent: "a".repeat(16),
        link: "2".repeat(32),
        name: "db.query",
        kind: "database",
        start: now - 40,
        duration: 3,
        error: "timeout",
        attributes: "{}",
        boundary: "legacy",
        capture_reason: "legacy",
        producer: null,
        job: null,
      },
    ]);
    // v1 keeps its own rules: an unregistered span name is still refused.
    const unregistered = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: {
        ...v1Packet(now),
        spans: [{ ...v1Packet(now).spans[0], name: "custom.unregistered" }],
      },
    });
    assert.equal(unregistered.statusCode, 422, unregistered.body);
    assert.equal(unregistered.json().error, "diagnostic_not_registered");
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a v2 packet with every field is accepted over HTTP and readable through the trace API", async () => {
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const now = Date.now(),
      packet = v2Packet(fullSpans(now), now);
    assert.ok(tracesV2Schema.safeParse(packet).success);
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: packet,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.duplicate, false);
    const replay = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: packet,
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().data.duplicate, true);
    const detail = await monitor.app.inject({
      url: `/v1/traces/${"c".repeat(32)}?${new URLSearchParams(f.scope)}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const spans = detail.json().data.spans as Record<string, unknown>[];
    assert.deepEqual(
      spans.map(({ id, parent, name, kind, duration, error }) => ({
        id,
        parent,
        name,
        kind,
        duration,
        error,
      })),
      [
        {
          id: "1".repeat(16),
          parent: null,
          name: "GET /orders/:id",
          kind: "server",
          duration: 25.5,
          error: null,
        },
        ...[
          ["SELECT orders", "database", "timeout"],
          ["GET payments", "client", "failed"],
          ["orders publish", "client", null],
          ["orders process", "worker", null],
          ["render", "internal", null],
        ].map(([name, kind, error], n) => ({
          id: hex(n + 2, 16),
          parent: "1".repeat(16),
          name,
          kind,
          duration: 1,
          error,
        })),
      ],
    );
    // The label column holds only the labels the attributes give.
    assert.deepEqual(
      spans.map((span) => span.attributes),
      [{ method: "GET" }, { engine: "postgresql" }, {}, {}, {}, {}],
    );
    for (const span of spans) {
      assert.equal(span.boundary, "legacy");
      assert.equal(span.captureReason, "legacy");
      assert.equal(span.missingParent, false);
    }
    const list = await monitor.app.inject({
      url: `/v1/traces?${new URLSearchParams({ ...f.scope, kind: "worker" })}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(
      list.json().data.map((trace: { id: string }) => trace.id),
      ["c".repeat(32)],
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("v2 normalization keeps 128 attributes, truncates strings to 2 KiB and counts what it drops", () => {
  const attributes = Object.fromEntries(
    Array.from({ length: 200 }, (_, i) => [`key.${i}`, i] as const),
  ) as Record<string, AttributeValue>;
  attributes["key.0"] = "x".repeat(5 * 1024);
  attributes["key.1"] = ["y".repeat(3000), "short"];
  // The 2048th code unit is the high half of a surrogate pair.
  attributes["key.2"] = "a" + "😀".repeat(1500);
  const span: SpanV2 = {
    traceId: "1".repeat(32),
    spanId: "2".repeat(16),
    name: "work",
    kind: "internal",
    start: 1,
    durationMs: 1,
    status: { code: "error", message: "m".repeat(1000) },
    attributes,
    droppedAttributesCount: 5,
    events: Array.from({ length: 130 }, (_, i) => ({
      name: "tick",
      time: i,
      attributes: Object.fromEntries(
        Array.from({ length: 129 }, (_, k) => [`k${k}`, "v".repeat(2049)]),
      ),
    })),
    links: Array.from({ length: 131 }, () => ({
      traceId: "3".repeat(32),
      spanId: "4".repeat(16),
    })),
    droppedEventsCount: 1,
  };
  const before = structuredClone(span);
  const normalized = normalizeSpanV2(span);
  assert.deepEqual(span, before, "normalization is pure");
  assert.equal(Object.keys(normalized.attributes).length, 128);
  assert.deepEqual(
    Object.keys(normalized.attributes),
    Object.keys(attributes).slice(0, 128),
    "the first 128 attributes are kept",
  );
  assert.equal(normalized.droppedAttributesCount, 5 + 72);
  assert.equal(normalized.attributes["key.0"], "x".repeat(2048));
  assert.deepEqual(normalized.attributes["key.1"], ["y".repeat(2048), "short"]);
  const emoji = normalized.attributes["key.2"] as string;
  assert.equal(emoji.length, 2047, "a surrogate pair is never split");
  assert.equal(emoji, "a" + "😀".repeat(1023));
  assert.equal(normalized.attributes["key.127"], 127);
  assert.equal(normalized.status.message, "m".repeat(256));
  assert.equal(normalized.events.length, 128);
  assert.equal(normalized.droppedEventsCount, 1 + 2);
  assert.equal(Object.keys(normalized.events[0].attributes).length, 128);
  assert.equal(normalized.events[0].droppedAttributesCount, 1);
  assert.equal(normalized.events[0].attributes.k0, "v".repeat(2048));
  assert.equal(normalized.links.length, 128);
  assert.equal(normalized.droppedLinksCount, 3);
  assert.equal(normalized.links[0].droppedAttributesCount, 0);
  // OpenTelemetry: a status description only belongs to an error status.
  assert.deepEqual(
    normalizeSpanV2({ ...span, status: { code: "ok", message: "fine" } })
      .status,
    { code: "ok" },
  );
  assert.deepEqual(normalizeSpanV2({ ...span, status: undefined }).status, {
    code: "unset",
  });
  assert.deepEqual(normalizeAttributes({ a: 1 }), {
    attributes: { a: 1 },
    dropped: 0,
  });
  const poisoned = normalizeAttributes(
    JSON.parse('{"__proto__":"x","a":1}') as Record<string, AttributeValue>,
  ).attributes;
  assert.equal(Object.getPrototypeOf(poisoned), Object.prototype);
  assert.equal(Object.keys(poisoned).length, 2);
  assert.ok(traceLimitsV2.attributes === 128);
});

test("over-limit v2 data is accepted and truncated; hostile v2 packets are rejected whole", async () => {
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const headers = { authorization: "Bearer " + f.ingest.token };
  const now = Date.now();
  const base: SpanV2 = {
    traceId: "5".repeat(32),
    spanId: "6".repeat(16),
    name: "work",
    kind: "internal",
    start: now - 10,
    durationMs: 1,
  };
  const count = (table:string) => table==="spans" ? f.store.memoryTraces!.rows.length : f.store.memoryTraces!.tokens.size;
  try {
    const large = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers,
      payload: v2Packet(
        [
          {
            ...base,
            attributes: Object.fromEntries([
              ...Array.from({ length: 199 }, (_, i) => [`k${i}`, i]),
              ["long", "z".repeat(5 * 1024)],
            ]),
            events: Array.from({ length: 200 }, (_, i) => ({
              name: "tick",
              time: now - 10 + (i % 5),
            })),
          },
        ],
        now,
      ),
    });
    assert.equal(large.statusCode, 200, large.body);
    assert.equal(count("spans"), 1);
    const hostile: [string, unknown][] = [
      [
        "1025 attributes",
        {
          ...base,
          attributes: Object.fromEntries(
            Array.from({ length: 1025 }, (_, i) => [`k${i}`, i]),
          ),
        },
      ],
      ["value over 64 KiB", { ...base, attributes: { k: "x".repeat(65537) } }],
      ["key over 128 chars", { ...base, attributes: { ["k".repeat(129)]: 1 } }],
      ["empty key", { ...base, attributes: { "": 1 } }],
      ["mixed array", { ...base, attributes: { k: [1, "a"] } }],
      ["nested object", { ...base, attributes: { k: { a: 1 } } }],
      [
        "array over 1024 values",
        { ...base, attributes: { k: Array.from({ length: 1025 }, () => 1) } },
      ],
      [
        "1025 events",
        {
          ...base,
          events: Array.from({ length: 1025 }, () => ({ name: "e", time: 1 })),
        },
      ],
      [
        "1025 links",
        {
          ...base,
          links: Array.from({ length: 1025 }, () => ({
            traceId: "7".repeat(32),
            spanId: "8".repeat(16),
          })),
        },
      ],
      ["tracestate over 512", { ...base, traceState: "a=" + "b".repeat(511) }],
      ["unknown kind", { ...base, kind: "database" }],
      ["unknown status", { ...base, status: { code: "failed" } }],
      ["zero span id", { ...base, spanId: "0".repeat(16) }],
      ["negative dropped count", { ...base, droppedEventsCount: -1 }],
      ["name over 512", { ...base, name: "n".repeat(513) }],
    ];
    for (const [label, span] of hostile) {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/traces",
        headers,
        payload: v2Packet([span as SpanV2], now, 2),
      });
      // The JSON schema rejects with 400; the few rules it cannot express
      // (all-zero ids, the attribute-count refinement) are 422 from the parser.
      assert.ok(
        [400, 422].includes(response.statusCode),
        `${label}: ${response.statusCode} ${response.body}`,
      );
      assert.equal(response.json().error, "invalid_request", label);
    }
    const tooMany = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers,
      payload: v2Packet(
        Array.from({ length: 1001 }, (_, i) => ({
          ...base,
          spanId: hex(i + 100, 16),
        })),
        now,
        2,
      ),
    });
    assert.equal(tooMany.statusCode, 400, tooMany.body);
    const mismatch = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers,
      payload: {
        ...v2Packet([{ ...base, spanId: "9".repeat(16) }], now, 2),
        resource: { attributes: { "service.name": "someone-else" } },
      },
    });
    assert.equal(mismatch.statusCode, 422, mismatch.body);
    assert.equal(mismatch.json().error, "resource_service_mismatch");
    assert.equal(count("spans"), 1);
    assert.equal(count("receipts"), 1);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a trace packet has one version: mixed v1 and v2 shapes are rejected", async () => {
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const headers = { authorization: "Bearer " + f.ingest.token };
  try {
    const now = Date.now(),
      v1 = v1Packet(now),
      v2 = v2Packet(fullSpans(now), now);
    const cases: [string, unknown][] = [
      ["v1 span in a v2 packet", { ...v2, spans: [...v2.spans, v1.spans[1]] }],
      [
        "v1 extras on a v2 span",
        { ...v2, spans: [{ ...v2.spans[0], boundary: "public" }] },
      ],
      ["v2 span in a v1 packet", { ...v1, spans: [...v1.spans, v2.spans[0]] }],
      [
        "v2 status on a v1 span",
        { ...v1, spans: [{ ...v1.spans[0], status: { code: "ok" } }] },
      ],
      ["resource on a v1 packet", { ...v1, resource: v2.resource }],
      ["v2 packet without resource", { ...v2, resource: undefined }],
      ["unknown version", { ...v2, version: 3 }],
    ];
    for (const [label, payload] of cases) {
      assert.equal(tracesPacketSchema.safeParse(payload).success, false, label);
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/traces",
        headers,
        payload: payload as object,
      });
      assert.equal(response.statusCode, 400, `${label}: ${response.body}`);
    }
    // Only traces have a v2: every other packet kind stays version 1.
    const metrics = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/metrics",
      headers,
      payload: { ...metricBatch(now), version: 2 },
    });
    assert.equal(metrics.statusCode, 400, metrics.body);
    assert.equal(
      f.store.memoryTraces!.rows.length,
      0,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("v1 spans map to the internal model for every kind and error, and back to the stored columns", () => {
  const base: Span = {
    traceId: "1".repeat(32),
    spanId: "2".repeat(16),
    name: "http.request",
    kind: "server",
    start: 10,
    durationMs: 2,
    attributes: {},
  };
  const kinds: [Span["kind"], string, Partial<Span>, Record<string, string>][] =
    [
      ["server", "server", {}, {}],
      ["client", "client", {}, {}],
      ["internal", "internal", {}, {}],
      ["worker", "consumer", {}, {}],
      [
        "database",
        "client",
        { attributes: { engine: "postgresql" } },
        { "db.system.name": "postgresql" },
      ],
      [
        "database",
        "client",
        { name: "redis.command" },
        { "db.system.name": "redis" },
      ],
      ["database", "client", { name: "db.query" }, {}],
      ["database", "client", { attributes: { engine: "sql-jobs" } }, {}],
    ];
  for (const [kind, expected, extra, derived] of kinds) {
    const span = { ...base, kind, ...extra };
    const internal = spanFromV1(span);
    assert.equal(internal.kind, expected, kind);
    assert.deepEqual(
      internal.attributes,
      { ...span.attributes, ...derived },
      `${kind} attributes`,
    );
    assert.deepEqual(internal.status, { code: "unset" });
    assert.equal(
      storedSpanFields(internal).kind,
      kind === "database" && !Object.keys(derived).length ? "client" : kind,
      `${kind} maps back`,
    );
  }
  for (const error of [
    "timeout",
    "unavailable",
    "server_error",
    "failed",
  ] as const) {
    const internal = spanFromV1({ ...base, error });
    assert.deepEqual(internal.status, { code: "error", message: error });
    assert.equal(storedSpanFields(internal).error, error);
  }
  assert.equal(storedSpanFields(spanFromV1(base)).error, null);
  const full = spanFromV1({
    ...base,
    kind: "worker",
    parentId: "3".repeat(16),
    link: "4".repeat(32),
    attributes: { engine: "rabbitmq", queue: "orders" },
    boundary: "internal",
    captureReason: "slow",
    producer: { traceId: "4".repeat(32), spanId: "5".repeat(16), service: "api" },
    job: { attempt: 2, queueWaitMs: 15, retryDelayMs: 1000 },
  });
  assert.deepEqual(full, {
    traceId: "1".repeat(32),
    spanId: "2".repeat(16),
    parentId: "3".repeat(16),
    name: "http.request",
    kind: "consumer",
    start: 10,
    durationMs: 2,
    status: { code: "unset" },
    attributes: {
      engine: "rabbitmq",
      queue: "orders",
      "pulserill.boundary": "internal",
      "pulserill.capture_reason": "slow",
      "pulserill.job.attempt": 2,
      "pulserill.job.queue_wait_ms": 15,
      "pulserill.job.retry_delay_ms": 1000,
    },
    events: [],
    links: [
      {
        traceId: "4".repeat(32),
        spanId: "5".repeat(16),
        attributes: { "service.name": "api" },
        droppedAttributesCount: 0,
      },
    ],
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  });
  assert.deepEqual(storedSpanFields(full), {
    kind: "worker",
    error: null,
    boundary: "internal",
    captureReason: "slow",
  });
  assert.deepEqual(spanFromV1({ ...base, link: "6".repeat(32) }).links, [
    { traceId: "6".repeat(32), attributes: {}, droppedAttributesCount: 0 },
  ]);
  const plain = { ...base, attributes: { route: "/orders/:id" } };
  spanFromV1(plain);
  assert.deepEqual(plain.attributes, { route: "/orders/:id" }, "pure");
  // v2 spans without the reserved attributes store the legacy markers, and
  // invalid reserved values are ignored.
  assert.deepEqual(
    storedSpanFields(
      normalizeSpanV2({
        ...base,
        kind: "producer",
        attributes: { "pulserill.boundary": "elsewhere", "db.system": "mysql" },
      }),
    ),
    { kind: "client", error: null, boundary: "legacy", captureReason: "legacy" },
  );
  assert.equal(
    storedSpanFields(
      normalizeSpanV2({ ...base, kind: "client", attributes: { "db.system": "mysql" } }),
    ).kind,
    "database",
  );
});

test("limit defaults are raised, old values and env names still work", () => {
  const env = { HM_DATA_DIR: "/tmp/unused" };
  const defaults = configuration(env);
  assert.equal(defaults.maxSpans, 2000);
  assert.equal(defaults.maxTracesPerMinute, 6000);
  assert.equal(defaults.traceBodyBytes, 1048576);
  assert.equal(defaults.bodyBytes, 262144);
  const old = configuration({
    ...env,
    HM_MAX_SPANS: "64",
    HM_MAX_TRACES_PER_MINUTE: "60",
  });
  assert.equal(old.maxSpans, 64);
  assert.equal(old.maxTracesPerMinute, 60);
  assert.equal(configuration({ ...env, HM_MAX_SPANS: "10000" }).maxSpans, 10000);
  assert.equal(
    configuration({ ...env, HM_MAX_TRACES_PER_MINUTE: "60000" })
      .maxTracesPerMinute,
    60000,
  );
  assert.throws(() => configuration({ ...env, HM_MAX_SPANS: "10001" }));
  assert.throws(() =>
    configuration({ ...env, HM_MAX_TRACES_PER_MINUTE: "60001" }),
  );
  assert.throws(() =>
    configuration({ ...env, HM_MAX_TRACE_BODY_BYTES: String(4194305) }),
  );
  assert.equal(
    configuration({
      ...env,
      HM_MAX_BODY_BYTES: "1048576",
      HM_MAX_TRACE_BODY_BYTES: "4096",
    }).traceBodyBytes,
    1048576,
    "the trace body limit is never below the generic one",
  );
});

test("a 1500-span trace sent in large v2 packets through the storage runtime is fully stored with the default limits", async () => {
  const f = fixture();
  f.store.close();
  const runtime = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
  });
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const ingest = { authorization: "Bearer " + f.ingest.token },
      now = Date.now(),
      boot = randomUUID(),
      traceId = "f".repeat(32),
      root = hex(0, 16);
    const spans: SpanV2[] = Array.from({ length: 1500 }, (_, i) => ({
      traceId,
      spanId: hex(i, 16),
      ...(i ? { parentId: i < 50 ? root : hex(i % 50, 16) } : {}),
      name: i ? `step ${i}` : "GET /reports",
      kind: i ? "internal" : "server",
      start: now - 1000 + (i % 500),
      durationMs: 1,
      // About 400 bytes per span: each 500-span packet is above the generic
      // 256 KiB body limit and below the 1 MiB trace body limit.
      attributes: { "app.detail": "d".repeat(400), "app.index": i },
    }));
    for (let packet = 0; packet < 3; packet++) {
      const body = JSON.stringify(
        v2Packet(spans.slice(packet * 500, packet * 500 + 500), now, packet + 1, boot),
      );
      assert.ok(body.length > 262144 && body.length < 1048576, String(body.length));
      const response = await fetch(endpoint + "/v1/ingest/traces", {
        method: "POST",
        headers: { ...ingest, "content-type": "application/json" },
        body,
      });
      assert.equal(response.status, 200, await response.text());
      assert.equal(response.headers.get("x-monitor-span-limit"), "2000");
      assert.equal(response.headers.get("x-monitor-trace-limit"), "120000");
    }
    const detail = await fetch(
      `${endpoint}/v1/traces/${traceId}?${new URLSearchParams(f.scope)}`,
      { headers: { authorization: "Bearer " + f.read.token } },
    );
    assert.equal(detail.status, 200);
    const trace = (await detail.json()).data;
    assert.equal(trace.spans.length, 1500);
    assert.equal(trace.partial, false);
    assert.equal(new Set(trace.spans.map((s: { id: string }) => s.id)).size, 1500);
    const list = await fetch(
      `${endpoint}/v1/traces?${new URLSearchParams(f.scope)}`,
      { headers: { authorization: "Bearer " + f.read.token } },
    );
    assert.equal((await list.json()).data[0].spans, 1500);
    // Every other route keeps the generic body limit.
    const metrics = await fetch(endpoint + "/v1/ingest/metrics", {
      method: "POST",
      headers: { ...ingest, "content-type": "application/json" },
      body: JSON.stringify({ ...metricBatch(now), pad: "p".repeat(300000) }),
    });
    assert.equal(metrics.status, 413);
    assert.deepEqual(await metrics.json(), { error: "body_limit" });
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test("review fixes: raw resource service.name is checked, HM_MAX_SPANS is per trace for v2, event time may be fractional", async () => {
  const f = fixture({ NODE_ENV: "test", HM_MAX_SPANS: "64" }),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const headers = { authorization: "Bearer " + f.ingest.token };
  const now = Date.now();
  const span = (trace: number, id: number): SpanV2 => ({
    traceId: hex(trace, 32),
    spanId: hex(id, 16),
    name: "work",
    kind: "internal",
    start: now - 10,
    durationMs: 1,
  });
  const post = (payload: object) =>
    monitor.app.inject({ method: "POST", url: "/v1/ingest/traces", headers, payload });
  try {
    // service.name hidden past the 128-attribute normal limit is still checked.
    const attributes: Record<string, string> = {};
    for (let i = 0; i < 150; i++) attributes[`k${i}`] = "v";
    attributes["service.name"] = "someone-else";
    const hidden = await post({
      ...v2Packet([span(1, 1)], now, 1),
      resource: { attributes },
    });
    assert.equal(hidden.statusCode, 422, hidden.body);
    assert.equal(hidden.json().error, "resource_service_mismatch");

    // 100 spans in 100 different traces: wider than HM_MAX_SPANS=64, but no
    // trace exceeds it, so a v2 packet is accepted.
    const wide = await post(
      v2Packet(Array.from({ length: 100 }, (_, i) => span(i + 10, i + 10)), now, 2),
    );
    assert.equal(wide.statusCode, 200, wide.body);

    // Store all spans. Only the detail response is capped.
    const before = f.store.memoryTraces!.rows.length;
    const deep = await post(
      v2Packet(Array.from({ length: 65 }, (_, i) => span(500, i + 500)), now, 3),
    );
    assert.equal(deep.statusCode, 200, deep.body);
    assert.equal(deep.json().data.rejectedSpans, 0);
    assert.deepEqual(deep.json().data.rejectReasons, {});
    assert.equal(
      f.store.memoryTraces!.rows.length,
      before + 65,
    );

    const detail = await monitor.app.inject({url:"/v1/traces/"+hex(500,32)+"?"+new URLSearchParams(f.scope),headers:{authorization:"Bearer "+f.read.token}});
    assert.equal(detail.json().data.spans.length,64);
    assert.equal(detail.json().data.partial,true);
    // The v1 wire schema still caps packets at 128.
    const v1 = v1Packet(now);
    const wideV1 = await post({
      ...v1,
      sequence: 4,
      spans: Array.from({ length: 65 }, (_, i) => ({
        ...v1.spans[0],
        traceId: hex(i + 900, 32),
        spanId: hex(i + 900, 16),
      })),
    });
    assert.equal(wideV1.statusCode, 200, wideV1.body);

    // Event time is epoch ms and may carry sub-millisecond precision.
    const fractional = await post(
      v2Packet(
        [{ ...span(2000, 2000), events: [{ name: "exception", time: now - 5.25 }] }],
        now,
        5,
      ),
    );
    assert.equal(fractional.statusCode, 200, fractional.body);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
