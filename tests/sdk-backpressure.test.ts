import { test } from "node:test";
import assert from "node:assert/strict";
import { MonitorClient, catalog } from "../sdk/index.js";
import { createMonitor } from "../src/server.js";
import { fixture } from "./fixture.js";

test("collector-wide Retry-After is honored and quick outage failures cannot consume every retry before one export interval", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  t.mock.method(Math, "random", () => 0);
  for (const retryAfter of [undefined, "60"]) {
    const bodies: string[] = [];
    let available = false;
    const client = new MonitorClient({
      endpoint: "http://127.0.0.1:1",
      token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
      app: "restaurant",
      environment: "test",
      service: "api",
      instance: "node-1",
      timers: false,
      transport: async (_url, init) => {
        bodies.push(String(init?.body));
        if (available) return new Response(null, { status: 200 });
        if (retryAfter)
          return new Response(null, {
            status: 503,
            headers: { "Retry-After": retryAfter },
          });
        throw new TypeError("fixture_unavailable");
      },
    });
    try {
      client.record("http.requests", 7);
      await client.flush();
      const before = now;
      for (const elapsed of [501, 1502, 3503, 10000]) {
        now = before + elapsed;
        await client.flush();
      }
      assert.equal(
        bodies.length,
        1,
        "retry scheduling must respect the export interval and server cooldown",
      );
      assert.equal(client.stats().dropped, 0);
      now = before + (retryAfter ? 60001 : 15001);
      available = true;
      await client.flush();
      assert.equal(
        bodies.filter((body) => body === bodies[0]).length,
        2,
        "recovery retries the immutable packet",
      );
      assert.equal(client.stats().pending, 0);
    } finally {
      available = true;
      client.updateCredential(client.options.token);
      await client.shutdown();
    }
  }
});

test("a scheduled send that fails is counted and never becomes an unhandled rejection (#35)", async () => {
  const rejections: unknown[] = [];
  const listener = (reason: unknown) => void rejections.push(reason);
  process.on("unhandledRejection", listener);
  let sent = 0;
  const client = new MonitorClient({
    app: "shop",
    environment: "test",
    service: "api",
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
    sampleRate: 1,
    maxTracesPerSecond: Infinity,
    transport: async () => {
      sent++;
      return new Response("{}");
    },
  });
  // No known input makes a flush reject, so fail it from inside.
  const inner = client as unknown as { collect: (metrics?: boolean) => void };
  let failures = 0;
  inner.collect = () => {
    failures++;
    throw new Error("flush failed");
  };
  const steps = (count: number) =>
    client.span("batch", "internal", async () => {
      for (let i = 0; i < count; i++) await client.span("step", "internal", async () => {});
    });
  try {
    // A full packet of spans starts a send on a timer, without flush().
    await steps(600);
    await steps(600);
    const started = performance.now();
    // While it keeps failing, neither the retry nor new spans make it a busy loop.
    while (performance.now() - started < 500) {
      await steps(5);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(failures, 1);
    assert.deepEqual(rejections, []);
    assert.equal(client.stats().flushFailures, 1);
    delete (inner as { collect?: unknown }).collect;
    for (let i = 0; i < 100 && !sent; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(sent > 0, "the next send goes out");
  } finally {
    process.off("unhandledRejection", listener);
    await client.shutdown();
  }
});

// This collector answers trace quota drops with 200 (#181); older collectors
// refused the packet with 429, which the SDK still holds and retries. The
// transport answers the first trace packet as such a collector would.
const olderCollectorQuota = (code: string, retryAfter: number) =>
  new Response(JSON.stringify({ error: code }), {
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": String(retryAfter),
    },
  });

test("an older collector's trace quota 429 cannot block independent metrics or heartbeat; trace retries preserve identity and order", async (t) => {
  t.mock.method(Math, "random", () => 0);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const f = fixture({ HM_REQUESTS_PER_MINUTE: "1000" });
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  let client: MonitorClient | undefined;
  const traces: string[] = [];
  const errors: string[] = [];
  try {
    f.store.register({
      ...f.scope,
      service: "quota-api",
      type: "api",
      displayName: "Quota source",
      metricNames: Object.keys(catalog),
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const credential = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [f.scope],
      service: "quota-api",
    });
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
    client = new MonitorClient({
      ...f.scope,
      service: "quota-api",
      instance: "quota-node",
      token: credential.token,
      endpoint,
      timers: false,
      transport: async (url, init) => {
        if (String(url).endsWith("/traces")) {
          traces.push(String(init?.body));
          if (traces.length === 1) {
            errors.push("trace_quota");
            return olderCollectorQuota("trace_quota", 60);
          }
        }
        const response = await fetch(url, init);
        if (!response.ok) errors.push((await response.clone().json()).error);
        return response;
      },
    });
    for (let i = 0; i < 2; i++)
      await client.span("http.request", "server", async () => {});
    await client.flush();
    assert.deepEqual(errors, ["trace_quota"]);
    client.record("http.requests", 7);
    client.heartbeat("Healthy", "connected");
    await client.span("http.request", "server", async () => {});
    await client.flush();
    assert.equal(
      f.store.one<{ value: number }>(
        "SELECT SUM(value) AS value FROM rollups WHERE metric='http.requests' AND resolution=60000 AND service='quota-api'",
      )!.value,
      7,
    );
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM observations WHERE service='quota-api'",
      )!.count,
      1,
    );
    assert.equal(
      traces.length,
      1,
      "Newer same-kind packet must not bypass the cooling earlier sequence",
    );
    now += 61000;
    await client.flush();
    assert.equal(
      traces[1],
      traces[0],
      "Quota retry is the exact immutable packet",
    );
    assert.equal(
      client.stats().flushFailures,
      1,
      "Quota failures remain visible",
    );
    assert.deepEqual(errors, ["trace_quota"]);
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM spans WHERE service='quota-api'",
      )!.count,
      3,
      "the retried packet and the one held behind it are stored",
    );
  } finally {
    now += 61000;
    await client?.shutdown();
    await monitor?.close();
    f.destroy();
  }
});

test("an older collector's v2 span quota 429 holds only trace packets and retries the identical packet in the next window", async (t) => {
  t.mock.method(Math, "random", () => 0);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const f = fixture({
    HM_MAX_SPANS_PER_SECOND: "100",
    HM_REQUESTS_PER_MINUTE: "1000",
  });
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  let client: MonitorClient | undefined;
  const traces: string[] = [];
  const answers: string[] = [];
  const kinds: string[] = [];
  try {
    f.store.register({
      ...f.scope,
      service: "span-quota-api",
      type: "api",
      displayName: "Span quota source",
      metricNames: Object.keys(catalog),
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const credential = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [f.scope],
      service: "span-quota-api",
    });
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
    client = new MonitorClient({
      ...f.scope,
      service: "span-quota-api",
      instance: "span-quota-node",
      token: credential.token,
      endpoint,
      timers: false,
      transport: async (url, init) => {
        const kind = String(url).split("/").at(-1)!;
        kinds.push(kind);
        if (kind === "traces") traces.push(String(init?.body));
        const response =
          kind === "traces" && traces.length === 1
            ? olderCollectorQuota("span_quota", 10)
            : await fetch(url, init);
        answers.push(
          response.ok
            ? `${kind}:${response.status}`
            : `${kind}:${response.status}:${(await response.clone().json()).error}:${response.headers.get("retry-after")}`,
        );
        return response;
      },
    });
    await client.span("http.request", "server", async () => {});
    await client.flush();
    assert.equal(answers.length, 1);
    assert.match(answers[0], /^traces:429:span_quota:([1-9]|10)$/);
    // Metrics and heartbeat still go out while the trace packet waits.
    client.record("http.requests", 3);
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.deepEqual(kinds.slice(1).sort(), ["heartbeat", "metrics"]);
    assert.equal(traces.length, 1, "the held trace packet waits for Retry-After");
    assert.equal(client.stats().dropped, 0, "span_quota is never terminal");
    now += 11000;
    await client.flush();
    assert.equal(traces.length, 2);
    assert.equal(traces[1], traces[0], "the retry sends the identical bytes");
    assert.equal(answers.at(-1), "traces:200");
    assert.equal(client.stats().dropped, 0);
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM spans WHERE service='span-quota-api'",
      )!.count,
      1,
    );
  } finally {
    now += 61000;
    await client?.shutdown();
    await monitor?.close();
    f.destroy();
  }
});

test("a retained per-trace span limit is terminal and counted without blocking other signals", async (t) => {
  t.mock.method(Math, "random", () => 0);
  let recovering = false;
  const kinds: string[] = [];
  const client = new MonitorClient({
    endpoint: "http://127.0.0.1:4187",
    token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "quota-node",
    timers: false,
    transport: async (url) => {
      const kind = String(url).split("/").at(-1)!;
      kinds.push(kind);
      return !recovering && kind === "traces"
        ? Response.json({ error: "trace_span_limit" }, { status: 429 })
        : new Response(null, { status: 200 });
    },
  });
  try {
    await client.span("http.request", "server", async () => {});
    await client.flush();
    client.record("http.requests", 4);
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.deepEqual(kinds, ["traces", "heartbeat", "metrics"]);
    assert.equal(client.stats().flushFailures, 0);
    assert.equal(client.stats().dropped, 1);
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().quotaThrottledPackets, 0);
  } finally {
    recovering = true;
    await client.shutdown();
  }
});

test("an unclassified 429 retains collector-wide backoff rather than bypassing request admission", async () => {
  let recovering = false;
  let calls = 0;
  const client = new MonitorClient({
    endpoint: "http://127.0.0.1:4187",
    token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "quota-node",
    timers: false,
    transport: async () => {
      calls++;
      return recovering
        ? new Response(null, { status: 200 })
        : Response.json({ error: "request_quota" }, { status: 429 });
    },
  });
  try {
    client.record("http.requests", 1);
    await client.flush();
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.equal(calls, 1);
    assert.ok(client.stats().retryAt > Date.now());
  } finally {
    recovering = true;
    client.updateCredential(client.options.token);
    await client.shutdown();
  }
});
