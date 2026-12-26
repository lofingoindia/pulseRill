import type { FastifyInstance } from "fastify";
import type { Store } from "../src/store.js";
import { metricsSchema } from "../src/protocol.js";
import { setTimeout as pause } from "node:timers/promises";
import { parentPort, resourceLimits } from "node:worker_threads";

// Only the owned test explicitly loads this module. No production fault route.
export async function mountConsole(
  app: FastifyInstance,
  store: Store,
  { release }: { release?: SharedArrayBuffer } = {},
) {
  app.get(
    "/fixture/client",
    { config: { pulserill: true } },
    async (request) => ({
      ip: request.ip,
      forwarded: request.headers["x-forwarded-for"],
    }),
  );
  app.get("/fixture/memory", { config: { pulserill: true } }, async () => resourceLimits);
  // Stands in for a console password check: it waits off the event loop, as
  // a check queued in the console's password pool does, for `ms` or until
  // the test sets `release`.
  app.post("/console/auth/login", { config: { pulserill: true } }, async (request) => {
    if (release) while (!Atomics.load(new Int32Array(release), 0)) await pause(20);
    else await pause(Number((request.query as { ms?: string }).ms ?? 1500));
    return { error: "invalid_credentials" };
  });
  app.post(
    "/fixture/worker-exit",
    { config: { pulserill: true } },
    async (request) => {
      store.authenticate(request.headers.authorization);
      process.exit(2); // Worker exit leaves the parent and persisted owner PID alive.
    },
  );
  // Occupies one of the worker's concurrent requests without holding its thread.
  app.route({
    method: ["GET", "POST"],
    url: "/fixture/hold",
    config: { pulserill: true },
    handler: async () => {
      await pause(1000);
      return { done: true };
    },
  });
  // More than one socket buffers: a slow reader gets the end of it late.
  app.get("/fixture/large", { config: { pulserill: true } }, async (request) =>
    "x".repeat(Number((request.query as { mib?: string }).mib ?? 8) * 1024 ** 2),
  );
  app.post("/fixture/exit-soon", { config: { pulserill: true } }, async () => {
    await pause(150);
    process.exit(2);
  });
  // Reports its work done, then loses the connection its answer would take.
  app.route({
    method: ["GET", "POST"],
    url: "/fixture/lost-answer",
    config: { pulserill: true },
    handler: async (request) => {
      parentPort!.postMessage({ settled: request.headers["x-pulserill-request"] });
      await pause(100);
      request.raw.socket.destroy();
    },
  });
  // Holds the storage thread for `ms`, as slow storage work does.
  app.post("/fixture/busy", { config: { pulserill: true } }, async (request) => {
    const ms = Number((request.query as { ms?: string }).ms ?? 600);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return { done: true };
  });
  app.post(
    "/fixture/commit-stall",
    { config: { pulserill: true } },
    async (request) => {
      const credential = store.authenticate(request.headers.authorization);
      const batch = metricsSchema.parse(request.body);
      store.ingestMetrics(batch, credential);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5600);
      return { committed: true };
    },
  );
}
