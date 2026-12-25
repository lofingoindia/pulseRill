import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer, globalAgent } from "node:https";
import type { AddressInfo, Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { MonitorClient, type Metric } from "../sdk/index.js";
import { createMonitor } from "../src/server.js";
import { fixture } from "./fixture.js";

const token = "hm_" + "0".repeat(24) + "." + "a".repeat(43);
const identity = {
  app: "transport-test",
  environment: "test",
  service: "api",
  instance: "t1",
  token,
  timers: false,
} as const;

type Received = {
  url: string;
  headers: IncomingMessage["headers"];
  bytes: number;
};
async function collector(
  reply: (req: IncomingMessage, res: ServerResponse) => void,
  server: Server = createServer(),
) {
  const received: Received[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  server.on("connection", (socket: Socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("secureConnection", () => {});
  server.on("request", async (req: IncomingMessage, res: ServerResponse) => {
    let bytes = 0;
    for await (const chunk of req) bytes += (chunk as Buffer).length;
    received.push({ url: req.url ?? "", headers: req.headers, bytes });
    reply(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    received,
    connections: () => connections,
    open: () => sockets.size,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
const ok = (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end('{"data":{}}');
};
async function exportHeartbeats(client: MonitorClient, times: number) {
  for (let i = 0; i < times; i++) {
    client.heartbeat("Healthy", "connected");
    await client.flush();
  }
}

test("the default exporter delivers over node:http without the global fetch and reuses one keep-alive connection", async (t) => {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("global fetch must not be used by the exporter");
  });
  const server = await collector(ok);
  t.after(() => server.close());
  const client = new MonitorClient({
    ...identity,
    endpoint: `http://127.0.0.1:${server.port}`,
  });
  await exportHeartbeats(client, 3);
  assert.deepEqual(
    {
      pending: client.stats().pending,
      dropped: client.stats().dropped,
      failures: client.stats().flushFailures,
    },
    { pending: 0, dropped: 0, failures: 0 },
  );
  assert.ok(server.received.length >= 3);
  for (const request of server.received) {
    assert.match(request.url, /^\/v1\/ingest\/[a-z]+$/);
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(Number(request.headers["content-length"]), request.bytes);
    assert.equal(request.headers["transfer-encoding"], undefined);
  }
  assert.equal(server.connections(), 1);
  await client.shutdown();
});

test("an oversized acknowledgement is read at most 4 KiB, keeps the packet accepted and closes that connection", async (t) => {
  const server = await collector((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: {}, padding: "x".repeat(64 * 1024) }));
  });
  t.after(() => server.close());
  const client = new MonitorClient({
    ...identity,
    endpoint: `http://127.0.0.1:${server.port}`,
  });
  await exportHeartbeats(client, 2);
  assert.equal(client.stats().pending, 0);
  assert.equal(client.stats().flushFailures, 0);
  assert.equal(server.received.length, 2);
  assert.equal(server.connections(), 2);
  await client.shutdown();
});

test("a collector that never answers is aborted within the transport timeout and its socket is closed", async (t) => {
  const server = await collector(() => {});
  t.after(() => server.close());
  const client = new MonitorClient({
    ...identity,
    endpoint: `http://127.0.0.1:${server.port}`,
    timeoutMs: 200,
  });
  client.heartbeat("Healthy", "connected");
  const started = performance.now();
  await client.flush();
  assert.ok(performance.now() - started < 1500);
  assert.equal(client.stats().flushFailures, 1);
  assert.equal(client.stats().pending, 1);
  for (let i = 0; i < 50 && server.open(); i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(server.open(), 0);
  await client.shutdown();
});

test("a reply cut off mid-body cannot raise an uncaught error and the accepted status still confirms the packet", async (t) => {
  const server = await collector((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": "100",
    });
    res.write('{"data":');
    setTimeout(() => res.socket?.destroy(), 10);
  });
  t.after(() => server.close());
  const client = new MonitorClient({
    ...identity,
    endpoint: `http://127.0.0.1:${server.port}`,
  });
  await exportHeartbeats(client, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(client.stats().pending, 0);
  assert.equal(client.stats().flushFailures, 0);
  await client.shutdown();
});

test("an https endpoint is exported over node:https with the platform trust store", async (t) => {
  let directory: string;
  try {
    directory = mkdtempSync(join(tmpdir(), "sdk-tls-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        join(directory, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
  } catch {
    t.skip("openssl is not available to create a throwaway certificate");
    return;
  }
  const cert = readFileSync(join(directory, "cert.pem"));
  const key = readFileSync(join(directory, "key.pem"));
  rmSync(directory, { recursive: true, force: true });
  const server = await collector(ok, createTlsServer({ cert, key }));
  t.after(() => server.close());
  // An untrusted certificate is a transport failure, not an accepted packet.
  const untrusted = new MonitorClient({
    ...identity,
    endpoint: `https://127.0.0.1:${server.port}`,
  });
  await exportHeartbeats(untrusted, 1);
  assert.equal(untrusted.stats().flushFailures, 1);
  assert.equal(server.received.length, 0);
  await untrusted.shutdown();
  // Trusting it through the global agent (as NODE_EXTRA_CA_CERTS would) delivers.
  const previous = globalAgent.options.ca;
  globalAgent.options.ca = cert;
  t.after(() => {
    globalAgent.options.ca = previous;
  });
  const client = new MonitorClient({
    ...identity,
    endpoint: `https://127.0.0.1:${server.port}`,
  });
  await exportHeartbeats(client, 2);
  assert.equal(client.stats().pending, 0);
  assert.equal(client.stats().flushFailures, 0);
  assert.ok(server.received.length >= 2);
  await client.shutdown();
});

test("process.event_loop_ms reports lag beyond the sampling interval: near zero when idle, positive when blocked", async () => {
  const packets: { metrics?: Metric[] }[] = [];
  const client = new MonitorClient({
    ...identity,
    endpoint: "http://127.0.0.1:1",
    runtimeMetrics: true,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return Response.json({ data: {} });
    },
  });
  const sampleLag = async () => {
    (client as unknown as { recordRuntime(): void }).recordRuntime();
    packets.length = 0;
    await client.flush();
    const lag = packets
      .flatMap((packet) => packet.metrics ?? [])
      .find((metric) => metric.name === "process.event_loop_ms");
    assert.ok(lag && typeof lag.value === "number");
    return lag.value;
  };
  await new Promise((resolve) => setTimeout(resolve, 100));
  await sampleLag(); // discard the partial first interval
  await new Promise((resolve) => setTimeout(resolve, 400));
  const idle = await sampleLag();
  assert.ok(idle < 5, `idle lag ${idle} ms`);
  for (let i = 0; i < 5; i++) {
    const until = performance.now() + 40;
    while (performance.now() < until);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const blocked = await sampleLag();
  assert.ok(blocked > 2, `blocked lag ${blocked} ms`);
  await client.shutdown();
});

test("process.event_loop_max_ms goes only to a collector that drops unknown names one by one", async () => {
  const packets: { metrics?: Metric[] }[] = [];
  let answer = (): Response => Response.json({ data: {} });
  const client = new MonitorClient({
    ...identity,
    endpoint: "http://127.0.0.1:1",
    runtimeMetrics: true,
    onError: () => {},
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return answer();
    },
  });
  const sent = async () => {
    (client as unknown as { recordRuntime(): void }).recordRuntime();
    packets.length = 0;
    await client.flush();
    const names = packets.flatMap((packet) => packet.metrics ?? []).map((metric) => metric.name);
    assert.ok(names.includes("process.event_loop_ms"));
    return names.includes("process.event_loop_max_ms");
  };
  try {
    const current = () =>
      Response.json({ data: {} }, { headers: { "x-monitor-unknown-metrics": "dropped" } });
    assert.equal(await sent(), false, "before any answer");
    assert.equal(await sent(), false, "a 1.0 collector");
    answer = current;
    assert.equal(await sent(), false, "before the first answer of the new collector");
    assert.equal(await sent(), true);
    // Rolled back to 1.0: after the first refusal, the metric is left out again.
    answer = () => Response.json({ error: "invalid_request" }, { status: 400 });
    assert.equal(await sent(), true);
    assert.equal(await sent(), false);
    // An outage says nothing about the collector behind it.
    answer = current;
    await sent();
    answer = () => new Response(null, { status: 503 });
    await sent();
    assert.equal((client as unknown as { dropsUnknownMetrics: boolean }).dropsUnknownMetrics, true);
  } finally {
    await client.shutdown();
  }
});

test("a stall stays visible in the collector's rollups after quiet intervals", async () => {
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  let client: MonitorClient | undefined;
  try {
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    client = new MonitorClient({
      ...f.scope,
      service: "api",
      instance: "node-1",
      endpoint: `http://127.0.0.1:${(monitor.app.server.address() as AddressInfo).port}`,
      token: f.ingest.token,
      timers: false,
      runtimeMetrics: true,
    });
    const interval = async (stallMs: number) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const until = performance.now() + stallMs;
      while (performance.now() < until);
      await new Promise((resolve) => setTimeout(resolve, 60));
      (client as unknown as { recordRuntime(): void }).recordRuntime();
      await client!.flush();
    };
    client.heartbeat("Healthy", "process_alive");
    await client.flush();
    for (const stallMs of [0, 400, 0, 0]) await interval(stallMs);
    assert.equal(client.stats().dropped, 0);
    const read = async (query: string) => {
      const response = await monitor.app.inject({
        url: `/v1/metrics?app=${f.scope.app}&environment=${f.scope.environment}&service=api&${query}`,
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data;
    };
    const { total } = await read("metric=process.event_loop_max_ms&aggregate=1");
    assert.equal(total.count, 4, "one sample per interval");
    // The 400 ms stall is one sample above 250 ms (buckets 5, 10, 25, 50, 100, 250, ...).
    const slow = total.buckets.slice(6).reduce((sum: number, count: number) => sum + count, 0);
    assert.ok(slow >= 1, JSON.stringify(total));
    assert.ok(total.sum >= 380, JSON.stringify(total));
    // The gauge keeps the last, quiet interval only.
    const gauge = await read("metric=process.event_loop_ms");
    assert.ok(gauge.points.at(-1).value < 250);
  } finally {
    await client?.shutdown();
    await monitor.close();
    f.destroy();
  }
});

/** A collector that keeps each request's encoding and decoded body, and answers per `answer`. */
async function gzipCollector(answer: (encoding: string | undefined, url: string) => number) {
  const packets: { url: string; encoding: string | undefined; sent: number; body: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const encoding = req.headers["content-encoding"];
    assert.equal(Number(req.headers["content-length"]), raw.length);
    packets.push({ url: req.url!, encoding, sent: raw.length, body: String(encoding === "gzip" ? gunzipSync(raw) : raw) });
    const status = answer(encoding, req.url!);
    res.writeHead(status, { "content-type": "application/json" }).end(status === 200 ? '{"data":{}}' : '{"error":"unsupported_encoding"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    packets,
    traces: () => packets.filter((packet) => packet.url.endsWith("/traces")),
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => (server.closeAllConnections(), new Promise<void>((resolve) => server.close(() => resolve()))),
  };
}
const record = async (client: MonitorClient, spans: number) => {
  for (let i = 0; i < spans; i++) await client.span("step", "internal", async () => {}, { attributes: { note: "zürich" } });
  client.record("http.requests", 1);
  await client.flush();
};

test("compression: gzip compresses trace packets of 1 KiB or more, and nothing else (#115)", async (t) => {
  const server = await gzipCollector(() => 200);
  t.after(() => server.close());
  const make = (compression?: "gzip") =>
    new MonitorClient({ ...identity, sampleRate: 1, endpoint: server.endpoint, ...(compression ? { compression } : {}) });
  const client = make("gzip");
  await record(client, 90);
  await record(client, 1);
  const [large, small] = server.traces();
  assert.equal(large.encoding, "gzip");
  assert.ok(large.sent * 5 < Buffer.byteLength(large.body), `${large.sent} of ${Buffer.byteLength(large.body)}`);
  assert.equal(JSON.parse(large.body).spans.length, 90);
  assert.equal(JSON.parse(large.body).spans[0].attributes.note, "zürich");
  assert.equal(small.encoding, undefined);
  assert.ok(server.packets.filter((packet) => packet.url.endsWith("/metrics")).every((packet) => packet.encoding === undefined));
  assert.equal(client.stats().dropped, 0);
  await client.shutdown();
  // Off by default.
  const plain = make();
  await record(plain, 90);
  assert.equal(server.traces()[2].encoding, undefined);
  await plain.shutdown();
});

for (const status of [400, 415])
  test(`compression: after ${status} for a compressed packet the same packet goes uncompressed, and so do later ones (#115)`, async (t) => {
    const server = await gzipCollector((encoding) => (encoding ? status : 200));
    t.after(() => server.close());
    const events: unknown[] = [];
    const client = new MonitorClient({ ...identity, sampleRate: 1, endpoint: server.endpoint, compression: "gzip", onError: (event) => void events.push(event) });
    await record(client, 50);
    assert.deepEqual(server.traces().map((packet) => packet.encoding), ["gzip", undefined]);
    assert.equal(server.traces()[1].body, server.traces()[0].body);
    await record(client, 50);
    assert.deepEqual(server.traces().map((packet) => packet.encoding), ["gzip", undefined, undefined]);
    const { dropped, pending, flushFailures } = client.stats();
    assert.deepEqual({ dropped, pending, flushFailures, events }, { dropped: 0, pending: 0, flushFailures: 0, events: [] });
    await client.shutdown();
  });

test("compression: a packet refused both ways is rejected once; other refusals keep compression on (#115)", async (t) => {
  let status = 422;
  const server = await gzipCollector((_encoding, url) => (url.endsWith("/traces") ? status : 200));
  t.after(() => server.close());
  const events: { status?: number }[] = [];
  const client = new MonitorClient({ ...identity, sampleRate: 1, endpoint: server.endpoint, compression: "gzip", onError: (event) => void events.push(event) });
  await record(client, 50);
  status = 400;
  await record(client, 50);
  assert.deepEqual(server.traces().map((packet) => packet.encoding), ["gzip", "gzip", undefined]);
  assert.deepEqual(events.map((event) => event.status), [422, 400]);
  assert.equal(client.stats().droppedSpans.rejected, 100);
  await client.shutdown();
});

test("compression is validated and needs the built-in transport (#115)", () => {
  const make = (extra: object) => new MonitorClient({ ...identity, endpoint: "http://127.0.0.1:1", ...extra });
  for (const compression of ["br", true, "", null])
    assert.throws(() => make({ compression }), /compression must be "gzip" or unset/);
  assert.throws(() => make({ compression: "gzip", transport: fetch }), /built-in transport only/);
});
