// Sends COUNT http.requests observations with the image's own SDK build.
//   node ingest.mjs   env: ENDPOINT, TOKEN, APP, ENVIRONMENT, COUNT
// RICH=1 also sends events, job spans and an OpenTelemetry export of requests,
// so an upgrade test has more than metrics to keep.
import { randomBytes } from "node:crypto";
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
  for (let i = 0; i < 30; i++) await client.span("worker.run", "worker", async () => i, { root: true });
}
await client.flush();
if (rich) {
  // After the SDK's own count of requests, so that they are not counted twice.
  const now = Date.now();
  const spans = Array.from({ length: 30 }, (_, ms) => ({ traceId: randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex"),
    name: "GET /", kind: 2, startTimeUnixNano: now - 10 - ms + "000000", endTimeUnixNano: now - 10 + "000000", attributes: [], status: {} }));
  const exported = await fetch(new URL("/v1/traces", endpoint), {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }], resource: { attributes: [
      { key: "service.name", value: { stringValue: "api" } }, { key: "service.instance.id", value: { stringValue: "otel" } }] } }] }),
  });
  if (!exported.ok) throw Error("OTLP export: " + exported.status);
}
await client.shutdown();
const stats = client.stats();
console.log(JSON.stringify({ sent: count, dropped: stats.dropped, pending: stats.pending, shutdown: stats.shutdown?.state }));
process.exit(stats.dropped || stats.pending ? 1 : 0);
