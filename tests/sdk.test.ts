import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MonitorClient,
  parseTraceparent,
  traceparent,
  jobLink,
} from "../sdk/index.js";
import { traceStorage } from "../sdk/trace.js";
import type { Transport, TransportInit, MonitorOptions } from "../sdk/index.js";
import { rabbitmqAdapter } from "../sdk/rabbitmq-probe.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const token = `hm_${"a".repeat(24)}.${"b".repeat(43)}`;
const options = {
  endpoint: "http://127.0.0.1:4187",
  token,
  app: "restaurant",
  environment: "test",
  service: "api",
  instance: "node-1",
  timers: false,
};
test("operation metadata serialization failure preserves successful business work exactly once", async () => {
  const client = new MonitorClient(options);
  const labels = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "toJSON") throw Error("private-label-getter");
        return undefined;
      },
    },
  );
  const result = { unchanged: true };
  let calls = 0;
  assert.equal(
    await client.operation(
      "db.query",
      "db",
      async () => {
        calls++;
        return result;
      },
      labels,
    ),
    result,
  );
  assert.equal(calls, 1);
  assert.equal(client.stats().dropped, 1);
});

test("cyclic operation metadata preserves the exact business rejection exactly once", async () => {
  const client = new MonitorClient(options);
  const labels: Record<string, unknown> = {};
  labels.loop = labels;
  const failure = new Error("private-owner-error");
  let calls = 0;
  await assert.rejects(
    client.operation(
      "db.query",
      "db",
      async () => {
        calls++;
        throw failure;
      },
      labels,
    ),
    (error) => error === failure,
  );
  assert.equal(calls, 1);
  assert.equal(client.stats().dropped, 1);
});
test("traceparent validates zero IDs, version, casing and flags", () => {
  assert.equal(
    parseTraceparent(`00-${"0".repeat(32)}-${"a".repeat(16)}-01`),
    null,
  );
  assert.equal(
    parseTraceparent(`00-${"a".repeat(32)}-${"0".repeat(16)}-01`),
    null,
  );
  assert.equal(
    parseTraceparent(`00-${"A".repeat(32)}-${"a".repeat(16)}-01`),
    null,
  );
  assert.equal(
    parseTraceparent(`ff-${"a".repeat(32)}-${"b".repeat(16)}-01`),
    null,
  );
  assert.ok(
    parseTraceparent(`00-${"a".repeat(32)}-${"b".repeat(16)}-01`)?.sampled,
  );
});
test("hot path updates memory and never sends; retry preserves exact batch identity", async (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  context.mock.method(performance, "now", () => now);
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: packets.length === 1 ? 503 : 200 });
    },
  });
  const count = client.bind("http.requests", { route: "/orders/:id" });
  for (let i = 0; i < 1000; i++) count();
  assert.equal(packets.length, 0);
  await client.flush();
  assert.equal(client.stats().pending, 1);
  now += 15001;
  await client.flush();
  assert.equal(packets[0], packets[1]);
  assert.equal(JSON.parse(packets[0]).metrics[0].value, 1000);
  await client.shutdown();
});
test("source memory and repeated failures are bounded", async () => {
  const client = new MonitorClient({
    ...options,
    maxSeries: 2,
    maxPending: 2,
    transport: async () => {
      throw new Error("outage");
    },
  });
  for (let i = 0; i < 20; i++)
    client.record("http.requests", 1, { route: `/route${i}` });
  assert.equal(client.stats().series, 2);
  for (let i = 0; i < 10; i++) client.heartbeat("Healthy", "process_alive");
  assert.equal(client.stats().pending, 2);
  assert.ok(client.stats().dropped >= 26);
  await client.flush();
  assert.equal(client.stats().flushFailures, 1);
  await client.shutdown();
});
test("credential handoff preserves pending packet identity and validates replacements", async () => {
  const headers: string[] = [],
    bodies: string[] = [];
  const replacement = `hm_${"c".repeat(24)}.${"d".repeat(43)}`;
  const configuration = Object.freeze({
    ...options,
    transport: async (_url, init) => {
      headers.push(new Headers(init!.headers).get("authorization")!);
      bodies.push(init!.body as string);
      return new Response(null, { status: bodies.length === 1 ? 503 : 200 });
    },
  } satisfies ConstructorParameters<typeof MonitorClient>[0]);
  const client = new MonitorClient(configuration);
  client.bind("http.requests")();
  await client.flush();
  assert.equal(client.stats().pending, 1);
  assert.throws(
    () => client.updateCredential("invalid"),
    /Invalid monitor credential/,
  );
  client.updateCredential(replacement);
  assert.ok(configuration.token === token);
  await client.flush();
  // The retry and the separately reported flush-failure counter both use the new key.
  assert.equal(headers.length, 3);
  assert.ok(headers[0] === "Bearer " + token);
  assert.ok(
    headers.slice(1).every((header) => header === "Bearer " + replacement),
  );
  assert.equal(bodies[0], bodies[1]);
  assert.equal(client.stats().pending, 0);
  await client.shutdown();
});
test("public clients cannot force sampling; verified propagation and job links use actual span identities", async () => {
  const packets: string[] = [],
    header = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
  const client = new MonitorClient({
    ...options,
    sampleRate: 0.1,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: 200 });
    },
  });
  client.sampleRate = 0;
  // A public endpoint never continues a caller's sampled traceparent: it starts
  // its own root (unsampled at rate 0) and only links the incoming context.
  await client.span(
    "http.request",
    "server",
    async () => {
      assert.equal(traceStorage.getStore(), undefined);
    },
    { incoming: header, publicEndpoint: true },
  );
  assert.equal(client.stats().spans, 0);
  let sourceLink = "",
    rootId = "";
  client.sampleRate = 0.1;
  const { TraceTrust } = await import("../sdk/trust.js");
  const key = "k".repeat(32);
  const sender = new TraceTrust(
    { ...options, service: "upstream" },
    {
      destinations: [{ service: "api", origin: "http://localhost", key }],
    },
  );
  const receiver = new TraceTrust(options, {
    peers: [{ service: "upstream", key }],
  });
  const proof = sender.signHttp("http://localhost/work", "GET", "api", header)!;
  await client.span(
    "http.request",
    "server",
    async () => {
      rootId = traceStorage.getStore()!.spanId;
      sourceLink = jobLink()!;
      assert.equal(parseTraceparent(traceparent())?.spanId, rootId);
      await client.span("db.query", "database", async () => {
        assert.equal(traceStorage.getStore()!.parentId, rootId);
      });
    },
    {
      ingress: receiver.verifyHttp(
        new Request("http://localhost/work", { headers: proof }),
      ),
    },
  );
  client.sampleRate = 0;
  await client.span(
    "worker.run",
    "worker",
    async () => {
      assert.equal(traceStorage.getStore(), undefined);
    },
    { link: sourceLink },
  );
  await client.flush();
  const spans = packets
    .map((p) => JSON.parse(p).spans)
    .filter(Boolean)
    .flat();
  assert.equal(spans.length, 2);
  assert.equal(spans.find((s) => s.name === "db.query").parentId, rootId);
  assert.equal(traceStorage.getStore(), undefined);
  await client.shutdown();
});
test("source outage never changes HTTP handler result or expected client-error classification", async () => {
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    sampleRate: 0,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      throw new Error("monitor down");
    },
  });
  const handle = client.request(
    "/orders/:id",
    async () => new Response("denied", { status: 403 }),
  );
  assert.equal((await handle(new Request("http://app/orders/1"))).status, 403);
  await client.flush();
  const metrics = packets
    .map((packet) => JSON.parse(packet).metrics ?? [])
    .flat();
  assert.equal(
    metrics.find((metric) => metric.name === "http.requests")?.value,
    1,
  );
  assert.equal(
    metrics.find((metric) => metric.name === "http.active")?.value,
    0,
  );
  assert.equal(
    metrics.some((metric) => metric.name === "http.errors"),
    false,
  );
  await client.shutdown();
});

test("HTTP timeouts are a subset of server errors and active requests settle to zero", async () => {
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    sampleRate: 0,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: 200 });
    },
  });
  const handle = client.request(
    "/orders/:id",
    async () => new Response(null, { status: 504 }),
  );
  assert.equal((await handle(new Request("http://app/orders/1"))).status, 504);
  await client.flush();
  const metrics = packets
    .map((packet) => JSON.parse(packet).metrics ?? [])
    .flat();
  assert.equal(
    metrics.find((metric) => metric.name === "http.requests")?.value,
    1,
  );
  assert.equal(
    metrics.find((metric) => metric.name === "http.errors")?.value,
    1,
  );
  assert.equal(
    metrics.find((metric) => metric.name === "http.timeouts")?.value,
    1,
  );
  assert.equal(
    metrics.find((metric) => metric.name === "http.active")?.value,
    0,
  );
  // Protocol v2: the v1 error class is the span's error status message.
  assert.deepEqual(
    packets.flatMap((packet) => JSON.parse(packet).spans ?? [])[0].status,
    { code: "error", message: "timeout" },
  );
  await client.shutdown();
});

test("collector sampling acknowledgment reduces source sampling and ignored cancellation stays bounded", async () => {
  const client = new MonitorClient({
    ...options,
    sampleRate: 0.1,
    transport: async () => Response.json({ data: { sampleRate: 0 } }),
  });
  client.heartbeat("Healthy", "process_alive");
  await client.flush();
  assert.equal(client.sampleRate, 0);
  await client.shutdown();
  let calls = 0;
  const stuck = new MonitorClient({
    ...options,
    timeoutMs: 100,
    transport: async () => {
      calls++;
      return new Promise(() => {});
    },
  });
  stuck.heartbeat("Healthy", "process_alive");
  const at = performance.now();
  await stuck.flush();
  await stuck.flush();
  await stuck.shutdown();
  assert.equal(calls, 1);
  assert.ok(performance.now() - at < 500);
  assert.ok(stuck.stats().pending <= 12);
});

test("constructor errors name the option and its allowed range, sampleRate first", () => {
  const make = (extra: Partial<MonitorOptions>) =>
    new MonitorClient({ ...options, ...extra } as MonitorOptions);
  const cases: [Partial<MonitorOptions>, RegExp][] = [
    [{ sampleRate: 2, diagnosticSampleRate: 0.5 }, /Error: sampleRate must be a number from 0 to 1$/],
    [{ sampleRate: 0.5, diagnosticSampleRate: 0.1 }, /diagnosticSampleRate must be a number from sampleRate \(0\.5\) to 1$/],
    [{ maxDiagnosticSeconds: 10 }, /maxDiagnosticSeconds must be an integer from 60 to 3600$/],
    [{ flushMs: 5000 }, /flushMs must be an integer from 10000 to 60000$/],
    [{ timeoutMs: 50 }, /timeoutMs must be an integer from 100 to 5000$/],
    [{ maxSeries: 0 }, /maxSeries must be an integer from 1 to 1000$/],
    [{ maxPending: 33 }, /maxPending must be an integer from 1 to 32$/],
    [{ maxSpansPerTrace: 0 }, /maxSpansPerTrace must be an integer from 1 to 10000$/],
    [{ instance: "pod/1" }, /instance must be 1-96 characters/],
    [{ token: "hm_secret" }, /Invalid monitor credential: token must be/],
    [{ endpoint: "collector:7070" }, /endpoint must be an absolute https:\/\/ or http:\/\/ URL$/],
    [{ endpoint: "http://collector:7070" }, /endpoint must use https:\/\/; plain http:\/\/ is allowed for .*allowInsecureHttp: true$/],
    [{ endpoint: "https://x.example.com/?k=1" }, /endpoint must not contain credentials, a query or a fragment$/],
    [{ propagateTo: ["orders"] }, /propagateTo entries must be origins/],
  ];
  for (const [extra, message] of cases)
    assert.throws(() => make(extra), message, JSON.stringify(extra));
  assert.throws(() => make({ token: "hm_secret" }), (error: Error) => !error.message.includes("secret"));
  // Local development at the full rate.
  make({ sampleRate: 1 });
});

test("endpoints may carry a path prefix, and plain HTTP to a private host needs allowInsecureHttp", async () => {
  const urls: string[] = [];
  const transport: Transport = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, headers: { get: () => null }, body: null };
  };
  for (const [endpoint, allowInsecureHttp] of [
    ["https://x.example.com/ingest/", false],
    ["http://collector:7070", true],
  ] as const) {
    const client = new MonitorClient({ ...options, endpoint, allowInsecureHttp, transport });
    client.heartbeat("Healthy", "connected");
    await client.flush();
    await client.shutdown();
  }
  assert.deepEqual(urls, [
    "https://x.example.com/ingest/v1/ingest/heartbeat",
    "http://collector:7070/v1/ingest/heartbeat",
  ]);
  // The RabbitMQ probe takes the same URL rules.
  assert.throws(() => rabbitmqAdapter({ metricsUrl: "http://rabbitmq:15692" }), /metricsUrl must use https:\/\//);
  const probed: string[] = [];
  const probe = rabbitmqAdapter({
    metricsUrl: "http://rabbitmq:15692/rabbit/",
    allowInsecureHttp: true,
    transport: async (url) => {
      probed.push(url);
      return new Response("rabbitmq_connections 2\n");
    },
  });
  assert.equal((await probe()).status, "Healthy");
  assert.deepEqual(probed, ["http://rabbitmq:15692/rabbit/metrics"]);
});

test("the transport option takes the narrow exported Transport type, and fetch still fits it", async () => {
  // Not a fetch: a minimal response is enough for the exporter.
  let init: TransportInit | undefined;
  const minimal: Transport = async (_url, request) => {
    init = request;
    return { ok: true, status: 200, headers: { get: () => null }, body: null };
  };
  const client = new MonitorClient({ ...options, transport: minimal });
  client.heartbeat("Healthy", "connected");
  await client.flush();
  await client.shutdown();
  assert.equal(init?.method, "POST");
  const withFetch: MonitorOptions = { ...options, transport: fetch };
  assert.equal(withFetch.transport, fetch);
});

test("every SDK export entry also resolves for require() and the package ships its README and LICENSE", () => {
  const sdk = JSON.parse(readFileSync(join(process.cwd(), "sdk/package.json"), "utf8"));
  assert.equal(sdk.exports["./package.json"], "./package.json");
  for (const [entry, conditions] of Object.entries(sdk.exports)) {
    if (entry === "./package.json") continue;
    const target = conditions as Record<string, string>;
    // "default" is the fallback for require() (require(esm)) and comes last.
    assert.deepEqual(Object.keys(target), ["types", "import", "default"], entry);
    assert.equal(target.default, target.import, entry);
  }
  assert.deepEqual(sdk.files, ["dist", "README.md", "LICENSE"]);
});

test("the SDK package accepts every Node release from 22.3 on", () => {
  const sdk = JSON.parse(readFileSync(join(process.cwd(), "sdk/package.json"), "utf8"));
  // process.getBuiltinModule (22.3) is the newest runtime API the SDK uses.
  assert.equal(sdk.engines.node, ">=22.3.0");
});

test("runtime metrics that cannot be read never reach the host", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const client = new MonitorClient({
    ...options,
    runtimeMetrics: true,
    transport: async () => new Response("{}"),
  });
  try {
    // What Node throws when the process is out of file descriptors.
    const failing = context.mock.method(process, "memoryUsage", () => {
      throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    });
    context.mock.timers.tick(15000);
    assert.equal(failing.mock.callCount(), 1);
    assert.equal(client.stats().dropped, 1);
  } finally {
    await client.shutdown();
  }
});
