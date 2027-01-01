// Acceptance: parent-based sampling, W3C trace context interop and queue
// propagation, end to end over real HTTP and (where noted) a real collector.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  context as otelContext,
  propagation,
  trace as otelTrace,
  SpanKind,
} from "@opentelemetry/api";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { fixture } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { tracesV2Schema } from "../src/protocol.js";
import {
  MonitorClient,
  catalog,
  parseBaggage,
  parseTraceparent,
  parseTracestate,
  sampledByRatio,
  TraceTrust,
  type ExportErrorEvent,
  type MonitorOptions,
} from "../sdk/index.js";
import { traceId, traceStorage } from "../sdk/trace.js";
import {
  rabbitmqConsumer,
  rabbitmqPublisher,
  type RabbitChannel,
} from "../sdk/rabbitmq.js";
import { bullmqProcessor, bullmqProducer } from "../sdk/bullmq.js";

type V2Span = {
  traceId: string;
  spanId: string;
  parentId?: string;
  traceState?: string;
  name: string;
  kind: string;
  status?: { code: string; message?: string };
  attributes: Record<string, unknown>;
  links?: { traceId: string; spanId: string; traceState?: string }[];
};
const token = "hm_" + "1".repeat(24) + "." + "a".repeat(43);
const hex = (length: number) =>
  Array.from({ length }, () => Math.floor(Math.random() * 16).toString(16)).join(
    "",
  );

/** Trace packets that the collector's protocol v2 schema would reject. */
const invalidPackets: unknown[] = [];
afterEach(() => assert.deepEqual(invalidPackets.splice(0), []));
/** A client that keeps its trace packets in memory, each checked against protocol v2. */
function capture(service: string, extra: Partial<MonitorOptions> = {}) {
  const spans: V2Span[] = [];
  const client = new MonitorClient({
    app: "shop",
    environment: "test",
    service,
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token,
    timers: false,
    sampleRate: 1,
    transport: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.spans) {
        const parsed = tracesV2Schema.safeParse(body);
        if (!parsed.success) {
          invalidPackets.push(parsed.error.issues);
          return Response.json({ error: "invalid_request" }, { status: 422 });
        }
        spans.push(...body.spans);
      }
      return new Response("{}");
    },
    ...extra,
  });
  return { client, spans };
}
/** Serve a fetch-style handler on a real port. */
async function serve(handler: (request: Request) => Promise<Response>) {
  const server = createServer(async (incoming, response) => {
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers))
        if (typeof value === "string") headers.set(name, value);
        else if (Array.isArray(value))
          for (const part of value) headers.append(name, part);
      const result = await handler(
        new Request(`http://127.0.0.1${incoming.url}`, { headers }),
      );
      response.writeHead(result.status).end(await result.text());
    } catch {
      response.writeHead(500).end("failed");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("ratio sampling is the OTel threshold on the trace id's 56 low bits and is consistent across ratios", () => {
  const id = (low56: bigint) =>
    "0123456789" + "abcdef12" + low56.toString(16).padStart(14, "0");
  // OTel: sampled iff R >= T, T = (1 - p) * 2^56.
  for (const [p, threshold] of [
    [0.5, 1n << 55n],
    [0.25, 3n << 54n],
    [0.75, 1n << 54n],
  ] as const) {
    assert.equal(sampledByRatio(id(threshold), p), true, `p=${p} at T`);
    assert.equal(sampledByRatio(id(threshold - 1n), p), false, `p=${p} below T`);
    assert.equal(sampledByRatio(id((1n << 56n) - 1n), p), true);
    assert.equal(sampledByRatio(id(0n), p), false);
  }
  // Only the 56 low bits decide: the high 9 bytes never change the result.
  assert.equal(
    sampledByRatio("f".repeat(18) + "00000000000000", 0.5),
    sampledByRatio("0".repeat(17) + "1" + "00000000000000", 0.5),
  );
  assert.equal(sampledByRatio(id(0n), 1), true);
  assert.equal(sampledByRatio(id((1n << 56n) - 1n), 0), false);
  // Share and consistency: a trace sampled at p is sampled at every q > p, so
  // services with different ceilings never split a trace.
  const ids = Array.from({ length: 100000 }, () => hex(32));
  for (const p of [0.01, 0.1, 0.5]) {
    const share = ids.filter((trace) => sampledByRatio(trace, p)).length / ids.length;
    assert.ok(Math.abs(share - p) < 0.005, `p=${p} share=${share}`);
  }
  for (const trace of ids.slice(0, 20000))
    if (sampledByRatio(trace, 0.1)) assert.equal(sampledByRatio(trace, 0.2), true);
});

test("trace ids start with their second, and ratio sampling stays unbiased within one second", (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const [at, prefix] of [
    [0, "00000000"],
    [1_800_000_000_999, "6b49d200"],
    [2 ** 32 * 1000 + 5000, "00000005"], // Past 2106 it wraps and stays 32 characters.
  ] as const) {
    now = at;
    const id = traceId();
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal(id.slice(0, 8), prefix);
    // The 12 random bytes are never all zero, so neither is the id.
    assert.notEqual(id.slice(8), "0".repeat(24));
  }
  now = 1_800_000_000_000;
  const ids = Array.from({ length: 100000 }, traceId);
  assert.equal(new Set(ids).size, ids.length);
  // Bounds are above six standard deviations.
  for (const p of [0.01, 0.1, 0.5]) {
    const share = ids.filter((trace) => sampledByRatio(trace, p)).length / ids.length;
    assert.ok(Math.abs(share - p) < 0.01, `p=${p} share=${share}`);
  }
});

test("traceparent, tracestate and baggage parsing follow W3C", () => {
  const trace = "4bf92f3577b34da6a3ce929d0e0e4736",
    span = "00f067aa0ba902b7";
  assert.deepEqual(parseTraceparent(`00-${trace}-${span}-01`), {
    traceId: trace,
    spanId: span,
    sampled: true,
    flags: 1,
  });
  assert.equal(parseTraceparent(`00-${trace}-${span}-02`)?.sampled, false);
  // Future versions: parse the first four fields, ignore what follows a "-".
  assert.equal(parseTraceparent(`01-${trace}-${span}-01`)?.traceId, trace);
  assert.equal(
    parseTraceparent(`cc-${trace}-${span}-09-what-the-future-holds`)?.sampled,
    true,
  );
  for (const invalid of [
    `ff-${trace}-${span}-01`, // version ff is invalid
    `00-${trace}-${span}-01-extra`, // version 00 is exactly 55 characters
    `00-${"0".repeat(32)}-${span}-01`,
    `00-${trace}-${"0".repeat(16)}-01`,
    `00-${trace.toUpperCase()}-${span}-01`,
    `00-${trace}-${span}-1`,
    `01-${trace}-${span}-01x`,
    "",
    undefined,
  ])
    assert.equal(parseTraceparent(invalid), null, String(invalid));

  assert.equal(parseTracestate("rojo=00f067aa0ba902b7,congo=t61rcWkgMzE"), "rojo=00f067aa0ba902b7,congo=t61rcWkgMzE");
  assert.equal(parseTracestate("a=1, ,b=2"), "a=1,b=2");
  assert.equal(parseTracestate("tenant@vendor=x"), "tenant@vendor=x");
  for (const invalid of ["a=1,a=2", "A=1", "a=", "a=1=2,"])
    assert.equal(parseTracestate(invalid), undefined, invalid);
  const many = Array.from({ length: 33 }, (_, i) => `k${i}=v`).join(",");
  assert.equal(parseTracestate(many), undefined);
  // Over 512 characters: long members go first, then members from the right.
  const long = `big=${"x".repeat(200)}`,
    trimmed = parseTracestate(
      [
        "a=1",
        long,
        ...Array.from({ length: 30 }, (_, i) => `k${i}=${"y".repeat(12)}`),
      ].join(","),
    )!;
  assert.ok(trimmed.length <= 512 && trimmed.startsWith("a=1,k0="));
  assert.ok(!trimmed.includes("big="));

  assert.equal(
    parseBaggage("userId=alice,serverNode=DF%2028;meta=1, isProduction=false"),
    "userId=alice,serverNode=DF%2028;meta=1,isProduction=false",
  );
  assert.equal(parseBaggage("good=1,bad key=2,=3"), "good=1");
  assert.equal(
    parseBaggage(Array.from({ length: 70 }, (_, i) => `k${i}=v`).join(","))
      ?.split(",").length,
    64,
  );
  // An oversized member is skipped whole; later members that fit are kept (#159).
  const fill = `fill=${"f".repeat(8000)}`;
  assert.equal(
    parseBaggage(`a=1,huge=${"x".repeat(9000)},b=2,${fill},c=3`),
    `a=1,b=2,${fill},c=3`,
  );
  assert.equal(
    parseBaggage(`${fill},big=${"y".repeat(500)},d=4`),
    `${fill},d=4`,
  );
});

test("a three-service HTTP chain is complete in the collector at ratio 1.0 and never partial at 0.1", async () => {
  const f = fixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const closers: (() => Promise<void>)[] = [],
    clients: MonitorClient[] = [];
  try {
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
    const source = (
      app: string,
      service: string,
      sampleRate: number,
      propagateTo: string[] = [],
    ) => {
      const scope = { app, environment: "integration" };
      f.store.register({
        ...scope,
        service,
        type: "api",
        displayName: service,
        metricNames: Object.keys(catalog),
        labels: { route: ["/work"], dependency: ["b", "c"], operation: ["call"] },
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
      const client = new MonitorClient({
        ...scope,
        service,
        endpoint,
        token: f.store.issue({
          role: "ingest",
          owner: "sdk",
          scopes: [scope],
          service,
        }).token,
        instance: "node-1",
        timers: false,
        sampleRate,
        // Measures ratio sampling over 1000 roots in a few seconds, not the root cap.
        maxTracesPerSecond: Infinity,
        propagateTo,
      });
      clients.push(client);
      return client;
    };
    const run = async (
      app: string,
      rates: [number, number, number],
      roots: number,
    ) => {
      // a -> b -> c: each hop is a server span plus a client span.
      const sc = source(app, "c", rates[2]);
      const serverC = await serve(sc.request("/work", async () => new Response("ok")));
      const sb = source(app, "b", rates[1], [serverC.origin]);
      const serverB = await serve(
        sb.request("/work", async () => {
          const response = await sb.fetch(`${serverC.origin}/work`, {}, { operation: "call", dependency: "c" });
          return new Response(await response.text(), { status: response.status });
        }),
      );
      const sa = source(app, "a", rates[0], [serverB.origin]);
      const serverA = await serve(
        sa.request("/work", async () => {
          const response = await sa.fetch(`${serverB.origin}/work`, {}, { operation: "call", dependency: "b" });
          return new Response(await response.text(), { status: response.status });
        }),
      );
      closers.push(serverA.close, serverB.close, serverC.close);
      const all = [sa, sb, sc];
      // Learn the collector's policy before the measured traffic.
      for (const client of all) client.heartbeat("Healthy", "process_alive");
      await Promise.all(all.map((client) => client.flush()));
      for (let done = 0; done < roots; ) {
        const batch = Math.min(50, roots - done);
        const results = await Promise.all(
          Array.from({ length: batch }, () => fetch(`${serverA.origin}/work`)),
        );
        for (const result of results) assert.equal(result.status, 200);
        done += batch;
        if (done % 200 === 0 || done === roots)
          await Promise.all(all.map((client) => client.flush()));
      }
      for (const client of all) {
        assert.equal(client.stats().dropped, 0, client.options.service);
        assert.equal(client.stats().traceBudgetDropped, 0);
        assert.equal(client.stats().pending, 0);
      }
      const retained = f.store.memoryTraces.rows;
      const grouped = new Map<string, typeof retained>();
      for (const row of retained) {
        if (row.app !== app || row.environment !== "integration") continue;
        if (!grouped.has(row.t)) grouped.set(row.t, []);
        grouped.get(row.t)!.push(row);
      }
      const rows = [...grouped].map(([trace, spans]) => ({
        trace, spans: spans.length,
        roots: spans.filter(s => s.p === "0000000000000000").length,
        services: new Set(spans.map(s => s.service)).size,
        orphans: spans.filter(s => s.p !== "0000000000000000" && !spans.some(p => p.s === s.p)).length,
      }));
      const partial = rows.filter(
        (row) =>
          row.spans !== 5 || row.roots !== 1 || row.services !== 3 || row.orphans !== 0,
      );
      return { rows, partial };
    };
    const full = await run("chain-full", [1, 1, 1], 1000);
    assert.equal(full.rows.length, 1000, "every trace stored");
    assert.deepEqual(full.partial, [], "every trace complete");

    // a samples 10% of roots; b and c run at 0 and must still follow a.
    const roots = 4000,
      tenth = await run("chain-tenth", [0.1, 0, 0], roots);
    assert.deepEqual(tenth.partial, [], "no partial traces");
    const share = tenth.rows.length / roots;
    console.log(
      `chain: ${full.rows.length} complete traces at 1.0; ${tenth.rows.length}/${roots} sampled at 0.1 (share ${share}), partial ${tenth.partial.length}`,
    );
    assert.ok(Math.abs(share - 0.1) <= 0.02, `sampled share ${share}`);
  } finally {
    await Promise.all(closers.map((close) => close()));
    await Promise.all(clients.map((client) => client.shutdown()));
    await monitor.close();
    f.destroy();
  }
});

test("an official OpenTelemetry SDK service in the middle keeps one trace id, tracestate and baggage", async () => {
  const exporter = new InMemorySpanExporter(),
    provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
  provider.register({
    propagator: new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  });
  const tracer = otelTrace.getTracer("middle");
  const c = capture("c");
  let seen: { traceState?: string; baggage?: string; parentId?: string } = {};
  const serverC = await serve(
    c.client.request("/work", async () => {
      const active = traceStorage.getStore()!;
      seen = {
        traceState: active.traceState,
        baggage: active.baggage,
        parentId: active.parentId,
      };
      return new Response("ok");
    }),
  );
  // b: a plain OpenTelemetry service (no PulseRill), server span + client span.
  const serverB = createServer((incoming: IncomingMessage, response) => {
    const parent = propagation.extract(otelContext.active(), incoming.headers);
    tracer.startActiveSpan(
      "b.handle",
      { kind: SpanKind.SERVER },
      parent,
      async (server) => {
        await tracer.startActiveSpan(
          "b.call",
          { kind: SpanKind.CLIENT },
          async (client) => {
            const headers: Record<string, string> = {};
            propagation.inject(otelContext.active(), headers);
            await (await fetch(`${serverC.origin}/work`, { headers })).text();
            client.end();
          },
        );
        server.end();
        response.writeHead(200).end("ok");
      },
    );
  });
  serverB.listen(0, "127.0.0.1");
  await once(serverB, "listening");
  const originB = `http://127.0.0.1:${(serverB.address() as { port: number }).port}`;
  const a = capture("a", { propagateTo: [originB] });
  const serverA = await serve(
    a.client.request("/work", async () => {
      const response = await a.client.fetch(`${originB}/work`, {}, {
        operation: "call",
        dependency: "b",
      });
      return new Response(await response.text(), { status: response.status });
    }),
  );
  try {
    const trace = "4bf92f3577b34da6a3ce929d0e0e4736",
      tracestate = "vendor=abc,other=1",
      baggage = "userId=alice,tier=gold";
    const response = await fetch(`${serverA.origin}/work`, {
      headers: {
        traceparent: `00-${trace}-00f067aa0ba902b7-01`,
        tracestate,
        baggage,
      },
    });
    assert.equal(response.status, 200);
    await a.client.flush();
    await c.client.flush();
    const otel = exporter.getFinishedSpans();
    const bServer = otel.find((span) => span.name === "b.handle")!,
      bClient = otel.find((span) => span.name === "b.call")!;
    const aServer = a.spans.find((span) => span.kind === "server")!,
      aClient = a.spans.find((span) => span.kind === "client")!,
      cServer = c.spans.find((span) => span.kind === "server")!;
    for (const id of [
      aServer.traceId,
      aClient.traceId,
      bServer.spanContext().traceId,
      bClient.spanContext().traceId,
      cServer.traceId,
    ])
      assert.equal(id, trace);
    assert.equal(aServer.parentId, "00f067aa0ba902b7");
    assert.equal(aClient.parentId, aServer.spanId);
    assert.equal(bServer.parentSpanContext?.spanId, aClient.spanId);
    assert.equal(bServer.spanContext().traceState?.serialize(), tracestate);
    assert.equal(cServer.parentId, bClient.spanContext().spanId);
    assert.equal(seen.parentId, bClient.spanContext().spanId);
    assert.equal(seen.traceState, tracestate);
    assert.equal(seen.baggage, baggage);
    assert.equal(cServer.traceState, tracestate);
  } finally {
    await serverA.close();
    await serverC.close();
    serverB.closeAllConnections();
    serverB.close();
    await provider.shutdown();
    await a.client.shutdown();
    await c.client.shutdown();
  }
});

test("a public route starts a new root with one link and never forwards untrusted baggage", async () => {
  const downstreamHeaders: Headers[] = [];
  const downstream = await serve(async (request) => {
    downstreamHeaders.push(request.headers);
    return new Response("ok");
  });
  const other = await serve(async (request) => {
    downstreamHeaders.push(request.headers);
    return new Response("ok");
  });
  const api = capture("api", {
    propagateTo: [downstream.origin],
    publicEndpoint: (request) => new URL(request.url).pathname.startsWith("/public"),
  });
  const call = (url: string) =>
    api.client.fetch(url, {}, { operation: "call", dependency: "b", propagate: true });
  const handler = (path: string) =>
    api.client.request(path, async () => {
      await (await call(`${downstream.origin}/x`)).text();
      await (await call(`${other.origin}/x`)).text();
      return new Response("ok");
    });
  const incoming = {
    traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    tracestate: "vendor=1",
    baggage: "secret=1",
  };
  try {
    await handler("/public")(
      new Request("http://127.0.0.1/public/order", { headers: incoming }),
    );
    await handler("/internal")(
      new Request("http://127.0.0.1/internal/order", { headers: incoming }),
    );
    await api.client.flush();
    const servers = api.spans.filter((span) => span.kind === "server");
    assert.equal(servers.length, 2);
    const [open, internal] = servers;
    // Public: new trace, no parent, exactly one link to the caller's context.
    assert.notEqual(open.traceId, "a".repeat(32));
    assert.equal(open.parentId, undefined);
    assert.deepEqual(open.links, [
      { traceId: "a".repeat(32), spanId: "b".repeat(16), traceState: "vendor=1" },
    ]);
    assert.equal(open.attributes["pulserill.boundary"], "public");
    // Internal: continued.
    assert.equal(internal.traceId, "a".repeat(32));
    assert.equal(internal.parentId, "b".repeat(16));
    assert.equal(internal.links, undefined);
    // Baggage: dropped from the public request everywhere; from the trusted
    // request only to the allowlisted origin.
    const [publicAllowed, publicOther, internalAllowed, internalOther] =
      downstreamHeaders;
    assert.equal(publicAllowed.get("baggage"), null);
    assert.equal(publicOther.get("baggage"), null);
    assert.equal(internalAllowed.get("baggage"), "secret=1");
    assert.equal(internalOther.get("baggage"), null);
    // traceparent always reflects the local trace.
    assert.equal(
      parseTraceparent(publicAllowed.get("traceparent"))?.traceId,
      open.traceId,
    );
    assert.equal(
      parseTraceparent(internalOther.get("traceparent"))?.traceId,
      "a".repeat(32),
    );
  } finally {
    await downstream.close();
    await other.close();
    await api.client.shutdown();
  }
});

test("producer to queue to consumer is one trace with the consumer as the producer's child (RabbitMQ and BullMQ)", async () => {
  const rabbit = { engine: "rabbitmq" as const, queue: "orders", vhost: "tenant" },
    bull = { engine: "bullmq" as const, queue: "orders" };
  // RabbitMQ: headers carry traceparent/tracestate.
  {
    const producer = capture("api"),
      consumer = capture("worker", { sampleRate: 0 });
    let published: { headers?: Record<string, unknown> } | undefined;
    const channel: RabbitChannel = {
      publish: () => true,
      sendToQueue(_queue, _content, options) {
        published = options;
        return true;
      },
      on: () => undefined,
      removeListener: () => undefined,
    };
    const publisher = rabbitmqPublisher(producer.client, channel, rabbit);
    let producerSpan = "";
    await producer.client.span(
      "order.create",
      "server",
      async () => {
        publisher.sendToQueue("orders", Buffer.from("{}"), {
          headers: { business: 1 },
        });
      },
      { incoming: { traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`, tracestate: "t=1" } },
    );
    publisher.dispose();
    await producer.client.flush();
    producerSpan = producer.spans.find((span) => span.kind === "producer")!.spanId;
    assert.equal(published!.headers!.business, 1);
    assert.equal(
      published!.headers!.traceparent,
      `00-${"1".repeat(32)}-${producerSpan}-01`,
    );
    assert.equal(published!.headers!.tracestate, "t=1");
    const handle = rabbitmqConsumer(consumer.client, rabbit, async () => "done");
    assert.equal(
      await handle({
        content: Buffer.from("{}"),
        fields: { redelivered: false },
        properties: { headers: published!.headers },
      } as never),
      "done",
    );
    await consumer.client.flush();
    const processed = consumer.spans.find((span) => span.kind === "consumer")!;
    const published_ = producer.spans.find((span) => span.kind === "producer")!;
    // OpenTelemetry messaging names and keys; the vhost has no convention.
    assert.equal(published_.name, "publish orders");
    assert.equal(processed.name, "process orders");
    for (const [span, type] of [
      [published_, "send"],
      [processed, "process"],
    ] as const) {
      assert.equal(span.attributes["messaging.system.name"], "rabbitmq");
      assert.equal(span.attributes["messaging.destination.name"], "orders");
      assert.equal(span.attributes["messaging.operation.type"], type);
      assert.equal(span.attributes["pulserill.vhost"], "tenant");
      for (const v1 of ["engine", "queue", "vhost"])
        assert.equal(v1 in span.attributes, false);
    }
    assert.equal(processed.traceId, "1".repeat(32));
    assert.equal(processed.parentId, producerSpan);
    assert.equal(processed.traceState, "t=1");
    // OpenTelemetry messaging: the process span also links its creation context.
    assert.deepEqual(processed.links, [
      { traceId: "1".repeat(32), spanId: producerSpan, traceState: "t=1" },
    ]);
    await producer.client.shutdown();
    await consumer.client.shutdown();
  }
  // BullMQ: opts.telemetry.metadata carries the bullmq-otel JSON carrier.
  {
    const producer = capture("api"),
      consumer = capture("worker", { sampleRate: 0 });
    let added: { telemetry?: { metadata?: string } } | undefined;
    const queue = {
      add: async (_name: string, _data: unknown, options?: { telemetry?: { metadata?: string } }) => {
        added = options;
        return { id: "1" };
      },
    };
    const facade = bullmqProducer(producer.client, queue, bull);
    await producer.client.span("order.create", "server", async () => {
      await facade.add("send", { private: true }, { attempts: 3 } as never);
    });
    await producer.client.flush();
    const publish = producer.spans.find((span) => span.kind === "producer")!;
    const carrier = JSON.parse(added!.telemetry!.metadata!);
    assert.deepEqual(carrier, {
      traceparent: `00-${publish.traceId}-${publish.spanId}-03`,
    });
    assert.equal((added as { attempts?: number }).attempts, 3);
    const processor = bullmqProcessor(consumer.client, bull, async () => "done");
    assert.equal(
      await processor({ name: "send", opts: added!, attemptsStarted: 1 } as never),
      "done",
    );
    await consumer.client.flush();
    const processed = consumer.spans.find((span) => span.kind === "consumer")!;
    assert.equal(processed.traceId, publish.traceId);
    assert.equal(processed.parentId, publish.spanId);
    assert.deepEqual(processed.links, [{ traceId: publish.traceId, spanId: publish.spanId }]);
    await producer.client.shutdown();
    await consumer.client.shutdown();
  }
});

test("monitor.fetch never strips or overwrites caller headers", async () => {
  const received: Headers[] = [];
  const target = await serve(async (request) => {
    received.push(request.headers);
    return new Response("ok");
  });
  const api = capture("api", { propagateTo: [target.origin] });
  try {
    const own = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`;
    await api.client.span("work", "server", async () => {
      await api.client.fetch(
        `${target.origin}/x`,
        { headers: { authorization: "Bearer x", "x-tenant": "t1" } },
        { operation: "call", dependency: "b" },
      );
      await api.client.fetch(
        `${target.origin}/x`,
        { headers: [["traceparent", own], ["tracestate", "mine=1"]] },
        { operation: "call", dependency: "b" },
      );
    });
    assert.equal(received[0].get("authorization"), "Bearer x");
    assert.equal(received[0].get("x-tenant"), "t1");
    assert.ok(parseTraceparent(received[0].get("traceparent"))?.sampled);
    assert.equal(received[1].get("traceparent"), own);
    assert.equal(received[1].get("tracestate"), "mine=1");
  } finally {
    await target.close();
    await api.client.shutdown();
  }
});

test("hostile baggage never throws into business code and is dropped member by member", async () => {
  // Each property here would make Headers.set throw if it were forwarded.
  for (const bad of ["a=1;p\r\nx", "a=1;p=\u0000", "a=1;p=\u0100", "a=1;\u00e9"])
    assert.equal(parseBaggage(`${bad},ok=2`), "ok=2", JSON.stringify(bad));
  assert.equal(parseBaggage("a=1;p;q=v"), "a=1;p;q=v");
  const received: Headers[] = [];
  const target = await serve(async (request) => {
    received.push(request.headers);
    return new Response("ok");
  });
  const api = capture("api", { propagateTo: [target.origin] });
  const incoming = (baggage: string) => ({
    traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    baggage,
  });
  try {
    for (const baggage of ["a=1;p\r\nx", "a=1;p=\u0000", "a=1;p=\u0100"]) {
      const response = await api.client.span(
        "order",
        "server",
        () => api.client.fetch(`${target.origin}/x`, {}, { operation: "call", dependency: "b" }),
        { incoming: incoming(baggage) },
      );
      assert.equal(response.status, 200);
    }
    for (const headers of received) assert.equal(headers.get("baggage"), null);
    // Through a queue consumer too.
    const consumer = capture("worker", { propagateTo: [target.origin] });
    const handle = rabbitmqConsumer(
      consumer.client,
      { engine: "rabbitmq", queue: "orders", vhost: "tenant" },
      async () => (await consumer.client.fetch(`${target.origin}/q`, {}, { operation: "call", dependency: "b" })).status,
    );
    assert.equal(
      await handle({
        content: Buffer.from("{}"),
        fields: { redelivered: false },
        properties: { headers: incoming("a=1;p\r\nx") },
      } as never),
      200,
    );
    await consumer.client.shutdown();
  } finally {
    await target.close();
    await api.client.shutdown();
  }
});

test("in HMAC mode an unverified context is linked and its baggage is not adopted", async () => {
  const received: Headers[] = [];
  const target = await serve(async (request) => {
    received.push(request.headers);
    return new Response("ok");
  });
  const trust = new TraceTrust(
    { app: "shop", environment: "test", service: "api" },
    { peers: [{ service: "web", key: "k".repeat(32) }] },
  );
  const api = capture("api", { propagateTo: [target.origin], traceTrust: trust });
  try {
    await api.client.span(
      "order",
      "server",
      async () => {
        await api.client.fetch(`${target.origin}/x`, {}, { operation: "call", dependency: "b" });
      },
      {
        incoming: {
          traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
          baggage: "user=1",
        },
      },
    );
    await api.client.flush();
    const server = api.spans.find((span) => span.kind === "server")!;
    assert.notEqual(server.traceId, "a".repeat(32));
    assert.equal(server.links?.length, 1);
    assert.equal(received[0].get("baggage"), null);
  } finally {
    await target.close();
    await api.client.shutdown();
  }
});

test("subtrees that continue one traceparent share one span budget per trace id", async () => {
  const api = capture("api", { maxSpansPerTrace: 50 });
  const traceparent = `00-${"e".repeat(32)}-${"f".repeat(16)}-01`;
  try {
    // 30 separate requests, each a server span with 4 children: 150 spans wanted.
    for (let i = 0; i < 30; i++)
      await api.client.span(
        "order",
        "server",
        async () => {
          for (let j = 0; j < 4; j++) await api.client.span("step", "internal", async () => {});
        },
        { incoming: { traceparent } },
      );
    await api.client.flush();
    assert.equal(api.spans.length, 50);
    assert.ok(api.spans.every((span) => span.traceId === "e".repeat(32)));
    assert.equal(api.client.stats().traceBudgetDropped, 100);
  } finally {
    await api.client.shutdown();
  }
});

test("span attributes are normalized to what protocol v2 accepts", async () => {
  const api = capture("api");
  try {
    await api.client.span("order", "internal", async () => {}, {
      attributes: {
        route: "x".repeat(5000),
        operation: { nested: true },
        dependency: Number.NaN,
        [""]: "empty",
      } as never,
    });
    await api.client.flush();
    const [span] = api.spans;
    // v1 labels are sent under their semantic-convention (or pulserill.*) keys.
    assert.equal((span.attributes["http.route"] as string).length, 2048);
    assert.equal("route" in span.attributes, false);
    assert.equal("pulserill.operation" in span.attributes, false);
    assert.equal("pulserill.dependency" in span.attributes, false);
    assert.equal("" in span.attributes, false);
  } finally {
    await api.client.shutdown();
  }
});

test("SDK attributes survive the key cap and db.system.name and link stay valid protocol v2", async () => {
  const api = capture("api");
  try {
    const attributes: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) attributes[`k${i}`] = "v";
    attributes["pulserill.boundary"] = "forged";
    await api.client.span("order", "internal", async () => {}, {
      attributes: attributes as never,
      link: "not-a-trace-id",
    });
    await api.client.span("query", "database", async () => {}, {
      attributes: { engine: "x".repeat(70000) },
      link: "A".repeat(32),
    });
    await api.client.span("query", "database", async () => {}, {
      attributes: { engine: 5 } as never,
      link: "c".repeat(32),
    });
    await api.client.flush();
    const [order, long, numeric] = api.spans;
    assert.equal(Object.keys(order.attributes).length, 128);
    assert.equal(order.attributes["pulserill.boundary"], "local");
    assert.equal(order.attributes["pulserill.capture_reason"], "sampled");
    assert.equal("pulserill.link.trace_id" in order.attributes, false);
    assert.equal((long.attributes["db.system.name"] as string).length, 2048);
    assert.equal("pulserill.link.trace_id" in long.attributes, false);
    assert.equal(numeric.attributes["db.system.name"], "other_sql");
    assert.equal(numeric.attributes["pulserill.link.trace_id"], "c".repeat(32));
  } finally {
    await api.client.shutdown();
  }
});

test("baggage trims only spaces and tabs (W3C OWS), not other Unicode whitespace", () => {
  assert.equal(parseBaggage(" \tuser = 1 \t; p = x "), "user=1;p=x");
  // A no-break space is not OWS: the member is invalid and dropped.
  assert.equal(parseBaggage("\u00a0user=1"), undefined);
  assert.equal(parseBaggage("user=1\u00a0,id=2"), "id=2");
});

test("an over-budget span propagates its recorded ancestor's id, so downstream children attach to exported spans", async () => {
  const api = capture("api", { maxSpansPerTrace: 2, propagateTo: [] });
  const orders = capture("orders");
  const target = await serve(orders.client.request("/orders", async () => new Response("ok")));
  try {
    await api.client.span("checkout", "internal", async () => {
      await api.client.span("reserve", "internal", async () => {
        // Third and fourth spans of the trace: over budget, not recorded.
        await api.client.span("price", "internal", async () => {
          await api.client.fetch(`${target.origin}/orders`, {}, {
            operation: "create",
            dependency: "orders",
            propagate: true,
          });
        });
      });
    });
    await api.client.flush();
    await orders.client.flush();
    assert.equal(api.spans.length, 2);
    assert.equal(api.client.stats().traceBudgetDropped, 2);
    const exported = new Set(api.spans.map((span) => span.spanId));
    const reserve = api.spans.find((span) => span.name === "reserve")!;
    const [server] = orders.spans;
    assert.equal(server.traceId, reserve.traceId);
    assert.ok(exported.has(server.parentId!), "parent was exported upstream");
    assert.equal(server.parentId, reserve.spanId);
  } finally {
    await target.close();
    await api.client.shutdown();
    await orders.client.shutdown();
  }
});

test("timers created inside a span sample on their own once the span has ended", async () => {
  /** Run an interval created inside a startup span for `ticks` ticks. */
  async function intervalTicks(
    client: MonitorClient,
    tick: () => Promise<unknown>,
    beforeTicks: () => void = () => {},
  ) {
    let ticks = 0;
    let done!: () => void;
    const finished = new Promise<void>((resolve) => (done = resolve));
    await client.span("startup", "internal", async () => {
      const timer = setInterval(() => {
        if (++ticks > 6) {
          clearInterval(timer);
          done();
        } else void tick();
      }, 1);
    });
    beforeTicks();
    await finished;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Sampled startup, tiny trace budget: before the fix every tick joined the
  // startup trace and, once its budget was spent, nothing was recorded again.
  const sampled = capture("api", { maxSpansPerTrace: 2 });
  try {
    await intervalTicks(sampled.client, () =>
      sampled.client.span("tick", "internal", async () => {
        await sampled.client.span("tick.step", "internal", async () => {});
      }),
    );
    await sampled.client.flush();
    const startup = sampled.spans.find((span) => span.name === "startup")!;
    const ticks = sampled.spans.filter((span) => span.name === "tick");
    assert.equal(ticks.length, 6);
    assert.equal(sampled.client.stats().traceBudgetDropped, 0);
    for (const tick of ticks) {
      assert.notEqual(tick.traceId, startup.traceId);
      assert.equal(tick.parentId, undefined);
      const step = sampled.spans.find((span) => span.parentId === tick.spanId)!;
      assert.equal(step.traceId, tick.traceId, "children still join a live span");
    }
    assert.equal(new Set(ticks.map((tick) => tick.traceId)).size, 6);
  } finally {
    await sampled.client.shutdown();
  }
  // Unsampled startup: before the fix no tick was ever sampled.
  const unsampled = capture("api");
  try {
    unsampled.client.sampleRate = 0;
    await intervalTicks(
      unsampled.client,
      () => unsampled.client.span("tick", "internal", async () => {}),
      () => {
        unsampled.client.sampleRate = 1;
      },
    );
    await unsampled.client.flush();
    assert.equal(unsampled.spans.filter((span) => span.name === "startup").length, 0);
    const ticks = unsampled.spans.filter((span) => span.name === "tick");
    assert.equal(ticks.length, 6);
    assert.equal(new Set(ticks.map((tick) => tick.traceId)).size, 6);
  } finally {
    await unsampled.client.shutdown();
  }
  // The issue's repro: worker operations in the interval start their own traces.
  const worker = capture("api", { maxSpansPerTrace: 2 });
  try {
    await intervalTicks(worker.client, () =>
      worker.client.operation("tick", "worker", async () => {}),
    );
    await worker.client.flush();
    const startup = worker.spans.find((span) => span.name === "startup")!;
    const ticks = worker.spans.filter((span) => span.name === "tick");
    assert.equal(ticks.length, 6);
    assert.ok(ticks.every((tick) => tick.traceId !== startup.traceId && !tick.parentId));
    // Each tick still records which trace scheduled it.
    assert.ok(ticks.every((tick) => tick.attributes["pulserill.link.trace_id"] === startup.traceId));
  } finally {
    await worker.client.shutdown();
  }
});

test("children of a running span join it, fire-and-forget included; a worker operation starts a linked trace", async () => {
  const api = capture("api");
  try {
    let background!: Promise<unknown>;
    await api.client.span("request", "server", async () => {
      await api.client.span("load", "internal", async () => {});
      // Started while the request is still running, finishes after it.
      background = api.client.span("audit", "internal", async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        await api.client.span("audit.write", "internal", async () => {});
      });
      await api.client.operation("send-email", "worker", async () => {});
    });
    await background;
    await api.client.flush();
    const byName = (name: string) => api.spans.find((span) => span.name === name)!;
    const request = byName("request");
    assert.equal(byName("load").parentId, request.spanId);
    assert.equal(byName("audit").parentId, request.spanId);
    assert.equal(byName("audit").traceId, request.traceId);
    assert.equal(byName("audit.write").parentId, byName("audit").spanId);
    const email = byName("send-email");
    assert.notEqual(email.traceId, request.traceId);
    assert.equal(email.parentId, undefined);
    assert.equal(email.attributes["pulserill.link.trace_id"], request.traceId);
  } finally {
    await api.client.shutdown();
  }
});

test("SDK spans use OpenTelemetry semantic-convention names and attributes (HTTP server and client, database, Redis)", async () => {
  const api = capture("api");
  const backend = await serve(async (request) =>
    new Response("x", {
      status: new URL(request.url).pathname === "/missing" ? 404 : 200,
    }),
  );
  try {
    const served = api.client.request("/orders/:id", async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/orders/boom") throw new TypeError("private-message");
      return new Response("ok", {
        status: path === "/orders/missing" ? 404 : path === "/orders/down" ? 503 : 200,
      });
    });
    await served(new Request("https://shop.example/orders/42?secret=private-query", { method: "POST" }));
    await served(new Request("https://shop.example/orders/missing"));
    await served(new Request("https://shop.example/orders/down"));
    await served(new Request("https://shop.example/orders/boom")).catch(() => {});
    await api.client.fetch(`${backend.origin}/missing?token=private-query`, { method: "put" }, {
      operation: "lookup",
      dependency: "inventory",
    });
    await api.client.fetch(`${backend.origin}/ok`, {}, { operation: "lookup", dependency: "inventory" });
    // A port that refuses connections (fetch() blocks port 1 itself).
    const closed = await serve(async () => new Response("x"));
    await closed.close();
    await api.client
      .fetch(`${closed.origin}/refused`, {}, { operation: "lookup", dependency: "gone" })
      .catch(() => {});
    await api.client.operation("db.query", "db", async () => 1, {
      engine: "postgres",
      operation: "orders.select",
    });
    await api.client.operation("redis.command", "redis", async () => 1);
    await api.client.flush();
    const [created, missing, down, boom, notFound, ok, refused, query, redis] =
      api.spans;
    assert.ok(!JSON.stringify(api.spans).includes("private-"));
    assert.deepEqual(
      [created.name, created.kind, created.status, created.attributes["http.request.method"]],
      ["POST /orders/:id", "server", undefined, "POST"],
    );
    assert.equal(created.attributes["http.route"], "/orders/:id");
    assert.equal(created.attributes["url.path"], "/orders/:id");
    assert.equal(created.attributes["url.scheme"], "https");
    assert.equal(created.attributes["http.response.status_code"], 200);
    assert.equal("route" in created.attributes, false);
    assert.equal("error.type" in created.attributes, false);
    // A server answering 4xx is not in error; 5xx and throws are.
    assert.equal(missing.name, "GET /orders/:id");
    assert.equal(missing.status, undefined);
    assert.equal(missing.attributes["http.response.status_code"], 404);
    assert.deepEqual(down.status, { code: "error", message: "server_error" });
    assert.equal(down.attributes["error.type"], "503");
    assert.equal(boom.status?.code, "error");
    assert.equal(boom.attributes["error.type"], "TypeError");
    assert.equal("http.response.status_code" in boom.attributes, false);
    // A client fails on 4xx and 5xx; its name is the method alone.
    const port = Number(new URL(backend.origin).port);
    assert.deepEqual(
      [notFound.name, notFound.kind, notFound.status?.code, notFound.attributes["error.type"]],
      ["PUT", "client", "error", "404"],
    );
    assert.equal(notFound.attributes["http.request.method"], "PUT");
    assert.equal(notFound.attributes["http.response.status_code"], 404);
    assert.equal(notFound.attributes["server.address"], "127.0.0.1");
    assert.equal(notFound.attributes["server.port"], port);
    assert.equal(notFound.attributes["pulserill.dependency"], "inventory");
    assert.equal(notFound.attributes["pulserill.operation"], "lookup");
    assert.equal("dependency" in notFound.attributes, false);
    assert.equal(ok.status, undefined);
    assert.equal(ok.attributes["http.response.status_code"], 200);
    assert.equal(refused.status?.code, "error");
    assert.equal(refused.attributes["error.type"], "ECONNREFUSED");
    assert.equal(refused.attributes["server.port"], Number(new URL(closed.origin).port));
    // Databases: db.system.name (well-known values), db.operation.name as the name.
    assert.deepEqual(
      [query.name, query.kind, query.attributes["db.system.name"], query.attributes["db.operation.name"]],
      ["orders.select", "client", "postgresql", "orders.select"],
    );
    assert.equal("engine" in query.attributes, false);
    assert.equal("operation" in query.attributes, false);
    assert.deepEqual(
      [redis.name, redis.kind, redis.attributes["db.system.name"]],
      ["redis.command", "client", "redis"],
    );
  } finally {
    await backend.close();
    await api.client.shutdown();
  }
});

test("the trace resource carries service.namespace, service.version and telemetry.sdk.version", async () => {
  const sdkPackage = JSON.parse(
    readFileSync(join(process.cwd(), "sdk/package.json"), "utf8"),
  ) as { version: string };
  const resources: unknown[] = [];
  const client = new MonitorClient({
    app: "shop",
    environment: "test",
    service: "api",
    instance: "node-1",
    serviceVersion: "2.4.1+abc123",
    endpoint: "http://127.0.0.1:1",
    token,
    timers: false,
    transport: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.spans) {
        assert.ok(tracesV2Schema.safeParse(body).success);
        resources.push(body.resource);
      }
      return new Response("{}");
    },
  });
  try {
    await client.span("order", "internal", async () => {});
    await client.flush();
    assert.deepEqual(resources, [
      {
        attributes: {
          "service.name": "api",
          "service.namespace": "shop",
          "service.version": "2.4.1+abc123",
          "service.instance.id": "node-1",
          "deployment.environment.name": "test",
          "telemetry.sdk.name": "pulserill",
          "telemetry.sdk.language": "nodejs",
          "telemetry.sdk.version": sdkPackage.version,
        },
      },
    ]);
  } finally {
    await client.shutdown();
  }
  for (const serviceVersion of ["", "1 2", "x".repeat(129), 5])
    assert.throws(
      () =>
        new MonitorClient({
          app: "shop",
          environment: "test",
          service: "api",
          instance: "node-1",
          serviceVersion: serviceVersion as string,
          endpoint: "http://127.0.0.1:1",
          token,
          timers: false,
        }),
      /serviceVersion must be 1-128 printable ASCII characters without spaces/,
    );
});

test("an unsampled span's in-flight fire-and-forget child keeps the unsampled decision", async () => {
  const api = capture("api", { sampleRate: 0 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let audit: Promise<unknown> | undefined;
  try {
    await api.client.span("request", "server", async () => {
      // Not awaited: it outlives the request but was started inside it.
      audit = api.client.span("audit", "internal", async () => {
        await gate;
        await api.client.span("audit.write", "internal", async () => {});
      });
    });
    // Every new root would now be sampled: only an inherited decision keeps audit.write out.
    (api.client as unknown as { ordinaryCeiling: number }).ordinaryCeiling = 1;
    api.client.sampleRate = 1;
    await api.client.span("probe", "internal", async () => {});
    release();
    await audit;
    await api.client.flush();
    assert.deepEqual(api.spans.map((span) => span.name), ["probe"]);
  } finally {
    await api.client.shutdown();
  }
});

test("fetch with a Request input records its method and address; an unsampled client 4xx takes no diagnostic slot", async () => {
  const target = await serve(async (request) =>
    new Response("x", { status: new URL(request.url).pathname === "/missing" ? 404 : 503 }),
  );
  const api = capture("api");
  try {
    await api.client.span("work", "internal", async () => {
      await api.client.fetch(
        new Request(`${target.origin}/x`, { method: "POST" }) as never,
        {},
        { operation: "call", dependency: "b" },
      );
    });
    await api.client.flush();
    const client = api.spans.find((span) => span.kind === "client")!;
    assert.equal(client.attributes["http.request.method"], "POST");
    assert.equal(client.attributes["server.address"], "127.0.0.1");
    // Unsampled: six 404s are not kept as diagnostics; a 503 still is.
    const unsampled = capture("api", { sampleRate: 0 });
    for (let i = 0; i < 6; i++)
      await unsampled.client.fetch(`${target.origin}/missing`, {}, { operation: "call", dependency: "b" });
    await unsampled.client.fetch(`${target.origin}/down`, {}, { operation: "call", dependency: "b" });
    await unsampled.client.flush();
    assert.deepEqual(
      unsampled.spans.map((span) => span.attributes["http.response.status_code"]),
      [503],
    );
    await unsampled.client.shutdown();
  } finally {
    await target.close();
    await api.client.shutdown();
  }
});

test("async work started in an inherited unsampled spanSync stays unsampled while the head runs", async () => {
  const api = capture("api", { sampleRate: 0 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  try {
    await api.client.span("request", "server", async () => {
      let inner: Promise<unknown> | undefined;
      api.client.spanSync("sync", "internal", () => {
        inner = (async () => {
          await gate;
          await api.client.span("late", "internal", async () => {});
        })();
      });
      (api.client as unknown as { ordinaryCeiling: number }).ordinaryCeiling = 1;
      api.client.sampleRate = 1;
      release();
      await inner;
    });
    await api.client.flush();
    assert.deepEqual(api.spans.map((span) => span.name), []);
  } finally {
    await api.client.shutdown();
  }
});

test("fetch with a Request input keeps the Request's own headers when it propagates", async () => {
  const received: Headers[] = [];
  const target = await serve(async (request) => {
    received.push(request.headers);
    return new Response("ok");
  });
  const api = capture("api", { propagateTo: [target.origin] });
  try {
    await api.client.span("work", "server", async () => {
      await api.client.fetch(
        new Request(`${target.origin}/x`, { headers: { authorization: "Bearer x" } }) as never,
        undefined,
        { operation: "call", dependency: "b" },
      );
      // An explicit undefined in init must not erase the Request's headers.
      await api.client.fetch(
        new Request(`${target.origin}/x`, { headers: { authorization: "Bearer y" } }) as never,
        { headers: undefined },
        { operation: "call", dependency: "b" },
      );
    });
    assert.equal(received[0].get("authorization"), "Bearer x");
    assert.equal(received[1].get("authorization"), "Bearer y");
    assert.ok(parseTraceparent(received[0].get("traceparent"))?.sampled);
  } finally {
    await target.close();
    await api.client.shutdown();
  }
});

test("maxTracesPerSecond caps sampled new roots as whole traces and refills from the monotonic clock", async (t) => {
  let clock = 1000;
  t.mock.method(performance, "now", () => clock);
  const api = capture("api", { maxTracesPerSecond: 5 });
  const request = (fail = false) =>
    api.client
      .span("http.request", "server", async () => {
        await api.client.span("db.query", "database", async () => {});
        if (fail) throw new Error("boom");
      })
      .catch(() => {});
  try {
    // A burst in one instant: the first 5 roots (the bucket's capacity) are
    // sampled, the rest run unsampled with none of their children exported.
    for (let i = 0; i < 12; i++) await request();
    await api.client.flush();
    const roots = api.spans.filter((span) => span.kind === "server");
    const children = api.spans.filter((span) => span.kind === "client");
    assert.equal(roots.length, 5);
    assert.equal(children.length, 5);
    const ids = new Set(roots.map((span) => span.traceId));
    for (const child of children) assert.ok(ids.has(child.traceId));
    assert.equal(api.client.stats().rootCapDropped, 7);
    // A capped root is an unsampled root: its error is still retained.
    await request(true);
    await api.client.flush();
    const failed = api.spans.filter((span) => span.status?.code === "error");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].attributes["pulserill.capture_reason"], "error");
    assert.equal(api.client.stats().rootCapDropped, 8);
    // 400 ms at 5 per second refills 2 tokens.
    clock += 400;
    api.spans.length = 0;
    for (let i = 0; i < 4; i++) await request();
    await api.client.flush();
    assert.equal(api.spans.filter((span) => span.kind === "server").length, 2);
    assert.equal(api.client.stats().rootCapDropped, 10);
    // A long idle never banks more than a one-second burst.
    clock += 60000;
    api.spans.length = 0;
    for (let i = 0; i < 9; i++) await request();
    await api.client.flush();
    assert.equal(api.spans.filter((span) => span.kind === "server").length, 5);
    assert.equal(api.client.stats().rootCapDropped, 14);
    // A clock that steps back (a mocked timer) leaves no token debt: 400 ms
    // after the step still refills 2 tokens.
    clock -= 5000;
    await request();
    assert.equal(api.client.stats().rootCapDropped, 15);
    clock += 400;
    api.spans.length = 0;
    for (let i = 0; i < 4; i++) await request();
    await api.client.flush();
    assert.equal(api.spans.filter((span) => span.kind === "server").length, 2);
    assert.equal(api.client.stats().rootCapDropped, 17);
  } finally {
    await api.client.shutdown();
  }
});

test("maxTracesPerSecond never caps a continued trace: incoming sampled traceparents and children of a sampled root", async (t) => {
  t.mock.method(performance, "now", () => 5000);
  const api = capture("api", { maxTracesPerSecond: 1 });
  try {
    await api.client.span("job", "internal", async () => {
      // The bucket is now empty; children of the sampled root still record.
      for (let i = 0; i < 3; i++)
        await api.client.span("step", "internal", async () => {});
    });
    await api.client.span("capped", "internal", async () => {});
    const upstream = Array.from({ length: 5 }, () => ({
      traceId: hex(32),
      parent: hex(16),
    }));
    for (const { traceId, parent } of upstream)
      await api.client.span("http.request", "server", async () => {}, {
        incoming: `00-${traceId}-${parent}-01`,
      });
    await api.client.flush();
    assert.equal(api.spans.filter((span) => span.name === "step").length, 3);
    assert.equal(api.spans.filter((span) => span.name === "capped").length, 0);
    const continued = api.spans.filter((span) => span.name === "http.request");
    assert.deepEqual(
      continued.map((span) => span.traceId),
      upstream.map((entry) => entry.traceId),
    );
    assert.equal(api.client.stats().rootCapDropped, 1);
  } finally {
    await api.client.shutdown();
  }
});

test("maxTracesPerSecond applies to spanSync roots, and Infinity disables the cap", async (t) => {
  t.mock.method(performance, "now", () => 5000);
  const capped = capture("api", { maxTracesPerSecond: 2 });
  const open = capture("api", { maxTracesPerSecond: Infinity });
  try {
    for (let i = 0; i < 500; i++) {
      capped.client.spanSync("tick", "internal", () => {});
      await open.client.span("tick", "internal", async () => {});
    }
    await capped.client.flush();
    await open.client.flush();
    assert.equal(capped.spans.length, 2);
    assert.equal(capped.client.stats().rootCapDropped, 498);
    assert.equal(open.spans.length, 500);
    assert.equal(open.client.stats().rootCapDropped, 0);
  } finally {
    await capped.client.shutdown();
    await open.client.shutdown();
  }
});

test("maxTracesPerSecond is validated with a clear error", () => {
  for (const value of [0, -1, 1.5, Number.NaN, -Infinity, 1000001, "100" as never])
    assert.throws(
      () => capture("api", { maxTracesPerSecond: value }),
      /maxTracesPerSecond must be an integer from 1 to 1000000, or Infinity for no cap/,
    );
  for (const value of [1, 1000000, Infinity])
    void capture("api", { maxTracesPerSecond: value }).client.shutdown();
});

test("a span keeps any non-empty name, cut at 512 characters", async () => {
  const { client, spans } = capture("api");
  const names = ["load user", "GET /users/:id", "SELECT shop.orders", "\u00fcn\u00efcode \u2713", "x".repeat(600)];
  try {
    for (const name of names) {
      await client.span(name, "internal", async () => {});
      client.spanSync(name, "internal", () => {});
      await client.span("parent", "server", async () => client.beginOperation(name, "db")("success"));
    }
    await client.flush();
    const stored = names.map((name) => name.slice(0, 512));
    const named = (kind: string) => spans.filter((span) => span.kind === kind).map((span) => span.name);
    assert.deepEqual(named("internal"), stored.flatMap((name) => [name, name]));
    assert.deepEqual(named("client"), stored);
  } finally {
    await client.shutdown();
  }
});

test("a span without a name or with an unknown kind runs its work, is counted and reported once", async (t) => {
  const events: ExportErrorEvent[] = [];
  const warnings: unknown[] = [];
  t.mock.method(process, "emitWarning", (message: string, options: { code: string }) =>
    warnings.push([options.code, message]),
  );
  const heard = capture("api", { onError: (event) => void events.push(event) });
  const quiet = capture("api");
  try {
    for (const { client, spans } of [heard, quiet]) {
      assert.equal(await client.span("", "internal", async () => 1), 1);
      assert.equal(await client.span(undefined as never, "internal", async () => 2), 2);
      assert.equal(await client.span("load", "INTERNAL" as never, async () => 3), 3);
      assert.equal(client.spanSync("", "internal", () => 4), 4);
      await client.flush();
      assert.deepEqual(spans, []);
      assert.equal(client.stats().droppedSpans.invalid, 4);
      assert.equal(client.stats().dropped, 4);
    }
    assert.deepEqual(events.map(({ kind, code }) => [kind, code]), [["rejected", "span_refused"]]);
    assert.deepEqual(warnings, [["PULSERILL_SDK_SPAN", events[0].message]]);
  } finally {
    await heard.client.shutdown();
    await quiet.client.shutdown();
  }
});

test("past 10000 trace ids the oldest is forgotten first, without searching the map again", async (t) => {
  const { client } = capture("api", { maxSpansPerTrace: 1 });
  const record = (trace: string) =>
    client.span("step", "server", async () => {}, { incoming: `00-${trace}-${"b".repeat(16)}-01` });
  const trace = (index: number) => "a".repeat(20) + index.toString(16).padStart(12, "0");
  const overBudget = async (index: number) => {
    const before = client.stats().traceBudgetDropped;
    await record(trace(index));
    return client.stats().traceBudgetDropped > before;
  };
  try {
    const iterators = t.mock.method(Map.prototype, "keys");
    // The 10000 most recent ids are 1 to 10000, whatever earlier tests left.
    for (let index = 0; index <= 10000; index++) await record(trace(index));
    assert.equal(iterators.mock.callCount(), 0);
    iterators.mock.restore();
    assert.equal(await overBudget(1), true);
    assert.equal(await overBudget(10000), true);
    assert.equal(await overBudget(0), false);
    // Its return evicted the oldest one left.
    assert.equal(await overBudget(1), false);
    assert.equal(await overBudget(3), true);
  } finally {
    await client.shutdown();
  }
});
