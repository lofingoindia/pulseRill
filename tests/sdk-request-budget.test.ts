import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { MonitorClient } from "../sdk/index.js";
import { createMonitor } from "../src/server.js";
import { fixture, metricBatch } from "./fixture.js";

// Every request of a credential counts against HM_REQUESTS_PER_MINUTE (120 by
// default), checked before the body is read. Trace packets are the requests
// that grow with load, so a process must send them full.

const token = `hm_${"a".repeat(24)}.${"b".repeat(43)}`;

const children = ["order.validate", "order.price", "stock.check", "order.render"];

/** One trace like an order endpoint's: a server span and four children. */
async function order(client: MonitorClient) {
  await client.span("order.handle", "server", async () => {
    for (const name of children) await client.span(name, "internal", async () => {});
  });
}

/** The same trace with about 1 KB per span on average (1000-byte attributes on the four children). */
async function heavyOrder(client: MonitorClient) {
  const attributes = { "app.detail": "x".repeat(1000) };
  await client.span("order.handle", "server", async () => {
    for (const name of children)
      await client.span(name, "internal", async () => {}, { attributes });
  });
}

/** Records `traces` traces, yielding often enough for span-pressure sends. */
async function load(client: MonitorClient, traces: number, record = order) {
  for (let index = 0; index < traces; index++) {
    await record(client);
    if (index % 20 === 19) await pause(2);
  }
  await pause(20);
}

test("span-pressure sends carry full packets: a minute at 1350 spans/s needs about 81 trace requests, not one per 512 spans", async () => {
  const packets: number[] = [];
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "front",
    instance: "front-1",
    endpoint: "http://127.0.0.1:1",
    token,
    maxTracesPerSecond: Infinity,
    transport: async (url, init) => {
      if (String(url).endsWith("/traces"))
        packets.push(JSON.parse(String(init?.body)).spans.length);
      return new Response("{}");
    },
  });
  try {
    // 16200 traces x 5 spans = 81000 spans, what one minute at 270 requests
    // a second brings; no explicit flush, so only span pressure sends.
    await load(client, 16200);
    assert.equal(client.stats().dropped, 0, "no span was dropped");
    const sent = packets.reduce((total, spans) => total + spans, 0);
    assert.ok(81000 - sent < 1000, "only the unfilled tail waits for the interval");
    // Every packet is full: 1000 spans, or cut earlier by the 256 KiB bound.
    assert.ok(Math.min(...packets) >= 900, `smallest packet ${Math.min(...packets)}`);
    assert.ok(packets.length <= 90, `${packets.length} trace requests`);
  } finally {
    await client.shutdown();
  }
});

test("at the collector's request limit, span pressure stays under it and every span is stored", async (t) => {
  // One fixed instant, so the limiter's minute cannot roll over mid-test.
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const f = fixture({ NODE_ENV: "test", HM_REQUESTS_PER_MINUTE: "10" });
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const events: string[] = [];
  const client = new MonitorClient({
    ...f.scope,
    service: "api",
    instance: "node-1",
    endpoint,
    token: f.ingest.token,
    maxTracesPerSecond: Infinity,
    onError: (event) => events.push(`${event.kind}:${event.status}:${event.code}`),
  });
  try {
    // 7000 spans: 7 full packets, plus the tail that flush() sends. Sent 512
    // spans at a time, they took 14 requests and met 429 rate_limit.
    await load(client, 1400);
    await client.flush();
    assert.deepEqual(events, []);
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().dropped, 0);
    assert.equal(
      f.store.memoryTraces!.rows.length,
      7000,
    );
  } finally {
    await client.shutdown();
    await monitor.close();
    f.destroy();
  }
});

test("spanSync spans start span-pressure sends too, instead of overflowing the buffer until the interval", async () => {
  const packets: number[] = [];
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "front",
    instance: "front-1",
    endpoint: "http://127.0.0.1:1",
    token,
    maxTracesPerSecond: Infinity,
    transport: async (url, init) => {
      if (String(url).endsWith("/traces"))
        packets.push(JSON.parse(String(init?.body)).spans.length);
      return new Response("{}");
    },
  });
  try {
    await load(client, 1000, async (target) =>
      target.spanSync("order.handle", "server", () => {
        for (const name of children) target.spanSync(name, "internal", () => {});
      }),
    );
    assert.equal(client.stats().dropped, 0, "no span was dropped");
    // 5000 spans: full packets went out without a flush; the tail waits.
    assert.ok(packets.length >= 5, `${packets.length} trace requests`);
    assert.ok(Math.min(...packets) >= 900, `smallest packet ${Math.min(...packets)}`);
  } finally {
    await client.shutdown();
  }
});

test("429 rate_limit with Retry-After pauses export exactly that long and retries the same packet without spending its attempts", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  t.mock.method(Math, "random", () => 0);
  const sent: string[] = [];
  let refusals = 4;
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "api",
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token,
    timers: false,
    onError: () => {},
    transport: async (url, init) => {
      if (!String(url).endsWith("/traces")) return new Response("{}");
      sent.push(String(init?.body));
      if (refusals-- > 0)
        return Response.json(
          { error: "rate_limit" },
          { status: 429, headers: { "Retry-After": "7" } },
        );
      return new Response("{}");
    },
  });
  try {
    await client.span("http.request", "server", async () => {});
    await client.flush();
    assert.equal(sent.length, 1);
    // Four refusals in a row, each retried when the window reopens: before
    // this collector sent Retry-After, the SDK waited at least 15 s and
    // dropped the packet after its third attempt.
    for (let refusal = 1; refusal <= 4; refusal++) {
      const refusedAt = now;
      now = refusedAt + 6999;
      await client.flush();
      assert.equal(sent.length, refusal, "nothing passes before Retry-After");
      now = refusedAt + 7000;
      await client.flush();
      assert.equal(sent.length, refusal + 1, "retried when the window reopens");
      assert.equal(sent[refusal], sent[0], "the identical packet is retried");
    }
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().dropped, 0);
  } finally {
    await client.shutdown();
  }
});

test("429 rate_limit without Retry-After (an older collector) keeps the 15 s outage pause", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  t.mock.method(Math, "random", () => 0);
  const sent: string[] = [];
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "api",
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token,
    timers: false,
    onError: () => {},
    transport: async (url, init) => {
      if (!String(url).endsWith("/traces")) return new Response("{}");
      sent.push(String(init?.body));
      return sent.length === 1
        ? Response.json({ error: "rate_limit" }, { status: 429 })
        : new Response("{}");
    },
  });
  try {
    await client.span("http.request", "server", async () => {});
    await client.flush();
    const refusedAt = now;
    now = refusedAt + 14999;
    await client.flush();
    assert.equal(sent.length, 1);
    now = refusedAt + 15000;
    await client.flush();
    assert.deepEqual(sent, [sent[0], sent[0]]);
    assert.equal(client.stats().pending, 0);
  } finally {
    await client.shutdown();
  }
});

test("429 rate_limit says when the credential's minute reopens", async (t) => {
  const minute = Math.floor(Date.now() / 60000) * 60000;
  t.mock.method(Date, "now", () => minute + 42300);
  const f = fixture({ NODE_ENV: "test", HM_REQUESTS_PER_MINUTE: "10" });
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const read = () =>
      monitor.app.inject({
        method: "GET",
        url: "/v1/apps",
        headers: { authorization: `Bearer ${f.read.token}` },
      });
    for (let index = 0; index < 10; index++)
      assert.equal((await read()).statusCode, 200);
    const refused = await read();
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.json().error, "rate_limit");
    assert.equal(refused.headers["retry-after"], "18");
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("spans of about 1 KB go out in packets of up to 1 MiB: a minute at 1350 spans/s needs about 84 trace requests, not 336", async () => {
  const packets: number[] = [];
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "front",
    instance: "front-1",
    endpoint: "http://127.0.0.1:1",
    token,
    maxTracesPerSecond: Infinity,
    transport: async (url, init) => {
      if (String(url).endsWith("/traces")) {
        const body = String(init?.body);
        assert.ok(Buffer.byteLength(body) <= 1048576, "within the collector's default trace body limit");
        packets.push(JSON.parse(body).spans.length);
      }
      return new Response("{}");
    },
  });
  try {
    await load(client, 16200, heavyOrder);
    assert.equal(client.stats().dropped, 0, "no span was dropped");
    const sent = packets.reduce((total, spans) => total + spans, 0);
    assert.ok(81000 - sent < 1000, "only the unfilled tail waits for the interval");
    // 256 KiB packets held about 240 such spans: some 336 requests a minute,
    // nearly three times the default HM_REQUESTS_PER_MINUTE.
    assert.ok(packets.length <= 90, `${packets.length} trace requests`);
  } finally {
    await client.shutdown();
  }
});

test("with 1 KB spans at the collector's request limit, every span is stored", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const f = fixture({ NODE_ENV: "test", HM_REQUESTS_PER_MINUTE: "10" });
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const events: string[] = [];
  const client = new MonitorClient({
    ...f.scope,
    service: "api",
    instance: "node-1",
    endpoint,
    token: f.ingest.token,
    maxTracesPerSecond: Infinity,
    onError: (event) => events.push(`${event.kind}:${event.status}:${event.code}`),
  });
  try {
    // 6000 spans of about 1 KB: 7 packets. In 256 KiB packets they took 25
    // requests and met 429 rate_limit.
    await load(client, 1200, heavyOrder);
    await client.flush();
    assert.deepEqual(events, []);
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().dropped, 0);
    assert.equal(
      f.store.memoryTraces!.rows.length,
      6000,
    );
  } finally {
    await client.shutdown();
    await monitor.close();
    f.destroy();
  }
});

test("heavy spans to a healthy collector: span pressure queues no more packets than the trace queue holds, so none is dropped", async () => {
  let sent = 0;
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "front",
    instance: "front-1",
    endpoint: "http://127.0.0.1:1",
    token,
    maxTracesPerSecond: Infinity,
    transport: async (url, init) => {
      if (String(url).endsWith("/traces")) sent += JSON.parse(String(init?.body)).spans.length;
      return new Response("{}");
    },
  });
  // About 2.8 KB per span: 1000 buffered spans made more packets than the
  // nine places of the trace queue, and the extra packets were dropped.
  const attributes = { "db.query.text": "x".repeat(2000), "app.extra": "y".repeat(500) };
  try {
    await load(client, 3000, async (target) =>
      target.span("order.handle", "server", async () => {
        for (const name of children)
          await target.span(name, "client", async () => {}, { attributes });
      }, { attributes }),
    );
    assert.equal(client.stats().dropped, 0, "no packet was dropped");
    await client.flush();
    assert.equal(sent, 15000);
  } finally {
    await client.shutdown();
  }
});

test("while the trace queue is full, span pressure leaves spans buffered instead of dropping them", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let sent = 0,
    requests = 0;
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "front",
    instance: "front-1",
    endpoint: "http://127.0.0.1:1",
    token,
    maxTracesPerSecond: Infinity,
    // One place for trace packets, taken by the first one while it is held.
    maxPending: 4,
    timeoutMs: 5000,
    transport: async (url, init) => {
      if (!String(url).endsWith("/traces")) return new Response("{}");
      if (requests++ === 0) await held;
      sent += JSON.parse(String(init?.body)).spans.length;
      return new Response("{}");
    },
  });
  try {
    // 1500 spans of about 1 KB: a full packet goes out and is held; the
    // rest waits in the buffer (2048 spans) for the queue to free a place.
    await load(client, 300, heavyOrder);
    assert.equal(requests, 1);
    assert.equal(client.stats().dropped, 0, "no span was dropped while the buffer had room");
    release();
    // Each answered packet frees the place for the next full one.
    for (let wait = 0; wait < 100 && client.stats().spans >= 1000; wait++) await pause(10);
    await client.flush();
    assert.equal(client.stats().dropped, 0);
    assert.equal(sent, 1500);
  } finally {
    release();
    await client.shutdown();
  }
});

test("a trace packet a collector or proxy refuses as too large (413) is sent again in 256 KiB packets, and later packets are cut that small", async () => {
  const f = fixture({ NODE_ENV: "test", HM_MAX_TRACE_BODY_BYTES: "262144" });
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const events: string[] = [];
  const statuses: string[] = [];
  const client = new MonitorClient({
    ...f.scope,
    service: "api",
    instance: "node-1",
    endpoint,
    token: f.ingest.token,
    maxTracesPerSecond: Infinity,
    onError: (event) => events.push(`${event.kind}:${event.status}:${event.code}`),
    transport: async (url, init) => {
      const response = await fetch(url, init);
      if (String(url).endsWith("/traces"))
        statuses.push(`${response.status}:${Buffer.byteLength(String(init?.body)) > 262144 ? "large" : "small"}`);
      return response;
    },
  });
  try {
    await load(client, 1000, heavyOrder);
    await client.flush();
    assert.deepEqual(events, []);
    assert.equal(client.stats().dropped, 0);
    assert.equal(
      f.store.memoryTraces!.rows.length,
      5000,
    );
    // One refusal, then only packets the collector takes.
    assert.equal(statuses.filter((status) => status.startsWith("413")).length, 1);
    assert.deepEqual(statuses.slice(1).filter((status) => status !== "200:small"), []);
  } finally {
    await client.shutdown();
    await monitor.close();
    f.destroy();
  }
});

test("a 413 for a packet of 256 KiB or less stays terminal: a proxy refusing every size cannot make the SDK loop", async () => {
  const sizes: number[] = [];
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "front",
    instance: "front-1",
    endpoint: "http://127.0.0.1:1",
    token,
    maxTracesPerSecond: Infinity,
    onError: () => {},
    transport: async (url, init) => {
      if (!String(url).endsWith("/traces")) return new Response("{}");
      sizes.push(Buffer.byteLength(String(init?.body)));
      return new Response("<html>413</html>", { status: 413 });
    },
  });
  try {
    await load(client, 200, heavyOrder);
    await client.flush();
    await client.flush();
    // The 1 MiB packet, its spans in at most five 256 KiB packets, and the
    // tail that flush() sent: each refused once.
    assert.ok(sizes[0]! > 262144);
    assert.ok(sizes.length >= 3 && sizes.length <= 7, `${sizes.length} trace requests`);
    assert.ok(sizes.slice(1).every((size) => size <= 262144));
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().dropped, sizes.length - 1, "each refused small packet is dropped and counted");
  } finally {
    await client.shutdown();
  }
});

/** A collector, and a client of it whose transport `wrap` may hold or change trace requests. */
async function collectorClient(
  env: Record<string, string>,
  options: { timeoutMs?: number; maxPending?: number },
  wrap: (
    url: string,
    init: RequestInit,
    body: number,
  ) => Promise<Response> | undefined = () => undefined,
) {
  const f = fixture({ NODE_ENV: "test", ...env });
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const events: string[] = [];
  const acknowledged = new Set<number>();
  const client = new MonitorClient({
    ...f.scope,
    service: "api",
    instance: "node-1",
    endpoint,
    token: f.ingest.token,
    maxTracesPerSecond: Infinity,
    ...options,
    onError: (event) => events.push(`${event.kind}:${event.status}:${event.code}`),
    transport: async (url, init) => {
      if (!url.endsWith("/traces")) return fetch(url, init);
      const response = await (wrap(url, init, Buffer.byteLength(init.body)) ?? fetch(url, init));
      if (response.ok) acknowledged.add(JSON.parse(init.body).sequence);
      return response;
    },
  });
  const count = (sql: string) => f.store.one<{ n: number }>(sql)!.n;
  return {
    client,
    events,
    spans: () => f.store.memoryTraces!.rows.length,
    gap: () => Math.max(0, ...acknowledged) - acknowledged.size,
    /** Spans the collector counts as dropped (diagnostics, capacity traces.dropped), by reason. */
    dropped: (reason = "%") =>
      count(`SELECT COALESCE(SUM(spans),0) AS n FROM span_rejects WHERE reason LIKE '${reason}'`),
    async drain() {
      for (let round = 0; round < 40 && client.stats().pending; round++) {
        await client.flush();
        await pause(25);
      }
    },
    async close() {
      await client.shutdown();
      await monitor.close();
      f.destroy();
    },
  };
}

/** Rejects once the request is aborted, as an upload that cannot finish in time. */
const aborted = (init: RequestInit) =>
  new Promise<never>((_resolve, reject) =>
    init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
  );

test("a trace packet over 256 KiB that times out retries unchanged with a longer deadline and only later packets get smaller", async () => {
  const bodies: string[] = [];
  const run = await collectorClient({ HM_REQUESTS_PER_MINUTE: "1000" }, { timeoutMs: 200 }, (url, init) => {
    bodies.push(String(init.body));
    if (bodies.length === 1) return aborted(init);
    if (bodies.length === 2) return pause(300).then(() => fetch(url, init));
    return undefined;
  });
  try {
    // A full 1 MiB packet times out; flush() queues the other 500 spans as
    // one packet over 256 KiB, which is cut smaller without its own timeout.
    await load(run.client, 300, heavyOrder);
    await run.client.flush();
    await run.drain();
    assert.deepEqual(run.events, []);
    assert.equal(run.spans(), 1500);
    assert.ok(Buffer.byteLength(bodies[0]) > 262144);
    assert.equal(bodies[0], bodies[1]);
    assert.ok(bodies.slice(2).every((body) => Buffer.byteLength(body) <= 262144));
    assert.equal(run.client.stats().transportTimeouts, 1);
    assert.equal(run.client.stats().dropped, 0);
    assert.equal(run.gap(), 0);
  } finally {
    await run.close();
  }
});

test("a trace packet stored before its timeout retries identically and adds no duplicate spans", async () => {
  const bodies: string[] = [];
  const run = await collectorClient({ HM_REQUESTS_PER_MINUTE: "1000" }, { timeoutMs: 200 }, (url, init, body) => {
    if (body <= 262144) return undefined;
    bodies.push(String(init.body));
    if (bodies.length > 1) return undefined;
    // Stored, but the answer comes too late.
    return fetch(url, { ...init, signal: null }).then(() => aborted(init));
  });
  try {
    await load(run.client, 300, heavyOrder);
    await run.client.flush();
    await run.drain();
    assert.deepEqual(run.events, []);
    assert.equal(run.spans(), 1500);
    assert.equal(run.client.stats().rejectedSpans, 0);
    assert.equal(run.client.stats().dropped, 0);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
    assert.equal(run.dropped(), 0);
    assert.equal(run.gap(), 0);
  } finally {
    await run.close();
  }
});

test("a timed-out upload completing after its retry is stored once with no drops", async () => {
  let delayed = false;
  const run = await collectorClient({ HM_REQUESTS_PER_MINUTE: "1000" }, { timeoutMs: 200 }, (url, init, body) => {
    if (body <= 262144 || delayed) return undefined;
    delayed = true;
    // The transport ignores the abort and the upload ends after the retry.
    return pause(800).then(() => fetch(url, { ...init, signal: null }));
  });
  try {
    await load(run.client, 300, heavyOrder);
    await run.client.flush();
    await run.drain();
    await pause(1200);
    assert.deepEqual(run.events, []);
    assert.equal(run.spans(), 1500);
    assert.equal(run.client.stats().rejectedSpans, 0);
    assert.equal(run.dropped(), 0);
  } finally {
    await run.close();
  }
});

test("lost response to a span quota rejection is retried with each drop counted once", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const large: string[] = [];
  const run = await collectorClient(
    { HM_REQUESTS_PER_MINUTE: "1000", HM_MAX_SPANS_PER_SECOND: "125" },
    { timeoutMs: 200 },
    (url, init, body) => {
      // The second large packet reaches the 1,250 span window limit.
      if (body <= 262144) return undefined;
      large.push(String(init.body));
      if (large.length !== 2) return undefined;
      return fetch(url, { ...init, signal: null }).then(() => aborted(init));
    },
  );
  try {
    await load(run.client, 300, heavyOrder);
    await run.client.flush();
    await run.drain();
    assert.equal(large.length, 3);
    assert.equal(large[1], large[2]);
    const rejected = JSON.parse(large[1]).spans.length;
    assert.ok(rejected > 250);
    assert.equal(JSON.parse(large[0]).spans.length + rejected, 1500);
    assert.equal(run.spans(), 1500 - rejected);
    assert.equal(run.client.stats().rejectedSpans, rejected);
    assert.equal(run.dropped("span_quota"), rejected);
    assert.equal(run.dropped(), rejected);
  } finally {
    await run.close();
  }
});

test("after a stall and retry the next small packet's pace can bring 1 MiB packets back", async () => {
  let stalls = 0,
    requests = 0;
  const run = await collectorClient({ HM_REQUESTS_PER_MINUTE: "1000" }, { timeoutMs: 400 }, (_url, init, body) => {
    requests++;
    if (body <= 262144 || stalls) return undefined;
    stalls++;
    return aborted(init);
  });
  try {
    await load(run.client, 300, heavyOrder);
    await run.client.flush();
    await run.drain();
    assert.equal(stalls, 1);
    const before = requests;
    // 15000 spans of about 1 KB: 15 packets of 1 MiB and the tail, not the
    // 60 or so that 256 KiB packets take.
    await load(run.client, 3000, heavyOrder);
    await run.client.flush();
    await run.drain();
    assert.ok(requests - before <= 20, `${requests - before} trace requests for 15000 spans`);
    assert.equal(run.spans(), 16500);
    assert.equal(run.client.stats().transportTimeouts, 1);
  } finally {
    await run.close();
  }
});

test("a link too slow for 1 MiB within timeoutMs keeps 256 KiB packets: no second timeout", async () => {
  let timeouts = 0;
  // About 1.9 MB/s: 1 MiB takes 560 ms, past timeoutMs (400 ms); 256 KiB
  // takes 140 ms, a pace that would need 560 ms for 1 MiB.
  const run = await collectorClient({ HM_REQUESTS_PER_MINUTE: "1000" }, { timeoutMs: 400 }, (url, init, body) =>
    Promise.race([
      pause(body / 1875).then(() => fetch(url, init)),
      aborted(init).finally(() => timeouts++),
    ]),
  );
  try {
    for (let round = 0; round < 2; round++) {
      await load(run.client, 300, heavyOrder);
      await run.client.flush();
      await run.drain();
    }
    assert.deepEqual(run.events, []);
    assert.equal(run.spans(), 3000);
    assert.equal(timeouts, 1);
    assert.equal(run.client.stats().dropped, 0);
  } finally {
    await run.close();
  }
});

test("with timeoutMs 5000 a packet cut short by the send pass retries intact on a fresh deadline", async () => {
  let hung = 0;
  const run = await collectorClient({ HM_REQUESTS_PER_MINUTE: "1000" }, { timeoutMs: 5000 }, (_url, init, body) => {
    if (body <= 262144 || hung) return undefined;
    hung++;
    return aborted(init);
  });
  try {
    await load(run.client, 300, heavyOrder);
    await run.client.flush();
    await run.drain();
    assert.deepEqual(run.events, []);
    assert.equal(hung, 1);
    assert.equal(run.spans(), 1500);
    assert.equal(run.client.stats().dropped, 0);
  } finally {
    await run.close();
  }
});

/** 400 traces of about 1 KB per span with no pause: one collection then queues two full 1 MiB packets. */
async function burst(client: MonitorClient) {
  for (let index = 0; index < 400; index++) await heavyOrder(client);
  await pause(20);
}

test("a 413 re-cut keeps the trace sequence and cuts the queued 1 MiB packets too: one refusal, no gap in the receipts", async () => {
  let refused = 0;
  const run = await collectorClient(
    { HM_REQUESTS_PER_MINUTE: "1000", HM_MAX_TRACE_BODY_BYTES: "262144" },
    { maxPending: 20 },
    (url, init) =>
      fetch(url, init).then((response) => {
        if (response.status === 413) refused++;
        return response;
      }),
  );
  try {
    await burst(run.client);
    await run.client.flush();
    await run.drain();
    assert.deepEqual(run.events, []);
    assert.equal(refused, 1);
    assert.equal(run.spans(), 2000);
    assert.equal(run.client.stats().dropped, 0);
    assert.equal(run.gap(), 0);
  } finally {
    await run.close();
  }
});

test("a re-cut keeps the queue's bounds: parts past maxPending - 3 trace packets are dropped and counted, not left for operational packets to evict", async () => {
  let most = 0;
  const client: MonitorClient = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "front",
    instance: "front-1",
    endpoint: "http://127.0.0.1:1",
    token,
    maxTracesPerSecond: Infinity,
    maxPending: 5,
    onError: () => {},
    transport: async (url, init) => {
      if (!String(url).endsWith("/traces")) return new Response("{}");
      const queue = (client as unknown as { pending: { kind: string }[] }).pending;
      most = Math.max(most, queue.filter((packet) => packet.kind === "traces").length);
      return Buffer.byteLength(String(init?.body)) > 262144
        ? new Response("<html>413</html>", { status: 413 })
        : new Response("{}");
    },
  });
  try {
    // Two 1 MiB packets fill the trace queue (5 - 3); each re-cuts into four or five.
    await burst(client);
    await pause(50);
    assert.equal(most, 2);
    assert.ok(client.stats().dropped > 0, "the parts that did not fit are counted");
  } finally {
    await client.shutdown();
  }
});

for (const code of ["trace_quota", "span_quota"])
  test(`429 ${code} without Retry-After backs off that trace packet, longer each time (#145)`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    t.mock.method(performance, "now", () => now);
    t.mock.method(Math, "random", () => 0); // The shortest jitter: half the delay.
    const sent: string[] = [];
    let metrics = 0;
    const client = new MonitorClient({
      app: "budget",
      environment: "test",
      service: "api",
      instance: "node-1",
      endpoint: "http://127.0.0.1:1",
      token,
      timers: false,
      onError: () => {},
      transport: async (url, init) => {
        if (!String(url).endsWith("/traces")) {
          metrics++;
          return new Response("{}");
        }
        sent.push(String(init?.body));
        return sent.length <= 2
          ? Response.json({ error: code }, { status: 429 })
          : new Response("{}");
      },
    });
    try {
      await client.span("http.request", "server", async () => {});
      await client.flush();
      assert.equal(sent.length, 1);
      // Other signals keep flowing while the trace packet waits.
      client.record("http.requests", 1);
      now += 499;
      await client.flush();
      assert.equal(sent.length, 1, "no retry before 500 ms");
      assert.equal(metrics, 1);
      now += 1;
      await client.flush();
      assert.equal(sent.length, 2);
      now += 999;
      await client.flush();
      assert.equal(sent.length, 2, "the second wait is twice as long");
      now += 1;
      await client.flush();
      assert.deepEqual(sent, [sent[0], sent[0], sent[0]]);
      assert.equal(client.stats().pending, 0);
    } finally {
      await client.shutdown();
    }
  });

test("a Retry-After below a second on 429 rate_limit still pauses export for a second", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const sent: string[] = [];
  const client = new MonitorClient({
    app: "budget",
    environment: "test",
    service: "api",
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token,
    timers: false,
    onError: () => {},
    transport: async (url, init) => {
      if (!String(url).endsWith("/traces")) return new Response("{}");
      sent.push(String(init?.body));
      return sent.length === 1
        ? Response.json({ error: "rate_limit" }, { status: 429, headers: { "Retry-After": "0.001" } })
        : new Response("{}");
    },
  });
  try {
    await client.span("http.request", "server", async () => {});
    await client.flush();
    const refusedAt = now;
    now = refusedAt + 999;
    await client.flush();
    assert.equal(sent.length, 1, "a near-zero Retry-After is no license to retry at once");
    now = refusedAt + 1000;
    await client.flush();
    assert.deepEqual(sent, [sent[0], sent[0]]);
    assert.equal(client.stats().pending, 0);
  } finally {
    await client.shutdown();
  }
});

for (const [name, refusal] of [
  ["429 instance_limit", () => Response.json({ error: "instance_limit" }, { status: 429, headers: { "Retry-After": "5" } })],
  ["a proxy's 429", () => new Response("slow down", { status: 429, headers: { "Retry-After": "5" } })],
] as const)
  test(`${name} with Retry-After is not a per-minute budget: it keeps the outage pause and spends an attempt`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    t.mock.method(performance, "now", () => now);
    t.mock.method(Math, "random", () => 0);
    let sent = 0;
    const client = new MonitorClient({
      app: "budget",
      environment: "test",
      service: "api",
      instance: "node-1",
      endpoint: "http://127.0.0.1:1",
      token,
      timers: false,
      onError: () => {},
      transport: async (url) => {
        if (!String(url).endsWith("/traces")) return new Response("{}");
        sent++;
        return refusal();
      },
    });
    try {
      await client.span("http.request", "server", async () => {});
      await client.flush();
      assert.equal(sent, 1);
      now += 5000;
      await client.flush();
      assert.equal(sent, 1, "the 15 s outage pause holds");
      // Three attempts, then the packet is dropped (counted).
      for (let attempt = 2; attempt <= 3; attempt++) {
        now += 30000;
        await client.flush();
        assert.equal(sent, attempt);
      }
      now += 30000;
      await client.flush();
      assert.equal(sent, 3);
      assert.equal(client.stats().pending, 0);
      assert.equal(client.stats().dropped, 1);
    } finally {
      await client.shutdown();
    }
  });

test("a metrics batch with more points than the source's minute holds is refused for good (413 batch_limit), not every minute with 429", async () => {
  const f = fixture();
  try {
    f.store.run(
      "UPDATE services SET policy=? WHERE id='api'",
      JSON.stringify({ maxPointsPerMinute: 1 }),
    );
    const batch = metricBatch();
    batch.metrics.push({ name: "http.requests", value: 1, labels: { route: "/health" } });
    assert.throws(
      () => f.store.ingestMetrics(batch, f.credential),
      (error: { statusCode?: number; code?: string }) =>
        error.statusCode === 413 && error.code === "batch_limit",
    );
    // A batch that fits an empty minute still waits for the next one.
    f.store.ingestMetrics(metricBatch(), f.credential);
    assert.throws(
      () => f.store.ingestMetrics({ ...metricBatch(), sequence: 2 }, f.credential),
      (error: { statusCode?: number; code?: string }) =>
        error.statusCode === 429 && error.code === "source_ingest_quota",
    );
  } finally {
    f.destroy();
  }
});

test("a metrics batch with more points than the app's minute holds is refused for good too", async () => {
  // 1000 global points per minute shared by 4 apps: 250 per app.
  const f = fixture({ NODE_ENV: "test", HM_MAX_INGEST_POINTS_PER_MINUTE: "1000", HM_MAX_BATCH_METRICS: "1000" });
  try {
    for (const app of ["a2", "a3", "a4"])
      f.store.register({
        app,
        environment: "test",
        service: "api",
        type: "api",
        displayName: app,
        metricNames: ["http.requests"],
        labels: {},
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
    assert.equal(f.store.ingestionBudget().appPointsPerMinute, 250);
    const batch = metricBatch();
    batch.metrics = Array.from({ length: 251 }, (_, index) => ({
      name: "http.requests",
      value: index,
      labels: { route: "/orders/:id" },
    }));
    assert.throws(
      () => f.store.ingestMetrics(batch, f.credential),
      (error: { statusCode?: number; code?: string }) =>
        error.statusCode === 413 && error.code === "batch_limit",
    );
  } finally {
    f.destroy();
  }
});

/** A link of `rate` bytes/ms whose shaper lets `burst` bytes through at once (a token bucket). */
function shaper(rate: number, burst: number) {
  let tokens = burst,
    last = performance.now();
  return (size: number) => {
    const now = performance.now();
    tokens = Math.min(burst, tokens + (now - last) * rate);
    last = now;
    if (tokens >= size) {
      tokens -= size;
      return 0;
    }
    const delay = (size - tokens) / rate;
    tokens = 0;
    last = now + delay;
    return delay;
  };
}

test("a small packet that passes in one burst does not bring back 1 MiB packets on a link too slow for them", async () => {
  let timedOut = false,
    largeSince = 0;
  // 1.875 MB/s with a 64 KiB burst: 1 MiB needs about 560 ms against a 400 ms timeout.
  const link = shaper(1875, 65536);
  const run = await collectorClient(
    { HM_REQUESTS_PER_MINUTE: "1000" },
    { timeoutMs: 400 },
    (url, init, body) => {
      if (timedOut && body > 262144) largeSince++;
      return Promise.race([
        pause(link(body)).then(() => fetch(url, init)),
        aborted(init).finally(() => {
          if (body > 262144) timedOut = true;
        }),
      ]);
    },
  );
  try {
    for (let round = 0; round < 5; round++) {
      await load(run.client, 300, heavyOrder);
      await run.client.flush();
      await run.drain();
      // A quiet moment: a small packet that passes within the burst.
      await pause(200);
      await load(run.client, 10, heavyOrder);
      await run.client.flush();
      await run.drain();
      await pause(200);
    }
    // One timeout switches to 256 KiB; a small packet's pace must not switch back.
    // (Counted by size, not by timeouts: a busy machine can hold up any packet.)
    assert.equal(timedOut, true);
    assert.equal(largeSince, 1, "only the unchanged retry is large");
    assert.equal(run.client.stats().dropped, 0);
    assert.equal(run.spans(), 5 * 310 * (children.length + 1));
  } finally {
    await run.close();
  }
});
