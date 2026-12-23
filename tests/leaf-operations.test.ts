import test from "node:test";
import assert from "node:assert/strict";
import { MonitorClient, type Metric, type TraceSpanV2 } from "../sdk/index.js";
import { traceStorage, traceparent, jobLink } from "../sdk/trace.js";

// Packets are protocol v2: SDK span metadata lives in pulserill.* attributes.
async function fixture(sampleRate = 0, spanLimit?: number) {
  const packets: { metrics?: Metric[]; spans?: TraceSpanV2[] }[] = [];
  const client = new MonitorClient({
    app: "leaf-test",
    environment: "test",
    service: "mysql-primary",
    instance: "fixture",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
    timers: false,
    sampleRate,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return new Response(null, {
        status: 200,
        headers: spanLimit ? { "x-monitor-span-limit": String(spanLimit) } : {},
      });
    },
  });
  client.heartbeat("Healthy", "connected");
  await client.flush();
  return {
    client,
    packets,
    metrics: () => packets.flatMap((packet) => packet.metrics ?? []),
    spans: () => packets.flatMap((packet) => packet.spans ?? []),
  };
}

test("leaf observation uses its full monotonic interval and completes once without an ALS entry", async (t) => {
  const f = await fixture();
  let clock = 10,
    wall = Date.now();
  t.mock.method(performance, "now", () => clock);
  t.mock.method(Date, "now", () => wall);
  const started = wall;
  const complete = f.client.beginOperation("db.query", "db");
  assert.equal(traceStorage.getStore(), undefined);
  clock += 1500;
  wall -= 2000;
  complete("success");
  complete("failed", Error("private-duplicate"));
  await f.client.flush();
  assert.equal(
    f.metrics().find((metric) => metric.name === "db.operations")?.value,
    1,
  );
  const duration = f.metrics().find((metric) => metric.name === "db.duration");
  assert.equal(duration?.count, 1);
  assert.equal(duration?.sum, 1500);
  assert.equal(f.spans().length, 1);
  assert.equal(f.spans()[0].start, started);
  assert.equal(f.spans()[0].durationMs, 1500);
  // Outside a trace a leaf never starts one; a slow call is diagnostic evidence.
  assert.equal(f.spans()[0].attributes!["pulserill.capture_reason"], "slow");
  assert.equal(f.spans()[0].parentId, undefined);
  assert.equal(traceStorage.getStore(), undefined);
  assert.ok(!JSON.stringify(f.packets).includes("private-"));
});

test("sampled leaf captures the initiating parent, preserves caller context and snapshots validated labels", async () => {
  const f = await fixture(1);
  let parentId = "",
    parentTrace = "";
  await f.client.span(
    "http.request",
    "server",
    async () => {
      const parent = traceStorage.getStore()!;
      parentId = parent.spanId;
      parentTrace = parent.traceId;
      const labels = { operation: "read" };
      const complete = f.client.beginOperation("db.query", "db", labels);
      assert.equal(traceStorage.getStore(), parent);
      labels.operation = "private-mutated-label";
      traceStorage.run(
        {
          ...parent,
          app: "foreign",
          traceId: "f".repeat(32),
          spanId: "a".repeat(16),
        },
        () => complete("success"),
      );
      assert.equal(traceStorage.getStore(), parent);
    },
    { root: true },
  );
  await f.client.flush();
  // OpenTelemetry: a database span is named by its db.operation.name.
  const child = f.spans().find((span) => span.name === "read")!;
  assert.equal(child.traceId, parentTrace);
  assert.equal(child.parentId, parentId);
  // v2: a database span is a client span with db.system.name.
  assert.equal(child.kind, "client");
  assert.equal(child.attributes!["db.system.name"], "other_sql");
  assert.equal(child.attributes!["pulserill.boundary"], "local");
  assert.equal(child.attributes!["pulserill.capture_reason"], "sampled");
  assert.equal(child.attributes!["db.operation.name"], "read");
  assert.equal("operation" in child.attributes!, false);
  assert.ok(!JSON.stringify(f.packets).includes("private-"));
  assert.equal(traceStorage.getStore(), undefined);
});

test("leaf observation does not inherit a foreign application's parent", async () => {
  const f = await fixture(1);
  const foreign = {
    app: "foreign",
    environment: "test",
    traceId: "f".repeat(32),
    spanId: "a".repeat(16),
    sampled: true,
    depth: 1,
  };
  traceStorage.run(foreign, () => {
    const complete = f.client.beginOperation("redis.command", "redis");
    assert.equal(traceStorage.getStore(), foreign);
    complete("success");
    assert.equal(traceStorage.getStore(), foreign);
    // A failure is still diagnostic evidence, but never joins the foreign trace.
    f.client.beginOperation("redis.command", "redis")("failed", {
      code: "ETIMEDOUT",
    });
    assert.equal(traceStorage.getStore(), foreign);
  });
  await f.client.flush();
  // A foreign sampled parent is no parent: a leaf alone never starts a trace.
  assert.equal(f.spans().length, 1);
  assert.notEqual(f.spans()[0].traceId, foreign.traceId);
  assert.equal(f.spans()[0].parentId, undefined);
  assert.equal(f.spans()[0].attributes!["pulserill.capture_reason"], "error");
  // A Redis command is a database client span: db.system.name redis, the
  // failure's code as error.type.
  assert.equal(f.spans()[0].name, "redis.command");
  assert.equal(f.spans()[0].kind, "client");
  assert.equal(f.spans()[0].attributes!["db.system.name"], "redis");
  assert.equal(f.spans()[0].attributes!["db.operation.name"], "redis.command");
  assert.equal(f.spans()[0].attributes!["error.type"], "ETIMEDOUT");
  assert.equal(
    f.metrics().find((metric) => metric.name === "redis.commands")?.value,
    2,
  );
});

test("leaf failures include null and undefined, classify safe codes and share the five-error fallback bound", async (t) => {
  const f = await fixture();
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const unsafe = Object.defineProperty({}, "code", {
    get() {
      throw Error("private-getter");
    },
  });
  for (const failure of [
    undefined,
    null,
    { code: "ETIMEDOUT" },
    { code: "ECONNREFUSED" },
    unsafe,
    { name: "TimeoutError" },
  ]) {
    const complete = f.client.beginOperation("db.query", "db");
    assert.doesNotThrow(() => complete("failed", failure));
  }
  await f.client.flush();
  assert.equal(
    f.metrics().find((metric) => metric.name === "db.operations")?.value,
    6,
  );
  assert.equal(
    f.metrics().find((metric) => metric.name === "db.failures")?.value,
    6,
  );
  assert.deepEqual(
    f.spans().map((span) => span.status),
    ["failed", "failed", "timeout", "unavailable", "failed"].map((message) => ({
      code: "error",
      message,
    })),
  );
  assert.ok(
    f
      .spans()
      .every((span) => span.attributes!["pulserill.capture_reason"] === "error"),
  );
  assert.ok(!JSON.stringify(f.packets).includes("private-"));
});

test("leaf observations preserve the buffered span bound while retaining all aggregate metrics", async () => {
  const f = await fixture(1);
  // Successful leaves outside a trace record metrics only.
  for (let i = 0; i < 200; i++)
    f.client.beginOperation("db.query", "db")("success");
  assert.equal(f.client.stats().spans, 0);
  // Three sampled traces of 700 leaves stay under the per-trace budget (1000)
  // but exceed the 2048-span buffer: the excess is dropped and counted.
  for (let trace = 0; trace < 3; trace++)
    await f.client.span(
      "job.run",
      "internal",
      async () => {
        for (let i = 0; i < 700; i++)
          f.client.beginOperation("db.query", "db")("success");
      },
      { root: true },
    );
  assert.equal(f.client.stats().spans, 2048);
  assert.equal(f.client.stats().dropped, 2103 - 2048);
  assert.equal(f.client.stats().traceBudgetDropped, 0);
  await f.client.flush();
  assert.equal(
    f.metrics().find((metric) => metric.name === "db.operations")?.value,
    2300,
  );
  assert.equal(
    f.metrics().find((metric) => metric.name === "db.duration")?.count,
    2300,
  );
});

test("leaf preparation failures and stopped clients supply harmless completions", async () => {
  const f = await fixture();
  const cyclic: Record<string, unknown> = {};
  cyclic.loop = cyclic;
  const complete = f.client.beginOperation("db.query", "db", cyclic);
  assert.doesNotThrow(() => complete("success"));
  assert.doesNotThrow(() => complete("failed", undefined));
  assert.equal(f.client.stats().dropped, 1);
  assert.equal(f.client.stats().series, 0);
  const unfinished = f.client.beginOperation("db.query", "db");
  await f.client.shutdown();
  unfinished("failed", Error("private-stopped"));
  f.client.beginOperation("db.query", "db")("success");
  assert.equal(f.client.stats().spans, 0);
  assert.ok(!JSON.stringify(f.packets).includes("private-"));
});

test("another service's sampled parent is followed despite a local zero or lower sampling ceiling", async (t) => {
  // ParentBased sampling: the local ceiling decides new roots only.
  const random = t.mock.method(Math, "random");
  const parent = new MonitorClient({
    app: "leaf-test",
    environment: "test",
    service: "web-api",
    instance: "parent",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
    sampleRate: 1,
    timers: false,
  });
  for (const ceiling of [0, 0.01]) {
    const f = await fixture(ceiling);
    let rootTrace = "";
    await parent.span(
      "http.request",
      "server",
      async () => {
        rootTrace = traceStorage.getStore()!.traceId;
        assert.equal(traceStorage.getStore()?.sampled, true);
        await f.client.span("db.wrapped", "database", async () => 1);
        f.client.spanSync("redis.publish", "client", () => true);
        f.client.beginOperation("db.query", "db")("success");
      },
      { root: true },
    );
    assert.equal(
      f.client.stats().spans,
      3,
      "a sampled in-process parent is followed whatever the local ceiling",
    );
    // A root of the receiving service itself still obeys its zero ceiling.
    if (ceiling === 0)
      await f.client.span(
        "job.run",
        "internal",
        async () => assert.equal(traceStorage.getStore(), undefined),
        { root: true },
      );
    await f.client.flush();
    assert.equal(f.spans().length, 3);
    assert.ok(f.spans().every((span) => span.traceId === rootTrace));
    assert.equal(
      f.metrics().find((metric) => metric.name === "db.operations")?.value,
      1,
    );
  }
  assert.equal(random.mock.callCount(), 0, "sampling never draws Math.random");
});

test("local nested services reuse one sampling draw so equal ceilings preserve trace continuity", async (t) => {
  const f = await fixture(0.01);
  const parent = new MonitorClient({
    app: "leaf-test",
    environment: "test",
    service: "web-api",
    instance: "parent",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
    sampleRate: 0.01,
    timers: false,
  });
  // The root decision is a function of the trace id; descendants follow it
  // instead of drawing again, so no random draw happens at all.
  const random = t.mock.method(Math, "random");
  let rootTrace = "",
    roots = 0;
  while (!rootTrace && roots < 20000) {
    roots++;
    await parent.span(
      "http.request",
      "server",
      async () => {
        const root = traceStorage.getStore();
        if (root) rootTrace = root.traceId;
        await f.client.span("db.wrapped", "database", async () => 1);
        f.client.spanSync("redis.publish", "client", () => true);
        f.client.beginOperation("db.query", "db")("success");
      },
      { root: true },
    );
  }
  assert.ok(rootTrace, "some root is sampled at 0.01");
  assert.equal(random.mock.callCount(), 0);
  assert.equal(parent.stats().spans, 1);
  // Only the sampled root's descendants are retained; unsampled roots' are not.
  assert.equal(f.client.stats().spans, 3);
  await f.client.flush();
  assert.ok(f.spans().every((span) => span.traceId === rootTrace));
});

test("an unsampled root keeps its descendants unsampled instead of starting parentless traces", async () => {
  // The receiving service samples every root of its own, so any span below
  // would be retained if it drew again instead of following the head.
  const f = await fixture(1);
  const parent = new MonitorClient({
    app: "leaf-test",
    environment: "test",
    service: "web-api",
    instance: "parent",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
    sampleRate: 0,
    timers: false,
  });
  let propagated: unknown = "unset";
  let linked: unknown = "unset";
  await parent.span(
    "http.request",
    "server",
    async () => {
      for (let i = 0; i < 14; i++)
        f.client.beginOperation("db.query", "db")("success");
      await f.client.span("db.wrapped", "database", async () => {
        f.client.beginOperation("db.query", "db")("success");
      });
      f.client.spanSync("redis.publish", "client", () => true);
      await f.client.operation("db.transaction", "db", async () => 1);
      propagated = traceparent();
      linked = jobLink();
    },
    { root: true },
  );
  assert.equal(parent.stats().spans, 0);
  assert.equal(
    f.client.stats().spans,
    0,
    "no parentless descendants of an unsampled request",
  );
  assert.equal(
    propagated,
    undefined,
    "an unsampled request allocates no context to propagate",
  );
  assert.equal(linked, undefined);
  await f.client.flush();
  const operations = f
    .metrics()
    .find(
      (metric) => metric.name === "db.operations" && !metric.labels.operation,
    );
  assert.equal(
    operations?.value,
    16,
    "aggregates still count every observed operation",
  );

  // Failures inside an unsampled request keep the bounded error capture.
  await parent.span(
    "http.request",
    "server",
    async () => {
      f.client.beginOperation("db.query", "db")(
        "failed",
        Object.assign(Error("x"), { code: "ER_X" }),
      );
    },
    { root: true },
  );
  assert.equal(f.client.stats().spans, 1);
  await f.client.flush();
  const failed = f.spans().at(-1)!;
  assert.equal(failed.attributes!["pulserill.capture_reason"], "error");
  assert.equal(failed.parentId, undefined);

  // Work outside any request still samples its own roots (background jobs,
  // scripts); a bare leaf there never starts a trace.
  f.client.beginOperation("db.query", "db")("success");
  assert.equal(f.client.stats().spans, 0);
  await f.client.span("job.run", "internal", async () => {}, { root: true });
  assert.equal(f.client.stats().spans, 1);
});

test("inherited unsampled decisions stay isolated across concurrent requests, nested roots and applications", async () => {
  const f = await fixture(1);
  const client = (app: string, service: string, sampleRate: number) =>
    new MonitorClient({
      app,
      environment: "test",
      service,
      instance: "parent",
      endpoint: "http://127.0.0.1:1",
      token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
      sampleRate,
      timers: false,
    });
  // Root decisions are deterministic per trace id, so the two heads come from
  // instances of one application that sample none and all of their roots.
  const unsampledWeb = client("leaf-test", "web-api", 0),
    sampledWeb = client("leaf-test", "web-api", 1),
    foreign = client("other-app", "worker", 1);
  const tick = () => new Promise((accept) => setImmediate(accept));
  let sampledTrace = "";
  await Promise.all([
    unsampledWeb.span(
      "http.request",
      "server",
      async () => {
        for (let i = 0; i < 5; i++) {
          await tick();
          f.client.beginOperation("db.query", "db")("success");
          f.client.spanSync("redis.publish", "client", () => true);
        }
      },
      { root: true },
    ),
    sampledWeb.span(
      "http.request",
      "server",
      async () => {
        sampledTrace = traceStorage.getStore()!.traceId;
        for (let i = 0; i < 5; i++) {
          await tick();
          f.client.beginOperation("db.query", "db")("success");
        }
      },
      { root: true },
    ),
  ]);
  assert.equal(unsampledWeb.stats().spans, 0);
  assert.equal(sampledWeb.stats().spans, 1, "only the sampled root is retained");
  assert.equal(f.client.stats().spans, 5, "only the sampled request's leaves");
  await f.client.flush();
  assert.ok(f.spans().every((span) => span.traceId === sampledTrace));

  // A new sampled root inside an unsampled request starts its own trace.
  let nestedTrace = "";
  await unsampledWeb.span(
    "http.request",
    "server",
    async () => {
      await sampledWeb.span(
        "job.run",
        "worker",
        async () => {
          nestedTrace = traceStorage.getStore()!.traceId;
          f.client.beginOperation("db.query", "db")("success");
        },
        { root: true },
      );
      // Another application's work is not governed by this application's head.
      await foreign.span("job.run", "internal", async () => {});
      // A synchronous unsampled head also governs its descendants.
      f.client.spanSync("redis.publish", "client", () => {
        f.client.beginOperation("redis.command", "redis")("success");
      });
    },
    { root: true },
  );
  assert.equal(
    foreign.stats().spans,
    1,
    "foreign application samples independently",
  );
  await f.client.flush();
  const after = f.spans().slice(5);
  assert.equal(after.length, 1, "only the nested sampled root's leaf");
  assert.equal(after[0].traceId, nestedTrace);
});

function timedFixture(gate?: () => Promise<void>) {
  const sent: {
    kind: string;
    body: { metrics?: Metric[]; spans?: TraceSpanV2[] };
  }[] = [];
  const client = new MonitorClient({
    app: "leaf-test",
    environment: "test",
    service: "mysql-primary",
    instance: "fixture",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
    timers: true,
    sampleRate: 1,
    // Span-pressure mechanics need hundreds of sampled roots at once, not the root cap.
    maxTracesPerSecond: Infinity,
    transport: async (url, init) => {
      const kind = String(url).split("/").pop()!;
      sent.push({ kind, body: JSON.parse(String(init?.body)) });
      if (kind === "traces" && gate) await gate();
      return new Response(null, { status: 200 });
    },
  });
  const kinds = () => sent.map((packet) => packet.kind);
  const operations = () =>
    sent
      .flatMap((packet) => packet.body.metrics ?? [])
      .filter((metric) => metric.name === "db.operations")
      .reduce((total, metric) => total + (metric.value ?? 0), 0);
  const sampledRoots = async (count: number) => {
    for (let i = 0; i < count; i++)
      await client.span(
        "job.run",
        "internal",
        async () => client.beginOperation("db.query", "db")("success"),
        { root: true },
      );
  };
  return { client, sent, kinds, operations, sampledRoots };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test("span-pressure sends deliver traces without cutting the metrics window into extra packets", async () => {
  const f = timedFixture();
  try {
    await f.sampledRoots(500); // 1000 spans: a full packet starts a span-pressure send
    await settle();
    assert.ok(
      f.kinds().includes("traces"),
      "span pressure must send traces before the interval",
    );
    assert.ok(
      !f.kinds().includes("metrics"),
      "span pressure must not rotate the metrics window",
    );
    await f.client.flush();
    assert.equal(f.kinds().filter((kind) => kind === "metrics").length, 1);
    assert.equal(
      f.operations(),
      500,
      "one metrics window carries every operation",
    );
    assert.equal(
      f.sent.flatMap((packet) => packet.body.spans ?? []).length,
      1000,
    );
  } finally {
    await f.client.shutdown();
  }
});

test("flush() during an in-flight span-pressure send still delivers metrics recorded before it", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const f = timedFixture(() => held);
  try {
    await f.sampledRoots(500); // 1000 spans: one span-pressure send, held in the transport
    await settle();
    assert.deepEqual(f.kinds(), ["traces"]);
    f.client.beginOperation("db.query", "db")("success");
    const flushed = f.client.flush();
    release();
    await flushed;
    assert.ok(f.kinds().includes("metrics"));
    assert.equal(f.operations(), 501);
    const report = await f.client.shutdown().then(() => f.client.stats());
    assert.equal(report.dropped, 0);
  } finally {
    release();
    await f.client.shutdown();
  }
});

test("a full queue refuses excess trace packets before serializing them and still counts each drop", async (t) => {
  let fail = false;
  const client = new MonitorClient({
    app: "leaf-test",
    environment: "test",
    service: "mysql-primary",
    instance: "fixture",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
    timers: false,
    // Room for exactly one trace packet (maxPending - 3, at least 1) while
    // operational packets keep their reserved capacity.
    maxPending: 4,
    // Queue mechanics need 128 sampled roots at once, not the root cap.
    maxTracesPerSecond: Infinity,
    transport: async () => {
      if (fail) throw new Error("connect ECONNREFUSED");
      // The collector may lower the distinct traces per packet.
      return new Response(null, {
        status: 200,
        headers: { "x-monitor-trace-limit": "60" },
      });
    },
  });
  client.heartbeat("Healthy", "connected");
  await client.flush();
  fail = true;
  const roots = async () => {
    for (let i = 0; i < 128; i++)
      await client.span("job.run", "internal", async () => {}, { root: true });
  };
  await roots();
  const stringify = JSON.stringify;
  let serializedSpans = 0;
  t.mock.method(JSON, "stringify", (value: unknown, ...rest: []) => {
    if (value && typeof value === "object" && "spanId" in value)
      serializedSpans++;
    return stringify(value, ...rest);
  });
  // 128 roots form trace packets of 60, 60 and 8 roots. With room for one
  // trace packet, one queues and two are refused, each counted as dropped.
  await client.flush();
  assert.equal(serializedSpans, 128, "each span is serialized once");
  assert.equal(client.stats().dropped, 2);
  assert.equal(client.stats().pending, 1);
  // While the trace queue stays full, newly buffered spans are refused before
  // any of them is serialized, and the refusal is counted.
  await roots();
  serializedSpans = 0;
  await client.flush();
  assert.equal(serializedSpans, 0);
  assert.equal(client.stats().dropped, 3);
  assert.equal(client.stats().spans, 0);
  await client.shutdown();
});

test("a sampled trace retains at most the collector's span limit without orphaning any retained span", async () => {
  // The collector advertises a 64-span limit in its acknowledgment.
  const f = await fixture(1, 64);
  await f.client.span(
    "job.run",
    "internal",
    async () => {
      await f.client.span("job.step", "internal", async () => {
        for (let i = 0; i < 62; i++)
          f.client.beginOperation("db.query", "db")("success");
      });
      // The budget is spent here: this subtree is cut whole, including its error.
      await f.client.span("job.late", "internal", async () => {
        f.client.beginOperation("db.query", "db")("failed", {
          code: "ER_LOCK_DEADLOCK",
        });
        f.client.spanSync("job.sync", "internal", () => undefined);
      });
      for (let i = 0; i < 60; i++)
        f.client.beginOperation("db.query", "db")("success");
    },
    { root: true },
  );
  await f.client.flush();
  const spans = f.spans();
  assert.equal(spans.length, 64, "root + step + 62 leaves");
  assert.equal(new Set(spans.map((span) => span.traceId)).size, 1);
  const ids = new Set(spans.map((span) => span.spanId));
  assert.ok(
    spans.every((span) => !span.parentId || ids.has(span.parentId)),
    "no retained span is orphaned",
  );
  assert.deepEqual(
    spans
      .filter((span) => span.name !== "db.query")
      .map((span) => span.name)
      .sort(),
    ["job.run", "job.step"],
  );
  const operations = f
    .metrics()
    .filter((metric) => metric.name === "db.operations")
    .reduce((total, metric) => total + (metric.value ?? 0), 0);
  assert.equal(operations, 123, "aggregates still count every operation");
  assert.equal(
    f.client.stats().dropped,
    0,
    "a structural trace cap is not transport loss",
  );
  // job.late, its failed leaf, job.sync and the 60 later leaves.
  assert.equal(f.client.stats().traceBudgetDropped, 63);
});

test("the trace span budget follows a lower collector-advertised limit and is per trace", async () => {
  const packets: { spans?: TraceSpanV2[] }[] = [];
  const client = new MonitorClient({
    app: "leaf-test",
    environment: "test",
    service: "mysql-primary",
    instance: "fixture",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "0".repeat(24) + "." + "a".repeat(43),
    timers: false,
    sampleRate: 1,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return new Response(null, {
        status: 200,
        headers: { "x-monitor-span-limit": "8" },
      });
    },
  });
  client.heartbeat("Healthy", "connected");
  await client.flush();
  const request = () =>
    client.span(
      "job.run",
      "internal",
      async () => {
        for (let i = 0; i < 20; i++)
          client.beginOperation("db.query", "db")("success");
      },
      { root: true },
    );
  await Promise.all([request(), request()]);
  await client.flush();
  const spans = packets.flatMap((packet) => packet.spans ?? []);
  const perTrace = new Map<string, number>();
  for (const span of spans)
    perTrace.set(span.traceId, (perTrace.get(span.traceId) ?? 0) + 1);
  assert.deepEqual([...perTrace.values()], [8, 8]);
  // Each trace kept root + 7 leaves; its 13 other leaves were counted.
  assert.equal(client.stats().traceBudgetDropped, 26);
  await client.shutdown();
});

test("metric intervals only move forward across a minute boundary with overlapping operations and requests", async (t) => {
  const f = await fixture();
  let clock = 0,
    wall = Math.ceil(Date.now() / 60000) * 60000 - 1; // 1 ms before a boundary
  t.mock.method(performance, "now", () => clock);
  t.mock.method(Date, "now", () => wall);
  // Operation A and a request start just before the boundary.
  const a = f.client.beginOperation("db.query", "db");
  let release!: () => void;
  const handler = f.client.request("/orders", async () => {
    await new Promise<void>((resolve) => (release = resolve));
    return new Response("ok");
  });
  const pending = handler(new Request("http://localhost/orders"));
  // Operation C runs entirely after the boundary and rotates the interval.
  wall += 1;
  clock += 0.5;
  f.client.beginOperation("db.query", "db")("success");
  // A finishes 0.4 ms later: its timestamp, derived from its start, is the
  // previous minute.
  clock += 0.4;
  a("success");
  wall += 1;
  clock += 1;
  release();
  await pending;
  // A wall clock stepped back past the interval start must not reverse it either.
  wall -= 120000;
  f.client.beginOperation("db.query", "db")("success");
  await f.client.flush();
  const intervals = f.packets
    .filter((packet) => packet.metrics?.length)
    .map((packet) => packet as unknown as { start: number; end: number });
  assert.ok(intervals.length >= 2);
  for (const interval of intervals)
    assert.ok(interval.end >= interval.start, JSON.stringify(interval));
  // Minute M, then M+1 from operation C on; A's late value does not flip back.
  assert.equal(
    intervals.filter((interval) => interval.start < interval.end).length <= 2,
    true,
    JSON.stringify(intervals),
  );
  const operations = f
    .metrics()
    .filter((metric) => metric.name === "db.operations")
    .reduce((sum, metric) => sum + (metric.value ?? 0), 0);
  assert.equal(operations, 3, "no operation is lost at the boundary");
});

test("unsampled spans skip admission only when nothing could be retained: fast success drops, error and slow are kept, a stopped client records nothing", async (t) => {
  const f = await fixture(0);
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  await f.client.span("fast.ok", "internal", async () => {
    clock += 5;
  });
  await assert.rejects(
    f.client.span("fast.failed", "internal", async () => {
      clock += 5;
      throw Error("boom");
    }),
  );
  await f.client.span("slow.ok", "internal", async () => {
    clock += 1500;
  });
  f.client.beginOperation("db.fast", "db")("success");
  const slow = f.client.beginOperation("db.slow", "db");
  clock += 1500;
  slow("success");
  f.client.beginOperation("db.failed", "db")("failed", Error("x"));
  await f.client.flush();
  const reasons = Object.fromEntries(
    f.spans().map((span) => [span.name, span.attributes!["pulserill.capture_reason"]]),
  );
  assert.deepEqual(reasons, {
    "fast.failed": "error",
    "slow.ok": "slow",
    "db.slow": "slow",
    "db.failed": "error",
  });
  await f.client.shutdown();
  const before = f.packets.length;
  f.client.beginOperation("db.after", "db")("failed", Error("x"));
  await f.client.span("after.stop", "internal", async () => {
    clock += 1500;
    throw Error("late");
  }).catch(() => {});
  await f.client.flush();
  assert.equal(f.packets.length, before);
});
