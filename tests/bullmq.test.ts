import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { MonitorClient, parseTraceparent } from "../sdk/index.js";
import { MessageTraceTrust } from "../sdk/message-trace.js";
import { rabbitmqAdapter } from "../sdk/rabbitmq.js";
import {
  bullmqProducer,
  bullmqProcessor,
  bullmqWorker,
  bullmqAdapter,
  type BullJob,
} from "../sdk/bullmq.js";

const identity = { engine: "bullmq" as const, queue: "orders" };
function capture(service = "api", sampleRate = 0) {
  const packets: {
    metrics?: { name: string; value?: number; count?: number; sum?: number }[];
    // Protocol v2 spans.
    spans?: {
      traceId: string;
      spanId: string;
      parentId?: string;
      name: string;
      kind: string;
      attributes: Record<string, unknown>;
      links?: {
        traceId: string;
        spanId: string;
        attributes?: Record<string, unknown>;
      }[];
    }[];
  }[] = [];
  const client = new MonitorClient({
    app: "restaurant",
    environment: "test",
    service,
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
    timers: false,
    sampleRate,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    },
  });
  const metrics = async () => {
    await client.flush();
    return Object.fromEntries(
      packets
        .flatMap((packet) => packet.metrics ?? [])
        .map((metric) => [metric.name, metric]),
    );
  };
  return { client, packets, metrics };
}
test("BullMQ submission preserves data/options/result/errors and monitoring failure never duplicates work", async (context) => {
  const f = capture(),
    data = Object.freeze({ private: "NEVER-EXPORTED" }),
    options = Object.freeze({ delay: 10 }),
    result = {},
    failure = {};
  let calls = 0,
    reject = false;
  const seen: unknown[] = [];
  const queue = {
    async add(
      _name: string,
      actual: unknown,
      metadata?: { telemetry?: { metadata?: string }; delay?: number },
    ) {
      calls++;
      assert.equal(actual, data);
      seen.push(metadata);
      if (reject) throw failure;
      return result;
    },
  };
  const producer = bullmqProducer(f.client, queue, identity);
  try {
    context.mock.method(
      f.client,
      "span",
      async (_name: string, _kind: string, work: () => Promise<unknown>) => {
        await work();
        throw Error("monitor failure");
      },
    );
    assert.equal(
      await producer.add("unreviewed-job-id-like-name", data, options),
      result,
    );
    reject = true;
    await assert.rejects(
      producer.add("orders", data, options),
      (error) => error === failure,
    );
    assert.equal(calls, 2);
    // Options are copied, never mutated: the caller's fields are kept and only
    // W3C context is added in bullmq-otel's carrier (not-sampled at rate 0).
    for (const actual of seen) {
      const { telemetry, ...rest } = actual as {
        telemetry: { metadata: string };
      };
      assert.notEqual(actual, options);
      assert.deepEqual(rest, options);
      const carrier = JSON.parse(telemetry.metadata);
      assert.deepEqual(Object.keys(carrier), ["traceparent"]);
      assert.equal(parseTraceparent(carrier.traceparent)?.sampled, false);
    }
    assert.equal(Object.hasOwn(options, "telemetry"), false);
    // propagate: false hands the owner's exact options through.
    reject = false;
    await bullmqProducer(f.client, queue, identity, { propagate: false }).add(
      "orders",
      data,
      options,
    );
    assert.equal(seen.at(-1), options);
    assert.equal(calls, 3);
    const metrics = await f.metrics();
    assert.equal(metrics["queue.published"].value, 2);
    assert.equal(metrics["queue.publish_failed"].value, 1);
    assert.equal(JSON.stringify(f.packets).includes("NEVER-EXPORTED"), false);
  } finally {
    await f.client.shutdown();
  }
});
test("BullMQ signed context uses an explicit metadata boundary, never data or an existing telemetry codec", async () => {
  // The producer samples its roots, so there is a sampled context to sign.
  const producer = capture("api", 1),
    consumer = capture("worker", 0.1),
    key = "k".repeat(64);
  const trust = new MessageTraceTrust(producer.client.options, {
    destinations: [{ ...identity, service: "worker", key }],
  });
  const peer = new MessageTraceTrust(consumer.client.options, {
    peers: [{ ...identity, service: "api", key }],
  });
  const data = Object.freeze({ original: true }),
    original = Object.freeze({ delay: 100 });
  let received:
    | {
        telemetry?: { metadata?: string; omitContext?: boolean };
        delay?: number;
      }
    | undefined;
  const queue = {
    async add(_name: string, actual: unknown, options?: typeof received) {
      assert.equal(actual, data);
      received = options;
      return {};
    },
  };
  const submit = bullmqProducer(producer.client, queue, identity, {
    trust,
    destinationService: "worker",
    messageMetadata: true,
  });
  const process = bullmqProcessor(
    consumer.client,
    identity,
    async (job: BullJob) => job,
    { trust: peer },
  );
  try {
    producer.client.heartbeat("Healthy", "connected");
    consumer.client.heartbeat("Healthy", "connected");
    await producer.client.flush();
    await consumer.client.flush();
    await producer.client.span(
      "http.request",
      "server",
      () => submit.add("orders", data, original),
      { root: true },
    );
    assert.notEqual(received, original);
    assert.equal(received?.delay, 100);
    assert.equal(Object.hasOwn(original, "telemetry"), false);
    const job = { name: "orders", opts: received! };
    assert.equal(await process(job), job);
    assert.equal(await process(job), job);
    await producer.client.flush();
    await consumer.client.flush();
    const roots = consumer.packets.flatMap((packet) => packet.spans ?? []);
    assert.equal(roots.length, 2);
    assert.notEqual(roots[0].traceId, roots[1].traceId);
    assert.equal(roots[0].kind, "consumer");
    assert.equal(roots[0].attributes["pulserill.boundary"], "internal");
    assert.equal(roots[0].parentId, undefined);
    // Each verified delivery starts a new trace linked to the actual publish span.
    const publish = producer.packets
      .flatMap((packet) => packet.spans ?? [])
      .find((span) => span.name === "publish orders")!;
    assert.equal(publish.kind, "producer");
    // OpenTelemetry messaging: `{operation} {destination}`, send then process.
    assert.deepEqual(
      [publish, roots[0]].map((span) => [
        span.name,
        span.attributes["messaging.system.name"],
        span.attributes["messaging.operation.type"],
        span.attributes["messaging.operation.name"],
        span.attributes["messaging.destination.name"],
      ]),
      [
        ["publish orders", "bullmq", "send", "publish", "orders"],
        ["process orders", "bullmq", "process", "process", "orders"],
      ],
    );
    assert.deepEqual(roots[0].links, [
      {
        traceId: publish.traceId,
        spanId: publish.spanId,
        attributes: { "service.name": "api" },
      },
    ]);
    assert.deepEqual(roots[0].links, roots[1].links);
    const external = { telemetry: { metadata: "owner-codec" } };
    await submit.add("orders", data, external);
    assert.equal(received, external);
    const optedOut = { telemetry: { omitContext: true } };
    await submit.add("orders", data, optedOut);
    assert.equal(received, optedOut);
    const inherited = bullmqProducer(
      producer.client,
      {
        ...queue,
        opts: {
          defaultJobOptions: { telemetry: { metadata: "owner-default-codec" } },
        },
      },
      identity,
      { trust, destinationService: "worker", messageMetadata: true },
    );
    await inherited.add("orders", data, original);
    assert.equal(received, original);
    assert.throws(() =>
      bullmqProducer(
        producer.client,
        { ...queue, opts: { telemetry: {} } },
        identity,
        { messageMetadata: true },
      ),
    );
  } finally {
    await producer.client.shutdown();
    await consumer.client.shutdown();
  }
});
test("BullMQ processor preserves receiver/token/signal and malformed telemetry or timing cannot interrupt work", async (context) => {
  const f = capture("worker"),
    receiver = {},
    token = "owner-token",
    signal = new AbortController().signal,
    failure = {};
  let calls = 0;
  const processor = bullmqProcessor(
    f.client,
    identity,
    async function (
      this: unknown,
      job: BullJob,
      actual: string,
      abort: AbortSignal,
    ) {
      assert.equal(this, receiver);
      assert.equal(actual, token);
      assert.equal(abort, signal);
      calls++;
      if (calls === 2) throw failure;
      return job;
    },
    {
      eligibleAt: () => {
        throw Error("monitor timing failure");
      },
    },
  );
  const job = {
    name: "private-family",
    opts: { telemetry: { metadata: "health-monitor-message-v1:INVALID" } },
  };
  try {
    context.mock.method(f.client, "span", () => {
      throw Error("monitor failed before work");
    });
    assert.equal(await processor.call(receiver, job, token, signal), job);
    await assert.rejects(
      processor.call(receiver, job, token, signal),
      (error) => error === failure,
    );
    assert.equal(calls, 2);
  } finally {
    await f.client.shutdown();
  }
});
test("BullMQ passive lifecycle observes bounded attempts, progress, real terminal metadata and disposal", async () => {
  const f = capture("worker"),
    worker = new EventEmitter(),
    owner = () => {};
  worker.on("error", owner);
  worker.on("active", owner);
  const observer = bullmqWorker(f.client, worker, identity, {
    fromStart: true,
    maxTracked: 1,
  });
  const first = { name: "orders", opts: {}, attemptsMade: 1, delay: 250 },
    second = { name: "orders", opts: {}, finishedOn: Date.now() };
  try {
    worker.emit("ready");
    worker.emit("active", first, "waiting");
    worker.emit("active", second, "waiting");
    assert.equal(observer.tracked(), 1);
    worker.emit("progress", first, { private: "NEVER-EXPORTED" });
    worker.emit("progress", first, 25);
    worker.emit("failed", first, Error("NEVER-EXPORTED"), "active");
    worker.emit("failed", second, Error("NEVER-EXPORTED"), "active");
    worker.emit("stalled", "NEVER-EXPORTED", "active");
    assert.equal(observer.tracked(), 0);
    worker.emit("active", second, "waiting");
    worker.emit("completed", second, { private: "NEVER-EXPORTED" }, "active");
    const metrics = await f.metrics();
    assert.equal(metrics["queue.started"].value, 3);
    assert.equal(metrics["queue.processed"].value, 1);
    assert.equal(metrics["queue.failed"].value, 2);
    assert.equal(metrics["queue.retries"].value, 1);
    assert.equal(metrics["queue.terminal"].value, 1);
    assert.equal(metrics["queue.stalled"].value, 1);
    assert.equal(metrics["queue.last_progress"].value, 25);
    assert.equal(metrics["queue.progress_events"].value, 2);
    assert.equal(JSON.stringify(f.packets).includes("NEVER-EXPORTED"), false);
  } finally {
    observer.dispose();
    observer.dispose();
    assert.equal(worker.listenerCount("active"), 1);
    assert.equal(worker.listenerCount("error"), 1);
    await f.client.shutdown();
  }
});
test("BullMQ worker instrumentation never suppresses an unhandled owner error", async () => {
  const f = capture("worker"),
    unhandled = new EventEmitter(),
    owner = () => {},
    failure = Error("owner failure");
  const noHandler = bullmqWorker(f.client, unhandled, identity);
  assert.equal(unhandled.listenerCount("error"), 0);
  assert.throws(
    () => unhandled.emit("error", failure),
    (error) => error === failure,
  );
  noHandler.dispose();
  const worker = new EventEmitter();
  worker.on("error", owner);
  const observer = bullmqWorker(f.client, worker, identity);
  worker.removeListener("error", owner);
  assert.throws(
    () => worker.emit("error", failure),
    (error) => error === failure,
  );
  observer.dispose();
  await f.client.shutdown();
});
test("BullMQ owner eligibility separates intentional delay from queue wait and rejects clock skew", async () => {
  const f = capture("worker");
  const processor = bullmqProcessor(f.client, identity, async () => true, {
    eligibleAt: (job: BullJob & { eligible: number }) => job.eligible,
  });
  try {
    await processor({ name: "orders", opts: {}, eligible: Date.now() - 50 });
    await processor({ name: "orders", opts: {}, eligible: Date.now() + 50000 });
    const metrics = await f.metrics();
    assert.equal(metrics["queue.queue_wait"].count, 1);
    assert.ok(metrics["queue.queue_wait"].sum! < 500);
    assert.equal(metrics["queue.clock_skew"].value, 1);
  } finally {
    await f.client.shutdown();
  }
});
test("BullMQ snapshots use existing bounded counts, explicit paused depth and opt-in one-bucket metrics", async () => {
  const requests: string[] = [];
  const queue = {
    async getJobCounts(...states: string[]) {
      requests.push(states.join(","));
      return Object.fromEntries(
        states.map((state) => [state, state === "active" ? 2 : 0]),
      );
    },
    async isPaused() {
      requests.push("paused");
      return true;
    },
    getBackend() {
      return {
        async getCounts(states: string[]) {
          assert.deepEqual(states, ["paused"]);
          requests.push("paused-count");
          return [4];
        },
      };
    },
    async getMetrics(
      state: "completed" | "failed",
      start: number,
      end: number,
    ) {
      assert.equal(start, 0);
      assert.equal(end, 0);
      requests.push(state);
      return { meta: { count: 10 } };
    },
  };
  const probe = bullmqAdapter(queue, identity, { metricsConfigured: true });
  const first = await probe();
  assert.equal(first, await probe());
  assert.equal(requests.length, 5);
  assert.equal(
    first.queue.capabilities.find((value) => value.name === "paused_waiting")
      ?.value,
    4,
  );
  assert.equal(
    first.queue.capabilities.find(
      (value) => value.name === "oldest_eligible_age",
    )?.state,
    "unsupported",
  );
  assert.equal(requests[0].includes("stalled"), false);
});
test("queue probes keep their interval when the wall clock steps back", async (t) => {
  let wall = Date.now(),
    clock = 5000,
    counted = 0,
    read = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => clock);
  const bull = bullmqAdapter({ getJobCounts: async () => (counted++, {}) }, identity);
  const rabbit = rabbitmqAdapter({
    metricsUrl: "http://127.0.0.1:1",
    transport: async () => (read++, new Response("")),
  });
  for (const expected of [1, 1, 2]) {
    await bull();
    await rabbit();
    assert.deepEqual([counted, read], [expected, expected]);
    wall -= 1800000;
    clock += 15000;
  }
});
test("BullMQ v6 meta pause includes native wait and prioritized depth without rewriting raw waiting", async () => {
  const probe = bullmqAdapter(
    {
      getJobCounts: async () => ({ waiting: 3, prioritized: 2 }),
      isPaused: async () => true,
      getBackend: () => ({ getCounts: async () => [0] }),
    },
    identity,
  );
  const snapshot = await probe();
  assert.equal(
    snapshot.queue.capabilities.find((c) => c.name === "paused_waiting")?.value,
    5,
  );
  assert.equal(
    snapshot.queue.capabilities.find((c) => c.name === "waiting")?.value,
    3,
  );
});
test("BullMQ ignored cancellation retains one underlying getter and cannot fabricate an outage", async () => {
  let calls = 0;
  const probe = bullmqAdapter(
    {
      getJobCounts: async () => {
        calls++;
        return new Promise<Record<string, number>>(() => {});
      },
    },
    identity,
    { timeoutMs: 100 },
  );
  assert.equal((await probe()).reason, "probe_timeout");
  for (let index = 0; index < 20; index++)
    assert.equal((await probe()).status, "Unknown");
  assert.equal(calls, 1);
  assert.throws(
    () =>
      bullmqAdapter({ getJobCounts: async () => ({}) }, identity, {
        intervalSeconds: 1,
      }),
    /intervalSeconds must be an integer from 30 to 3600/,
  );
});
test("BullMQ worker reports a fixed backoff equal to the job's own delay (#159)", async () => {
  const f = capture("worker"),
    worker = new EventEmitter();
  const observer = bullmqWorker(f.client, worker, identity);
  // Real bullmq 6.3.12, { delay: 200, attempts: 3, backoff: { type: "fixed", delay: 200 } }:
  // each attempt starts with delay 0 (promoted), and failing sets delay to the backoff.
  const opts = { delay: 200, backoff: { type: "fixed", delay: 200 } };
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const job: Record<string, unknown> = { name: "orders", opts, attemptsMade: attempt, delay: 0 };
      worker.emit("active", job, "waiting");
      job.attemptsMade = attempt + 1;
      if (attempt < 2) job.delay = 200;
      else job.finishedOn = 1;
      worker.emit("failed", job, Error("NEVER-EXPORTED"), "active");
    }
    const metrics = await f.metrics();
    assert.equal(metrics["queue.failed"].value, 3);
    assert.equal(metrics["queue.terminal"].value, 1);
    assert.equal(metrics["queue.retry_delay"].count, 2);
    assert.equal(metrics["queue.retry_delay"].sum, 400);
  } finally {
    observer.dispose();
    await f.client.shutdown();
  }
});
test("BullMQ worker reports a retry delay only for a backoff delay, not a delayed job's original delay", async () => {
  const f = capture("worker"),
    worker = new EventEmitter();
  const observer = bullmqWorker(f.client, worker, identity);
  // bullmq keeps job.delay = opts.delay on an immediate retry (no backoff)...
  const immediate = { name: "orders", opts: { delay: 60000 }, attemptsMade: 1, delay: 60000 };
  // ...and overwrites it only with a computed backoff delay.
  const backedOff = {
    name: "orders",
    opts: { delay: 60000, backoff: { type: "fixed", delay: 250 } },
    attemptsMade: 1,
    delay: 250,
  };
  const backoffNotYetApplied = {
    name: "orders",
    opts: { delay: 60000, backoff: { type: "fixed", delay: 250 } },
    attemptsMade: 1,
    delay: 60000,
  };
  try {
    for (const job of [immediate, backedOff, backoffNotYetApplied]) {
      worker.emit("active", job, "waiting");
      worker.emit("failed", job, Error("NEVER-EXPORTED"), "active");
    }
    const metrics = await f.metrics();
    assert.equal(metrics["queue.failed"].value, 3);
    assert.equal(metrics["queue.retry_delay"].count, 1);
    assert.equal(metrics["queue.retry_delay"].sum, 250);
  } finally {
    observer.dispose();
    await f.client.shutdown();
  }
});
test("async retryDelayMs and eligibleAt callbacks never reach the host and count no clock skew (#173)", async () => {
  const f = capture();
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const processor = bullmqProcessor(f.client, identity, async () => "done", {
      retryDelayMs: (async () => {
        throw new Error("retry callback failed");
      }) as never,
      eligibleAt: (async () => {
        throw new Error("eligibility callback failed");
      }) as never,
    });
    assert.equal(await processor({ name: "send", opts: {}, attemptsStarted: 2 } as never), "done");
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    const metrics = await f.metrics();
    assert.equal(metrics["queue.clock_skew"], undefined);
    assert.equal(metrics["queue.retry_delay"], undefined);
  } finally {
    process.off("unhandledRejection", listener);
    await f.client.shutdown();
  }
  assert.deepEqual(unhandled, []);
});
test("BullMQ worker instrumentation never rethrows an error the owner's one-time listener handled", async () => {
  const f = capture("worker"),
    worker = new EventEmitter(),
    handled: Error[] = [],
    failure = Error("connection lost");
  worker.once("error", (error) => handled.push(error));
  const observer = bullmqWorker(f.client, worker, identity);
  try {
    worker.emit("error", failure);
    assert.deepEqual(handled, [failure]);
    assert.equal((await f.metrics())["queue.worker_errors"].value, 1);
  } finally {
    observer.dispose();
    assert.deepEqual(worker.eventNames(), []);
    await f.client.shutdown();
  }
});
