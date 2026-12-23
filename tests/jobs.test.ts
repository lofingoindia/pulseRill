import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MonitorClient,
  sampledByRatio,
  type MonitorOptions,
  type TraceSpanV2,
} from "../sdk/index.js";
import { jobRunner } from "../sdk/jobs.js";
import { MessageTraceTrust } from "../sdk/message-trace.js";
import { traceStorage } from "../sdk/trace.js";
import {
  tracesSchema,
  tracesV2Schema,
  type TracesBatch,
} from "../src/protocol.js";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";

const queue = { engine: "sql-jobs", queue: "notification-due" };
const sdkPackage = JSON.parse(readFileSync("sdk/package.json", "utf8")) as {
  version: string;
};
const source: MonitorOptions = {
  app: "restaurant",
  environment: "test",
  service: "worker",
  instance: "worker-1",
  endpoint: "http://127.0.0.1:1",
  token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
  sampleRate: 0.1,
  timers: false,
};
// Trace packets are protocol v2: job/producer/capture facts are span
// attributes and links.
type Packet = {
  version?: number;
  spans?: TraceSpanV2[];
  metrics?: { name: string; value?: number; labels: object }[];
};
function recording(
  options: Partial<MonitorOptions> = {},
  acknowledgment: () => object = () => ({}),
) {
  const packets: Packet[] = [];
  const client = new MonitorClient({
    ...source,
    ...options,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: acknowledgment() }));
    },
  });
  return { client, packets };
}
async function negotiate(client: MonitorClient) {
  client.heartbeat("Healthy", "connected");
  await client.flush();
}

test("generic execution preserves exact results/errors and runs once across monitoring failures", async () => {
  const { client } = recording();
  const run = jobRunner(client, queue),
    original = client.span.bind(client),
    result = {},
    failure = { code: "OWNER_PRIVATE_ERROR" };
  let calls = 0;
  try {
    for (const mode of ["before", "after", "normal", "swallowed"] as const) {
      client.span = async (...args) => {
        if (mode === "before") throw Error("monitor unavailable");
        if (mode === "swallowed") {
          try {
            await args[2]();
          } catch {}
          return undefined as never;
        }
        const value = await original(...args);
        if (mode === "after")
          throw Error("monitor failed after owner completed");
        return value;
      };
      assert.equal(
        await run(async () => {
          calls++;
          return result;
        }),
        result,
      );
      await assert.rejects(
        run(async () => {
          calls++;
          throw failure;
        }),
        (error) => error === failure,
      );
    }
    assert.equal(calls, 8);
  } finally {
    client.span = original;
    await client.shutdown();
  }
});

test("generic jobs copy bounded facts, preserve retry roots and never export identifiers or payloads", async () => {
  // Every root is sampled, so the run without metadata is retained too.
  const { client, packets } = recording({ sampleRate: 1 });
  const identity = { ...source, service: "api" },
    key = "edge-key-".repeat(8);
  const sender = new MessageTraceTrust(identity, {
      destinations: [{ ...queue, service: "worker", key }],
    }),
    trust = new MessageTraceTrust(source, {
      peers: [{ ...queue, service: "api", key }],
    });
  const mutable = { ...queue },
    run = jobRunner(client, mutable, { trust });
  const parent = "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01";
  const metadata = sender.sign(queue, "worker", parent)!;
  try {
    await negotiate(client);
    mutable.queue = "unreviewed";
    const observation = {
      attempt: 2,
      eligibleAt: Date.now() - 50,
      retryDelayMs: 1000,
      metadata,
      jobId: "PRIVATE_JOB_ID",
      payload: "PRIVATE_PAYLOAD",
    };
    await run(async () => "ok", observation);
    observation.attempt = 999;
    await run(async () => "retry", { attempt: 3, metadata });
    await run(async () => "unknown", {
      attempt: NaN,
      eligibleAt: Date.now() + 6000,
      retryDelayMs: Infinity,
    });
    await client.flush();
    const spans = packets.flatMap((p) => p.spans ?? []);
    assert.equal(spans.length, 3);
    assert.equal(new Set(spans.map((s) => s.traceId)).size, 3);
    assert.ok(spans.every((s) => !s.parentId && s.traceId !== "a".repeat(32)));
    assert.ok(spans.every((s) => s.kind === "consumer"));
    // A verified producer is a span link carrying the producer's service.
    assert.deepEqual(spans[0].links, [
      {
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
        attributes: { "service.name": "api" },
      },
    ]);
    const job = (span: TraceSpanV2) =>
      Object.fromEntries(
        Object.entries(span.attributes!).filter(([key]) =>
          key.startsWith("pulserill.job."),
        ),
      );
    assert.equal(spans[0].attributes!["pulserill.job.attempt"], 2);
    assert.equal(spans[0].attributes!["pulserill.job.retry_delay_ms"], 1000);
    assert.ok(
      (spans[0].attributes!["pulserill.job.queue_wait_ms"] as number) >= 50,
    );
    assert.deepEqual(job(spans[1]), { "pulserill.job.attempt": 3 });
    assert.deepEqual(job(spans[2]), {});
    assert.equal(spans[2].links, undefined);
    assert.equal(spans[0].attributes!["messaging.destination.name"], queue.queue);
    assert.equal(spans[0].attributes!["messaging.system.name"], queue.engine);
    assert.equal(spans[0].attributes!["messaging.operation.type"], "process");
    assert.equal(spans[0].name, `process ${queue.queue}`);
    assert.equal("queue" in spans[0].attributes!, false);
    assert.ok(!JSON.stringify(packets).includes("PRIVATE_"));
    assert.ok(packets.filter((p) => p.spans).every((p) => p.version === 2));
    const metrics = packets.flatMap((p) => p.metrics ?? []);
    assert.equal(metrics.find((m) => m.name === "queue.started")!.value, 3);
    assert.equal(metrics.find((m) => m.name === "queue.processed")!.value, 3);
    assert.equal(metrics.find((m) => m.name === "queue.retries")!.value, 2);
    assert.equal(metrics.find((m) => m.name === "queue.clock_skew")!.value, 1);
    assert.throws(() => jobRunner(client, queue, { trust: sender }));
  } finally {
    mock.restoreAll();
    await client.shutdown();
  }
});

test("trace packets are strict protocol v2 from the first flush, whatever the acknowledgment says", async () => {
  // There is no trace metadata negotiation any more: an acknowledgment's
  // legacy traceMetadataVersion (any value or none) never changes the packet.
  let version: number | undefined;
  const { client, packets } = recording({ sampleRate: 1 }, () => ({
    traceMetadataVersion: version,
  }));
  const run = jobRunner(client, queue);
  try {
    // First flush, before any acknowledgment was read.
    await run(async () => 1, { attempt: 1 });
    await client.flush();
    for (const next of [2, 1, undefined]) {
      version = next;
      await negotiate(client);
      await run(async () => 2, { attempt: 2 });
      await client.flush();
    }
    const wire = packets.filter((p) => p.spans);
    assert.equal(wire.length, 4);
    for (const packet of wire) {
      assert.ok(tracesV2Schema.safeParse(packet).success);
      // A v2 packet is never accepted as a strict v1 packet (or the reverse).
      assert.ok(!tracesSchema.safeParse(packet).success);
      assert.deepEqual((packet as { resource?: unknown }).resource, {
        attributes: {
          "service.name": source.service,
          "service.namespace": source.app,
          "service.instance.id": source.instance,
          "deployment.environment.name": source.environment,
          "telemetry.sdk.name": "pulserill",
          "telemetry.sdk.language": "nodejs",
          "telemetry.sdk.version": sdkPackage.version,
        },
      });
      const [span] = packet.spans!;
      assert.equal(span.kind, "consumer");
      // v1-only span fields never appear; their facts are attributes.
      for (const legacy of ["boundary", "captureReason", "producer", "job", "error", "link"])
        assert.ok(!(legacy in span), legacy);
      assert.equal(span.attributes!["pulserill.capture_reason"], "sampled");
      assert.equal(span.attributes!["pulserill.boundary"], "public");
    }
    assert.equal(wire[0].spans![0].attributes!["pulserill.job.attempt"], 1);
    assert.equal(wire[3].spans![0].attributes!["pulserill.job.attempt"], 2);
  } finally {
    await client.shutdown();
  }
});

test("capture reasons distinguish ordinary, diagnostic, bounded error and slow evidence", async () => {
  const wall = Date.now();
  let sampling: object = {
    revision: 1,
    ordinaryRate: 0.01,
    diagnosticRate: 0.05,
    expiresAt: wall + 60000,
    serverTime: wall,
    maxDurationSeconds: 900,
  };
  const { client, packets } = recording(
    { sampleRate: 0.01, diagnosticSampleRate: 0.05 },
    () => ({ sampling }),
  );
  try {
    await negotiate(client);
    // Root decisions are a deterministic function of the trace id: ordinary
    // at the ordinary rate, "diagnostic" only within the diagnostic rate.
    for (let i = 0; i < 2000; i++)
      await client.span("queue.process", "worker", async () =>
        client.span("queue.process", "internal", async () => 0),
      );
    await client.flush();
    const sampled = packets.flatMap((p) => p.spans ?? []);
    const roots = sampled.filter((s) => s.kind === "consumer");
    for (const root of roots) {
      assert.ok(sampledByRatio(root.traceId, 0.05));
      assert.equal(
        root.attributes!["pulserill.capture_reason"],
        sampledByRatio(root.traceId, 0.01) ? "sampled" : "diagnostic",
      );
      // A descendant follows its root's decision and reason.
      const children = sampled.filter((s) => s.parentId === root.spanId);
      assert.equal(children.length, 1);
      assert.equal(
        children[0].attributes!["pulserill.capture_reason"],
        root.attributes!["pulserill.capture_reason"],
      );
    }
    assert.equal(sampled.length, roots.length * 2);
    const reasons = new Set(
      roots.map((s) => s.attributes!["pulserill.capture_reason"]),
    );
    assert.deepEqual([...reasons].sort(), ["diagnostic", "sampled"]);
    // With sampling off, failures and slow work are bounded diagnostic evidence.
    sampling = { ...sampling, revision: 2, ordinaryRate: 0, diagnosticRate: null, expiresAt: null };
    await negotiate(client);
    const before = packets.length;
    await assert.rejects(
      client.span("queue.process", "worker", async () => {
        throw Error("PRIVATE_ERROR");
      }),
    );
    let clock = 100;
    mock.method(performance, "now", () => clock);
    await client.span("queue.process", "worker", async () => {
      clock += 1100;
    });
    mock.restoreAll();
    await client.flush();
    const evidence = packets
      .slice(before)
      .flatMap((p) => p.spans ?? [])
      .map((s) => s.attributes!["pulserill.capture_reason"]);
    assert.deepEqual(evidence, ["error", "slow"]);
    assert.ok(!JSON.stringify(packets).includes("PRIVATE_ERROR"));
  } finally {
    mock.restoreAll();
    await client.shutdown();
  }
});

function jobFixture() {
  const f = fixture();
  f.store.register({
    ...f.scope,
    service: "worker",
    type: "worker",
    displayName: "Scheduled work",
    metricNames: [
      "queue.started",
      "queue.processed",
      "queue.failed",
      "queue.processing_duration",
      "queue.queue_wait",
      "queue.retry_delay",
      "queue.producer_age",
      "queue.retries",
      "queue.clock_skew",
      "queue.observation_dropped",
    ],
    labels: { engine: [queue.engine], queue: [queue.queue] },
    expectedCadenceSeconds: 60,
    dependencies: [],
    queues: [
      {
        ...queue,
        displayName: "Notification due jobs",
        role: "consumer",
        capabilities: [],
        metrics: [],
      },
    ],
  });
  const worker = f.store.issue({
    role: "ingest",
    owner: "tests",
    scopes: [f.scope],
    service: "worker",
  });
  return { ...f, worker };
}

test("real SDK/HTTP job tracing distinguishes retained producer evidence, scopes, history and missing coverage", async () => {
  const f = jobFixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: true,
      logger: false,
    });
  const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 10000);
  const sent: Packet[] = [];
  const client = new MonitorClient({
    ...source,
    endpoint,
    token: f.worker.token,
    transport: async (url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return fetch(url, init);
    },
  });
  const sender = new MessageTraceTrust(
      { ...source, service: "api" },
      { destinations: [{ ...queue, service: "worker", key: "k".repeat(64) }] },
    ),
    trust = new MessageTraceTrust(source, {
      peers: [{ ...queue, service: "api", key: "k".repeat(64) }],
    });
  const producerTrace = "a".repeat(32),
    producerSpan = "b".repeat(16),
    metadata = sender.sign(
      queue,
      "worker",
      `00-${producerTrace}-${producerSpan}-01`,
    )!;
  const headers = { authorization: "Bearer " + f.read.token };
  const query = new URLSearchParams({
    ...f.scope,
    service: "worker",
    captureReason: "sampled",
  });
  try {
    await negotiate(client);
    const stream = await fetch(
      `${endpoint}/v1/stream?${new URLSearchParams(f.scope)}`,
      { headers, signal: controller.signal },
    );
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader(),
      decoder = new TextDecoder();
    assert.match(
      decoder.decode((await reader.read()).value),
      /event: snapshot/,
    );
    await jobRunner(client, queue, { trust })(async () => "owner", {
      attempt: 2,
      metadata,
      retryDelayMs: 40,
      eligibleAt: Date.now() - 30,
    });
    await client.flush();
    assert.match(decoder.decode((await reader.read()).value), /event: change/);
    // The SDK reports the verified producer as a link and the owner-known job
    // facts as attributes of a consumer span in a new trace.
    const [reported] = sent.flatMap((packet) => packet.spans ?? []);
    assert.equal(reported.kind, "consumer");
    assert.notEqual(reported.traceId, producerTrace);
    assert.equal(reported.parentId, undefined);
    assert.deepEqual(reported.links, [
      {
        traceId: producerTrace,
        spanId: producerSpan,
        attributes: { "service.name": "api" },
      },
    ]);
    assert.equal(reported.attributes!["pulserill.job.attempt"], 2);
    assert.equal(reported.attributes!["pulserill.job.retry_delay_ms"], 40);
    assert.equal(reported.attributes!["messaging.destination.name"], queue.queue);
    const search = await monitor.app.inject({
      url: `/v1/traces?${query}`,
      headers,
    });
    assert.equal(search.statusCode, 200, search.body);
    const trace = search.json().data[0].id;
    assert.equal(trace, reported.traceId);
    // The collector derives the engine and queue labels from the v2
    // semantic-convention attributes, so the engine/queue filters find it.
    assert.deepEqual(
      (
        await monitor.app.inject({
          url: `/v1/traces?${new URLSearchParams({ ...Object.fromEntries(query), engine: queue.engine, queue: queue.queue })}`,
          headers,
        })
      )
        .json()
        .data.map((row: { id: string }) => row.id),
      [trace],
    );
    const detail = async () =>
      (
        await monitor.app.inject({
          url: `/v1/traces/${trace}?${new URLSearchParams(f.scope)}`,
          headers,
        })
      ).json().data;
    let result = await detail();
    assert.equal(result.coverage, "retained_only");
    assert.equal(
      result.partial,
      false,
      "Missing producer is not a missing parent",
    );
    assert.equal(result.spans[0].kind, "worker");
    assert.equal(result.spans[0].boundary, "internal");
    assert.equal(result.spans[0].captureReason, "sampled");
    assert.deepEqual(result.spans[0].producerLink, {
      traceId: producerTrace,
      spanId: producerSpan,
      service: "api",
      evidence: "source_reported",
      retained: false,
    });
    assert.equal(result.spans[0].job.attempt, 2);
    assert.equal(result.spans[0].attributes.queue, queue.queue);
    const producer = {
      ...metricBatch(),
      spans: [
        {
          traceId: producerTrace,
          spanId: producerSpan,
          name: "http.request",
          kind: "server" as const,
          start: Date.now() - 100,
          durationMs: 1,
          attributes: {},
        },
      ],
    };
    f.store.register({
      ...f.scope,
      app: "hotel",
      service: "api",
      type: "api",
      displayName: "Another application",
      metricNames: [],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const other = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [{ ...f.scope, app: "hotel" }],
      service: "api",
    });
    f.store.ingestTraces(
      { ...producer, app: "hotel" },
      f.store.authenticate("Bearer " + other.token),
    );
    // Another application's span with the same ids is not this producer.
    assert.equal((await detail()).spans[0].producerLink.retained, false);
    f.store.ingestTraces(producer, f.credential);
    result = await detail();
    assert.equal(result.spans[0].producerLink.retained, true);
    const history = await monitor.app.inject({
      url: `/v1/metrics?${new URLSearchParams({ ...f.scope, service: "worker", engine: queue.engine, queue: queue.queue, metric: "queue.processed" })}`,
      headers,
    });
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.json().data.points[0].value, 1);
    const denied = await monitor.app.inject({
      url: `/v1/traces/${trace}?app=hotel&environment=test`,
      headers,
    });
    assert.equal(denied.statusCode, 403);
    query.set("captureReason", "error");
    assert.deepEqual(
      (await monitor.app.inject({ url: `/v1/traces?${query}`, headers })).json()
        .data,
      [],
    );
    query.set("captureReason", "private-value");
    assert.equal(
      (await monitor.app.inject({ url: `/v1/traces?${query}`, headers }))
        .statusCode,
      400,
    );
    f.store.revoke(f.read.id);
    monitor.publish("heartbeat");
    // Drain any already-sent committed changes, then prove immediate authority revalidation closes the stream.
    let ended = false;
    for (let i = 0; i < 10 && !ended; i++) ended = (await reader.read()).done;
    assert.equal(ended, true);
  } finally {
    clearTimeout(timer);
    controller.abort();
    mock.restoreAll();
    await client.shutdown();
    await monitor.close();
    f.destroy();
  }
});

test("collector rejects invalid job/producer provenance atomically and capture filters match one retained span", async () => {
  const f = jobFixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const { metrics: _metrics, ...base } = metricBatch();
  const batch: TracesBatch = {
    ...base,
    service: "worker",
    spans: [
      {
        traceId: "1".repeat(32),
        spanId: "2".repeat(16),
        name: "queue.process",
        kind: "worker",
        start: Date.now() - 100,
        durationMs: 1,
        attributes: queue,
        captureReason: "error",
        boundary: "internal",
        link: "a".repeat(32),
        producer: {
          traceId: "a".repeat(32),
          spanId: "b".repeat(16),
          service: "api",
        },
        job: { attempt: 2 },
      },
    ],
  };
  const ingest = { authorization: "Bearer " + f.worker.token },
    read = { authorization: "Bearer " + f.read.token };
  try {
    for (const patch of [
      { kind: "server" },
      { parentId: "c".repeat(16) },
      { attributes: {} },
      { link: "f".repeat(32) },
      { boundary: "public" },
      { producer: { ...batch.spans[0].producer, service: "foreign-service" } },
      { producer: { ...batch.spans[0].producer, verified: true } },
      { job: { attempt: 0 } },
      { job: { retryDelayMs: 604800001 } },
      { job: { jobId: "private" } },
    ]) {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/traces",
        headers: ingest,
        payload: { ...batch, spans: [{ ...batch.spans[0], ...patch }] },
      });
      assert.ok([400, 422].includes(response.statusCode), response.body);
      assert.equal(
        f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!
          .count,
        0,
      );
      assert.equal(
        f.store.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM receipts",
        )!.count,
        0,
      );
    }
    const accepted = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/traces",
      headers: ingest,
      payload: batch,
    });
    assert.equal(accepted.statusCode, 200, accepted.body);
    f.store.ingestTraces(
      {
        ...batch,
        sequence: 2,
        spans: [
          {
            ...batch.spans[0],
            spanId: "3".repeat(16),
            kind: "internal",
            captureReason: "sampled",
            job: undefined,
            producer: undefined,
            link: undefined,
            attributes: {},
          },
        ],
      },
      f.store.authenticate("Bearer " + f.worker.token),
    );
    const query = new URLSearchParams({
      ...f.scope,
      queue: queue.queue,
      captureReason: "sampled",
    });
    assert.deepEqual(
      (
        await monitor.app.inject({ url: `/v1/traces?${query}`, headers: read })
      ).json().data,
      [],
    );
    query.set("captureReason", "error");
    const found = await monitor.app.inject({
      url: `/v1/traces?${query}`,
      headers: read,
    });
    assert.equal(found.json().data[0].spans, 2);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("real collector accepts a sampled trace larger than its span limit without a 413 or a drop", async () => {
  // Pin the collector's per-trace limit below the 101-span trace so the SDK's
  // budget, not the (now much larger) default, decides what is retained.
  const f = fixture({ NODE_ENV: "test", HM_MAX_SPANS: "64" }),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const client = new MonitorClient({
      app: "restaurant",
      environment: "test",
      service: "api",
      instance: "api-1",
      endpoint,
      token: f.ingest.token,
      sampleRate: 1,
      timers: false,
    });
    client.heartbeat("Healthy", "connected");
    await client.flush();
    let traceId = "";
    // The acknowledgment applies the collector's ordinary rate (0.01) to new
    // roots, decided by trace id: run roots until one is sampled. Unsampled
    // roots keep their 100 children unsampled and send nothing.
    for (let attempt = 0; !traceId && attempt < 20000; attempt++)
      await client.span(
        "worker.run",
        "internal",
        async () => {
          const root = traceStorage.getStore();
          if (root) traceId = root.traceId;
          for (let i = 0; i < 100; i++)
            await client.span("internal.operation", "internal", async () => {});
        },
        { root: true },
      );
    assert.ok(traceId);
    await client.flush();
    await client.flush();
    assert.deepEqual(
      {
        dropped: client.stats().dropped,
        flushFailures: client.stats().flushFailures,
        pending: client.stats().pending,
      },
      { dropped: 0, flushFailures: 0, pending: 0 },
    );
    // The collector's advertised limit bounds the trace; the rest is counted.
    assert.equal(client.stats().traceBudgetDropped, 101 - f.config.maxSpans);
    const detail = await monitor.app.inject({
      url: `/v1/traces/${traceId}?${new URLSearchParams(f.scope)}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().data.spans.length, f.config.maxSpans);
    await client.shutdown();
    assert.equal(client.stats().shutdown?.state, "drained");
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a job continuing W3C metadata also links the producer context (#174)", async () => {
  const { client, packets } = recording({ sampleRate: 1 });
  const parent = "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01";
  try {
    await jobRunner(client, queue)(async () => "ok", {
      metadata: { traceparent: parent, tracestate: "v=1" },
    });
    await client.flush();
    const [span] = packets.flatMap((p) => p.spans ?? []);
    assert.equal(span.parentId, "b".repeat(16));
    assert.deepEqual(span.links, [
      { traceId: "a".repeat(32), spanId: "b".repeat(16), traceState: "v=1" },
    ]);
  } finally {
    await client.shutdown();
  }
});

test("diagnostic-window roots are subject to maxTracesPerSecond", async (t) => {
  t.mock.method(performance, "now", () => 10000);
  const wall = Date.now();
  const { client, packets } = recording(
    { sampleRate: 0, diagnosticSampleRate: 1, maxTracesPerSecond: 3 },
    () => ({
      sampling: {
        revision: 1,
        ordinaryRate: 0,
        diagnosticRate: 1,
        expiresAt: wall + 60000,
        serverTime: wall,
        maxDurationSeconds: 900,
      },
    }),
  );
  try {
    await negotiate(client);
    assert.equal(client.samplingSnapshot().appliedRate, 1);
    for (let i = 0; i < 10; i++)
      await client.span("queue.process", "worker", async () => 0);
    await client.flush();
    const roots = packets.flatMap((p) => p.spans ?? []);
    assert.equal(roots.length, 3);
    for (const root of roots)
      assert.equal(root.attributes!["pulserill.capture_reason"], "diagnostic");
    assert.equal(client.stats().rootCapDropped, 7);
  } finally {
    await client.shutdown();
  }
});
