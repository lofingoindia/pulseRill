import { keepTrace } from "../src/trace-policy.js";
import test from "node:test";
import assert from "node:assert/strict";
import { MonitorClient, catalog, type ExportErrorEvent } from "../sdk/index.js";
import { traceId, spanId } from "../sdk/trace.js";
import { createMonitor } from "../src/server.js";
import { fixture } from "./fixture.js";

test("64 distinct roots form admissible immutable packets; span budget exhaustion refuses the traces past it whole, acknowledged and never replayed (#181)", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  t.mock.method(Math, "random", () => 0);
  const f = fixture({ NODE_ENV:"test", HM_MAX_SPANS_PER_SECOND:"100" });
  f.store.register({
    ...f.scope,
    service: "delivery-api",
    type: "api",
    displayName: "API",
    metricNames: Object.keys(catalog),
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const ingest = f.store.issue({
    role: "ingest",
    owner: "test",
    scopes: [f.scope],
    service: "delivery-api",
  });
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const packets: string[] = [];
  const client = new MonitorClient({
    ...f.scope,
    service: "delivery-api",
    instance: "node-1",
    endpoint,
    token: ingest.token,
    timers: false,
    // Handle the trace_quota refusals here, so they don't spend the SDK's
    // once-per-process warning that a later test in this file asserts on.
    onError: () => {},
    transport: async (url, init) => {
      if (String(url).endsWith("/traces")) packets.push(String(init?.body));
      return fetch(url, init);
    },
  });
  try {
    // Announce supported trace versions.
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.equal(client.stats().pending, 0);
    // Leave room for sixty spans in this window.
    const warm = Array.from({length:940},(_,i)=>({
      traceId:"a".repeat(32),spanId:(i+1).toString(16).padStart(16,"0"),name:"warm",kind:"internal",start:now,durationMs:0,
    }));
    const preload = await monitor.app.inject({method:"POST",url:"/v1/ingest/traces",headers:{authorization:"Bearer "+ingest.token},
      payload:{...f.scope,version:2,instance:"seed",service:"delivery-api",boot:"11111111-1111-4111-8111-111111111111",sequence:1,start:now,end:now,resource:{attributes:{}},spans:warm}});
    assert.equal(preload.statusCode,200);
    // Select exactly 60 of the 64 trace IDs under the shared 50% policy.
    f.store.run("INSERT INTO gateway_sampling VALUES(?,?)", Math.floor(now / 10000), JSON.stringify({restaurant: .5}));
    // 64 distinct sampled traces. The same acknowledgment lowered the root
    // sampling rate, so each request continues an upstream sampled context,
    // whose decision is followed (ParentBased sampling).
    for (let index = 0; index < 64; index++) {
      let id = traceId();
      while (keepTrace(id, .5) !== (index < 60)) id = traceId();
      await client.span("http.request", "server", async () => {}, {
        incoming: `00-${id}-${spanId()}-01`,
      });
    }
    await client.flush();
    assert.deepEqual(
      packets.map((value) => JSON.parse(value).spans.length),
      [64],
    );
    // The four traces past the span budget are refused whole and acknowledged
    // with the count: a replay minutes later could leave fragments (#181).
    assert.equal(
      f.store.memoryTraces!.rows.length,
      1000,
    );
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().dropped, 0);
    assert.equal(client.stats().rejectedSpans, 4);
    now += 61000;
    await client.flush();
    assert.equal(packets.length, 1, "nothing is replayed");
    const oversized = {
      ...JSON.parse(packets[0]),
      sequence: 999,
      spans: Array.from({length:1001},()=>JSON.parse(packets[0]).spans[0]),
    };
    const denied = await fetch(endpoint + "/v1/ingest/traces", {
      method: "POST",
      headers: {
        authorization: "Bearer " + ingest.token,
        "content-type": "application/json",
      },
      body: JSON.stringify(oversized),
    });
    assert.ok([400,413,422].includes(denied.status));
    assert.equal(
      f.store.memoryTraces!.rows.length,
      1000,
    );
    t.mock.method(f.store, "storage", () => ({
      bytes: f.config.softBytes,
      freeBytes: 1e9,
      pressure: "soft" as const,
      failure: null,
      writeMs: 0,
      softBytes: f.config.softBytes,
      hardBytes: f.config.hardBytes,
    }));
    f.store.cleanup();
    assert.equal(
      f.store.memoryTraces!.rows.length,
      1000,
      "pressure cannot discard unexpired accepted traces",
    );
    const replay = await fetch(endpoint + "/v1/ingest/traces", {
      method: "POST",
      headers: {
        authorization: "Bearer " + ingest.token,
        "content-type": "application/json",
      },
      body: packets[0],
    });
    assert.equal(
      replay.status,
      200,
      "existing receipt resolves lost acknowledgement even at pressure",
    );
    assert.equal((await replay.json()).data.duplicate, true);
  } finally {
    await client.shutdown();
    await monitor.close();
    f.destroy();
  }
});

test("overflow cannot evict an in-flight packet and remaining loss is counted", async () => {
  let release!: (response: Response) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const bodies: string[] = [];
  const client = new MonitorClient({
    app: "app",
    environment: "test",
    service: "api",
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    timers: false,
    maxPending: 2,
    transport: async (_url, init) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) {
        entered();
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return new Response(null, { status: 200 });
    },
  });
  client.record("http.requests", 7);
  const flushing = client.flush();
  await started;
  client.heartbeat("Healthy", "connected");
  client.heartbeat("Healthy", "connected");
  assert.equal(client.stats().pending, 2);
  assert.equal(client.stats().dropped, 1);
  release(new Response(null, { status: 200 }));
  await flushing;
  await client.shutdown();
  assert.equal(bodies.filter((body) => body === bodies[0]).length, 1);
  assert.equal(client.stats().shutdown?.state, "drained");
});

const token = "hm_" + "4".repeat(24) + "." + "d".repeat(43);
const base = {
  app: "delivery",
  environment: "test",
  service: "api",
  instance: "node-1",
  endpoint: "http://127.0.0.1:1",
  token,
  timers: false,
} as const;
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("a transport that ignores abort frees the export slot at the timeout, and its late answer changes nothing", async () => {
  const late: ((response: Response) => void)[] = [];
  const kinds: string[] = [];
  let calls = 0;
  const client = new MonitorClient({
    ...base,
    timeoutMs: 100,
    onError: () => {},
    transport: (url) => {
      calls++;
      // The first two calls ignore their AbortSignal and answer only when the test says so.
      if (calls <= 2)
        return new Promise<Response>((resolve) => late.push(resolve));
      kinds.push(String(url).split("/").pop()!);
      return Promise.resolve(new Response("{}"));
    },
  });
  try {
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.equal(calls, 1);
    assert.equal(client.stats().transportBusy, false, "slot freed at the timeout");
    assert.equal(client.stats().transportTimeouts, 1);
    assert.equal(client.stats().abandonedTransports, 1);
    assert.equal(client.stats().pending, 1);
    // updateCredential clears the cooldown; the retry is a new attempt.
    client.updateCredential(token);
    const retry = client.flush();
    await nextTurn();
    assert.equal(calls, 2);
    assert.equal(client.stats().transportBusy, true);
    const pending = client.stats().pending;
    // The abandoned first call answers while the retry holds the slot.
    late[0](new Response("{}"));
    await nextTurn();
    assert.equal(client.stats().transportBusy, true, "late answer must not free another attempt's slot");
    assert.equal(client.stats().abandonedTransports, 0);
    assert.equal(client.stats().pending, pending, "late answer cannot claim delivery");
    late[1](new Response("{}"));
    await retry;
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.ok(kinds.includes("heartbeat"));
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().dropped, 0);
  } finally {
    await client.shutdown();
  }
  // A transport that never settles: exports keep being attempted, bounded to
  // four abandoned calls, instead of stopping after the first.
  let hung = 0;
  const stuck = new MonitorClient({
    ...base,
    timeoutMs: 100,
    onError: () => {},
    transport: () => {
      hung++;
      return new Promise(() => {});
    },
  });
  for (let i = 0; i < 6; i++) {
    stuck.updateCredential(token);
    stuck.heartbeat("Healthy", "connected");
    await stuck.flush();
  }
  assert.equal(hung, 4);
  assert.equal(stuck.stats().abandonedTransports, 4);
  assert.equal(stuck.stats().transportTimeouts, 4);
  await stuck.shutdown();
  assert.equal(stuck.stats().shutdown?.transportBusy, true);
});

test("429 custom_sample_limit drops only that packet; it is not an outage", async () => {
  const sent: string[] = [];
  const events: object[] = [];
  const client = new MonitorClient({
    ...base,
    onError: (event) => events.push(event),
    transport: async (url) => {
      const kind = String(url).split("/").pop()!;
      sent.push(kind);
      return kind === "metrics"
        ? Response.json({ error: "custom_sample_limit" }, { status: 429 })
        : new Response("{}");
    },
  });
  try {
    client.heartbeat("Healthy", "connected");
    client.record("http.requests", 1);
    await client.flush();
    assert.deepEqual(sent, ["heartbeat", "metrics"]);
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().dropped, 1);
    assert.equal(client.stats().retryAt, 0, "no global backoff");
    assert.deepEqual(events, [
      { kind: "rejected", status: 429, code: "custom_sample_limit" },
    ]);
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.equal(sent[2], "heartbeat", "the next heartbeat is not held back");
  } finally {
    await client.shutdown();
  }
});

const quotaDefinition = (name: string) => ({
  app: base.app,
  environment: base.environment,
  service: base.service,
  name: name as `custom.${string}`,
  kind: "counter" as const,
  unit: "count" as const,
  description: "Approved order retry deltas",
  labels: {},
  updateBehavior: "interval_delta" as const,
  signed: false,
  maxSeries: 1,
  maxSamplesPerMinute: 1000,
  expectedCadenceSeconds: 15,
  enabled: true,
  revision: 1,
});

test("a metrics ack with rejected custom samples counts them as dropped and mutes those metrics until the next UTC minute", async (t) => {
  let now = Math.floor(Date.now() / 60000) * 60000 + 10000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const sent: { kind: string; metrics?: { name: string; value?: number }[] }[] = [];
  const events: object[] = [];
  let ack: unknown = {
    data: {
      duplicate: false,
      rejectedSamples: 3,
      rejectReasons: { custom_sample_limit: 3 },
      rejectedMetricNames: ["custom.order.retries", "custom.not.defined", 5],
    },
  };
  const client = new MonitorClient({
    ...base,
    onError: (event) => events.push(event),
    customDefinitions: [
      quotaDefinition("custom.order.retries"),
      quotaDefinition("custom.order.refunds"),
    ],
    transport: async (url, init) => {
      const kind = String(url).split("/").pop()!;
      sent.push({ kind, ...JSON.parse(init.body) });
      return Response.json(kind === "metrics" ? ack : {});
    },
  });
  try {
    const retries = client.bindCustom("custom.order.retries"),
      refunds = client.bindCustom("custom.order.refunds");
    retries(5);
    refunds(1);
    await client.flush();
    // Accepted: sent once, no retry, no backoff; the drop is reported (#180).
    assert.deepEqual(sent.map((packet) => packet.kind), ["metrics"]);
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().retryAt, 0);
    assert.deepEqual(events, [{ kind: "rejected", status: 200, code: "custom_sample_limit" }]);
    assert.equal(client.stats().dropped, 3);
    // The named metric is muted for the rest of this minute; others are not.
    ack = { data: {} };
    retries(1);
    refunds(1);
    assert.equal(client.stats().dropped, 4);
    now += 50000; // the next UTC minute
    retries(2);
    await client.flush();
    const later = sent.slice(1).flatMap((packet) => packet.metrics ?? []);
    assert.deepEqual(
      later
        .filter((metric) => metric.name.startsWith("custom."))
        .map((metric) => [metric.name, metric.value]),
      [
        ["custom.order.refunds", 1],
        ["custom.order.retries", 2],
      ],
    );
  } finally {
    await client.shutdown();
  }
});

test("a metrics ack's dropped entries reach onError with the unregistered label, or a one-time warning (#180)", async () => {
  const events: object[] = [];
  const ack = {
    data: {
      rejectedMetrics: 3,
      rejectedSamples: 4,
      rejectReasons: { label_not_registered: 2, series_limit: 1, invented: 1, custom_sample_limit: "1" },
      rejectedLabels: [
        { metric: "http.requests", label: "route", value: "/new-route" },
        { metric: "worker.processed", label: "stage", value: null },
        { metric: 5, label: "route", value: "/x" },
        { metric: "http.requests", label: "route", value: "/a\u001b[2Jb" }, // a control character never reaches a warning
        { metric: "http.requests", label: "route", value: "/a\u202eb" }, // nor a bidi override
        "junk",
      ],
    },
  };
  const options = {
    ...base,
    transport: async (url: string | URL) =>
      Response.json(String(url).endsWith("/metrics") ? ack : {}),
  };
  const client = new MonitorClient({ ...options, onError: (event) => events.push(event) });
  try {
    client.record("http.requests", 1, { route: "/new-route" });
    await client.flush();
    assert.equal(client.stats().dropped, 4);
    assert.deepEqual(events, [
      {
        kind: "rejected",
        status: 200,
        code: "label_not_registered",
        rejectedLabels: [
          { metric: "http.requests", label: "route", value: "/new-route" },
          { metric: "worker.processed", label: "stage", value: null },
        ],
      },
      { kind: "rejected", status: 200, code: "series_limit" },
      { kind: "rejected", status: 200, code: "metric_rejected" },
    ]);
  } finally {
    await client.shutdown();
  }
  // Without onError: one process warning that names the label to register.
  const warned = new Promise<Error>((resolve) => {
    const listen = (warning: Error) => {
      if (!warning.message.includes("label_not_registered")) return;
      process.off("warning", listen);
      resolve(warning);
    };
    process.on("warning", listen);
  });
  const quiet = new MonitorClient({ ...options, instance: "warn-node" });
  try {
    quiet.record("http.requests", 1, { route: "/new-route" });
    await quiet.flush();
    const warning = await warned;
    assert.match(warning.message, /Not registered: http\.requests route=\/new-route, worker\.processed stage=\(missing\)/);
  } finally {
    await quiet.shutdown();
  }
});

test("record() reports a metric it refuses once, by name and never by label value (#214)", async (t) => {
  const events: ExportErrorEvent[] = [];
  const bodies: string[] = [];
  const warnings: Error[] = [];
  t.mock.method(process, "emitWarning", (message: string, options: { code: string }) => {
    warnings.push(Object.assign(new Error(message), options));
  });
  const make = (onError?: (event: ExportErrorEvent) => void) =>
    new MonitorClient({
      app: "shop",
      environment: "test",
      service: "api",
      instance: "node-1",
      endpoint: "http://127.0.0.1:1",
      token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
      timers: false,
      ...(onError ? { onError } : {}),
      transport: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response("{}");
      },
    });
  const misuse = (client: MonitorClient) => {
    const record = client.record.bind(client) as (name: unknown, value: number, labels?: unknown) => void;
    for (let i = 0; i < 3; i++) record("custom.unknown_thing", 1, {});
    record("http.request", 1);
    record("http.requests", 1, { email: "SECRET" });
    record("http.requests", 1, { route: "/x?token=SECRET" });
    record("bad name\nSECRET", 1);
    record(undefined, 1);
    record("http.requests", 1, { route: "/ok" });
    assert.equal(client.stats().dropped, 8);
  };
  const client = make((event) => void events.push(event));
  const quiet = make();
  // A failing handler never reaches the caller.
  const failing = make(() => {
    throw new Error("handler");
  });
  try {
    misuse(client);
    assert.equal(warnings.length, 0, "onError replaces the warnings");
    assert.deepEqual(
      events.map((event) => [event.kind, event.code, event.status, /sample of (.*?): /.exec(event.message!)?.[1]]),
      [
        ["rejected", "metric_refused", undefined, '"custom.unknown_thing"'],
        ["rejected", "metric_refused", undefined, '"http.request"'],
        ["rejected", "metric_refused", undefined, '"http.requests"'],
        ["rejected", "metric_refused", undefined, "a metric with an invalid name"],
      ],
    );
    assert.match(events[0].message!, /bindCustom\(\)/);
    misuse(quiet);
    assert.deepEqual(
      warnings.map((warning) => [(warning as { code?: string }).code, warning.message]),
      events.map((event) => ["PULSERILL_SDK_METRIC", event.message]),
    );
    misuse(failing);
    assert.ok(!JSON.stringify([events, warnings.map((warning) => warning.message)]).includes("SECRET"));
    // Bounded: made-up names cannot flood the handler.
    for (let i = 0; i < 100; i++) client.record(`made.up${i}` as "http.requests", 1);
    assert.equal(events.length, 32);
    // The valid sample is still sent.
    await client.flush();
    assert.ok(bodies.some((body) => body.includes('"/ok"')));
  } finally {
    await client.shutdown();
    await quiet.shutdown();
    await failing.shutdown();
  }
});

test("each reason a collector drops metric entries for reaches onError as itself", async () => {
  const reasons = [
    "label_not_registered",
    "custom_sample_limit",
    "custom_storage_reservation",
    "custom_series_limit",
    "series_limit",
    "unknown_metric",
  ];
  const events: ExportErrorEvent[] = [];
  const client = new MonitorClient({
    ...base,
    onError: (event) => events.push(event),
    transport: async (url: string | URL) =>
      Response.json(
        String(url).endsWith("/metrics")
          ? { data: { rejectedSamples: 6, rejectReasons: Object.fromEntries(reasons.map((reason) => [reason, 1])) } }
          : {},
      ),
  });
  try {
    client.record("http.requests", 1, { route: "/a" });
    await client.flush();
    assert.deepEqual(events.map((event) => event.code), reasons);
  } finally {
    await client.shutdown();
  }
});

test("a metrics ack that drops samples without a documented reason still reports them", async () => {
  const events: object[] = [];
  const client = new MonitorClient({
    ...base,
    onError: (event) => events.push(event),
    transport: async (url: string | URL) =>
      Response.json(String(url).endsWith("/metrics") ? { data: { rejectedSamples: 2, rejectReasons: {} } } : {}),
  });
  try {
    client.record("http.requests", 1, { route: "/a" });
    await client.flush();
    assert.equal(client.stats().dropped, 2);
    assert.deepEqual(events, [{ kind: "rejected", status: 200, code: "metric_rejected" }]);
  } finally {
    await client.shutdown();
  }
});

test("a metrics ack with missing or invalid rejection fields drops and mutes nothing", async () => {
  const acks: unknown[] = [
    { data: { rejectedSamples: "3", rejectedMetricNames: "custom.order.retries" } },
    { data: { rejectedSamples: -2, rejectedMetricNames: [{}] } },
    { data: { rejectedSamples: 1.5 } },
    { data: null },
    [],
  ];
  const sent: { metrics?: { name: string }[] }[] = [];
  const client = new MonitorClient({
    ...base,
    customDefinitions: [quotaDefinition("custom.order.retries")],
    transport: async (url, init) => {
      if (String(url).endsWith("/metrics")) sent.push(JSON.parse(init.body));
      return Response.json(acks.shift() ?? {});
    },
  });
  try {
    for (let i = 0; i < 5; i++) {
      client.bindCustom("custom.order.retries")(1);
      await client.flush();
    }
    assert.equal(client.stats().dropped, 0);
    assert.equal(sent.length, 5);
    assert.ok(
      sent.every((packet) =>
        packet.metrics!.some((metric) => metric.name === "custom.order.retries"),
      ),
    );
  } finally {
    await client.shutdown();
  }
});

test("a custom metric's per-minute samples are counted across its series, as the collector counts them", async () => {
  const packets: { metrics?: { name: string; labels: object; value?: number }[] }[] = [];
  const client = new MonitorClient({
    ...base,
    customDefinitions: [
      {
        app: base.app,
        environment: base.environment,
        service: base.service,
        name: "custom.order.retries",
        kind: "counter",
        unit: "count",
        description: "Approved order retry deltas",
        labels: { stage: ["checkout", "payment"] },
        updateBehavior: "interval_delta",
        signed: false,
        maxSeries: 2,
        maxSamplesPerMinute: 10,
        expectedCadenceSeconds: 15,
        enabled: true,
        revision: 1,
      },
    ],
    transport: async (_url, init) => {
      packets.push(JSON.parse(init.body));
      return new Response("{}");
    },
  });
  try {
    // Each series is within the limit; together they would exceed it.
    client.bindCustom("custom.order.retries", { stage: "checkout" })(6);
    client.bindCustom("custom.order.retries", { stage: "payment" })(6);
    client.bindCustom("custom.order.retries", { stage: "payment" })(4);
    await client.flush();
    const custom = packets
      .flatMap((packet) => packet.metrics ?? [])
      .filter((metric) => metric.name === "custom.order.retries");
    assert.equal(
      custom.reduce((sum, metric) => sum + (metric.value ?? 0), 0),
      10,
    );
  } finally {
    await client.shutdown();
  }
});

test("export failures reach onError without payload or token, else one process warning per distinct failure", async (t) => {
  const events: object[] = [];
  const failing = (status: number, code: string) => async (url: string) =>
    String(url).endsWith("/heartbeat")
      ? Response.json({ error: code }, { status })
      : new Response("{}");
  const reported = new MonitorClient({
    ...base,
    onError: (event) => {
      events.push(event);
      throw new Error("a broken handler never breaks export");
    },
    transport: failing(401, "invalid_credential"),
  });
  reported.heartbeat("Healthy", "connected");
  await reported.flush();
  await reported.shutdown();
  assert.deepEqual(events, [
    { kind: "rejected", status: 401, code: "invalid_credential" },
  ]);
  const warnings = t.mock.method(process, "emitWarning", () => {});
  const warned = new MonitorClient({
    ...base,
    transport: failing(403, "warning_test_scope"),
  });
  for (let i = 0; i < 3; i++) {
    warned.heartbeat("Healthy", "connected");
    await warned.flush();
  }
  await warned.shutdown();
  assert.equal(warnings.mock.callCount(), 1);
  const [message, options] = warnings.mock.calls[0].arguments as unknown as [
    string,
    { code: string },
  ];
  assert.match(message, /rejected \(HTTP 403 warning_test_scope\)/);
  assert.equal(message.includes(token), false);
  assert.equal(options.code, "PULSERILL_SDK_EXPORT");
  // With onError set, the owner handles failures: no warning.
  const quiet = new MonitorClient({
    ...base,
    onError: () => {},
    transport: failing(403, "warning_test_quiet"),
  });
  quiet.heartbeat("Healthy", "connected");
  await quiet.flush();
  await quiet.shutdown();
  assert.equal(warnings.mock.callCount(), 1);
});

test("a late answer to an abandoned metrics call applies no acknowledgment", async () => {
  let resolveLate: ((response: Response) => void) | undefined;
  let calls = 0;
  const client = new MonitorClient({
    ...base,
    timeoutMs: 100,
    onError: () => {},
    customDefinitions: [quotaDefinition("custom.order.retries")],
    transport: () => {
      calls++;
      if (calls === 1)
        return new Promise<Response>((resolve) => (resolveLate = resolve));
      return Promise.resolve(Response.json({ data: {} }));
    },
  });
  try {
    client.bindCustom("custom.order.retries")(1);
    await client.flush();
    assert.equal(client.stats().abandonedTransports, 1);
    client.updateCredential(token);
    await client.flush();
    const dropped = client.stats().dropped;
    resolveLate!(
      Response.json(
        { data: { rejectedSamples: 7, rejectedMetricNames: ["custom.order.retries"] } },
        { headers: { "x-monitor-trace-limit": "1", "x-monitor-span-limit": "1" } },
      ),
    );
    await nextTurn();
    await nextTurn();
    assert.equal(client.stats().abandonedTransports, 0);
    assert.equal(client.stats().dropped, dropped, "late ack must not count rejected samples");
    client.bindCustom("custom.order.retries")(1);
    assert.equal(client.stats().dropped, dropped, "late ack must not mute the metric");
    const internals = client as unknown as { traceBatchRoots: number; maxSpansPerTrace: number };
    assert.notEqual(internals.traceBatchRoots, 1, "late advice must not lower the trace limit");
    assert.notEqual(internals.maxSpansPerTrace, 1, "late advice must not lower the span limit");
  } finally {
    await client.shutdown();
  }
});

test("a trace acknowledgment's per-span rejections are counted and reported, the packet stays accepted", async () => {
  const events: { kind: string; status?: number; code?: string }[] = [];
  let traces = 0;
  const client = new MonitorClient({
    endpoint: "http://127.0.0.1:4187",
    token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "ack-node",
    timers: false,
    sampleRate: 1,
    onError: (event) => events.push(event),
    transport: async (url) => {
      if (!String(url).endsWith("/traces"))
        return new Response(null, { status: 200 });
      traces++;
      return Response.json({
        data: {
          rejectedSpans: 3,
          rejectReasons: { trace_span_limit: 2, trace_cycle_or_depth: 1 },
        },
      });
    },
  });
  try {
    // Three spans in one packet.
    await client.span("http.request", "server", async () => {
      await client.span("db.query", "database", async () => {});
      await client.span("db.query", "database", async () => {});
    });
    await client.flush();
    await client.flush();
    assert.equal(traces, 1, "an acknowledged packet is not retried");
    assert.equal(client.stats().rejectedSpans, 3);
    assert.equal(client.stats().pending, 0);
    assert.deepEqual(events, [
      { kind: "rejected", status: 200, code: "trace_span_limit" },
      { kind: "rejected", status: 200, code: "trace_cycle_or_depth" },
    ]);
  } finally {
    await client.shutdown();
  }
});

test("a trace acknowledgment cannot report more spans than its packet held, nor flood warnings with invented reasons", async () => {
  const events: { kind: string; status?: number; code?: string }[] = [];
  const client = new MonitorClient({
    endpoint: "http://127.0.0.1:4187",
    token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "hostile-ack-node",
    timers: false,
    sampleRate: 1,
    onError: (event) => events.push(event),
    transport: async (url) =>
      String(url).endsWith("/traces")
        ? Response.json({
            data: {
              rejectedSpans: Number.MAX_SAFE_INTEGER,
              rejectReasons: {
                r0: 1,
                r1: 1,
                r2: 1,
                clock_skew: 0,
                too_old: "1",
                span_conflict: 1,
              },
            },
          })
        : new Response(null, { status: 200 }),
  });
  try {
    for (let i = 0; i < 2; i++) {
      await client.span("http.request", "server", async () => {});
      await client.flush();
    }
    // One span per packet: at most one counted per answer.
    assert.equal(client.stats().rejectedSpans, 2);
    assert.deepEqual(events.slice(0, 2), [
      { kind: "rejected", status: 200, code: "span_conflict" },
      { kind: "rejected", status: 200, code: "span_rejected" },
    ]);
  } finally {
    await client.shutdown();
  }
});

test("a trace acknowledgment's quota refusals are reported by name, and warned about once per process", async (t) => {
  const quotaAck = (reasons: Record<string, number>) => async (url: string | URL | Request) =>
    String(url).endsWith("/traces")
      ? Response.json({ data: { rejectedSpans: 1, rejectReasons: reasons } })
      : new Response(null, { status: 200 });
  const options = {
    endpoint: "http://127.0.0.1:4187",
    token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    app: "restaurant",
    environment: "test",
    service: "api",
    timers: false,
    sampleRate: 1,
  };
  const events: { kind: string; status?: number; code?: string }[] = [];
  const reported = new MonitorClient({
    ...options,
    instance: "quota-ack-node",
    onError: (event) => events.push(event),
    transport: quotaAck({ trace_quota: 1, span_quota: 1 }),
  });
  await reported.span("http.request", "server", async () => {});
  await reported.flush();
  await reported.shutdown();
  assert.deepEqual(events, [
    { kind: "rejected", status: 200, code: "trace_quota" },
    { kind: "rejected", status: 200, code: "span_quota" },
  ]);
  assert.equal(reported.stats().rejectedSpans, 1);
  const warnings = t.mock.method(process, "emitWarning", () => {});
  for (const [instance, code] of [
    ["quota-warn-1", "trace_quota"],
    ["quota-warn-2", "trace_quota"],
    ["quota-warn-3", "span_quota"],
  ]) {
    const warned = new MonitorClient({
      ...options,
      instance,
      transport: quotaAck({ [code]: 1 }),
    });
    for (let i = 0; i < 3; i++) {
      await warned.span("http.request", "server", async () => {});
      await warned.flush();
    }
    await warned.shutdown();
  }
  // One warning per code per process, each naming its own quota.
  assert.equal(warnings.mock.callCount(), 2);
  const [traceMessage] = warnings.mock.calls[0].arguments as unknown as [string];
  assert.match(traceMessage, /rejected \(HTTP 200 trace_quota\)/);
  assert.match(traceMessage, /per-minute trace quota was full/);
  assert.match(traceMessage, /HM_MAX_TRACES_PER_MINUTE/);
  assert.match(traceMessage, /maxTracesPerSecond/);
  const [spanMessage] = warnings.mock.calls[1].arguments as unknown as [string];
  assert.match(spanMessage, /rejected \(HTTP 200 span_quota\)/);
  assert.match(spanMessage, /per-second span quota was full/);
  assert.match(spanMessage, /HM_MAX_SPANS_PER_SECOND/);
});

test("a wall-clock step neither holds export back nor expires the queue", async (t) => {
  let wall = Date.now(),
    clock = 5000;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => clock);
  for (const step of [-3600000, 300000]) {
    const sent: string[] = [];
    let down = true;
    const client = new MonitorClient({
      ...base,
      onError: () => {},
      transport: async (url, init) => {
        if (down) throw new Error("down");
        if (url.endsWith("/heartbeat")) sent.push(init.body);
        return new Response("{}");
      },
    });
    try {
      for (let i = 0; i < 3; i++) client.heartbeat("Healthy", "connected");
      await client.flush();
      const cooldown = client.stats().retryAt - wall;
      assert.ok(cooldown >= 15000 && cooldown <= 30000, `${cooldown}`);
      down = false;
      wall += step;
      await client.flush();
      assert.equal(sent.length, 0, "the cooldown holds");
      assert.equal(client.stats().retryAt - wall, cooldown);
      clock += cooldown;
      await client.flush();
      assert.equal(sent.length, 3);
      assert.equal(client.stats().dropped, 0);
    } finally {
      await client.shutdown();
    }
  }
});

test("the first trace leaves a second after its first span, later ones at the regular interval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sent: string[][] = [];
  const make = () =>
    new MonitorClient({
      ...base,
      timers: true,
      transport: async (url, init) => {
        if (url.endsWith("/traces"))
          sent.push(JSON.parse(init.body).spans.map((span: { name: string }) => span.name));
        return new Response("{}");
      },
    });
  const pass = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 5; i++) await nextTurn();
  };
  const client = make();
  const stopped = make();
  try {
    client.heartbeat("Healthy", "connected");
    await pass(5000);
    client.spanSync("first", "internal", () => {});
    stopped.spanSync("stopped", "internal", () => {});
    await stopped.shutdown();
    assert.deepEqual(sent.splice(0), [["stopped"]]);
    await pass(999);
    assert.deepEqual(sent, []);
    await pass(1);
    assert.deepEqual(sent, [["first"]]);
    client.spanSync("second", "internal", () => {});
    await pass(8999);
    assert.deepEqual(sent, [["first"]]);
    await pass(1);
    assert.deepEqual(sent, [["first"], ["second"]]);
  } finally {
    await client.shutdown();
  }
});

test("a full packet sent within the first second replaces the first-trace flush", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const packets: number[] = [];
  const client = new MonitorClient({
    ...base,
    timers: true,
    maxTracesPerSecond: Infinity,
    transport: async (url, init) => {
      if (url.endsWith("/traces")) packets.push(JSON.parse(init.body).spans.length);
      return new Response("{}");
    },
  });
  const pass = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 5; i++) await nextTurn();
  };
  try {
    // 100 traces of 11 spans: one packet of 1000 and a tail for the interval.
    for (let i = 0; i < 100; i++)
      client.spanSync("root", "internal", () => {
        for (let j = 0; j < 10; j++) client.spanSync("step", "internal", () => {});
      });
    await pass(1);
    assert.deepEqual(packets, [1000]);
    await pass(2000);
    assert.deepEqual(packets, [1000]);
  } finally {
    await client.shutdown();
  }
});
