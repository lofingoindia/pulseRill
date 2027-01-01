import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { Agent, request as httpRequest, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import { Worker } from "node:worker_threads";
import { fixture, metricBatch } from "./fixture.js";
import { createStorageRuntime } from "../src/storage-runtime.js";
import { Store } from "../src/store.js";
import { createMonitor } from "../src/server.js";

for (const boundary of ["direct", "worker"] as const) {
  test(`authenticated ${boundary} SSE lifetime is independent of the generic socket idle deadline`, async () => {
    const f = fixture();
    if (boundary === "worker") f.store.close();
    const runtime =
      boundary === "worker"
        ? await createStorageRuntime({
            config: f.config,
            timers: false,
            background: false,
          })
        : await createMonitor({
            config: f.config,
            store: f.store,
            timers: false,
            logger: false,
          });
    const controller = new AbortController();
    try {
      // Also bounds the first answer, which a busy machine can delay.
      runtime.app.server.setTimeout(2000);
      const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(
        endpoint + "/v1/stream?" + new URLSearchParams(f.scope),
        {
          headers: { authorization: "Bearer " + f.read.token },
          signal: controller.signal,
        },
      );
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      assert.match(
        new TextDecoder().decode((await reader.read()).value),
        /event: snapshot/,
      );
      let closed = false;
      const pending = reader.read().then(
        () => {
          closed = true;
        },
        () => {
          closed = true;
        },
      );
      await pause(3000);
      assert.equal(
        closed,
        false,
        "an authenticated bounded SSE stream must survive the ordinary idle timer",
      );
      controller.abort();
      await pending;
      reader.releaseLock();
    } finally {
      controller.abort();
      await runtime.close();
      f.destroy();
    }
  });
}

test(
  "storage worker preserves auth, committed replay, finite queue and recovery during a native stall",
  { timeout: 20000 },
  async () => {
    const f = fixture();
    f.store.close();
    const runtime = await createStorageRuntime({
      config: f.config,
      timers: false,
      background: false,
      mount: {
        module: new URL("./storage-runtime-mount.js", import.meta.url).href,
        options: {},
      },
    });
    try {
      const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const selection = new URLSearchParams(f.scope);
      const read = () =>
        fetch(endpoint + "/v1/settings?" + selection, {
          headers: { authorization: "Bearer " + f.read.token },
        });
      assert.equal(
        (await fetch(endpoint + "/v1/settings?" + selection)).status,
        401,
      );
      const initial = await read();
      assert.equal(initial.status, 200);
      await initial.body?.cancel();
      const packet = metricBatch();
      const headers = {
        authorization: "Bearer " + f.ingest.token,
        "content-type": "application/json",
      };
      const started = performance.now();
      const stalled = fetch(endpoint + "/fixture/commit-stall", {
        method: "POST",
        headers,
        body: JSON.stringify(packet),
      });
      await pause(150);
      // A natively stalled worker still holds its connections, so no other
      // owner in this or any process can take the data directory.
      assert.throws(() => new Store(f.config), /Another collector owns/);
      const liveAt = performance.now();
      const live = await fetch(endpoint + "/healthz");
      assert.equal(live.status, 200);
      await live.body?.cancel();
      assert.ok(
        performance.now() - liveAt < 500,
        "public event loop remains responsive",
      );
      const blockedReads = Array.from({ length: 10 }, read);
      const queuedPressure = (async () => {
        for (let round = 0; round < 3; round++) {
          await pause(350);
          const batch = await Promise.all(Array.from({ length: 16 }, read));
          assert.ok(batch.every((reply) => reply.status === 503));
          await Promise.all(batch.map((reply) => reply.body?.cancel()));
        }
      })();
      queuedPressure.catch(() => {});
      const replies = await Promise.all(blockedReads);
      await queuedPressure;
      const bodies = await Promise.all(replies.map((r) => r.json()));
      assert.ok(replies.every((r) => r.status === 503));
      assert.ok(
        bodies.some((r) => r.error === "storage_not_started"),
        "queued work expires before dispatch",
      );
      assert.ok(
        bodies.some((r) => r.error === "storage_timeout"),
        "database reads have bounded waiting",
      );
      const uncertain = await stalled;
      assert.equal(uncertain.status, 503);
      assert.equal((await uncertain.json()).error, "storage_outcome_unknown");
      assert.ok(
        performance.now() - started < 5500,
        "caller deadline does not wait for the native operation",
      );
      // Commit I/O precedes the injected native stall and has no wall-clock
      // guarantee. Keep the 5s caller assertion above separate from recovery.
      let recovered = await read();
      while (recovered.status !== 200 && performance.now() - started < 10000) {
        await recovered.body?.cancel();
        await pause(100);
        recovered = await read();
      }
      assert.equal(recovered.status, 200);
      await recovered.body?.cancel();
      const replay = await fetch(endpoint + "/v1/ingest/metrics", {
        method: "POST",
        headers,
        body: JSON.stringify(packet),
      });
      assert.equal(replay.status, 200);
      await replay.body?.cancel();
      const history = await fetch(
        endpoint +
          "/v1/metrics?" +
          selection +
          "&service=api&metric=http.requests",
        { headers: { authorization: "Bearer " + f.read.token } },
      );
      assert.equal(history.status, 200);
      const points = (await history.json()).data.points;
      assert.equal(
        points.reduce((n: number, p: { value: number }) => n + p.value, 0),
        10,
        "commit then lost acknowledgment replays once",
      );
      // A read that timed out keeps its place until the worker, catching up
      // in its own order, reports it done.
      let snapshot = await runtime.snapshot();
      for (const until = Date.now() + 5000; snapshot.execution.pending && Date.now() < until; ) {
        await pause(20);
        snapshot = await runtime.snapshot();
      }
      assert.equal(snapshot.execution.pending, 0);
      assert.ok(snapshot.execution.queuePeak <= runtime.limits.requests);
      assert.ok(
        snapshot.execution.retainedQueuePeak <= runtime.limits.requests,
        "expired backing-array entries must not retain unbounded request payloads while every slot is blocked",
      );
      assert.ok(snapshot.execution.bytePeak <= runtime.limits.bytes);
      assert.equal(snapshot.execution.unknown, 1);
    } finally {
      await runtime.close();
      f.destroy();
    }
  },
);

/** A storage runtime with the fixture routes, and how to call it. */
async function mounted() {
  const f = fixture();
  f.store.close();
  const runtime = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
    mount: {
      module: new URL("./storage-runtime-mount.js", import.meta.url).href,
      options: {},
    },
  });
  const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  return {
    f,
    runtime,
    endpoint,
    async call(method: string, path: string) {
      const response = await fetch(endpoint + path, { method });
      const { error } = (await response.json()) as { error?: string };
      return {
        status: response.status,
        error,
        retryAfter: response.headers.get("retry-after"),
      };
    },
    async close() {
      await runtime.close();
      f.destroy();
    },
  };
}

test("every public answer carries X-Content-Type-Options: nosniff, refusals included (#107)", async () => {
  const f = fixture();
  f.store.close();
  const runtime = await createStorageRuntime({ config: f.config, timers: false, background: false });
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const read = { authorization: "Bearer " + f.read.token };
    for (const [path, init, status] of [
      ["/v1/settings?" + new URLSearchParams(f.scope), { headers: read }, 200],
      ["/v1/settings?" + new URLSearchParams(f.scope), {}, 401],
      ["/v1/nothing", { headers: read }, 404],
      ["/healthz", {}, 200],
      ["/readyz", {}, 200],
      ["/v1/ingest/metrics", { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(f.config.bodyBytes + 1) }, 413],
    ] as const) {
      const response = await fetch(endpoint + path, init);
      await response.body?.cancel();
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
    }
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test("a request past the storage queue's limit is refused at once with 503 storage_capacity and Retry-After", async () => {
  const r = await mounted();
  try {
    const { requests, active } = r.runtime.limits;
    // One batch: the first ones run, the next fill the queue.
    const replies = await Promise.all(
      Array.from({ length: requests + 8 }, () => r.call("GET", "/fixture/hold")),
    );
    const refused = replies.filter((reply) => reply.error === "storage_capacity");
    assert.ok(refused.length > 0 && refused.length <= 8, String(refused.length));
    for (const reply of refused)
      assert.deepEqual(reply, { status: 503, error: "storage_capacity", retryAfter: "1" });
    assert.equal(replies.filter((reply) => reply.status === 200).length, active);
    // The queue is free again once the held requests are done.
    assert.equal((await r.call("GET", "/fixture/hold")).status, 200);
  } finally {
    await r.close();
  }
});

test("the storage worker's space for new objects is small, and the rest of its heap has Node's own limit", async () => {
  const r = await mounted();
  try {
    const plain = new Worker(
      'const { parentPort, resourceLimits } = require("node:worker_threads"); parentPort.postMessage(resourceLimits);',
      { eval: true },
    );
    const [usual] = await once(plain, "message");
    const own = await (await fetch(r.endpoint + "/fixture/memory")).json();
    assert.deepEqual(own, { ...usual, maxYoungGenerationSizeMb: 6 });
  } finally {
    await r.close();
  }
});

test("a burst of ingest waits for slots that a read is refused for after a quarter of a second", async () => {
  const r = await mounted();
  try {
    const held = Array.from({ length: r.runtime.limits.active }, () => r.call("GET", "/fixture/hold"));
    while ((await r.runtime.snapshot()).execution.active < r.runtime.limits.active) await pause(5);
    // Without a credential: 401 is the storage owner's own answer.
    const burst = Array.from({ length: 100 }, () => r.call("POST", "/v1/ingest/metrics"));
    assert.deepEqual(await r.call("GET", "/fixture/client"), {
      status: 503,
      error: "storage_not_started",
      retryAfter: null,
    });
    assert.deepEqual([...new Set((await Promise.all(burst)).map((reply) => reply.status))], [401]);
    for (const reply of await Promise.all(held)) assert.equal(reply.status, 200);
  } finally {
    await r.close();
  }
});

test("a percent-encoded path gets the same slots as the plain one", async () => {
  const r = await mounted();
  try {
    const held = Array.from({ length: r.runtime.limits.active }, () => r.call("GET", "/fixture/hold"));
    while ((await r.runtime.snapshot()).execution.active < r.runtime.limits.active) await pause(5);
    // Without a credential: 401 is the storage owner's own answer.
    for (const [method, path] of [
      ["GET", "/v1/metrics?app=a"], ["GET", "/v1/%6Detrics?app=a"], ["GET", "/v1/%74races"],
      ["POST", "/v1/%69ngest/metrics"],
    ] as const)
      assert.equal((await r.call(method, path)).status, 401, path);
    for (const reply of await Promise.all(held)) assert.equal(reply.status, 200);
  } finally {
    await r.close();
  }
});

test("native trace packets leave storage slots to other requests", async () => {
  const r = await mounted();
  try {
    const busy = r.call("POST", "/fixture/busy?ms=800");
    await pause(50);
    const traces = Array.from({ length: r.runtime.limits.active }, () => r.call("POST", "/v1/ingest/traces"));
    await pause(100);
    // Started at once, although the storage thread answers after the usual wait.
    const reads = Array.from({ length: 3 }, () => r.call("GET", "/fixture/client"));
    for (const reply of await Promise.all([busy, ...reads])) assert.equal(reply.status, 200);
    for (const reply of await Promise.all(traces)) assert.equal(reply.status, 401);
  } finally {
    await r.close();
  }
});

test("when the storage worker dies, only a write it had started has an unknown outcome", async () => {
  const r = await mounted();
  try {
    const { active } = r.runtime.limits;
    const exit = r.call("POST", "/fixture/exit-soon");
    const write = r.call("POST", "/fixture/hold");
    const reads = Array.from({ length: active - 2 }, () => r.call("GET", "/fixture/hold"));
    while ((await r.runtime.snapshot()).execution.active < active) await pause(5);
    // Never dispatched: nothing happened, so the sender may simply retry.
    const queued = [r.call("POST", "/fixture/hold"), r.call("GET", "/fixture/hold")];
    assert.equal((await exit).error, "storage_outcome_unknown");
    assert.equal((await write).error, "storage_outcome_unknown");
    for (const reply of await Promise.all([...reads, ...queued]))
      assert.deepEqual([reply.status, reply.error], [503, "storage_unavailable"]);
  } finally {
    await r.close();
  }
});

test("stopping lets a running write finish and answers it, refuses the rest at once, and rejects controls", async () => {
  const r = await mounted();
  try {
    const write = r.call("POST", "/fixture/hold");
    const reads = Array.from({ length: r.runtime.limits.active - 1 }, () => r.call("GET", "/fixture/hold"));
    while ((await r.runtime.snapshot()).execution.active < r.runtime.limits.active) await pause(5);
    const queued = r.call("POST", "/fixture/hold");
    while ((await r.runtime.snapshot()).execution.pending <= r.runtime.limits.active) await pause(1);
    const closing = r.runtime.close();
    assert.equal(r.runtime.close(), closing, "a second close waits for the first");
    assert.deepEqual(await queued, { status: 503, error: "storage_not_started", retryAfter: null });
    const asked = performance.now();
    await assert.rejects(r.runtime.snapshot(), /storage_unavailable/);
    assert.ok(performance.now() - asked < 500);
    assert.equal((await r.call("GET", "/fixture/hold")).error, "storage_unavailable");
    for (const reply of await Promise.all([write, ...reads])) assert.equal(reply.status, 200);
    await closing;
    await assert.rejects(r.runtime.snapshot(), /storage_unavailable/);
  } finally {
    await r.close();
  }
});

test("stopping lets a slow reader have the rest of an answer the storage owner has already sent", async () => {
  const r = await mounted();
  try {
    const request = httpRequest(r.endpoint + "/fixture/large");
    request.end();
    const [response] = (await once(request, "response")) as [IncomingMessage];
    // Not read yet: the storage owner is done, the caller has only the start.
    for (let i = 0; i < 200 && (await r.runtime.snapshot()).execution.active; i++) await pause(5);
    const closing = r.runtime.close();
    await pause(500);
    let bytes = 0;
    for await (const chunk of response) bytes += (chunk as Buffer).length;
    assert.equal(bytes, 8 * 1024 ** 2);
    await closing;
  } finally {
    await r.close();
  }
});

test("callers that read large answers slowly hold no storage slot and get them whole; past the bound only the oldest is cut off", async () => {
  const r = await mounted();
  const agent = new Agent({ maxSockets: Infinity });
  /** The start of an answer; the rest arrives when it is read. */
  const open = async (mib = 8) => {
    const request = httpRequest(r.endpoint + "/fixture/large?mib=" + mib, { agent });
    request.end();
    return ((await once(request, "response")) as [IncomingMessage])[0];
  };
  const read = async (answer: IncomingMessage) => {
    let bytes = 0;
    try {
      for await (const chunk of answer) bytes += (chunk as Buffer).length;
      return bytes;
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };
  const answer = 8 * 1024 ** 2;
  try {
    const { active, unreadBytes } = r.runtime.limits;
    // As many as there are slots, whatever their size.
    const largest = [];
    while (largest.length < active) largest.push(await open(24));
    assert.ok(active * 24 * 1024 ** 2 > unreadBytes);
    assert.equal((await fetch(r.endpoint + "/readyz")).status, 200);
    assert.deepEqual(await Promise.all(largest.map(read)), Array(active).fill(3 * answer));
    const answers = [];
    while (answers.length <= active) answers.push(await open());
    assert.equal((await r.runtime.snapshot()).execution.active, 0);
    assert.equal((await fetch(r.endpoint + "/readyz")).status, 200);
    // As many as the bound holds, then one more.
    while (answers.length <= unreadBytes / answer) answers.push(await open());
    const [oldest, ...rest] = await Promise.all(answers.map(read));
    assert.equal(oldest, "ECONNRESET");
    assert.deepEqual(rest, Array(unreadBytes / answer).fill(answer));
    assert.equal((await r.runtime.snapshot()).execution.unread, 0);
  } finally {
    agent.destroy();
    await r.close();
  }
});

test("answers that wait behind another on their connection count too, and go when the connection does", async () => {
  const r = await mounted();
  const callers: Socket[] = [],
    connections: Socket[] = [];
  r.runtime.app.server.on("connection", (socket) => connections.push(socket));
  const unread = async () => (await r.runtime.snapshot()).execution.unread;
  const get = (path: string) =>
    `GET ${path} HTTP/1.1\r\nHost: collector\r\nAuthorization: Bearer ${r.f.read.token}\r\n\r\n`;
  try {
    // Each sends for an open stream and for large answers after it, all at
    // once, until the bound closes the connection with the oldest answer.
    while (!connections[0]?.destroyed && callers.length < 10) {
      const caller = connect(Number(new URL(r.endpoint).port), "127.0.0.1");
      caller.on("error", () => {});
      callers.push(caller);
      caller.write(
        get("/v1/stream?" + new URLSearchParams(r.f.scope)) + get("/fixture/large").repeat(8),
      );
      await once(caller, "data");
      await pause(200);
    }
    assert.ok(connections[0].destroyed);
    assert.ok(!connections.at(-1)!.destroyed);
    for (const caller of callers) caller.destroy();
    for (let i = 0; i < 100 && (await unread()); i++) await pause(20);
    assert.equal(await unread(), 0);
    // Stopping finds no answer to wait for.
    const started = performance.now();
    await r.runtime.close();
    assert.ok(performance.now() - started < 4000);
  } finally {
    for (const caller of callers) caller.destroy();
    await r.close();
  }
});

test("stopping waits a bounded time for a request that does not end, and not at all for an open stream", async () => {
  for (const stuck of [false, true]) {
    const f = fixture();
    f.store.close();
    const runtime = await createStorageRuntime({
      config: f.config,
      timers: false,
      background: false,
      mount: {
        module: new URL("./storage-runtime-mount.js", import.meta.url).href,
        options: {},
      },
    });
    try {
      const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const stream = await fetch(endpoint + "/v1/stream?" + new URLSearchParams(f.scope), {
        headers: { authorization: "Bearer " + f.read.token },
      });
      const reader = stream.body!.getReader();
      await reader.read();
      const login = stuck
        ? fetch(endpoint + "/console/auth/login?ms=30000", { method: "POST" })
        : undefined;
      while (stuck && !(await runtime.snapshot()).execution.pending) await pause(5);
      const started = performance.now();
      await runtime.close();
      const elapsed = performance.now() - started;
      if (login) {
        const response = await login;
        assert.equal(response.status, 503);
        assert.equal((await response.json()).error, "storage_outcome_unknown");
        assert.ok(elapsed >= 4900 && elapsed < 9000, String(elapsed));
      } else assert.ok(elapsed < 4000, String(elapsed));
      // The stream ended: no more events, however the socket was closed.
      for (;;) if (await reader.read().then((r) => r.done, () => true)) break;
      new Store(f.config).close();
    } finally {
      await runtime.close();
      f.destroy();
    }
  }
});

test("the storage worker's own port refuses every request without the runtime's secret (403 transport_denied)", async () => {
  const f = fixture();
  const settled: string[] = [];
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
    transport: { secret: "s".repeat(64), settled: (id) => settled.push(id) },
  });
  try {
    const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const read = async (path: string, transport?: string) => {
      const response = await fetch(endpoint + path, {
        headers: {
          authorization: "Bearer " + f.read.token,
          ...(transport === undefined ? {} : { "x-pulserill-transport": transport }),
        },
      });
      return [response.status, ((await response.json()) as { error?: string }).error];
    };
    const settings = "/v1/settings?" + new URLSearchParams(f.scope);
    for (const path of [settings, "/healthz", "/readyz"])
      for (const wrong of [undefined, "", "s".repeat(63), "s".repeat(63) + "t"])
        assert.deepEqual(await read(path, wrong), [403, "transport_denied"], path);
    assert.deepEqual(await read(settings, "s".repeat(64)), [200, undefined]);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("the operator snapshot reports how busy the storage worker was since the last one", async () => {
  const f = fixture();
  f.store.close();
  const runtime = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
    mount: {
      module: new URL("./storage-runtime-mount.js", import.meta.url).href,
      options: {},
    },
  });
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    await runtime.snapshot();
    const started = performance.now();
    const response = await fetch(endpoint + "/fixture/busy", { method: "POST" });
    assert.equal(response.status, 200);
    await response.body?.cancel();
    const busy = (await runtime.snapshot()).storageBusyPercent;
    const held = (600 / (performance.now() - started)) * 100;
    assert.ok(busy >= held * 0.95 && busy <= 100, `${busy} for ${held}`);
    // An idle worker, measured on its own and not since it started.
    await pause(600);
    const idle = (await runtime.snapshot()).storageBusyPercent;
    assert.ok(idle < busy / 2, `${idle} after ${busy}`);
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test("the overview reports how busy the storage thread was in the last sample", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, logger: false });
  try {
    const collector = async () =>
      (
        await monitor.app.inject({
          url: "/v1/overview?" + new URLSearchParams(f.scope),
          headers: { authorization: "Bearer " + f.read.token },
        })
      ).json().data.collector;
    assert.equal((await collector()).storageBusyPercent, null);
    await pause(5);
    t.mock.timers.tick(15000);
    const { storageBusyPercent } = await collector();
    assert.ok(storageBusyPercent > 0 && storageBusyPercent <= 100, String(storageBusyPercent));
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("worker failure fails closed and releases ownership only with the dead worker's connections", async () => {
  const f = fixture();
  f.store.close();
  const runtime = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
    mount: {
      module: new URL("./storage-runtime-mount.js", import.meta.url).href,
      options: {},
    },
  });
  const reasons: string[] = [];
  runtime.app.server.on("storageFailure", (reason: string) =>
    reasons.push(reason),
  );
  try {
    const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(endpoint + "/fixture/worker-exit", {
      method: "POST",
      headers: { authorization: "Bearer " + f.ingest.token },
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "storage_outcome_unknown");
    await pause(25);
    const health = await fetch(endpoint + "/healthz");
    assert.equal(health.status, 503);
    await health.body?.cancel();
    const read = await fetch(
      endpoint + "/v1/settings?" + new URLSearchParams(f.scope),
      {
        headers: { authorization: "Bearer " + f.read.token },
      },
    );
    assert.equal(read.status, 503);
    await read.body?.cancel();
    await assert.rejects(runtime.snapshot(), /storage_unavailable/);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /^(worker_exit|upstream_[A-Z_]+)$/);
    await runtime.close(); // Wait for native connection teardown, not an arbitrary sleep.
    // The directory lock is released with the dead worker's connections (the
    // native-stall test proves it is held while they live). A recorded PID is
    // not used, because a restarted container reuses the same PID.
    const next = new Store(f.config);
    assert.equal(next.db.pragma("quick_check", { simple: true }), "ok");
    next.close();
  } finally {
    await runtime.close();
    f.destroy();
  }
});

test(
  "only the network owner closes idle storage-owner sockets",
  { timeout: 20000 },
  async () => {
    // Reusing a socket at the instant the owner closes it resets the request,
    // which the runtime must treat as a lost owner channel. The owner therefore
    // never closes one, and the client side has to retire them.
    const f = fixture();
    f.store.close();
    const runtime = await createStorageRuntime({
      config: f.config,
      timers: false,
      background: false,
    });
    const sockets: Socket[] = [];
    const created = ({ socket }: { socket: Socket }) => sockets.push(socket);
    subscribe("net.client.socket", created as (message: unknown) => void);
    try {
      const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const front = Number(new URL(endpoint).port);
      const read = async () => {
        const response = await fetch(
          endpoint + "/v1/settings?" + new URLSearchParams(f.scope),
          { headers: { authorization: "Bearer " + f.read.token } },
        );
        await response.body?.cancel();
        return response.status;
      };
      assert.equal(await read(), 200);
      const upstream = sockets.filter((socket) => socket.remotePort !== front);
      assert.ok(
        upstream.length >= 1,
        "the read must use a pooled owner socket",
      );
      assert.ok(upstream.every((socket) => !socket.destroyed));
      await pause(4500);
      assert.ok(
        upstream.every((socket) => socket.destroyed),
        "idle owner sockets must be closed by the network owner",
      );
      assert.equal(await read(), 200);
      assert.equal((await runtime.snapshot()).execution.failed, false);
    } finally {
      unsubscribe("net.client.socket", created as (message: unknown) => void);
      await runtime.close();
      f.destroy();
    }
  },
);

test(
  "password checks take no storage slot, socket or queue place from ingest, and past their own bound get 503 auth_busy (#204)",
  { timeout: 20000 },
  async () => {
    const f = fixture({ NODE_ENV: "test", HM_MAX_INSTANCES: "100" });
    f.store.close();
    const release = new Int32Array(new SharedArrayBuffer(4));
    const finishChecks = () => {
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
    };
    const runtime = await createStorageRuntime({
      config: f.config,
      timers: false,
      background: false,
      mount: {
        module: new URL("./storage-runtime-mount.js", import.meta.url).href,
        options: { release: release.buffer },
      },
    });
    try {
      const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const extra = 8;
      // Each fixture check holds its request until finishChecks, like a check
      // waiting in the console's password pool.
      const logins = Array.from(
        { length: runtime.limits.auth + extra },
        async () => {
          const response = await fetch(endpoint + "/console/auth/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username: "owner", password: "wrong" }),
          });
          return {
            status: response.status,
            retryAfter: response.headers.get("retry-after"),
            cache: response.headers.get("cache-control"),
            body: await response.json(),
          };
        },
      );
      const execution = async () => (await runtime.snapshot()).execution;
      let now = await execution();
      for (
        const until = Date.now() + 8000;
        (now.pending < runtime.limits.auth || now.rejected < extra) && Date.now() < until;
        now = await execution()
      )
        await pause(10);
      assert.deepEqual([now.pending, now.rejected], [runtime.limits.auth, extra]);
      // While every password check is in flight, ingest still gets the
      // storage owner.
      const headers = {
        authorization: "Bearer " + f.ingest.token,
        "content-type": "application/json",
      };
      const ingest = [];
      // As many packets at once as there are shared slots, twice.
      for (let wave = 0; wave < 2; wave++)
        ingest.push(
          ...(await Promise.all(
            Array.from({ length: runtime.limits.active }, async (_, i) => {
              const packet = metricBatch();
              packet.instance = `node-${wave}-${i}`;
              const response = await fetch(endpoint + "/v1/ingest/metrics", {
                method: "POST",
                headers,
                body: JSON.stringify(packet),
              });
              return { status: response.status, body: await response.text() };
            }),
          )),
        );
      assert.deepEqual(
        ingest.filter((reply) => reply.status !== 200),
        [],
        "ingest is never refused because password checks are running",
      );
      assert.equal((await execution()).pending, runtime.limits.auth, "every check is still running");
      finishChecks();
      const replies = await Promise.all(logins);
      const busy = replies.filter((reply) => reply.status === 503);
      assert.equal(busy.length, extra);
      for (const reply of busy)
        assert.deepEqual(reply, {
          status: 503,
          retryAfter: "1",
          cache: "no-store",
          body: { error: "auth_busy" },
        });
      assert.equal(
        replies.filter((reply) => reply.body.error === "invalid_credentials")
          .length,
        runtime.limits.auth,
      );
      const snapshot = await runtime.snapshot();
      assert.equal(snapshot.execution.authPeak, runtime.limits.auth);
      assert.equal(snapshot.execution.pending, 0);
      assert.equal(snapshot.execution.rejected, extra);
    } finally {
      finishChecks();
      await runtime.close();
      f.destroy();
    }
  },
);

test(
  "callers that drop a large trace read mid-body give the storage slot back (#128)",
  { timeout: 60000 },
  async () => {
    const { connect } = await import("node:net");
    const { attrs, otlpRequest, nanos, spanId, traceId } = await import(
      "./otlp-encode.js"
    );
    const f = fixture({
      HM_REQUESTS_PER_MINUTE: "1000",
      HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
      HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
      HM_MAX_SPANS_PER_SECOND: "100000",
    });
    f.store.close();
    const runtime = await createStorageRuntime({
      config: f.config,
      timers: false,
      background: false,
    });
    try {
      const base = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      const resource = {
        "service.name": "api",
        "service.namespace": "restaurant",
        "deployment.environment.name": "test",
      };
      const ingest = (spans: Record<string, unknown>[]) =>
        fetch(base + "/v1/traces", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + f.ingest.token,
          },
          body: JSON.stringify(otlpRequest([{ resource, spans }])),
        });
      // One trace whose detail is ~11 MiB: far above the loopback socket
      // buffers, so a caller that leaves mid-body never lets it finish.
      const id = traceId(),
        root = spanId(),
        now = Date.now(),
        big = "x".repeat(2000);
      for (let packet = 0; packet < 14; packet++) {
        const spans = [];
        for (let i = 0; i < 30; i++) {
          const values: Record<string, string> = {};
          for (let k = 0; k < 14; k++) values["k" + k] = big;
          const first = packet === 0 && i === 0;
          spans.push({
            traceId: id,
            spanId: first ? root : spanId(),
            ...(first ? {} : { parentSpanId: root }),
            name: "work",
            kind: 1,
            startTimeUnixNano: nanos(now - 500),
            endTimeUnixNano: nanos(now - 100),
            attributes: attrs(values),
            status: {},
          });
        }
        const response = await ingest(spans);
        assert.equal(response.status, 200, await response.text());
      }
      const query = new URLSearchParams(f.scope);
      const path = `/v1/traces/${id}?${query}`;
      const whole = await fetch(base + path, {
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(whole.status, 200);
      assert.ok(
        (await whole.arrayBuffer()).byteLength > 8 * 1024 * 1024,
        "the trace detail must be large enough to stall on a stopped reader",
      );
      const port = Number(new URL(base).port);
      // Leaves as soon as the answer begins: most of it is still unsent.
      const abandon = () =>
        new Promise<string>((resolve, reject) => {
          const socket = connect(port, "127.0.0.1", () =>
            socket.write(
              `GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${f.read.token}\r\n\r\n`,
            ),
          );
          socket.once("data", (chunk) => {
            socket.destroy();
            resolve(chunk.toString().split("\r\n")[0]);
          });
          socket.once("error", reject);
        });
      // More abandoned reads than storage slots, one after another.
      for (let i = 0; i <= runtime.limits.active; i++) {
        assert.match(await abandon(), /200 OK/, `abandoned read ${i}`);
        let execution = (await runtime.snapshot()).execution;
        for (const until = Date.now() + 5000; execution.pending && Date.now() < until; ) {
          await pause(10);
          execution = (await runtime.snapshot()).execution;
        }
        assert.equal(execution.active, 0, "no slot may stay held");
        assert.equal(execution.pending, 0);
      }
      const list = await fetch(base + `/v1/traces?${query}`, {
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(list.status, 200, await list.text());
      const small = await ingest([
        {
          traceId: traceId(),
          spanId: spanId(),
          name: "GET /x",
          kind: 2,
          startTimeUnixNano: nanos(Date.now() - 50),
          endTimeUnixNano: nanos(Date.now() - 10),
          attributes: [],
          status: {},
        },
      ]);
      assert.equal(small.status, 200, await small.text());
    } finally {
      await runtime.close();
      f.destroy();
    }
  },
);
