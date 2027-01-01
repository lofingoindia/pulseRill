// Sends COUNT http.requests observations with the image's own SDK build.
//   node ingest.mjs   env: ENDPOINT, TOKEN, APP, ENVIRONMENT, COUNT
// RICH=1 also sends events and spans of jobs and requests, so an upgrade test has
// more than metrics to keep.
import { MonitorClient } from "/app/dist/sdk/index.js";
const { ENDPOINT: endpoint, TOKEN: token, APP: app, ENVIRONMENT: environment } = process.env;
const count = Number(process.env.COUNT ?? 10);
const rich = process.env.RICH === "1";
const client = new MonitorClient({ app, environment, service: "api", instance: "qualification", token, endpoint, sampleRate: rich ? 1 : 0, runtimeMetrics: false });
client.heartbeat("Healthy", "connected");
for (let i = 0; i < count; i++) client.record("http.requests", 1);
if (rich) {
  // Codes and span names from the collector's default diagnostics.
  client.event("recovered", "info", 1200);
  client.event("timeout", "warning", 850);
  client.event("provider_failed", "critical");
  for (let i = 0; i < 30; i++) for (const [name, kind] of [["worker.run", "worker"], ["http.request", "server"]])
    await client.span(name, kind, async () => i, { root: true });
}
await client.flush();
await client.shutdown();
const stats = client.stats();
console.log(JSON.stringify({ sent: count, dropped: stats.dropped, pending: stats.pending, shutdown: stats.shutdown?.state }));
process.exit(stats.dropped || stats.pending ? 1 : 0);
