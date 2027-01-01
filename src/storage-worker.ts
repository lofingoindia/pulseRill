import { parentPort, workerData } from "node:worker_threads";
import { existsSync, statSync } from "node:fs";
import type { Configuration } from "./config.js";
import { createMonitor } from "./server.js";
import { Store } from "./store.js";
import { startProbes } from "./probes.js";
import { startAlerts } from "./alerts.js";
import { listenQuietly } from "./log.js";
import { clients } from "./trace-cluster.js";

export type StorageWorkerOptions = {
  config: Configuration;
  secret: string;
  timers?: boolean;
  background?: boolean;
  logger?: boolean;
  mount?: { module: string; options: unknown };
};

// This thread is the sole Store owner. Existing domain transactions and fresh
// authorization stay together; no SQL or transaction callback crosses the wire.
if (!parentPort) throw Error("Storage worker requires its owning runtime");
const port = parentPort;
const options = workerData as StorageWorkerOptions;
const mount = options.mount ? await import(options.mount.module) : undefined;
const rejections = new Map<string, number>();
let rejectionOverflow = 0;
// Migration and integrity-check phases go to the runtime as they begin, so
// its startup clock can tell slow work from a hang.
const store = new Store(options.config, (work) => port.postMessage({ startup: work }));
/** A start that fails closes the store: left open, the next one checks the whole file. */
const failStart = (error: unknown): never => {
  store.close();
  throw error;
};
// Report a missing or invalid setting as one, not as a failed import.
if (!store.memoryTraces) {
  try { clients("migrate"); } catch (error) { failStart(error); }
  port.postMessage({ startup: { phase: "history" } });
}
const monitor = await createMonitor({
  config: options.config,
  store,
  timers: options.timers,
  logger: options.logger ?? false,
  rateLimitNow: mount?.rateLimitNow,
  transport: {
    secret: options.secret,
    settled: (id) => port.postMessage({ settled: id }),
  },
  mountConsole: async (app, store) => {
    app.addHook("onSend", async (request, reply, payload) => {
      if (
        reply.statusCode >= 400 &&
        /^\/v1\/ingest\/(heartbeat|metrics|traces|events|queues)$/.test(
          request.routeOptions.url ?? "",
        )
      ) {
        let code = "unknown";
        try {
          const value = JSON.parse(String(payload)).error;
          if (typeof value === "string" && /^[a-z_0-9]{1,60}$/.test(value))
            code = value;
        } catch {
          /* Retain only bounded public error codes. */
        }
        const key = `${request.routeOptions.url}/${reply.statusCode}/${code}`;
        if (rejections.has(key) || rejections.size < 64)
          rejections.set(key, (rejections.get(key) ?? 0) + 1);
        else rejectionOverflow++;
      }
      return payload;
    });
    if (mount) await mount.mountConsole(app, store, options.mount!.options);
  },
}).catch(failStart);
if (!store.memoryTraces) port.postMessage({ startup: { phase: "done" } });
let stopProbes = () => {},
  stopAlerts = () => {};
if (options.background !== false)
  try {
    stopProbes = startProbes(monitor.store);
    stopAlerts = startAlerts(monitor.store);
  } catch (error) {
    failStart(error);
  }
let tickCount = 0;
let maxMaintenanceTickMs = 0;
const ticks: number[] = [];
const cleanup = monitor.store.cleanup.bind(monitor.store);
monitor.store.cleanup = (...args) => {
  try {
    return cleanup(...args);
  } finally {
    const elapsed = monitor.store.lastMaintenance.totalMs;
    tickCount++;
    maxMaintenanceTickMs = Math.max(maxMaintenanceTickMs, elapsed);
    ticks.push(elapsed);
    ticks.sort((a, b) => b - a);
    if (ticks.length > 32) ticks.pop();
  }
};
await listenQuietly(monitor.app, { host: "127.0.0.1", port: 0 });
port.postMessage({
  ready: true,
  port: (monitor.app.server.address() as { port: number }).port,
});
let closing = false;
port.on("message", async (message: { id: string; action: string }) => {
  if (closing) return;
  try {
    if (message.action === "snapshot") {
      const fileBytes = (suffix: string) => {
        const path = monitor.store.filename + suffix;
        return existsSync(path) ? statSync(path).size : 0;
      };
      const pageSize = monitor.store.db.pragma("page_size", { simple: true }) as number;
      port.postMessage({
        id: message.id,
        result: {
          storage: monitor.store.storage(),
          maintenance: monitor.store.lastMaintenance,
          tickCount,
          ticks,
          maxMaintenanceTickMs,
          rejections: Object.fromEntries(rejections),
          rejectionOverflow,
          storagePhases: {
            databaseBytes: fileBytes(""), walBytes: fileBytes("-wal"), shmBytes: fileBytes("-shm"),
            reusableBytes: pageSize * (monitor.store.db.pragma("freelist_count", { simple: true }) as number),
            checkpoint: monitor.store.lastCheckpoint,
          },
        },
      });
    } else if (message.action === "close") {
      closing = true;
      stopProbes();
      stopAlerts();
      await monitor.close();
      port.postMessage({ id: message.id, result: { closed: true } });
      port.close();
    }
  } catch {
    port.postMessage({ id: message.id, error: "storage_operation_failed" });
  }
});
