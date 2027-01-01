import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { cpus, platform } from "node:os";
import { fileURLToPath } from "node:url";
import { fixture } from "../dist/tests/fixture.js";
import { attrs, encode, otlpRequest, otlpSpan, spanId, traceId } from "../dist/tests/otlp-encode.js";
import { decodeOtlpSpan, scanOtlpTraces } from "../dist/src/otlp-decode.js";
import { createMonitor } from "../dist/src/server.js";
import { createStorageRuntime } from "../dist/src/storage-runtime.js";
import { qualificationDirectory, qualificationReport } from "./qualification-directory.mjs";
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

// OTLP/HTTP ingest measurements on this machine, every number from one run:
// - decode CPU per span (framing and lazy span decoding, no storage);
// - the longest block (event-loop delay) of the trace worker per request, for
//   realistic batches and for a 4 MiB body of minimal spans, default limits;
// - throughput and latency of 512-span exports (a BatchSpanProcessor's
//   default batch) through the network front and the storage worker, both
//   content types, with the span quota raised so they measure
//   the collector and not the limits;
// - GET /v1/traces latency while an 8192-span export is stored;
// - peak RSS of a fresh collector process taking 4 MiB bodies (in a child
//   process: `node scripts/measure-otlp.mjs rss`).
const raised = {
  NODE_ENV: "test",
  HM_MAX_SPANS_PER_SECOND: "100000",
  HM_REQUESTS_PER_MINUTE: "1000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
};
const resource = {
  "service.name": "api",
  "service.namespace": "restaurant",
  "deployment.environment.name": "test",
  "service.instance.id": "api-1",
  "host.name": "measure-host",
  "telemetry.sdk.language": "nodejs",
};
/** A server span with the attributes HTTP instrumentation sets. */
const httpSpan = (now, trace, parent) =>
  otlpSpan(now, {
    traceId: trace,
    ...(parent ? { parentSpanId: parent } : {}),
    attributes: attrs({
      "http.route": "/orders/:id",
      "http.request.method": "GET",
      "http.response.status_code": 200,
      "url.path": "/orders/42",
      "server.address": "api.internal",
      "network.protocol.version": "1.1",
      "user_agent.original": "Mozilla/5.0 (X11; Linux x86_64)",
    }),
  });
/** `count` spans in traces of `perTrace`, each a root and its children. */
function spans(count, now = Date.now(), perTrace = 16) {
  const out = [];
  let trace, root;
  for (let i = 0; i < count; i++) {
    if (i % perTrace === 0) (trace = traceId()), (root = undefined);
    const span = httpSpan(now, trace, root);
    root ??= span.spanId;
    out.push(span);
  }
  return out;
}
const body = (list, encoding, extra = {}) =>
  encode(otlpRequest([{ resource: { ...resource, ...extra }, spans: list }]), encoding);
/** About the largest body of `make(n)` spans that stays under `bytes`. */
function fill(bytes, encoding, make) {
  const perSpan = body(make(1000), encoding).length / 1000;
  for (let count = Math.floor(bytes / perSpan); ; count = Math.floor(count * 0.995)) {
    const list = make(count);
    if (body(list, encoding).length <= bytes) return list;
  }
}
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const round = (value, digits = 1) => Number(value.toFixed(digits));
const mib = (bytes) => round(bytes / 1024 ** 2);
const cap = 4 * 1024 * 1024;

if (process.argv[2] === "rss") {
  // A fresh collector process: peak RSS before and after 4 MiB bodies, built
  // by the parent so that building them does not count.
  const [protobufFile, jsonFile] = process.argv.slice(3);
  const f = fixture({ NODE_ENV: "test", HM_MAX_SPANS_PER_SECOND: "100000" });
  f.store.close();
  const runtime = await createStorageRuntime({ config: f.config, timers: false, background: false });
  const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  const post = async (payload, encoding, gzip = false) => {
    const response = await fetch(endpoint + "/v1/traces", {
      method: "POST",
      headers: {
        authorization: "Bearer " + f.ingest.token,
        "content-type": encoding === "json" ? "application/json" : "application/x-protobuf",
        ...(gzip ? { "content-encoding": "gzip" } : {}),
      },
      body: gzip ? gzipSync(payload) : payload,
    });
    await response.arrayBuffer();
    return response.status;
  };
  const peak = () => process.resourceUsage().maxRSS * 1024;
  const result = {};
  assert.equal(await post(body(spans(512), "protobuf"), "protobuf"), 200);
  result.afterStartup = mib(peak());
  for (const [encoding, file] of [["protobuf", protobufFile], ["json", jsonFile]]) {
    const payload = readFileSync(file);
    const statuses = [await post(payload, encoding), await post(payload, encoding, true)];
    // Spans are replayed (already stored with the same content, so accepted
    // without a second row): the decode and admission work is the same.
    assert.ok(statuses.every((status) => status === 200), String(statuses));
    result[`after4MiB${encoding === "json" ? "Json" : "Protobuf"}`] = { bytes: payload.length, peakMiB: mib(peak()) };
  }
  // Two at once: the front runs at most two exports.
  const payload = readFileSync(jsonFile);
  const both = await Promise.all([post(payload, "json"), post(payload, "json", true)]);
  result.afterTwoConcurrent4MiBJson = { statuses: both, peakMiB: mib(peak()) };
  await runtime.close();
  f.destroy();
  console.log(JSON.stringify(result));
  process.exit(0);
}

const report = {
  measuredAt: new Date().toISOString(),
  node: process.version,
  os: platform(),
  cpu: cpus()[0]?.model,
  logicalCpus: cpus().length,
};

// --- Decode CPU --------------------------------------------------------------
report.decode = {};
for (const encoding of ["protobuf", "json"])
  for (const count of [512, 8192]) {
    const payload = body(spans(count), encoding);
    const decodeAll = () => {
      const scan = scanOtlpTraces(payload, encoding, 1e6);
      let decoded = 0;
      for (const r of scan.resources)
        for (const s of r.scopes) for (const raw of s.spans) decoded += Number(decodeOtlpSpan(encoding, raw) !== null);
      assert.equal(decoded, count);
    };
    for (let i = 0; i < 3; i++) decodeAll();
    const iterations = count === 512 ? 200 : 20;
    const before = process.cpuUsage();
    for (let i = 0; i < iterations; i++) decodeAll();
    const used = process.cpuUsage(before);
    const ms = (used.user + used.system) / 1000 / iterations;
    report.decode[`${encoding} ${count}`] = { bytes: payload.length, cpuMs: round(ms, 2), usPerSpan: round((ms * 1000) / count, 2) };
  }

// --- Trace-worker block per request ---------------------------------------------
{
  // The in-process monitor does in one thread what the trace worker does in
  // its own, except for writing the rows as JSON for ClickHouse. Its
  // event-loop delay is the longest synchronous stretch of one request. Reads
  // do not wait for it: see readsDuring8192Export.
  const f = fixture({ NODE_ENV: "test", HM_REQUESTS_PER_MINUTE: "1000" });
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  const post = (payload, encoding, gzip) =>
    monitor.app.inject({
      method: "POST",
      url: "/v1/traces",
      headers: {
        authorization: "Bearer " + f.ingest.token,
        "content-type": encoding === "json" ? "application/json" : "application/x-protobuf",
        ...(gzip ? { "content-encoding": "gzip" } : {}),
      },
      payload: gzip ? gzipSync(payload) : payload,
    });
  // The most spans a body can carry: valid, with no attributes. Past the
  // span window (20000 by default) they are only counted.
  const minimal = (count) => {
    const now = Date.now();
    let trace;
    return Array.from({ length: count }, (_, i) => {
      if (i % 16 === 0) trace = traceId();
      return { traceId: trace, spanId: spanId(), name: "op", kind: 1, startTimeUnixNano: otlpSpan(now).startTimeUnixNano, endTimeUnixNano: otlpSpan(now).endTimeUnixNano };
    });
  };
  report.workerBlock = {};
  // Warm (JIT, statement cache) before measuring.
  assert.equal((await post(body(spans(512), "protobuf"), "protobuf", false)).statusCode, 200);
  let instance = 0;
  for (const [label, encoding, make, gzip] of [
    ["512 spans, protobuf", "protobuf", () => spans(512), false],
    ["512 spans, json", "json", () => spans(512), false],
    ["8192 spans, protobuf+gzip", "protobuf", () => spans(8192), true],
    ["4096 spans, json+gzip", "json", () => spans(4096), true],
    ["4 MiB of spans, protobuf", "protobuf", () => fill(cap - 1024, "protobuf", spans), false],
    ["4 MiB of spans, json", "json", () => fill(cap - 1024, "json", spans), false],
    ["4 MiB of minimal spans, protobuf", "protobuf", () => fill(cap - 1024, "protobuf", minimal), false],
    ["4 MiB of minimal spans, json", "json", () => fill(cap - 1024, "json", minimal), false],
  ]) {
    const list = make();
    // A fresh 10-second span window and instance for each request.
    await new Promise((resolve) => setTimeout(resolve, 10000 - (Date.now() % 10000) + 20));
    const payload = body(list, encoding, { "service.instance.id": `api-${instance++ % 6}` });
    delay.reset();
    const started = performance.now();
    const response = await post(payload, encoding, gzip);
    const ms = performance.now() - started;
    assert.equal(response.statusCode, 200, response.body);
    // The delay of a block that lasts until the response is recorded only
    // when the sampling timer next runs.
    await new Promise((resolve) => setTimeout(resolve, 20));
    report.workerBlock[label] = {
      spans: list.length,
      bytes: payload.length,
      requestMs: round(ms),
      longestBlockMs: round(delay.max / 1e6),
    };
  }
  delay.disable();
  await monitor.close();
  f.destroy();
}

// --- Through the network front ------------------------------------------------
{
  const f = fixture(raised);
  f.store.close();
  const runtime = await createStorageRuntime({ config: f.config, timers: false, background: false });
  const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  const post = async (payload, encoding, gzip = false) => {
    const started = performance.now();
    const response = await fetch(endpoint + "/v1/traces", {
      method: "POST",
      headers: {
        authorization: "Bearer " + f.ingest.token,
        "content-type": encoding === "json" ? "application/json" : "application/x-protobuf",
        ...(gzip ? { "content-encoding": "gzip" } : {}),
      },
      body: payload,
    });
    const answer = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, answer.toString());
    assert.ok(answer.length === 0 || answer.toString() === "{}", answer.toString());
    return performance.now() - started;
  };
  report.exports512 = {};
  for (const encoding of ["protobuf", "json"])
    for (const concurrency of [1, 2]) {
      const requests = 120;
      const payloads = Array.from({ length: requests + 10 }, () => body(spans(512), encoding));
      for (const payload of payloads.splice(0, 10)) await post(payload, encoding);
      const latencies = [];
      const started = performance.now();
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          for (let payload; (payload = payloads.shift()); ) latencies.push(await post(payload, encoding));
        }),
      );
      const seconds = (performance.now() - started) / 1000;
      report.exports512[`${encoding}, ${concurrency} client${concurrency > 1 ? "s" : ""}`] = {
        exports: requests,
        spansPerSecond: Math.round((requests * 512) / seconds),
        p50Ms: round(percentile(latencies, 50)),
        p95Ms: round(percentile(latencies, 95)),
      };
    }
  // GET /v1/traces while an 8192-span export is stored.
  const read = async () => {
    const started = performance.now();
    const response = await fetch(`${endpoint}/v1/traces?${new URLSearchParams({ ...f.scope, limit: "50" })}`, {
      headers: { authorization: "Bearer " + f.read.token },
    });
    await response.arrayBuffer();
    assert.equal(response.status, 200);
    return performance.now() - started;
  };
  const idle = [];
  for (let i = 0; i < 100; i++) idle.push(await read());
  const during = [],
    exportsMs = [];
  for (let round_ = 0; round_ < 5; round_++) {
    const payload = gzipSync(body(spans(8192), "protobuf"));
    let done = false;
    const exported = post(payload, "protobuf", true).then((ms) => ((done = true), ms));
    while (!done) during.push(await read());
    exportsMs.push(await exported);
  }
  report.readsDuring8192Export = {
    idle: { reads: idle.length, p50Ms: round(percentile(idle, 50)), p95Ms: round(percentile(idle, 95)), maxMs: round(Math.max(...idle)) },
    during: { reads: during.length, p50Ms: round(percentile(during, 50)), p95Ms: round(percentile(during, 95)), maxMs: round(Math.max(...during)) },
    exportMs: exportsMs.map((ms) => round(ms)),
  };
  await runtime.close();
  f.destroy();
}

// --- Peak RSS: a fresh process ---------------------------------------------------
const files = qualificationDirectory("measure-otlp");
for (const encoding of ["protobuf", "json"])
  writeFileSync(`${files}/${encoding}`, body(fill(cap - 1024, encoding, spans), encoding));
report.peakRss = JSON.parse(
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), "rss", `${files}/protobuf`, `${files}/json`], {
    encoding: "utf8",
    env: process.env,
  })
    .trim()
    .split("\n")
    .at(-1),
);
writeFileSync(qualificationReport(), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
