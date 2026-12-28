import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { gzipSync } from "node:zlib";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { context, defaultTextMapGetter, diag, DiagLogLevel, ROOT_CONTEXT, SpanKind, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter as ProtoExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPTraceExporter as JsonExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { JsonTraceSerializer, ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { MonitorClient } from "../dist/sdk/index.js";
import { configuration } from "../dist/src/config.js";
import { Store } from "../dist/src/store.js";
import { createStorageRuntime } from "../dist/src/storage-runtime.js";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

// OTLP/HTTP interoperability with the official OpenTelemetry clients
// (`npm run test:interop`), against a collector (network front and storage worker) started here on 127.0.0.1
// with the default limits:
// - the JS SDK's protobuf, gzip protobuf and JSON exporters behind a
//   BatchSpanProcessor, one 1500-span trace each (three exports);
// - the Python SDK's protobuf (gzip) and JSON exporters, configured only by
//   OTEL_* variables;
// - a real OpenTelemetry Collector (the contrib distribution, in Docker) with
//   the configuration in docs/otlp.md, between the JS SDK and PulseRill;
// - one trace across three services over real HTTP: the Python SDK (through
//   the OpenTelemetry Collector) calls a service on the PulseRill SDK, which
//   calls one on the OpenTelemetry JS SDK;
// - an OpenTelemetry Collector-shaped batch: 8192 spans (the batch
//   processor's default send_batch_size) from four services, two instances
//   and two instrumentation scopes each, in 256 traces that cross services,
//   serialized by the official OTLP transformer and sent as gzip protobuf
//   with one services credential, as a Collector's otlphttp exporter does;
//   the same batch as gzip JSON (over the 4 MiB decoded cap: 413), and a
//   4096-span gzip JSON batch.
// Every trace is read back through GET /v1/traces/{id}: parents, attributes
// and resources.
//
// Needs Linux with Docker and python3. The Python packages are installed once
// into .local/interop-python; PULSERILL_PYTHON names a python that already has
// them instead.
const collectorImage =
  "otel/opentelemetry-collector-contrib:0.167.0@sha256:f563e1c93442c64c14b6922c9ec92ef611b74af509987e17014e685d64f2b8d0";
const pythonPackages = [
  "opentelemetry-sdk==1.46.2",
  "opentelemetry-exporter-otlp-proto-http==1.46.2",
  "opentelemetry-exporter-otlp-json-http==0.67b2",
];
const run = promisify(execFile);
/** Stops with `message` alone when a tool the run needs is missing. */
const need = async (message, command, args) => {
  try {
    await run(command, args, { encoding: "utf8", timeout: 300000 });
  } catch (error) {
    console.error(`${message}\n${(error.stderr || error.message).trim().slice(-1000)}`);
    process.exit(2);
  }
};
await need("The interoperability test needs Docker, for the OpenTelemetry Collector, and `docker info` failed.", "docker", ["info"]);
let python = process.env.PULSERILL_PYTHON;
if (!python) {
  const environment = ".local/interop-python";
  python = environment + "/bin/python";
  const imports = `from importlib.metadata import version; assert all(version(p) == v for p, v in (x.split("==") for x in ${JSON.stringify(pythonPackages)}))`;
  const installed = existsSync(python) && (await run(python, ["-I", "-c", imports]).then(() => true, () => false));
  if (!installed) {
    await need("The interoperability test needs python3 with its venv module (or PULSERILL_PYTHON).", "python3", ["-m", "venv", "--clear", environment]);
    await need("Installing the OpenTelemetry Python packages failed.", python, ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", ...pythonPackages]);
  }
}
if (!(await run("docker", ["image", "inspect", collectorImage]).then(() => true, () => false)))
  await need(`Pulling ${collectorImage} failed.`, "docker", ["pull", "--quiet", collectorImage]);

const scope = { app: "interop", environment: "qualification" };
const directory = qualificationDirectory("otlp-interop");
const config = configuration({ HM_DATA_DIR: directory + "/data", HM_DISK_HEADROOM_MB: "0" });
const collectorServices = ["gateway", "orders", "billing", "inventory"];
const setup = new Store(config);
for (const service of ["js-api", "py-api", "sdk-api", ...collectorServices])
  setup.register({
    ...scope,
    service,
    type: "api",
    displayName: service,
    metricNames: ["http.requests"],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
// An SDK sends with its own service's credential; a Collector with one that lists services.
const token = (service) =>
  setup.issue({ role: "ingest", owner: "interop", scopes: [scope], service }).token;
const tokens = {
  js: token("js-api"),
  python: token("py-api"),
  sdk: token("sdk-api"),
  collector: setup.issue({
    role: "ingest",
    owner: "interop",
    scopes: [scope],
    services: [...collectorServices, "js-api", "py-api"],
  }).token,
};
const read = setup.issue({ role: "read", owner: "interop", scopes: [scope] }).token;
setup.close();

const warnings = [];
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
const runtime = await createStorageRuntime({ config, background: false });
const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
const freePort = async () => {
  const server = createTcpServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
};
/** Starts the OpenTelemetry Collector as docs/otlp.md configures it. */
const startCollector = async () => {
  const port = await freePort();
  let yaml = readFileSync("docs/otlp.md", "utf8").match(/```yaml\n([\s\S]*?)```/)[1];
  for (const [documented, here] of [
    ["https://collector.example", endpoint],
    ["127.0.0.1:4318", `127.0.0.1:${port}`],
  ]) {
    assert.equal(yaml.split(documented).length, 2, `docs/otlp.md names ${documented} once`);
    yaml = yaml.replace(documented, here);
  }
  const file = directory + "/otelcol.yaml";
  writeFileSync(file, yaml, { mode: 0o644 });
  const name = `pulserill-interop-${process.pid}-${port}`;
  const child = spawn(
    "docker",
    ["run", "--rm", "--name", name, "--network", "host", "--tmpfs", "/var/lib/otelcol/queue:rw,noexec,nosuid,size=64m,mode=1777", "-e", "PULSERILL_INGEST_TOKEN", "-v", `${file}:/etc/otelcol.yaml:ro`,
      // Its own metrics listener would take a fixed host port.
      collectorImage, "--config", "/etc/otelcol.yaml", "--config", "yaml:service::telemetry::metrics::level: none"],
    { env: { ...process.env, PULSERILL_INGEST_TOKEN: tokens.collector }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (log = (log + chunk).slice(-20000)));
  const stop = () => run("docker", ["rm", "--force", name]).catch(() => {});
  const listening = () =>
    new Promise((done) => {
      const socket = connect(port, "127.0.0.1", () => { socket.destroy(); done(true); });
      socket.on("error", () => done(false));
    });
  for (const deadline = Date.now() + 60000; !(await listening()); await pause(250))
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error("the OpenTelemetry Collector did not start");
    }
  return { endpoint: `http://127.0.0.1:${port}`, stop, log: () => log };
};
let otelcol;
// The deadline's SIGTERM: the container is not a child process, so remove it here.
process.once("SIGTERM", async () => {
  await otelcol?.stop();
  process.exit(1);
});
const report = { endpoint: "127.0.0.1", clients: [] };
const identity = { "service.namespace": scope.app, "deployment.environment.name": scope.environment };
try {
  otelcol = await startCollector();
  const get = async (path, query = {}) => {
    const response = await fetch(`${endpoint}${path}?${new URLSearchParams({ ...scope, ...query })}`, {
      headers: { authorization: "Bearer " + read },
    });
    return { status: response.status, body: await response.json() };
  };
  /** The trace once it holds `spans` spans; it is listed too. */
  const stored = async (id, spans) => {
    for (const deadline = Date.now() + 30000; Date.now() < deadline; await pause(250)) {
      const detail = await get(`/v1/traces/${id}`);
      if (detail.status === 200 && detail.body.data.spans.length === spans) {
        // Listed too: page through the list (newest first, 100 a page).
        let listed = false;
        for (let cursor = null, page = 0; !listed && page < 20; page++) {
          const list = await get("/v1/traces", { limit: "100", ...(cursor ? { cursor } : {}) });
          assert.equal(list.status, 200);
          listed = list.body.data.some((row) => row.id === id);
          cursor = list.body.nextCursor;
          if (!cursor) break;
        }
        assert.ok(listed, `${id} listed`);
        return detail.body.data;
      }
    }
    throw new Error(`trace ${id} did not reach ${spans} spans`);
  };
  const resourceOf = (detail, span) =>
    detail.resources.find((resource) => resource.id === span.otel.resource).attributes;
  /** Every span's parent is the expected one, and none is missing. */
  const parents = (detail, expected) => {
    for (const span of detail.spans) {
      assert.equal(span.parent, expected.get(span.id) ?? null, `parent of ${span.name}`);
      assert.equal(span.missingParent, false);
    }
  };

  // --- OpenTelemetry JS SDK ----------------------------------------------
  for (const [encoding, exporter] of [
    ["protobuf", new ProtoExporter({ url: endpoint + "/v1/traces", headers: { authorization: "Bearer " + tokens.js } })],
    ["protobuf+gzip", new ProtoExporter({ url: endpoint + "/v1/traces", headers: { authorization: "Bearer " + tokens.js }, compression: "gzip" })],
    ["protobuf through the OpenTelemetry Collector", new ProtoExporter({ url: otelcol.endpoint + "/v1/traces" })],
    ["json", new JsonExporter({ url: endpoint + "/v1/traces", headers: { authorization: "Bearer " + tokens.js } })],
  ]) {
    const results = [];
    const provider = new BasicTracerProvider({
      // As the Node SDK builds it: telemetry.sdk.* and the service's own attributes.
      resource: defaultResource().merge(
        resourceFromAttributes({
          ...identity,
          "service.name": "js-api",
          "service.instance.id": `js-${encoding.replace(/[^a-z]+/gi, "-")}`,
          "host.name": "interop-host",
        }),
      ),
      spanProcessors: [
        new BatchSpanProcessor(
          {
            export: (spans, done) =>
              exporter.export(spans, (result) => {
                results.push({ spans: spans.length, code: result.code });
                done(result);
              }),
            shutdown: () => exporter.shutdown(),
          },
          { maxExportBatchSize: 512, maxQueueSize: 4096 },
        ),
      ],
    });
    const tracer = provider.getTracer("interop-js", "1.0.0");
    const root = tracer.startSpan("GET /gateway", {
      kind: SpanKind.SERVER,
      attributes: { "http.route": "/gateway", "http.request.method": "GET" },
    });
    const expected = new Map();
    const parent = trace.setSpan(context.active(), root);
    // Semantic conventions before 1.21, as older instrumentations still send.
    const fetchSpan = tracer.startSpan(
      "fetch GET https://payments.example/charge?token=interop-secret",
      {
        kind: SpanKind.CLIENT,
        attributes: { "http.method": "GET", "net.peer.name": "payments.example", "http.url": "https://payments.example/charge?token=interop-secret" },
      },
      parent,
    );
    fetchSpan.end();
    expected.set(fetchSpan.spanContext().spanId, root.spanContext().spanId);
    for (let i = 0; i < 1498; i++) {
      const step = tracer.startSpan(`step ${i}`, { kind: SpanKind.INTERNAL, attributes: { step: i } }, parent);
      step.end();
      expected.set(step.spanContext().spanId, root.spanContext().spanId);
    }
    root.end();
    await provider.forceFlush();
    await provider.shutdown();
    assert.deepEqual(results.map((result) => result.code), [0, 0, 0], JSON.stringify(results));
    const detail = await stored(root.spanContext().traceId, 1500);
    parents(detail, expected);
    const byName = new Map(detail.spans.map((span) => [span.name, span]));
    const client = byName.get("GET payments.example");
    assert.ok(client, "the fetch span is named {method} {server.address}");
    assert.equal(client.otel.attributes["http.request.method"], "GET");
    assert.equal(client.otel.attributes["server.address"], "payments.example");
    assert.equal(client.otel.attributes["url.full"], "https://payments.example/charge?token=[REDACTED]");
    assert.equal(byName.get("step 7").otel.attributes.step, 7);
    const resource = resourceOf(detail, byName.get("GET /gateway"));
    assert.equal(resource["service.name"], "js-api");
    assert.equal(resource["host.name"], "interop-host");
    assert.equal(resource["telemetry.sdk.language"], "nodejs");
    assert.ok(detail.spans.every((span) => span.service === "js-api" && span.instance === resource["service.instance.id"]));
    report.clients.push({
      client: "OpenTelemetry JS SDK",
      version: resource["telemetry.sdk.version"],
      encoding,
      exports: results.map((result) => result.spans),
      spans: 1500,
      result: "stored, read back",
    });
  }

  // --- OpenTelemetry Python SDK ------------------------------------------
  const runPython = async (args, instance, env) => {
    try {
      const { stdout } = await run(python, ["-I", "scripts/otlp-interop.py", ...args], {
        encoding: "utf8",
        timeout: 60000,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          OTEL_RESOURCE_ATTRIBUTES: `service.name=py-api,service.namespace=${scope.app},deployment.environment.name=${scope.environment},service.instance.id=${instance},host.name=interop-host`,
          OTEL_BSP_SCHEDULE_DELAY: "100",
          ...env,
        },
      });
      return JSON.parse(stdout);
    } catch (error) {
      throw new Error(`The OpenTelemetry Python SDK export failed; ${python} must have ${pythonPackages.join(", ")}`, { cause: error });
    }
  };
  for (const [encoding, compression] of [["protobuf", "gzip"], ["json", "none"]]) {
    const python = await runPython([encoding], `py-${encoding}`, {
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer%20${tokens.python}`,
      OTEL_EXPORTER_OTLP_COMPRESSION: compression,
    });
    assert.deepEqual(python.results, ["SUCCESS"]);
    const detail = await stored(python.traceId, 3);
    parents(
      detail,
      new Map([
        [python.spans.client, python.spans.root],
        [python.spans.database, python.spans.client],
      ]),
    );
    const byName = new Map(detail.spans.map((span) => [span.name, span]));
    for (const span of detail.spans) {
      assert.equal(span.service, "py-api");
      assert.equal(span.instance, `py-${encoding}`);
      assert.equal(span.otel.attributes["otel.scope.name"], "interop-python");
    }
    assert.equal(byName.get("GET /checkout").otel.kind, "server");
    assert.equal(
      byName.get("POST").otel.attributes["url.full"],
      "https://payments.example/charge?access_token=[REDACTED]",
    );
    assert.deepEqual(byName.get("POST").otel.events.map((event) => [event.name, event.attributes]), [["retry", { attempt: 2 }]]);
    const database = byName.get("SELECT orders");
    // db.system (before semantic conventions 1.26) is stored as db.system.name; postgres reads as postgresql.
    assert.equal(database.otel.attributes["db.system.name"], "postgres");
    assert.equal(database.attributes.engine, "postgresql");
    assert.equal(database.otel.status.code, "error");
    assert.ok(database.otel.events.some((event) => event.name === "exception"));
    const resource = resourceOf(detail, database);
    assert.equal(resource["telemetry.sdk.language"], "python");
    assert.equal(resource["host.name"], "interop-host");
    report.clients.push({
      client: "OpenTelemetry Python SDK",
      version: python.sdk,
      exporter: python.exporter,
      encoding: compression === "gzip" ? `${encoding}+gzip` : encoding,
      spans: 3,
      result: "stored, read back",
    });
  }

  // --- One trace across three services and three SDKs ---------------------
  {
    const listen = async (handler) => {
      const server = createServer(handler).listen(0, "127.0.0.1");
      await new Promise((done) => server.once("listening", done));
      return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) };
    };
    // Last service: the OpenTelemetry JS SDK, straight to PulseRill.
    const provider = new BasicTracerProvider({
      resource: resourceFromAttributes({ ...identity, "service.name": "js-api", "service.instance.id": "js-chain" }),
      spanProcessors: [
        new BatchSpanProcessor(new JsonExporter({ url: endpoint + "/v1/traces", headers: { authorization: "Bearer " + tokens.js } })),
      ],
    });
    const propagator = new W3CTraceContextPropagator();
    const last = await listen((req, res) => {
      const caller = propagator.extract(ROOT_CONTEXT, req.headers, defaultTextMapGetter);
      provider
        .getTracer("interop-chain")
        .startSpan("GET /stock", { kind: SpanKind.SERVER, attributes: { "http.route": "/stock", "http.request.method": "GET" } }, caller)
        .end();
      res.end("{}");
    });
    // Middle service: the PulseRill SDK.
    const sdkErrors = [];
    const monitor = new MonitorClient({
      endpoint,
      token: tokens.sdk,
      ...scope,
      service: "sdk-api",
      instance: "sdk-chain",
      onError: (event) => sdkErrors.push(event),
    });
    const traced = monitor.middleware({ route: () => "/orders" });
    const middle = await listen((req, res) =>
      traced(req, res, async () => {
        await monitor.fetch(last.url + "/stock", {}, { operation: "stock.read", dependency: "js-api", propagate: true });
        res.end("{}");
      }),
    );
    try {
      // First service: the Python SDK, through the OpenTelemetry Collector.
      const python = await runPython(["chain", middle.url + "/orders"], "py-chain", { OTEL_EXPORTER_OTLP_ENDPOINT: otelcol.endpoint });
      assert.ok(python.results.every((result) => result === "SUCCESS"), python.results.join());
      await provider.forceFlush();
      await monitor.flush();
      const detail = await stored(python.traceId, 5);
      assert.deepEqual(sdkErrors, []);
      assert.ok(detail.spans.every((span) => !span.missingParent));
      const path = [];
      for (let span = detail.spans.find((s) => s.parent === null); span; span = detail.spans.find((s) => s.parent === span.id))
        path.push(`${span.service} ${span.otel.kind} ${span.name}`);
      assert.deepEqual(path, [
        "py-api server GET /checkout",
        "py-api client GET",
        "sdk-api server GET /orders",
        "sdk-api client GET",
        "js-api server GET /stock",
      ]);
      report.clients.push({
        client: "Python SDK -> PulseRill SDK -> JS SDK, over HTTP",
        encoding: "protobuf through the OpenTelemetry Collector, PulseRill packets, json",
        spans: 5,
        result: "one trace with every parent, read back",
      });
    } finally {
      await Promise.all([middle.close(), last.close(), monitor.shutdown(), provider.shutdown()]);
    }
  }

  // --- An OpenTelemetry Collector batch ----------------------------------
  /** Finished spans in `count` traces of 32 over eight resources. */
  const collectorBatch = (count) => {
    const finished = new InMemorySpanExporter();
    const tracers = collectorServices.flatMap((service) =>
      [1, 2].map((instance) => {
        const provider = new BasicTracerProvider({
          resource: resourceFromAttributes({
            ...identity,
            "service.name": service,
            "service.instance.id": `${service}-${instance}`,
            "k8s.pod.name": `${service}-${instance}`,
          }),
          spanProcessors: [new SimpleSpanProcessor(finished)],
        });
        return [
          provider.getTracer("@opentelemetry/instrumentation-http", "0.200.0"),
          provider.getTracer("@opentelemetry/instrumentation-pg", "0.50.0"),
        ];
      }),
    );
    const traces = [];
    for (let t = 0; t < count; t++) {
      // gateway -> orders -> billing and inventory, 9 queries each, and one gateway client span.
      const pick = (service) => tracers[collectorServices.indexOf(service) * 2 + (t % 2)];
      const root = pick("gateway")[0].startSpan("GET /checkout", {
        kind: SpanKind.SERVER,
        attributes: { "http.route": "/checkout", "http.request.method": "GET", "http.response.status_code": 200 },
      });
      let parent = root;
      for (const service of ["orders", "billing", "inventory"]) {
        const [http, pg] = pick(service);
        const server = http.startSpan(
          `POST /${service}`,
          { kind: SpanKind.SERVER, attributes: { "http.route": `/${service}`, "http.request.method": "POST" } },
          trace.setSpan(context.active(), parent),
        );
        for (let q = 0; q < 9; q++)
          pg.startSpan(
            "SELECT " + service,
            { kind: SpanKind.CLIENT, attributes: { "db.system": "postgresql", "db.operation.name": "SELECT", "db.namespace": service } },
            trace.setSpan(context.active(), server),
          ).end();
        server.end();
        if (service === "orders") parent = server;
      }
      pick("gateway")[0]
        .startSpan(
          "GET",
          { kind: SpanKind.CLIENT, attributes: { "http.request.method": "GET", "server.address": "cdn.example" } },
          trace.setSpan(context.active(), root),
        )
        .end();
      root.end();
      traces.push(root.spanContext().traceId);
    }
    const spans = finished.getFinishedSpans();
    assert.equal(spans.length, count * 32);
    const parentOf = new Map(spans.map((span) => [span.spanContext().spanId, span.parentSpanContext?.spanId]));
    return { spans, traces, parentOf };
  };
  // OTLP JSON is about three times the size of protobuf: an 8192-span JSON
  // batch passes the 4 MiB decoded cap and is refused whole with 413, so a
  // Collector sending JSON uses a smaller send_batch_max_size.
  for (const [encoding, serializer, contentType, traceCount, expected] of [
    ["protobuf+gzip", ProtobufTraceSerializer, "application/x-protobuf", 256, 200],
    ["json+gzip", JsonTraceSerializer, "application/json", 256, 413],
    ["json+gzip", JsonTraceSerializer, "application/json", 128, 200],
  ]) {
    const batch = collectorBatch(traceCount);
    const raw = Buffer.from(serializer.serializeRequest(batch.spans));
    const body = gzipSync(raw);
    // A fresh 10-second span window, so each batch is measured alone.
    await pause(10000 - (Date.now() % 10000) + 50);
    const started = performance.now();
    const response = await fetch(endpoint + "/v1/traces", {
      method: "POST",
      headers: { authorization: "Bearer " + tokens.collector, "content-type": contentType, "content-encoding": "gzip" },
      body,
    });
    const answer = Buffer.from(await response.arrayBuffer());
    const ms = performance.now() - started;
    assert.equal(response.status, expected, answer.toString());
    if (expected === 413) {
      assert.match(JSON.parse(answer.toString()).message, /^decoded_body_limit: /);
      assert.equal((await get(`/v1/traces/${batch.traces[0]}`)).status, 404);
      report.clients.push({
        client: "OpenTelemetry Collector-shaped batch (official OTLP transformer)",
        encoding,
        spans: batch.spans.length,
        bodyBytes: body.length,
        decodedBytes: raw.length,
        result: "413 decoded_body_limit, nothing stored",
      });
      continue;
    }
    // No partial_success: an empty protobuf response, or {} in JSON.
    assert.ok(answer.length === 0 || answer.toString() === "{}", answer.toString());
    for (const id of [batch.traces[0], batch.traces.at(-1)]) {
      const detail = await stored(id, 32);
      parents(detail, new Map(detail.spans.map((span) => [span.id, batch.parentOf.get(span.id)])));
      assert.equal(new Set(detail.spans.map((span) => span.service)).size, 4);
      assert.equal(detail.resources.length, 4);
      for (const span of detail.spans) {
        const resource = resourceOf(detail, span);
        assert.equal(resource["service.name"], span.service);
        assert.equal(resource["k8s.pod.name"], span.instance);
      }
      const query = detail.spans.find((span) => span.name === "SELECT orders");
      assert.equal(query.attributes.engine, "postgresql");
      assert.equal(query.otel.attributes["db.system.name"], "postgresql");
      assert.equal(query.otel.attributes["otel.scope.name"], "@opentelemetry/instrumentation-pg");
    }
    report.clients.push({
      client: "OpenTelemetry Collector-shaped batch (official OTLP transformer)",
      encoding,
      resources: 8,
      scopes: 16,
      traces: traceCount,
      spans: batch.spans.length,
      bodyBytes: body.length,
      decodedBytes: raw.length,
      ms: Math.round(ms),
      result: "200 without partial_success, read back",
    });
  }
  assert.deepEqual(warnings, []);
  writeFileSync(qualificationReport(), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await otelcol?.stop();
  await runtime.close();
}
