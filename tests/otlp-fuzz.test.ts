// A fixed, seeded corpus of malformed and hostile OTLP requests. Every
// request must get a well-formed OTLP answer (a 200 ExportTraceServiceResponse
// or a 4xx google.rpc.Status in the request's encoding), never a 5xx, and the
// collector must stay healthy afterwards.
import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { fixture } from "./fixture.js";
import {
  attrs,
  contentType,
  encode,
  nanos,
  otlpRequest,
  otlpSpan,
  spanId,
  traceId,
  type Encoding,
} from "./otlp-encode.js";
import { createMonitor } from "../src/server.js";
import { decodeOtlpSpan, scanOtlpTraces } from "../src/otlp-decode.js";
import { resourceIdentity } from "../src/otlp.js";
import { spanV2Schema } from "../src/protocol.js";
import { OtlpDecodeError, ProtoReader } from "../src/otlp-wire.js";

/** mulberry32: the corpus is the same on every run. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = ReturnType<typeof random>;
const int = (rng: Rng, n: number) => Math.floor(rng() * n);
const pick = <T>(rng: Rng, values: readonly T[]) => values[int(rng, values.length)];
const scope = {
  "service.namespace": "restaurant",
  "deployment.environment.name": "test",
};

/** A request using every part of the OTLP trace model. */
function baseRequest(rng: Rng, now: number) {
  const parent = spanId();
  const trace = traceId();
  return otlpRequest([
    {
      resource: { ...scope, "service.name": "api", "service.instance.id": `i-${int(rng, 4)}` },
      spans: [
        otlpSpan(now, { traceId: trace, spanId: parent, traceState: "k=v", flags: 1 }),
        otlpSpan(now, {
          traceId: trace,
          parentSpanId: parent,
          name: "SELECT orders",
          kind: 3,
          attributes: [
            ...attrs({ "db.system.name": "postgresql", n: 7, d: 1.5, b: true, list: ["a", "b"] }),
            { key: "kv", value: { kvlistValue: { values: attrs({ inner: "x" }) } } },
            { key: "raw", value: { bytesValue: "AAEC" } },
            { key: "big", value: { intValue: "9223372036854775807" } },
          ],
          droppedAttributesCount: 2,
          events: [{ timeUnixNano: nanos(now - 20), name: "exception", attributes: attrs({ "exception.type": "E" }) }],
          droppedEventsCount: 1,
          links: [{ traceId: traceId(), spanId: spanId(), traceState: "a=b", attributes: attrs({ l: 1 }) }],
          droppedLinksCount: 3,
          status: { code: 2, message: "failed" },
        }),
      ],
    },
    {
      resource: { ...scope, "service.name": "billing" },
      spans: [otlpSpan(now, { kind: 4 }), otlpSpan(now, { kind: 5 })],
      scope: { name: "billing-lib", version: "2.0.0" },
    },
  ]);
}

/** Byte-level mutations, for either encoding. */
function mutateBytes(rng: Rng, body: Buffer) {
  const out = Buffer.from(body);
  const at = () => int(rng, Math.max(1, out.length));
  switch (int(rng, 8)) {
    case 0:
      out[at()] ^= 1 << int(rng, 8);
      return out;
    case 1:
      for (let i = 0, n = 1 + int(rng, 8); i < n; i++) out[at()] = int(rng, 256);
      return out;
    case 2:
      return out.subarray(0, at());
    case 3: {
      const i = at();
      const noise = Buffer.from(Array.from({ length: 1 + int(rng, 16) }, () => int(rng, 256)));
      return Buffer.concat([out.subarray(0, i), noise, out.subarray(i)]);
    }
    case 4: {
      const i = at();
      return Buffer.concat([out.subarray(0, i), out.subarray(i + 1 + int(rng, 32))]);
    }
    case 5: {
      const i = at(),
        j = Math.min(out.length, i + 1 + int(rng, 64));
      return Buffer.concat([out.subarray(0, j), out.subarray(i, j), out.subarray(j)]);
    }
    case 6: {
      // A length or varint byte replaced by a long varint.
      const i = at();
      return Buffer.concat([out.subarray(0, i), Buffer.alloc(1 + int(rng, 10), 0xff), out.subarray(i + 1)]);
    }
    default:
      return Buffer.from(Array.from({ length: int(rng, 256) }, () => int(rng, 256)));
  }
}

const hostileValues: unknown[] = [
  null,
  true,
  -1,
  0,
  1.5,
  1e308,
  -1e308,
  "NaN",
  "Infinity",
  "-1",
  "18446744073709551616",
  "",
  "zz",
  "\u0000",
  "\ud800",
  "A".repeat(5000),
  [],
  [1, "a", null],
  {},
  { stringValue: 1 },
  { kvlistValue: { values: 5 } },
  { arrayValue: { values: [{ arrayValue: { values: [{ arrayValue: {} }] } }] } },
  { __proto__: { polluted: true } },
  { constructor: { prototype: { polluted: true } } },
];
/** Structural mutations of the JSON shape: any value replaced, removed or duplicated. */
function mutateJson(rng: Rng, request: unknown) {
  const copy = structuredClone(request) as Record<string, unknown>;
  const paths: [Record<string, unknown> | unknown[], string | number][] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach((item, i) => (paths.push([node, i]), walk(item)));
    else if (node && typeof node === "object")
      for (const key of Object.keys(node)) {
        paths.push([node as Record<string, unknown>, key]);
        walk((node as Record<string, unknown>)[key]);
      }
  };
  walk(copy);
  for (let i = 0, n = 1 + int(rng, 3); i < n; i++) {
    const [parent, key] = pick(rng, paths);
    const action = int(rng, 4);
    if (action === 0) delete (parent as Record<string, unknown>)[key];
    else if (action === 1 && Array.isArray(parent))
      parent.push(...Array.from({ length: 1 + int(rng, 3) }, () => structuredClone(parent[0])));
    else (parent as Record<string, unknown>)[key] = structuredClone(pick(rng, hostileValues));
  }
  return Buffer.from(JSON.stringify(copy));
}

/** An AnyValue nested `levels` deep in key-value lists, built without recursion. */
function deepProtobufAttribute(levels: number) {
  const varint = (n: number) => {
    const out: number[] = [];
    while (n >= 0x80) out.push((n & 0x7f) | 0x80), (n >>>= 7);
    out.push(n);
    return Buffer.from(out);
  };
  const innermost = Buffer.from([0x0a, 0x01, 0x78]); // AnyValue{string_value: "x"}
  const key = Buffer.from([0x0a, 0x01, 0x6b]); // KeyValue.key = "k"
  const prefixes: Buffer[] = [];
  let length = innermost.length;
  for (let i = 0; i < levels; i++) {
    const value = Buffer.concat([Buffer.from([0x12]), varint(length)]);
    const keyValue = key.length + value.length + length;
    const entry = Buffer.concat([Buffer.from([0x0a]), varint(keyValue)]);
    const list = Buffer.concat([Buffer.from([0x32]), varint(entry.length + keyValue)]);
    const prefix = Buffer.concat([list, entry, key, value]);
    prefixes.push(prefix);
    length += prefix.length;
  }
  return Buffer.concat([...prefixes.reverse(), innermost]);
}
function hostileCases(now: number): [string, Buffer, Encoding, Record<string, string>?][] {
  const one = (fields: Record<string, unknown>, resource: Record<string, unknown> = {}) =>
    otlpRequest([{ resource: { ...scope, "service.name": "api", ...resource }, spans: [otlpSpan(now, fields)] }]);
  const deepJson = (levels: number) =>
    Buffer.from(
      JSON.stringify(one({ attributes: [] })).replace(
        '"attributes":[]',
        '"attributes":[{"key":"deep","value":' +
          '{"kvlistValue":{"values":[{"key":"k","value":'.repeat(levels) +
          '{"stringValue":"x"}' +
          "}]}}".repeat(levels) +
          "}]",
      ),
    );
  // A protobuf span holding the deep attribute, wrapped by hand.
  const deepProtobuf = (() => {
    const base = encode(one({ attributes: [] }), "protobuf");
    const attribute = deepProtobufAttribute(20000);
    const keyValue = Buffer.concat([Buffer.from([0x0a, 0x01, 0x64, 0x12]), varintOf(attribute.length), attribute]);
    const span = Buffer.concat([field(field(field(base, 1), 2), 2), Buffer.from([0x4a]), varintOf(keyValue.length), keyValue]);
    const scopeSpans = wrap(2, span);
    const resourceSpans = Buffer.concat([wrap(1, field(field(base, 1), 1)), wrap(2, scopeSpans)]);
    return wrap(1, resourceSpans);
  })();
  const invalidUtf8 = (() => {
    const body = encode(one({ name: "Zk", attributes: attrs({ s: "Zk" }) }), "protobuf");
    for (let i = body.indexOf("Zk"); i >= 0; i = body.indexOf("Zk", i + 1)) body[i] = 0xc3;
    return body;
  })();
  const prototypeKeys = [
    { key: "__proto__", value: { arrayValue: { values: [{ stringValue: "x" }] } } },
    { key: "constructor", value: { kvlistValue: { values: attrs({ prototype: "p" }) } } },
    { key: "hasOwnProperty", value: { stringValue: "h" } },
  ];
  const many = Array.from({ length: 50000 }, (_, i) => ({ key: `k${i}`, value: { intValue: String(i) } }));
  return [
    ["deep kvlist nesting (protobuf)", deepProtobuf, "protobuf"],
    ["deep kvlist nesting (JSON)", deepJson(10000), "json"],
    ["deeply nested JSON arrays", Buffer.from("[".repeat(200000) + "]".repeat(200000)), "json"],
    ["50000 attributes on one span", encode(one({ attributes: many }), "protobuf"), "protobuf"],
    ["a 900 KB span name", encode(one({ name: "n".repeat(900000) }), "protobuf"), "protobuf"],
    ["prototype keys (JSON)", encode(one({ attributes: prototypeKeys }, JSON.parse('{"__proto__":"p"}')), "json"), "json"],
    ["prototype keys (protobuf)", encode(one({ attributes: prototypeKeys }), "protobuf"), "protobuf"],
    ["uppercase hex ids", encode(one({ traceId: traceId().toUpperCase(), spanId: spanId().toUpperCase() }), "json"), "json"],
    ["ids of the wrong length", encode(one({ traceId: "abc", spanId: "0102030405060708ff" }), "protobuf"), "protobuf"],
    ["invalid UTF-8 in strings", invalidUtf8, "protobuf"],
    ["a field number of 0", Buffer.from([0x02, 0x00]), "protobuf"],
    ["a group wire type", Buffer.from([0x0b, 0x0c]), "protobuf"],
    ["a length past the end", Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]), "protobuf"],
    // An unknown varint field (99) whose value runs past 10 bytes.
    ["an 11-byte varint", Buffer.from([0x98, 0x06, ...Array(10).fill(0xff), 0x01]), "protobuf"],
    ["gzip of nothing", gzipSync(Buffer.alloc(0)), "protobuf", { "content-encoding": "gzip" }],
    ["gzip header on a plain body", encode(one({}), "json"), "json", { "content-encoding": "gzip" }],
    ["truncated gzip", gzipSync(encode(one({}), "protobuf")).subarray(0, 20), "protobuf", { "content-encoding": "gzip" }],
    ["JSON null", Buffer.from("null"), "json"],
    ["JSON array", Buffer.from("[]"), "json"],
    ["JSON string", Buffer.from('"resourceSpans"'), "json"],
    ["a UTF-8 BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), encode(one({}), "json")]), "json"],
    ["int64 overflow times", encode(one({ startTimeUnixNano: "99999999999999999999", endTimeUnixNano: "-5" }), "json"), "json"],
    ["numeric enums out of range", encode(one({ kind: 4294967295, status: { code: -1 } }), "json"), "json"],
    ["intValue past int64 (#168)", encode(one({ attributes: [{ key: "n", value: { intValue: "18446744073709551615" } }] }), "json"), "json"],
    ["a gzip bomb (256 MiB of zeros)", bomb, "protobuf", { "content-encoding": "gzip" }],
    ["a gzip bomb (JSON)", bomb, "json", { "content-encoding": "gzip" }],
    ...(["protobuf", "json"] as const).map(
      (encoding): [string, Buffer, Encoding] => [
        `an attribute array of 5000 values (${encoding})`,
        encode(one({ attributes: attrs({ list: Array.from({ length: 5000 }, (_, i) => i) }) }), encoding),
        encoding,
      ],
    ),
    // 400 KB of empty Span messages of a valid resource: each decoded,
    // rejected and counted.
    [
      "200000 empty spans",
      wrap(
        1,
        Buffer.concat([
          wrap(1, field(field(encode(one({}), "protobuf"), 1), 1)),
          wrap(2, Buffer.concat(Array.from({ length: 200000 }, () => Buffer.from([0x12, 0x00])))),
        ]),
      ),
      "protobuf",
    ],
    [
      "100000 empty JSON spans",
      Buffer.from(
        JSON.stringify({
          resourceSpans: [{ ...one({}).resourceSpans[0], scopeSpans: [{ spans: Array(100000).fill({}) }] }],
        }),
      ),
      "json",
    ],
  ];
}
// 256 MiB of zeros compresses to about 255 KiB, under the 1 MiB body limit.
const bomb = gzipSync(Buffer.alloc(256 * 1024 * 1024), { level: 9 });
function varintOf(n: number) {
  const out: number[] = [];
  while (n >= 0x80) out.push((n & 0x7f) | 0x80), (n >>>= 7);
  out.push(n);
  return Buffer.from(out);
}
const wrap = (number: number, payload: Buffer) =>
  Buffer.concat([varintOf(number * 8 + 2), varintOf(payload.length), payload]);
/** The first length-delimited field `number` of a protobuf message. */
function field(buffer: Buffer, number: number) {
  const r = new ProtoReader(buffer);
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field !== number) r.skip(wire);
    else {
      const { start, end } = r.bytes();
      return buffer.subarray(start, end);
    }
  }
  throw new Error("missing field " + number);
}

test("a fixed corpus of 600+ malformed OTLP requests never fails the collector or gets a malformed answer", async () => {
  const f = fixture({
    NODE_ENV: "test",
    HM_REQUESTS_PER_MINUTE: "1000",
    HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
    HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
    HM_MAX_SPANS_PER_SECOND: "100000",
  });
  f.store.register({
    ...f.scope,
    service: "billing",
    type: "api",
    displayName: "Billing",
    metricNames: ["http.requests"],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const token = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" }).token;
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const rng = random(0x07c1);
    const now = Date.now();
    const cases: [string, Buffer, Encoding, Record<string, string>?][] = hostileCases(now);
    for (let i = 0; i < 640; i++) {
      const encoding: Encoding = i % 2 ? "json" : "protobuf";
      const request = baseRequest(rng, now);
      let body =
        encoding === "json" && rng() < 0.5
          ? mutateJson(rng, request)
          : mutateBytes(rng, encode(request, encoding));
      const headers: Record<string, string> = {};
      if (rng() < 0.15) {
        body = gzipSync(body);
        headers["content-encoding"] = "gzip";
      }
      cases.push([`mutation ${i}`, body, encoding, headers]);
    }
    assert.ok(cases.length >= 500);
    const outcomes = new Map<string, number>();
    const rssBefore = process.memoryUsage().rss;
    let slowest = { label: "", ms: 0 },
      rssPeak = rssBefore;
    for (const [label, body, encoding, headers] of cases) {
      const started = performance.now();
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/traces",
        headers: {
          authorization: "Bearer " + token,
          "content-type": contentType(encoding),
          ...headers,
        },
        payload: body,
      });
      const ms = performance.now() - started;
      if (ms > slowest.ms) slowest = { label, ms };
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
      const status = response.statusCode;
      assert.ok([200, 400, 413].includes(status), `${label}: ${status} ${response.body}`);
      assert.equal(response.headers["content-type"], contentType(encoding), label);
      if (status === 200) {
        const partial =
          encoding === "json"
            ? JSON.parse(response.body).partialSuccess
            : ProtobufTraceSerializer.deserializeResponse(response.rawPayload).partialSuccess;
        if (partial) {
          assert.ok(Number(partial.rejectedSpans) > 0, label);
          assert.match(partial.errorMessage, /^\d+ of \d+ spans rejected: [a-z_]+ \d+/, label);
        }
        outcomes.set(partial ? "partial" : "accepted", (outcomes.get(partial ? "partial" : "accepted") ?? 0) + 1);
      } else {
        const r = new ProtoReader(response.rawPayload);
        const body =
          encoding === "json"
            ? JSON.parse(response.body)
            : (() => {
                const value = { code: 0, message: "" };
                while (!r.done()) {
                  const { field, wire } = r.tag();
                  if (field === 1) value.code = r.varint();
                  else if (field === 2) value.message = r.string();
                  else r.skip(wire);
                }
                return value;
              })();
        assert.equal(body.code, status === 400 ? 3 : 8, label);
        if (status === 413) assert.match(body.message, /^decoded_body_limit/, label);
        assert.match(body.message, /^[a-z_]+(: .+)?$/, label);
        outcomes.set(String(status), (outcomes.get(String(status)) ?? 0) + 1);
      }
    }
    // The corpus reaches every outcome, not only the decoder's refusals.
    for (const outcome of ["accepted", "partial", "400"]) assert.ok(outcomes.get(outcome)! > 20, JSON.stringify([...outcomes]));
    assert.equal(outcomes.get("413"), 2, "the two gzip bombs");
    // Bounded time and memory per request, whatever the body.
    assert.ok(slowest.ms < 3000, JSON.stringify(slowest));
    assert.ok(rssPeak - rssBefore < 512 * 1024 * 1024, String(rssPeak - rssBefore));
    assert.equal(f.store.one<{ result: string }>("PRAGMA integrity_check")!.result ?? "ok", "ok");
    // Prototype keys were stored as plain attributes, in both encodings.
    // "__proto__" is dropped and counted as dropped.
    const prototypeRows = f.store.all<{ attributes: string; dropped: number }>(
      "SELECT otel_attributes AS attributes,dropped_attributes AS dropped FROM spans WHERE otel_attributes LIKE '%hasOwnProperty%'",
    );
    assert.equal(prototypeRows.length, 2);
    for (const row of prototypeRows) {
      const value = JSON.parse(row.attributes);
      assert.equal(Object.getPrototypeOf(value), Object.prototype);
      assert.equal(Object.hasOwn(value, "__proto__"), false);
      assert.equal(value.hasOwnProperty, "h");
      assert.equal(value.constructor, '{"prototype":"p"}');
      assert.equal(row.dropped, 1);
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    const list = await monitor.app.inject({
      url: `/v1/traces?${new URLSearchParams(f.scope)}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(list.statusCode, 200);
    assert.ok(list.json().data.length > 0);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("the decoder throws only its own errors over 20000 mutated bodies, and decoded requests always map", () => {
  const rng = random(0x5eed);
  const now = Date.now();
  const credential = { spec: { role: "ingest", owner: "tests", scopes: [{ app: "restaurant", environment: "test" }], services: "*" } } as never;
  let decoded = 0;
  for (let i = 0; i < 20000; i++) {
    const encoding: Encoding = i % 2 ? "json" : "protobuf";
    const request = baseRequest(rng, now);
    const body =
      encoding === "json" && rng() < 0.5 ? mutateJson(rng, request) : mutateBytes(rng, encode(request, encoding));
    try {
      const scan = scanOtlpTraces(body, encoding, 100000);
      decoded++;
      for (const resource of scan.resources) {
        resourceIdentity(resource.attributes, credential);
        for (const { spans } of resource.scopes)
          for (const source of spans) {
            const span = spanV2Schema.safeParse(decodeOtlpSpan(encoding, source)).data;
            if (span) assert.match(span.traceId, /^[a-f0-9]{32}$/);
          }
      }
    } catch (error) {
      if (error instanceof OtlpDecodeError) continue;
      throw new Error(`case ${i} (${encoding}) threw ${String(error)}`, { cause: error });
    }
  }
  assert.ok(decoded > 5000, String(decoded));
});
