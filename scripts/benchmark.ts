import { createServer } from "node:http";
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { cpus, platform, totalmem } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fixture, metricBatch } from "../tests/fixture.js";
import { MonitorClient } from "../sdk/index.js";
import { createMonitor } from "../src/server.js";
import { evaluateHealth } from "../src/health.js";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";

const samples = Number(process.env.HM_BENCH_REQUESTS ?? 3000);
qualificationDirectory("synthetic");
if (!Number.isSafeInteger(samples) || samples < 100 || samples > 20000)
  throw Error("HM_BENCH_REQUESTS must be 100..20000");
const f = fixture({
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
  HM_REQUESTS_PER_MINUTE: "1000",
  HM_MAX_TRACES_PER_MINUTE: "600",
});
const monitor = await createMonitor({
  config: f.config,
  store: f.store,
  logger: false,
  timers: false,
});
const report: Record<string, unknown> = {
  measuredAt: new Date().toISOString(),
  node: process.version,
  os: platform(),
  cpu: cpus()[0]?.model,
  logicalCpus: cpus().length,
  hostMemoryBytes: totalmem(),
  workload: {
    requests: samples,
    concurrency: 8,
    transport: "loopback HTTP",
    note: "Source and collector share this benchmark process; CPU/RSS include both. Repeat on deployment hardware.",
  },
  runs: [],
};
const percentile = (values: number[], p: number) =>
  values[Math.min(values.length - 1, Math.floor((values.length - 1) * p))];
try {
  await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
  for (let round = 0; round < 3; round++)
    for (const mode of round % 2
      ? ["enabled", "disabled", "unavailable"]
      : ["disabled", "enabled", "unavailable"]) {
      const client =
        mode === "disabled"
          ? null
          : new MonitorClient({
              app: "restaurant",
              environment: "test",
              service: "api",
              instance: "benchmark",
              endpoint:
                mode === "unavailable" ? "http://127.0.0.1:1" : endpoint,
              token: f.ingest.token,
              timers: false,
              sampleRate: 0.01,
            });
      const work = async () => {
        let result = 0;
        for (let i = 0; i < 200; i++) result += Math.sqrt(i);
        return new Response(String(result));
      };
      const handler = client ? client.request("/orders/:id", work) : work;
      const server = createServer(async (_request, response) => {
        const result = await handler(new Request("http://localhost/orders/42"));
        response.writeHead(result.status).end(await result.text());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      for (let i = 0; i < 100; i++) await (await fetch(url)).text();
      const latencies: number[] = [],
        cpuStart = process.cpuUsage(),
        start = performance.now(),
        delay = monitorEventLoopDelay({ resolution: 10 });
      delay.enable();
      let next = 0,
        peakRss = process.memoryUsage().rss;
      const timer = setInterval(() => {
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }, 20);
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          while (next++ < samples) {
            const at = performance.now();
            const response = await fetch(url);
            if (response.status !== 200)
              throw Error("Business workload failed");
            await response.text();
            latencies.push(performance.now() - at);
          }
        }),
      );
      const wallMs = performance.now() - start,
        cpu = process.cpuUsage(cpuStart);
      clearInterval(timer);
      delay.disable();
      latencies.sort((a, b) => a - b);
      const flushStart = performance.now();
      if (client) await client.flush();
      (report.runs as unknown[]).push({
        round,
        mode,
        wallMs,
        requestsPerSecond: (samples / wallMs) * 1000,
        p50Ms: percentile(latencies, 0.5),
        p95Ms: percentile(latencies, 0.95),
        p99Ms: percentile(latencies, 0.99),
        cpuMs: (cpu.user + cpu.system) / 1000,
        peakRssBytes: peakRss,
        eventLoopP95Ms: delay.percentile(95) / 1e6,
        flushMs: performance.now() - flushStart,
        sdk: client?.stats() ?? null,
      });
      await client?.shutdown();
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
    }
  const before = f.store.storage(),
    at = performance.now(),
    cpu = process.cpuUsage();
  const historyStart = Date.now() - 179 * 86400000;
  for (let i = 0; i < 4320; i++) {
    const now = historyStart + i * 3600000,
      batch = metricBatch(now);
    batch.instance = "historical";
    batch.boot = "00000000-0000-4000-8000-000000000001";
    batch.sequence = i + 1;
    f.store.ingestMetrics(batch, f.credential, now);
  }
  f.store.checkpoint();
  const after = f.store.storage(),
    usage = process.cpuUsage(cpu);
  const queryStart = performance.now(),
    points = f.store.metrics({
      ...f.scope,
      service: "api",
      metric: "http.requests",
      from: historyStart,
      to: Date.now(),
      resolution: 86400000,
      aggregate: "1",
      limit: 1000,
    });
  const queryMs = performance.now() - queryStart,
    healthStart = performance.now();
  evaluateHealth(f.store);
  report.storage = {
    rows: f.store.one("SELECT COUNT(*) AS count FROM rollups"),
    batches: 4320,
    ingestionMs: performance.now() - at,
    cpuMs: (usage.user + usage.system) / 1000,
    beforeBytes: before.bytes,
    afterBytes: after.bytes,
    growthBytesPerBatch: (after.bytes - before.bytes) / 4320,
    query180DaysMs: queryMs,
    queryPoints: points.length,
    healthEvaluationMs: performance.now() - healthStart,
  };
  report.limits = {
    disclaimer:
      "This is a synthetic smoke benchmark, not a production capacity certification or sample app before/after result.",
    sdkMaxPending: 12,
    sdkMaxSeries: 200,
    maxApps: f.config.maxApps,
    maxServices: f.config.maxServices,
    maxQueryPoints: f.config.maxQueryPoints,
    storageBudgetBytes: f.config.hardBytes,
  };
  writeFileSync(qualificationReport(), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await monitor.close();
  f.destroy();
}
