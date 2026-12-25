import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type RequestListener } from "node:http";
import { once } from "node:events";
import { MonitorClient, TraceTrust, traceparent } from "../sdk/index.js";
import {
  traceStorage,
  traceId,
  spanId,
  parseTraceparent,
} from "../sdk/trace.js";
import { takeVerifiedIngress, type VerifiedIngress } from "../sdk/trust.js";

const identity = { app: "restaurant", environment: "test", service: "api" };
const options = {
  ...identity,
  endpoint: "http://127.0.0.1:4187",
  instance: "node-1",
  timers: false,
  token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
};
const parent = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
const key = "k".repeat(64);
const sender = () =>
  new TraceTrust(
    { ...identity, service: "upstream" },
    {
      destinations: [{ service: "api", origin: "http://localhost", key }],
    },
  );
const receiver = () =>
  new TraceTrust(identity, { peers: [{ service: "upstream", key }] });
const request = (headers: HeadersInit, method = "GET", path = "/work") =>
  new Request("http://localhost" + path, { method, headers });

test("HTTP provenance binds identity, destination, method, path, context, expiry and nonce", (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const send = sender(),
    receive = receiver();
  const proof = send.signHttp("http://localhost/work", "GET", "api", parent)!;
  assert.equal(
    send.signHttp("https://unapproved.example/work", "GET", "api", parent),
    undefined,
  );
  assert.equal(receive.verifyHttp(request(proof, "POST")), undefined);
  assert.equal(receive.verifyHttp(request(proof, "GET", "/other")), undefined);
  assert.equal(
    receive.verifyHttp(
      request({ ...proof, traceparent: parent.replace("-01", "-00") }),
    ),
    undefined,
  );
  assert.equal(
    new TraceTrust(
      { ...identity, app: "hotel" },
      { peers: [{ service: "upstream", key }] },
    ).verifyHttp(request(proof)),
    undefined,
  );
  assert.equal(
    new TraceTrust(identity, {
      peers: [{ service: "upstream", key: "w".repeat(64) }],
    }).verifyHttp(request(proof)),
    undefined,
  );
  assert.ok(receive.verifyHttp(request(proof)));
  assert.equal(receive.verifyHttp(request(proof)), undefined);
  const stale = send.signHttp("http://localhost/work", "GET", "api", parent)!;
  now += 30001;
  assert.equal(receive.verifyHttp(request(stale)), undefined);
  assert.equal(
    receive.verifyHttp(
      request({ traceparent: parent, "x-monitor-trace-proof": "invalid" }),
    ),
    undefined,
  );
});

test("public roots and structural forged capabilities cannot adopt external trace IDs", async () => {
  const packets: string[] = [];
  const transport = async (_url: unknown, init?: RequestInit) => {
    packets.push(init!.body as string);
    return new Response(null, { status: 200 });
  };
  // A public endpoint links the caller's context instead of continuing it.
  const publicClient = new MonitorClient({
    ...options,
    publicEndpoint: true,
    transport,
  });
  const handle = publicClient.request("/work", async () => {
    assert.notEqual(traceStorage.getStore()!.traceId, "a".repeat(32));
    assert.equal(traceStorage.getStore()!.parentId, undefined);
    assert.equal(traceStorage.getStore()!.baggage, undefined);
    return new Response("ok");
  });
  await handle(request({ traceparent: parent, baggage: "tenant=private" }));
  // In HMAC mode a structurally forged ingress capability (and the deprecated
  // `trusted` flag) is no proof: the incoming context is only linked.
  const hmacClient = new MonitorClient({
    ...options,
    traceTrust: receiver(),
    transport,
  });
  await hmacClient.span(
    "http.request",
    "server",
    async () => {
      assert.notEqual(traceStorage.getStore()!.traceId, "a".repeat(32));
      assert.equal(traceStorage.getStore()!.parentId, undefined);
    },
    { incoming: parent, trusted: true, ingress: {} as VerifiedIngress },
  );
  await publicClient.flush();
  await hmacClient.flush();
  const spans = packets.flatMap((packet) => JSON.parse(packet).spans ?? []);
  assert.equal(spans.length, 2);
  assert.ok(
    spans.every(
      (span) =>
        span.traceId !== "a".repeat(32) &&
        span.attributes["pulserill.boundary"] === "public" &&
        !span.parentId &&
        JSON.stringify(span.links) ===
          JSON.stringify([{ traceId: "a".repeat(32), spanId: "b".repeat(16) }]),
    ),
  );
  await Promise.all([publicClient.shutdown(), hmacClient.shutdown()]);
});

test("verified internal continuity obeys local zero sampling and capabilities are single use", async () => {
  const send = sender(),
    receive = receiver();
  const proof = send.signHttp("http://localhost/work", "GET", "api", parent)!;
  const ingress = receive.verifyHttp(request(proof));
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    sampleRate: 0,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: 200 });
    },
  });
  client.sampleRate = 0.1;
  assert.equal(
    client.sampleRate,
    0,
    "source-configured ceiling remains authoritative",
  );
  await client.span(
    "http.request",
    "server",
    async () => {
      assert.equal(traceStorage.getStore()!.traceId, "a".repeat(32));
      assert.equal(traceStorage.getStore()!.parentId, "b".repeat(16));
      // ParentBased: a verified sampled parent is followed; the local zero
      // ceiling only decides new roots.
      assert.equal(traceStorage.getStore()!.sampled, true);
      assert.equal(traceparent()!.endsWith("-01"), true);
    },
    { ingress },
  );
  // The consumed capability is no proof the second time: a new root, which the
  // local zero ceiling leaves unsampled with no context.
  await client.span(
    "http.request",
    "server",
    async () => assert.equal(traceStorage.getStore(), undefined),
    { ingress },
  );
  assert.equal(client.stats().spans, 1);
  await client.flush();
  const spans = packets.flatMap((packet) => JSON.parse(packet).spans ?? []);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].traceId, "a".repeat(32));
  assert.equal(spans[0].parentId, "b".repeat(16));
  assert.equal(spans[0].attributes["pulserill.boundary"], "internal");
  await client.shutdown();
});

test("unsampled spans allocate no context; diagnostics and hostile errors preserve exact semantics", async () => {
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    sampleRate: 0,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: 200 });
    },
  });
  const result = {};
  assert.equal(
    await client.span(
      "internal.operation",
      "internal",
      async () => {
        assert.equal(traceStorage.getStore(), undefined);
        return result;
      },
      {
        errorResult: () => {
          throw Error("broken classifier");
        },
      },
    ),
    result,
  );
  const error = Object.defineProperty({}, "name", {
    get() {
      throw Error("unsafe getter");
    },
  });
  for (let i = 0; i < 8; i++)
    await assert.rejects(
      client.span("internal.operation", "internal", async () => {
        throw error;
      }),
      (thrown) => thrown === error,
    );
  assert.equal(client.stats().spans, 5);
  await client.flush();
  assert.ok(
    packets
      .flatMap((packet) => JSON.parse(packet).spans ?? [])
      .every(
        (span) =>
          span.status?.code === "error" && span.status.message === "failed",
      ),
  );
  await client.shutdown();
});

test("collector outage cooldown bounds attempts and packet expiry without blocking source work", async (context) => {
  let now = Date.now(),
    calls = 0;
  context.mock.method(Date, "now", () => now);
  context.mock.method(performance, "now", () => now);
  context.mock.method(Math, "random", () => 0);
  const client = new MonitorClient({
    ...options,
    sampleRate: 0,
    transport: async () => {
      calls++;
      throw Error("down");
    },
  });
  const work = client.request("/work", async () => new Response("unchanged"));
  for (let i = 0; i < 50; i++) {
    assert.equal(await (await work(request({}))).text(), "unchanged");
    await client.flush();
  }
  assert.equal(calls, 1);
  assert.equal(client.stats().flushFailures, 1);
  assert.ok(client.stats().pending <= 12);
  now += 15001;
  await client.flush();
  assert.equal(calls, 2);
  now += 240001;
  await client.flush();
  // Expired business packets are removed; the fresh loss diagnostic may remain offline.
  assert.ok(client.stats().pending <= 1);
  assert.ok(client.stats().dropped > 0);
  await client.shutdown();
});

test("outbound proof is sent only to approved peers, bound to the first URL", async (context) => {
  const calls: { url: string; headers: Headers }[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) });
      return new Response("ok");
    },
  );
  const client = new MonitorClient({
    ...options,
    service: "upstream",
    sampleRate: 0,
    traceTrust: sender(),
  });
  for (const [url, redirect] of [
    ["http://localhost/work", undefined],
    ["http://localhost/work", "error"],
    ["https://unapproved.example/work", "manual"],
  ] as const) {
    await client.fetch(
      url,
      {
        redirect,
        headers: { baggage: "secret", tracestate: "private=1" },
      },
      { propagate: true, operation: "dispatch", dependency: "api" },
    );
  }
  // A caller-set traceparent is never replaced and never vouched for: the SDK
  // only signs context it created itself.
  await client.fetch(
    "http://localhost/work",
    { redirect: "error", headers: { traceparent: parent } },
    { propagate: true, operation: "dispatch", dependency: "api" },
  );
  // With redirect: "follow" (the default) the SDK follows redirects itself, so
  // the proof goes out too, on the first hop only (#177).
  assert.ok(
    receiver().verifyHttp({ url: calls[0].url, method: "GET", headers: calls[0].headers }),
  );
  assert.equal(calls[2].headers.has("x-monitor-trace-proof"), false);
  assert.equal(calls[3].headers.has("x-monitor-trace-proof"), false);
  assert.equal(calls[3].headers.get("traceparent"), parent);
  // Unsampled (rate 0) work propagates a not-sampled context of its own.
  for (const call of calls.slice(0, 3)) {
    const sent = parseTraceparent(call.headers.get("traceparent"));
    assert.ok(sent && !sent.sampled);
    assert.notEqual(sent.traceId, "a".repeat(32));
  }
  const verified = receiver().verifyHttp({
    url: calls[1].url,
    method: "GET",
    headers: calls[1].headers,
  });
  assert.ok(verified);
  // The proof is bound to the URL: replayed at another path it fails.
  assert.equal(
    receiver().verifyHttp({
      url: "http://localhost/other",
      method: "GET",
      headers: calls[1].headers,
    }),
    undefined,
  );
  // Caller-set tracestate/baggage are the caller's and stay as given; the SDK
  // adds no baggage of its own to an origin outside propagateTo.
  assert.ok(
    calls
      .slice(0, 3)
      .every(
        (call) =>
          call.headers.get("baggage") === "secret" &&
          call.headers.get("tracestate") === "private=1",
      ),
  );
  assert.equal(calls[3].headers.has("baggage"), false);
  // Incoming baggage is forwarded only to propagateTo origins, even when the
  // request itself is propagated explicitly; tracestate travels with the trace.
  await client.span(
    "http.request",
    "server",
    () =>
      client.fetch(
        "https://unapproved.example/work",
        {},
        { propagate: true, operation: "dispatch", dependency: "api" },
      ),
    {
      incoming: { traceparent: parent, tracestate: "vendor=1", baggage: "tenant=secret" },
    },
  );
  const forwarded = calls[4].headers;
  assert.equal(parseTraceparent(forwarded.get("traceparent"))?.traceId, "a".repeat(32));
  assert.equal(forwarded.get("tracestate"), "vendor=1");
  assert.equal(forwarded.has("baggage"), false);
  assert.equal(forwarded.has("x-monitor-trace-proof"), false);
  await client.shutdown();
});

test("nested different-application clients cannot merge trace identity or leak async context", async () => {
  const transport = async () => new Response(null, { status: 200 });
  // Both sample every root, so each span has a context to compare.
  const restaurant = new MonitorClient({
    ...options,
    sampleRate: 1,
    transport,
  });
  const hotel = new MonitorClient({
    ...options,
    app: "hotel",
    sampleRate: 1,
    transport,
  });
  await restaurant.span("internal.operation", "internal", async () => {
    const original = traceStorage.getStore()!;
    await hotel.span("internal.operation", "internal", async () => {
      assert.notEqual(traceStorage.getStore()!.traceId, original.traceId);
      assert.equal(traceStorage.getStore()!.app, "hotel");
      assert.equal(traceStorage.getStore()!.parentId, undefined);
    });
    assert.equal(traceStorage.getStore(), original);
  });
  assert.equal(traceStorage.getStore(), undefined);
  await Promise.all([restaurant.shutdown(), hotel.shutdown()]);
});

test("pooled trace and span IDs stay well-formed, non-zero and unique across entropy refills", () => {
  const traces = new Set<string>(),
    spans = new Set<string>();
  // 20 000 IDs consume ~117 refills of the 4 KiB pool, including IDs that straddle a refill.
  for (let i = 0; i < 10_000; i++) {
    const trace = traceId(),
      span = spanId();
    assert.match(trace, /^[0-9a-f]{32}$/);
    assert.match(span, /^[0-9a-f]{16}$/);
    assert.doesNotMatch(trace, /^0+$/);
    assert.doesNotMatch(span, /^0+$/);
    traces.add(trace);
    spans.add(span);
    assert.deepEqual(parseTraceparent(`00-${trace}-${span}-01`), {
      traceId: trace,
      spanId: span,
      sampled: true,
      flags: 1,
    });
  }
  assert.equal(traces.size, 10_000);
  assert.equal(spans.size, 10_000);
});

test("TraceTrust option errors name the option and what it accepts (#159)", () => {
  assert.throws(
    () => new TraceTrust({ ...identity, service: "bad service" }),
    /Invalid trace identity: service must be 1-96 characters/,
  );
  assert.throws(
    () => new TraceTrust(identity, { peers: [{ service: "upstream", key: "short" }] }),
    /Invalid trace peer: peers\[0\]\.key must be 32 to 512 bytes/,
  );
  for (const maxProofsPerSecond of [0, 10001, 1.5, Number.NaN])
    assert.throws(
      () => new TraceTrust(identity, { maxProofsPerSecond }),
      /Invalid trace trust option: maxProofsPerSecond must be an integer from 1 to 10000/,
    );
});

test("a followed redirect sends the proof on the first hop only", async (context) => {
  const calls: { url: string; headers: Headers }[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) });
      return calls.length === 1
        ? new Response(null, { status: 302, headers: { location: "/next" } })
        : new Response("ok");
    },
  );
  const client = new MonitorClient({
    ...options,
    service: "upstream",
    sampleRate: 1,
    traceTrust: sender(),
  });
  const response = await client.fetch(
    "http://localhost/work",
    {},
    { propagate: true, operation: "dispatch", dependency: "api" },
  );
  assert.equal(response.redirected, true);
  assert.deepEqual(
    calls.map((call) => call.url),
    ["http://localhost/work", "http://localhost/next"],
  );
  assert.ok(
    receiver().verifyHttp({ url: calls[0].url, method: "GET", headers: calls[0].headers }),
  );
  assert.equal(calls[1].headers.has("x-monitor-trace-proof"), false);
  assert.ok(calls[1].headers.has("traceparent"));
  await client.shutdown();
});

test("a consumer continued by a verified ingress links its parent with the tracestate", async () => {
  const proof = sender().signHttp("http://localhost/work", "GET", "api", parent)!;
  const receive = receiver();
  const ingress = receive.verifyHttp(request({ ...proof, traceparent: parent, tracestate: "v=1" }));
  assert.ok(ingress);
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    sampleRate: 1,
    traceTrust: receive,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: 200 });
    },
  });
  await client.span("jobs.process", "consumer", async () => undefined, {
    ingress,
    incoming: { traceparent: parent, tracestate: "v=1" },
  });
  await client.flush();
  const [span] = packets.flatMap((packet) => JSON.parse(packet).spans ?? []);
  assert.equal(span.parentId, "b".repeat(16));
  assert.deepEqual(span.links, [
    { traceId: "a".repeat(32), spanId: "b".repeat(16), traceState: "v=1" },
  ]);
  await client.shutdown();
});

// Signs a proof for a fresh page trace, as a storefront does for each fetch.
const page = (send: TraceTrust) => {
  const context = `00-${traceId()}-${spanId()}-01`;
  return {
    trace: context.slice(3, 35),
    proof: send.signHttp("http://localhost/work", "GET", "api", context)!,
  };
};
const joins = (receive: TraceTrust, proof: HeadersInit, trace: string) =>
  takeVerifiedIngress(receive.verifyHttp(request(proof)), identity)?.traceId ===
  trace;
const held = (receive: TraceTrust) => receive["held"];

test("125 signed requests a second keep joining for more than twice the proof window (#20)", (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const send = sender(),
    receive = receiver();
  let joined = 0,
    most = 0;
  const total = 125 * 75;
  for (let i = 0; i < total; i++) {
    const { trace, proof } = page(send);
    now += 3; // network and queueing delay
    if (joins(receive, proof, trace)) joined++;
    most = Math.max(most, held(receive));
    now += 5;
  }
  // Every fresh proof joins; the replay set holds about 31 s of nonces.
  assert.equal(joined, total);
  assert.ok(most <= 125 * 32, `held ${most}`);
  // Idle seconds release the memory on the next proof.
  now += 37000;
  const { trace, proof } = page(send);
  assert.ok(joins(receive, proof, trace));
  assert.equal(held(receive), 1);
});

test("a replay inside the proof window is refused after the set has turned over, and at the window's edge (#20)", (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const send = sender(),
    receive = receiver();
  // A sender whose clock leads by the full five seconds.
  now += 5000;
  const lead = page(send);
  now -= 5000;
  assert.ok(joins(receive, lead.proof, lead.trace));
  const first = page(send);
  assert.ok(joins(receive, first.proof, first.trace));
  for (let i = 0; i < 125 * 29; i++) {
    const { trace, proof } = page(send);
    assert.ok(joins(receive, proof, trace));
    now += 8;
  }
  // Far more than the old 1,000 entries have been consumed since: still refused.
  assert.equal(receive.verifyHttp(request(first.proof)), undefined);
  // The leading proof is still in its window up to the last millisecond.
  now = JSON.parse(
    Buffer.from(lead.proof["x-monitor-trace-proof"].split(".")[0], "base64url").toString(),
  ).at + 30000;
  page(send); // keeps the sweep running at this instant
  const sweep = page(send);
  assert.ok(joins(receive, sweep.proof, sweep.trace));
  assert.equal(receive.verifyHttp(request(lead.proof)), undefined);
});

test("overload past maxProofsPerSecond stays bounded, keeps fresh proofs joining and never accepts a replay (#20)", (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const warnings: unknown[] = [];
  context.mock.method(process, "emitWarning", (...args: unknown[]) => {
    warnings.push(args);
  });
  const send = sender();
  const receive = new TraceTrust(identity, {
    peers: [{ service: "upstream", key }],
    maxProofsPerSecond: 10,
  });
  const sent: { at: number; proof: { [key: string]: string } }[] = [];
  let joined = 0,
    most = 0;
  const total = 125 * 40;
  for (let i = 0; i < total; i++) {
    const { trace, proof } = page(send);
    sent.push({ at: now, proof });
    if (joins(receive, proof, trace)) joined++;
    most = Math.max(most, held(receive));
    now += 8;
    // Replays of proofs from 1 s and 20 s ago, inside their window: the first
    // is still held, the second's nonce was dropped to stay in bounds.
    if (i % 250 === 249)
      for (const back of [125, 125 * 20])
        if (sent.length > back)
          assert.equal(
            receive.verifyHttp(request(sent[sent.length - 1 - back].proof)),
            undefined,
          );
  }
  // 12.5 times the configured rate: fresh proofs still join, memory stays at
  // 36 s of the configured rate.
  assert.equal(joined, total);
  assert.ok(most <= 10 * 36, `held ${most}`);
  // A proof signed 20 s ago and never delivered cannot be told from a replay
  // of a dropped nonce: it is linked, not joined.
  const late = page(send);
  now += 20000;
  for (let i = 0; i < 400; i++) {
    const { trace, proof } = page(send);
    assert.ok(joins(receive, proof, trace));
    now += 8;
  }
  assert.equal(receive.verifyHttp(request(late.proof)), undefined);
  assert.equal(warnings.length, 1);
  assert.match(String((warnings[0] as unknown[])[0]), /maxProofsPerSecond \(10\)/);
  assert.deepEqual((warnings[0] as unknown[])[1], {
    code: "PULSERILL_SDK_TRACE_PROOF_LIMIT",
  });
});

test("a burst beyond the whole bound in one second links the rest of that second and never fails the request (#20)", async (context) => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.method(Date, "now", () => now);
  context.mock.method(process, "emitWarning", () => undefined);
  const send = sender();
  const receive = new TraceTrust(identity, {
    peers: [{ service: "upstream", key }],
    maxProofsPerSecond: 1,
  });
  const burst = Array.from({ length: 500 }, () => page(send));
  const joined = burst.filter(({ trace, proof }) => joins(receive, proof, trace));
  assert.equal(joined.length, 36);
  assert.ok(held(receive) <= 36);
  // Every proof of the burst stays refused, held or not.
  for (const { proof } of burst)
    assert.equal(receive.verifyHttp(request(proof)), undefined);
  // The request itself runs as a new root linked to the caller.
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    sampleRate: 1,
    traceTrust: receive,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: 200 });
    },
  });
  const unjoined = page(send);
  const response = await client.request("/work", async () => {
    assert.notEqual(traceStorage.getStore()!.traceId, unjoined.trace);
    return new Response("ok");
  })(request(unjoined.proof));
  assert.equal(response.status, 200);
  await client.flush();
  const [span] = packets.flatMap((packet) => JSON.parse(packet).spans ?? []);
  assert.equal(span.links[0].traceId, unjoined.trace);
  // The next second joins again.
  now += 1000;
  const next = page(send);
  assert.ok(joins(receive, next.proof, next.trace));
  await client.shutdown();
});

/** A local HTTP server; resolves with its port and a close function. */
async function listen(handler: RequestListener) {
  const http = createServer(handler);
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return {
    port: (http.address() as { port: number }).port,
    close: () => new Promise<void>((resolve) => (http.closeAllConnections(), http.close(() => resolve()))),
  };
}
/** One request with its target and headers sent exactly as given. */
const send = (port: number, path: string, headers: Record<string, string | string[] | undefined>) =>
  new Promise<void>((resolve, reject) =>
    httpRequest({ port, host: "127.0.0.1", path, headers }, (response: IncomingMessage) =>
      response.resume().on("end", resolve),
    ).on("error", reject).end(),
  );

test("publicUrl continues proven calls behind a proxy that ends TLS, rewrites Host and strips a prefix (#21)", async () => {
  const signer = new TraceTrust(
    { ...identity, service: "upstream" },
    {
      destinations: ["https://api.example", "https://gateway.example", "https://evil.example"].map(
        (origin) => ({ service: "api", origin, key }),
      ),
    },
  );
  const sign = (url: string) => signer.signHttp(url, "GET", "api", parent)!;
  const run = async (publicUrl: string | string[] | undefined, calls: [string, Record<string, string>][]) => {
    const spans: { traceId: string; links?: unknown[] }[] = [];
    const client = new MonitorClient({
      ...options,
      sampleRate: 1,
      traceTrust: new TraceTrust(identity, { peers: [{ service: "upstream", key }], publicUrl }),
      transport: async (_url, init) => {
        spans.push(...(JSON.parse(String(init.body)).spans ?? []));
        return new Response("{}");
      },
    });
    const middleware = client.middleware();
    const app = await listen((req, res) => middleware(req, res, () => res.end("ok")));
    // The proxy: plain HTTP to the app, its own Host, and "/orders" removed.
    const proxy = await listen((req, res) => {
      void send(app.port, req.url!.replace(/^\/orders(?=[/?]|$)\/?/, "/"), { ...req.headers, host: "app:3000" }).then(() => res.end());
    });
    try {
      for (const [path, headers] of calls) await send(proxy.port, path, headers);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await client.flush();
      return spans.map((span) => span.traceId === "a".repeat(32));
    } finally {
      await client.shutdown();
      await proxy.close();
      await app.close();
    }
  };
  const replayed = sign("https://api.example/work?b=2&a=1");
  assert.deepEqual(
    await run(["https://api.example/", "https://gateway.example/orders/"], [
      ["/work?b=2&a=1", replayed],
      ["/work?b=2&a=1", replayed],
      ["/orders/work", sign("https://gateway.example/orders/work")],
      ["//x/y", sign("https://api.example//x/y")],
      ["/orders", sign("https://gateway.example/orders")],
      ["/orders?q=1", sign("https://gateway.example/orders?q=1")],
      ["/orders/?q=1", sign("https://gateway.example/orders/?q=1")],
      ["/orders?q=2", sign("https://gateway.example/orders?q=1")],
      // Signed for another path, query, prefix or origin.
      ["/other", sign("https://api.example/work")],
      ["/work?a=1", sign("https://api.example/work")],
      ["/orders/work", sign("https://gateway.example/work")],
      ["/work", { ...sign("https://evil.example/work"), "x-forwarded-host": "evil.example", "x-forwarded-proto": "https", forwarded: "host=evil.example;proto=https" }],
      ["/work", { traceparent: parent }],
    ]),
    [true, false, true, true, true, true, true, false, false, false, false, false, false],
  );
  assert.deepEqual(await run("https://wrong.example", [["/work", sign("https://api.example/work")]]), [false]);
  assert.deepEqual(await run(undefined, [["/work", sign("https://api.example/work")]]), [false]);
});

test("with publicUrl, a proof for the Host the client sent is refused (#21)", () => {
  const receive = new TraceTrust(identity, {
    peers: [{ service: "upstream", key }],
    publicUrl: "https://api.example",
  });
  const proof = sender().signHttp("http://localhost/work", "GET", "api", parent)!;
  assert.equal(receive.verifyHttp(request(proof)), undefined);
  assert.ok(receiver().verifyHttp(request(proof)));
});

test("a proof that fails only for its URL is warned about once, any other refusal never (#21)", (context) => {
  const warnings: [string, string][] = [];
  context.mock.method(process, "emitWarning", (message: string, { code }: { code: string }) => void warnings.push([code, message]));
  for (const publicUrl of [undefined, "https://api.example"]) {
    warnings.length = 0;
    const receive = new TraceTrust(identity, { peers: [{ service: "upstream", key }], publicUrl });
    const proof = sender().signHttp("http://localhost/work", "GET", "api", parent)!;
    const forged = { ...proof, "x-monitor-trace-proof": proof["x-monitor-trace-proof"].slice(0, -4) + "AAAA" };
    receive.verifyHttp(request(forged, "GET", "/other"));
    receive.verifyHttp(request({ traceparent: parent }));
    receive.verifyHttp(request({ ...proof, traceparent: parent.replace("-01", "-00") }, "GET", "/other"));
    assert.equal(warnings.length, 0);
    receive.verifyHttp(request(proof, "GET", "/other"));
    receive.verifyHttp(request(proof, "POST", "/other"));
    assert.deepEqual(warnings.map(([code]) => code), ["PULSERILL_SDK_TRACE_PROOF_URL"]);
    assert.match(warnings[0][1], publicUrl ? /Check that publicUrl/ : /set the TraceTrust option publicUrl/);
    assert.doesNotMatch(warnings[0][1], /localhost|\/other/);
  }
});

test("publicUrl options are validated (#21)", () => {
  const make = (publicUrl: unknown) => new TraceTrust(identity, { publicUrl: publicUrl as string });
  for (const publicUrl of ["https://a.example", "http://localhost:3000/x", Array(20).fill("https://a.example/b/")])
    make(publicUrl);
  for (const publicUrl of ["", "a.example", "http://a.example", "https://u:p@a.example", "https://a.example/?q", "https://a.example/#f", "https://a.example/?q=1", [], Array(21).fill("https://a.example"), [1], null, 5])
    assert.throws(() => make(publicUrl), /publicUrl must be 1 to 20/, String(publicUrl));
});
