import { traceReader, traceTable } from "../../dist/src/trace-read.js";
// A real PulseRill collector for the "healthy" T6v2 cases, in its own process
// on the load-generator cores. Uses a throwaway data directory (inside the
// run's output directory when BENCH_COLLECTOR_DIR is set, so a killed run
// leaves nothing in /tmp) and prints one JSON line
// `{ "port": ..., "token": ..., "benchPort": ... }` when it is listening.
// `benchPort` answers `GET /spans?instance=<name>` with the number of spans the
// collector has stored for that instance, and `GET /rejects` with the spans it
// has rejected one by one, by reason, for the benchmark service (its
// span_rejects counts; only the treatment arm sends traces): both feed the
// tracing-stress span accounting.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { configuration } from "../../dist/src/config.js";
import { Store } from "../../dist/src/store.js";
import { createMonitor } from "../../dist/src/server.js";

const identity = JSON.parse(process.env.BENCH_COLLECTOR ?? "{}");
const directory = process.env.BENCH_COLLECTOR_DIR
  ? (mkdirSync(process.env.BENCH_COLLECTOR_DIR, { recursive: true }),
    process.env.BENCH_COLLECTOR_DIR)
  : mkdtempSync(join(tmpdir(), "pulserill-bench-collector-"));
let store;
let monitor;
let bench;
const cleanup = () => {
  try {
    if (store?.db.open) store.close();
  } catch {
    /* best effort */
  }
  rmSync(directory, { recursive: true, force: true });
};
try {
  // The highest limits the collector accepts, so "healthy" means the
  // collector is not the bottleneck within its own configured bounds.
  const config = configuration({
    HM_DATA_DIR: directory,
    HM_DISK_HEADROOM_MB: "0",
    HM_ACTOR_KEY: randomBytes(32).toString("hex"),
    HM_MAX_TRACES_PER_MINUTE: "60000",
    // Every process pair restarts the treatment instance; the collector counts
    // each boot toward this limit, so allow the maximum.
    HM_MAX_INSTANCES: "100",
    HM_REQUESTS_PER_MINUTE: "1000",
    HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
    HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
    HM_MAX_INGEST_POINTS_PER_MINUTE: "100000",
    HM_MAX_APP_POINTS_PER_MINUTE: "50000",
  });
  store = new Store(config);
  const scope = { app: identity.app, environment: identity.environment };
  store.register({
    ...scope,
    service: identity.service,
    type: "api",
    displayName: "T6v2 benchmark service",
    metricNames: [
      "http.requests",
      "http.errors",
      "http.duration",
      "http.active",
      "http.timeouts",
      "db.operations",
      "db.failures",
      "db.duration",
      "process.rss",
      "process.heap",
      "process.cpu_ms",
      "process.event_loop_ms",
      "process.uptime",
    ],
    labels: { route: ["/read", "/write", "/outbound"] },
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const ingest = store.issue({
    role: "ingest",
    owner: "bench",
    scopes: [scope],
    service: identity.service,
  });
  monitor = await createMonitor({ config, store, logger: false });
  await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const countRejects = store.db.prepare(
    "SELECT reason, SUM(spans) AS spans FROM span_rejects WHERE app = ? AND environment = ? AND service = ? GROUP BY reason",
  );
  bench = createServer(async (incoming, outgoing) => {
    const url = new URL(incoming.url, "http://bench");
    if (url.pathname === "/rejects") {
      const reasons = Object.fromEntries(
        countRejects
          .all(identity.app, identity.environment, identity.service)
          .map((row) => [row.reason, Number(row.spans)]),
      );
      outgoing.writeHead(200, { "content-type": "application/json" });
      return outgoing.end(JSON.stringify({ reasons }));
    }
    if (url.pathname !== "/spans") return outgoing.writeHead(404).end();
    const rows = await traceReader().query(
      "SELECT count() AS count FROM " + traceTable("spans") +
        " WHERE app={app:String} AND environment={env:String} AND service={service:String} AND instance={instance:String}",
      { app: identity.app, env: identity.environment, service: identity.service, instance: url.searchParams.get("instance") ?? "" },
    ).catch(() => null);
    if (!rows) return outgoing.writeHead(503).end();
    const {count} = rows[0];
    outgoing.writeHead(200, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ count }));
  });
  bench.listen(0, "127.0.0.1");
  await once(bench, "listening");
  process.stdout.write(
    JSON.stringify({
      port: monitor.app.server.address().port,
      token: ingest.token,
      benchPort: bench.address().port,
    }) + "\n",
  );
} catch (error) {
  cleanup();
  throw error;
}
const stop = async () => {
  try {
    bench?.close();
    await monitor?.close();
  } finally {
    cleanup();
    process.exit(0);
  }
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("disconnect", stop);
