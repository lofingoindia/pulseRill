import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MonitorClient } from "../sdk/index.js";

const options = {
  endpoint: "http://127.0.0.1:4187",
  token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
  app: "restaurant",
  environment: "test",
  service: "api",
  instance: "node-1",
  timers: false,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

test("shutdown drains metrics, retained traces and queue observations behind an active flush", async () => {
  const entered = deferred<void>(),
    response = deferred<Response>();
  const packets: { kind: string; body: Record<string, any> }[] = [];
  const client = new MonitorClient({
    ...options,
    transport: async (url, init) => {
      packets.push({
        kind: String(url).split("/").at(-1)!,
        body: JSON.parse(init!.body as string),
      });
      if (packets.length === 1) {
        entered.resolve();
        return response.promise;
      }
      return new Response(null, { status: 200 });
    },
  });
  client.record("http.requests", 1);
  const first = client.flush();
  await entered.promise;
  client.record("http.requests", 2);
  await assert.rejects(
    client.span("late-operation", "internal", async () => {
      throw Error("controlled failure");
    }),
  );
  client.queueObservation({
    engine: "redis",
    queue: "jobs",
    observedAt: Date.now(),
    capabilities: [
      {
        name: "waiting",
        state: "available",
        source: "queue",
        value: 3,
        unit: "count",
      },
    ],
  });
  const shutdown = client.shutdown();
  response.resolve(new Response(null, { status: 200 }));
  await Promise.all([first, shutdown]);
  assert.deepEqual(
    packets
      .filter((p) => p.kind === "metrics")
      .flatMap((p) => p.body.metrics)
      .filter((m) => m.name === "http.requests")
      .map((m) => m.value),
    [1, 2],
  );
  assert.equal(
    packets.filter((p) => p.kind === "traces").flatMap((p) => p.body.spans)
      .length,
    1,
  );
  assert.equal(
    packets.filter((p) => p.kind === "queues").flatMap((p) => p.body.queues)
      .length,
    1,
  );
  assert.equal(client.stats().pending, 0);
  assert.equal(client.stats().series, 0);
  assert.equal(client.stats().spans, 0);
  assert.equal(client.stats().queueSnapshots, 0);
});

test("shutdown shares one global deadline with an active flush and its final drain", async (t) => {
  const base = Date.now();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: base });
  t.mock.method(performance, "now", () => Date.now() - base);
  const firstEntered = deferred<void>(),
    secondEntered = deferred<void>(),
    firstResponse = deferred<Response>(),
    secondResponse = deferred<Response>();
  let calls = 0,
    signal: AbortSignal | undefined;
  const client = new MonitorClient({
    ...options,
    timeoutMs: 5000,
    transport: async (_url, init) => {
      calls++;
      if (calls === 1) {
        firstEntered.resolve();
        return firstResponse.promise;
      }
      signal = init!.signal as AbortSignal;
      secondEntered.resolve();
      return secondResponse.promise; // Deliberately ignores abort.
    },
  });
  client.record("http.requests", 1);
  const flush = client.flush();
  await firstEntered.promise;
  client.record("http.requests", 2);
  const shutdown = client.shutdown();
  let finished = false;
  void shutdown.then(() => {
    finished = true;
  });
  await nextTurn();
  t.mock.timers.tick(3500);
  firstResponse.resolve(new Response(null, { status: 200 }));
  await secondEntered.promise;
  t.mock.timers.tick(1499);
  await nextTurn();
  assert.equal(finished, false);
  t.mock.timers.tick(1);
  await Promise.all([flush, shutdown]);
  assert.equal(Date.now() - base, 5000);
  assert.equal(signal?.aborted, true);
  assert.equal(calls, 2);
  assert.equal(client.stats().series, 0);
  assert.deepEqual(client.stats().shutdown, {
    state: "incomplete",
    pendingPackets: 1,
    unconfirmedPackets: 1,
    droppedDuringShutdown: 0,
    deadlineReached: true,
    transportBusy: true,
  });
  await client.flush();
  assert.equal(
    calls,
    2,
    "closed client cannot accumulate abandoned transports",
  );
  secondResponse.resolve(new Response(null, { status: 200 }));
  await nextTurn();
  assert.equal(
    client.stats().pending,
    1,
    "late acknowledgment cannot retroactively claim delivery",
  );
});

test("shutdown honors cooldown and retries the exact immutable packet before newer metrics", async (t) => {
  const base = Date.now();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: base });
  t.mock.method(performance, "now", () => Date.now() - base);
  t.mock.method(Math, "random", () => 0);
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      return new Response(null, { status: packets.length === 1 ? 503 : 200 });
    },
  });
  client.record("http.requests", 1);
  await client.flush();
  // Ordinary recovery now preserves the 15-second export cadence. Enter
  // shutdown with 500ms of that existing cooldown remaining, within its 5s cap.
  t.mock.timers.tick(14500);
  client.record("http.requests", 2);
  const shutdown = client.shutdown();
  await nextTurn();
  t.mock.timers.tick(499);
  await nextTurn();
  assert.equal(packets.length, 1);
  t.mock.timers.tick(1);
  await shutdown;
  assert.equal(packets.length, 3);
  assert.equal(packets[0], packets[1]);
  assert.equal(JSON.parse(packets[2]).metrics[0].value, 2);
  assert.equal(client.stats().shutdown?.state, "drained");
  assert.equal(client.stats().shutdown?.pendingPackets, 0);
});

test("unavailable collector ends within the shared deadline and reports the unconfirmed packet without accelerating retries", async (t) => {
  const base = Date.now();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: base });
  t.mock.method(performance, "now", () => Date.now() - base);
  t.mock.method(Math, "random", () => 0);
  const packets: string[] = [];
  const client = new MonitorClient({
    ...options,
    transport: async (_url, init) => {
      packets.push(init!.body as string);
      throw Error("controlled unavailable transport");
    },
  });
  client.heartbeat("Healthy", "process_alive");
  const shutdown = client.shutdown();
  await nextTurn();
  for (const step of [500, 1000, 2000]) {
    t.mock.timers.tick(step);
    await nextTurn();
  }
  await shutdown;
  assert.equal(packets.length, 1);
  assert.equal(new Set(packets).size, 1);
  assert.ok(Date.now() - base <= 5000);
  assert.equal(client.stats().shutdown?.state, "incomplete");
  assert.equal(client.stats().shutdown?.droppedDuringShutdown, 0);
  assert.equal(client.stats().shutdown?.unconfirmedPackets, 1);
  assert.equal(client.stats().pending, 1);
});

test("business work completing after shutdown preserves its result without reopening telemetry buffers", async () => {
  const work = deferred<number>();
  const client = new MonitorClient({
    ...options,
    transport: async () => new Response(null, { status: 200 }),
  });
  const operation = client.span(
    "late-completion",
    "internal",
    async () => work.promise,
  );
  await client.shutdown();
  work.resolve(17);
  assert.equal(await operation, 17);
  assert.equal(client.stats().spans, 0);
  assert.equal(client.stats().series, 0);
  assert.equal(client.stats().transportBusy, false);
});

test("concurrent shutdown callers await the same complete drain", async () => {
  const entered = deferred<void>(),
    response = deferred<Response>();
  const client = new MonitorClient({
    ...options,
    transport: async () => {
      entered.resolve();
      return response.promise;
    },
  });
  client.record("http.requests", 1);
  const flush = client.flush();
  await entered.promise;
  const first = client.shutdown(),
    second = client.shutdown();
  try {
    assert.equal(first, second, "all callers must share shutdown completion");
  } finally {
    response.resolve(new Response(null, { status: 200 }));
    await Promise.all([flush, first, second]);
  }
});
