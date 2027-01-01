import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import Database from "better-sqlite3";
import { clickHouse } from "../src/clickhouse.js";
import { configuration } from "../src/config.js";
import { Store, type Credential } from "../src/store.js";
import { createMonitor } from "../src/server.js";
import { metricsSchema, type Metric, type Scope } from "../src/protocol.js";
import {
  metricStorageBudget,
  storageCapacity,
} from "../src/storage-capacity.js";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";
import { collectQualificationChecks } from "./qualification-checks.mjs";

// Actual storage/maintenance transactions with accelerated logical time. This is
// intentionally separate from real-time soak and source-overhead acceptance.
// The ClickHouse of scripts/with-test-clickhouse.sh holds the history.
const days = Number(process.env.STORAGE_QUALIFICATION_DAYS ?? 4);
const viewerCount = Number(process.env.STORAGE_QUALIFICATION_VIEWERS ?? 20);
const diagnosticStopOnOverrun =
  process.env.PULSERILL_RETENTION_DIAGNOSTIC_STOP_ON_OVERRUN === "1";
assert.ok(Number.isInteger(days) && days >= 4 && days <= 14);
assert.ok(
  Number.isInteger(viewerCount) && viewerCount >= 1 && viewerCount <= 50,
);
const minute = 60000,
  day = 86400000,
  minutes = days * 1440;
const directory = qualificationDirectory("retention");
const config = configuration({
  HM_DATA_DIR: directory,
  HM_DISK_HEADROOM_MB: "0",
  HM_MAX_APPS: "3",
  HM_REQUESTS_PER_MINUTE: "1000",
});
let store = new Store(config);
let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
let endpoint = "";
const scopes: Scope[] = ["restaurant", "hotel", "crm"].flatMap((app) =>
  ["production", "staging"].map((environment) => ({ app, environment })),
);
type Source = Scope & {
  service: string;
  metrics: Metric[];
  credential: Credential;
  boots: string[][];
};
const sources: Source[] = [];
const viewers: (Scope & { token: string })[] = [];
const streams: { controller: AbortController; completion: Promise<void> }[] =
  [];
const latencies = {
  ingest: [] as number[],
  cleanup: [] as number[],
  read: [] as number[],
};
let acceptedPackets = 0,
  readRequests = 0,
  streamSnapshots = 0,
  streamChanges = 0;
let peakDirectoryBytes = 0,
  peakRssBytes = process.memoryUsage().rss;
let maintenanceWitness:
  { logicalMinute: number; report: typeof store.lastMaintenance } | undefined;
let backup: Promise<string> | undefined;
let backupStartedAtPacket = 0,
  backupCompletedAtPacket = 0;
let pendingReads: Promise<void> | undefined;
let phase = "setup",
  logicalMinute = -1;
const startedAt = performance.now(),
  cpuStart = process.cpuUsage();
const logicalStart =
  Math.floor(Date.now() / minute) * minute - minutes * minute;
const logicalEnd = logicalStart + (minutes - 1) * minute + 1000;
const policyDays = [1, 2, 3];
const sourceExtension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const sourceHashes = Object.fromEntries(
  [
    "src/store",
    "src/storage-capacity",
    "src/server",
    "src/responses",
    "src/protocol",
    "src/config",
    "src/migrations",
    "scripts/qualify-retention",
  ].map((path) => [
    path,
    createHash("sha256")
      .update(
        readFileSync(new URL("../" + path + sourceExtension, import.meta.url)),
      )
      .digest("hex"),
  ]),
);

function sampleStorage() {
  const state = store.storage();
  assert.equal(state.pressure, "normal");
  peakDirectoryBytes = Math.max(peakDirectoryBytes, state.bytes);
  peakRssBytes = Math.max(
    peakRssBytes,
    process.memoryUsage().rss,
    process.resourceUsage().maxRSS * 1024,
  );
}
function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50Ms: sorted[Math.floor((sorted.length - 1) * 0.5)],
    p95Ms: sorted[Math.floor((sorted.length - 1) * 0.95)],
    p99Ms: sorted[Math.floor((sorted.length - 1) * 0.99)],
    maxMs: sorted.at(-1),
  };
}
async function startApi() {
  monitor = await createMonitor({
    config,
    store,
    logger: false,
    timers: false,
  });
  await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
  for (const viewer of viewers) {
    const controller = new AbortController();
    const query = new URLSearchParams({
      app: viewer.app,
      environment: viewer.environment,
    });
    const response = await fetch(`${endpoint}/v1/stream?${query}`, {
      headers: { authorization: "Bearer " + viewer.token },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    // Verify a real authenticated snapshot before letting ingestion proceed.
    const first = await reader.read();
    const decoder = new TextDecoder();
    assert.match(decoder.decode(first.value), /event: snapshot/);
    streamSnapshots++;
    const completion = (async () => {
      let pending = "";
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          pending += decoder.decode(chunk.value, { stream: true });
          assert.ok(pending.length < 32768);
          let end: number;
          while ((end = pending.indexOf("\n\n")) >= 0) {
            const event = pending.slice(0, end);
            pending = pending.slice(end + 2);
            if (event.includes("event: change")) streamChanges++;
            const data = event
              .split("\n")
              .find((line) => line.startsWith("data: "));
            if (data)
              assert.deepEqual(Object.keys(JSON.parse(data.slice(6))).sort(), [
                "at",
                "clickhouse",
                "sequence",
              ]);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        reader.releaseLock();
      }
    })();
    // Handle a failure immediately; preserve it for the final awaited verdict.
    completion.catch(() => undefined);
    streams.push({ controller, completion });
  }
}
async function stopApi() {
  for (const stream of streams) stream.controller.abort();
  try {
    await Promise.all(streams.map((stream) => stream.completion));
  } finally {
    // A failed check must end the run, not leave it waiting for its deadline.
    streams.length = 0;
    await monitor?.close();
    monitor = undefined;
  }
}
async function pollViewers(now: number) {
  await Promise.all(
    viewers.map(async (viewer) => {
      const scoped = new URLSearchParams({
        app: viewer.app,
        environment: viewer.environment,
      });
      const metric = new URLSearchParams({
        ...Object.fromEntries(scoped),
        service: "api",
        metric: "http.duration",
        aggregate: "1",
        from: String(now - 3600000),
        to: String(now),
      });
      for (const path of [
        `/v1/capacity?${scoped}`,
        `/v1/settings?${scoped}`,
        `/v1/metrics?${metric}`,
      ]) {
        const at = performance.now();
        const response = await fetch(endpoint + path, {
          headers: { authorization: "Bearer " + viewer.token },
          signal: AbortSignal.timeout(10000),
        });
        assert.equal(
          response.status,
          200,
          `bounded ${path.split("?")[0]} read`,
        );
        const body = (await response.json()) as {
          data: Record<string, unknown>;
        };
        assert.ok(body.data);
        latencies.read.push(performance.now() - at);
        readRequests++;
      }
    }),
  );
}
async function verifyRetainedRows() {
  const series = scopes.length * 2 * 2 * 4;
  const resolutions = [minute, 5 * minute, 60 * minute];
  // SQLite holds only the rows that still take packets, with a margin.
  const local = store.all<{ resolution: number; first: number; rows: number }>(
    "SELECT resolution,MIN(bucket) AS first,COUNT(*) AS rows FROM rollups GROUP BY resolution",
  );
  assert.equal(local.length, 3);
  for (const row of local)
    assert.ok(row.first >= logicalEnd - 60 * minute - 3 * row.resolution);
  for (const end = Date.now() + 60000; store.one("SELECT 1 FROM history_pending LIMIT 1"); ) {
    assert.ok(Date.now() < end, "waiting packets were not delivered");
    await new Promise((done) => setTimeout(done, 100));
  }
  // ClickHouse holds the history, and drops it by its own clock, which has
  // gone on since the logical one ended.
  const history = clickHouse("migrate");
  const before = Date.now();
  await history.command("OPTIMIZE TABLE metric_rollups FINAL");
  const rows = (
    await history.query<Record<string, string | number>>(
      `SELECT app,environment,service,instance,metric,resolution,count() AS rows,sum(value) AS value,sum(count) AS count,sum(sum) AS sum,min(first) AS first
       FROM (SELECT *,min(bucket) OVER (PARTITION BY resolution) AS first FROM metric_rollups FINAL)
       WHERE bucket >= {now:Int64} - transform(resolution,[60000,300000,3600000],[${policyDays.join()}],0) * 86400000 + 2 * resolution + 600000
       GROUP BY app,environment,service,instance,metric,resolution`,
      { now: before },
      60000,
    )
  ).map((row) => ({
    app: String(row.app),
    environment: String(row.environment),
    service: String(row.service),
    instance: String(row.instance),
    metric: String(row.metric),
    resolution: Number(row.resolution),
    rows: Number(row.rows),
    value: Number(row.value),
    count: Number(row.count),
    sum: Number(row.sum),
    first: Number(row.first),
  }));
  assert.ok(Date.now() - before < 300000);
  assert.equal(rows.length, series * 3);
  for (const row of rows) {
    const resolutionIndex = resolutions.indexOf(row.resolution);
    assert.ok(resolutionIndex >= 0);
    const expires = before - policyDays[resolutionIndex] * day;
    assert.ok(
      row.first >= expires - 2 * row.resolution,
      "expired rows were not deleted",
    );
    const firstBucket = Math.max(
      Math.floor(logicalStart / row.resolution) * row.resolution,
      Math.ceil(
        (expires + 2 * row.resolution + 600000) / row.resolution,
      ) * row.resolution,
    );
    const lastBucket =
      Math.floor((logicalEnd - 1) / row.resolution) * row.resolution;
    const expectedRows =
      Math.floor((lastBucket - firstBucket) / row.resolution) + 1;
    const measurements =
      Math.floor(
        (logicalEnd - 1000 - Math.max(logicalStart, firstBucket)) / minute,
      ) + 1;
    assert.equal(row.rows, expectedRows);
    const metric = sources
      .find(
        (source) =>
          source.app === row.app &&
          source.environment === row.environment &&
          source.service === row.service,
      )!
      .metrics.find((value) => value.name === row.metric)!;
    if (metric.count !== undefined) {
      assert.equal(row.count, measurements * metric.count);
      assert.equal(row.sum, measurements * metric.sum!);
    } else {
      const gauge =
        row.metric === "http.active" || row.metric === "worker.backlog";
      assert.equal(
        row.value,
        (gauge ? expectedRows : measurements) * metric.value!,
      );
    }
  }
  const ledger = store.all(
    "SELECT app,environment,resolution,SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage GROUP BY app,environment,resolution ORDER BY app,environment,resolution",
  );
  const actual = store.all(
    "SELECT app,environment,resolution,COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups GROUP BY app,environment,resolution ORDER BY app,environment,resolution",
  );
  assert.deepEqual(ledger, actual);
  return actual;
}

const saveProgress = (failure?: {
  code: string;
  causeCode?: string;
  location?: string;
}) =>
  writeFileSync(
    qualificationReport(),
    JSON.stringify({
      completed: false,
      passed: false,
      sourceHashes,
      acceptedPackets,
      phase,
      logicalMinute,
      readRequests,
      logicalDays: days,
      diagnosticStopOnOverrun,
      wallMs: performance.now() - startedAt,
      maximumCompleteMaintenanceMs: latencies.cleanup.reduce(
        (maximum, value) => Math.max(maximum, value),
        0,
      ),
      maintenanceWitness,
      failure,
    }),
  );
saveProgress();
try {
  for (const scope of scopes) {
    for (const service of ["api", "worker"]) {
      const labels =
        service === "api"
          ? { route: "/orders/:id" }
          : { operation: "scheduled-dispatch" };
      const metrics: Metric[] = [
        {
          name: service === "api" ? "http.requests" : "worker.processed",
          labels,
          value: 10,
        },
        {
          name: service === "api" ? "http.errors" : "worker.failed",
          labels,
          value: 1,
        },
        {
          name: service === "api" ? "http.duration" : "worker.duration",
          labels,
          count: 10,
          sum: 500,
          buckets: Array.from({ length: 13 }, (_, index) =>
            index === 3 ? 10 : 0,
          ),
        },
        {
          name: service === "api" ? "http.active" : "worker.backlog",
          labels,
          value: 2,
        },
      ];
      store.register({
        ...scope,
        service,
        type: service === "api" ? "api" : "worker",
        displayName: "Disposable retention source",
        metricNames: metrics.map((metric) => metric.name),
        labels: Object.fromEntries(
          Object.entries(labels).map(([key, value]) => [key, [value]]),
        ),
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
      const issued = store.issue({
        role: "ingest",
        owner: "retention-qualification",
        scopes: [scope],
        service,
      });
      sources.push({
        ...scope,
        service,
        metrics,
        credential: store.authenticate("Bearer " + issued.token),
        boots: Array.from({ length: 2 }, () => [randomUUID(), randomUUID()]),
      });
    }
    const before = store.policy(scope);
    store.changeSettings(
      scope,
      before.revision,
      { ...before.policy, minuteDays: 1, fiveMinuteDays: 2, hourlyDays: 3 },
      "Qualify bounded multi-scope retained history",
      "qualification",
      randomBytes(16).toString("hex"),
    );
  }
  for (let index = 0; index < viewerCount; index++) {
    const scope = scopes[index % scopes.length];
    const issued = store.issue({
      role: "read",
      owner: "retention-viewer",
      scopes: [scope],
    });
    viewers.push({ ...scope, token: issued.token });
  }
  await startApi();
  for (let tick = 0; tick < minutes; tick++) {
    logicalMinute = tick;
    phase = "ingestion";
    const now = logicalStart + tick * minute + 1000;
    for (const source of sources) {
      for (let instance = 0; instance < 2; instance++) {
        const batch = metricsSchema.parse({
          version: 1,
          app: source.app,
          environment: source.environment,
          service: source.service,
          instance: `stable-slot-${instance}`,
          boot: source.boots[instance][tick < minutes / 2 ? 0 : 1],
          sequence: tick + 1,
          start: now - 1000,
          end: now - 1,
          metrics: source.metrics,
        });
        const at = performance.now();
        const result = store.ingestMetrics(batch, source.credential, now);
        assert.equal(result.duplicate, false);
        latencies.ingest.push(performance.now() - at);
        acceptedPackets++;
        // This accelerated writer shares the collector and load generator's
        // event loop. Yield after each actual transaction so read deadlines do
        // not measure hundreds of deliberately stacked synthetic writes.
        await yieldLoop();
      }
    }
    const maintenanceAt = performance.now();
    phase = "maintenance";
    const maintenance = store.cleanup(now);
    if (
      !maintenanceWitness ||
      maintenance.totalMs > maintenanceWitness.report.totalMs
    )
      maintenanceWitness = { logicalMinute: tick, report: { ...maintenance } };
    latencies.cleanup.push(performance.now() - maintenanceAt);
    if (diagnosticStopOnOverrun && maintenance.exceededBudget)
      throw Object.assign(new Error("Incomplete maintenance diagnostic"), {
        code: "diagnostic_maintenance_overrun",
      });
    for (const scope of scopes) {
      assert.equal(
        storageCapacity(store, scope, now).gaps.cleanupPending,
        false,
      );
      const usage = metricStorageBudget(store, scope.app);
      assert.ok(usage.committed <= usage.budget);
    }
    if (tick % 60 === 0) {
      await pendingReads;
      pendingReads = pollViewers(now);
      pendingReads.catch(() => undefined);
      sampleStorage();
    }
    if (tick % 30 === 0) monitor!.publish();
    await yieldLoop();
    if (tick === Math.floor(minutes / 2) - 1) {
      phase = "restart-drain";
      await pendingReads;
      pendingReads = undefined;
      const retained = store.all(
        "SELECT * FROM metric_storage ORDER BY app,environment,resolution,kind",
      );
      await stopApi();
      phase = "restart-store";
      store = new Store(config);
      assert.deepEqual(
        store.all(
          "SELECT * FROM metric_storage ORDER BY app,environment,resolution,kind",
        ),
        retained,
      );
      for (const source of sources) store.currentCredential(source.credential);
      phase = "restart-http-sse";
      await startApi();
    }
    if (tick === Math.floor(minutes * 0.75)) {
      backupStartedAtPacket = acceptedPackets;
      backup = store.backup("backup-1.sqlite").then((filename) => {
        backupCompletedAtPacket = acceptedPackets;
        return filename;
      });
      backup.catch(() => undefined);
    }
    if (tick % 60 === 59) saveProgress();
    if (tick % 1440 === 1439)
      process.stderr.write(
        JSON.stringify({
          logicalDaysCompleted: (tick + 1) / 1440,
          acceptedPackets,
          wallMs: performance.now() - startedAt,
        }) + "\n",
      );
  }
  await pendingReads;
  const backupPath = await backup;
  assert.ok(backupPath);
  assert.ok(
    backupCompletedAtPacket > backupStartedAtPacket,
    "online backup must overlap actual accepted writes",
  );
  const backupDb = new Database(backupPath, { readonly: true });
  try {
    assert.equal(backupDb.pragma("quick_check", { simple: true }), "ok");
    assert.deepEqual(
      backupDb
        .prepare(
          "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage",
        )
        .get(),
      backupDb
        .prepare(
          "SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups",
        )
        .get(),
    );
  } finally {
    backupDb.close();
  }
  const retained = await verifyRetainedRows();
  sampleStorage();
  assert.equal(store.db.pragma("quick_check", { simple: true }), "ok");
  const foreign = await fetch(
    endpoint + "/v1/capacity?app=hotel&environment=production",
    { headers: { authorization: "Bearer " + viewers[0].token } },
  );
  assert.equal(foreign.status, 403);
  await foreign.body?.cancel();
  const cpu = process.cpuUsage(cpuStart);
  assert.equal(latencies.cleanup.length, minutes);
  const cleanupSummary = summary(latencies.cleanup);
  const capacity30Days = scopes.map((scope) => {
    const state = storageCapacity(store, scope, logicalEnd);
    const proposedDays = [1, 7, 30];
    const projectedMetricBytes = state.projection.resolutions.reduce(
      (sum, row, index) =>
        sum + (row.builtinBytesPerDay ?? 0) * proposedDays[index],
      0,
    );
    return {
      ...scope,
      proposedDays,
      projectedMetricBytes,
      scopeBudgetBytes: state.projection.scopeBuiltinBudgetBytes,
      // Two environments share one app. Compare their sum below, not a
      // separate full app allowance for each environment.
      metricBytesPerApp: state.budget.metricBytesPerApp,
      basis:
        "last accepted day indexed-row growth; sizing estimate, not a thirty-day soak",
    };
  });
  const projectedByApp = [...new Set(scopes.map((scope) => scope.app))].map(
    (app) => {
      const entries = capacity30Days.filter((scope) => scope.app === app);
      const bytes = entries.reduce(
        (sum, scope) => sum + scope.projectedMetricBytes,
        0,
      );
      return {
        app,
        bytes,
        budget: entries[0].metricBytesPerApp,
        fits: bytes <= entries[0].metricBytesPerApp,
      };
    },
  );
  const report = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    sqlite: store.one<{ version: string }>(
      "SELECT sqlite_version() AS version",
    )!.version,
    schemaVersion: store.db.pragma("user_version", { simple: true }),
    sourceHashes,
    completed: true,
    passed: true,
    completeMaintenanceGatePassed: null,
    completeMaintenanceCriterion: "retired-2026-10-12-duration-diagnostic-only",
    capacity30Days: {
      scopes: capacity30Days,
      projectedByApp,
      metricBudgetFits: projectedByApp.every((entry) => entry.fits),
      productionQualified: false,
      limitations:
        "Projection covers indexed metrics only; non-metric growth, backup, pinned WAL, physical reuse and real-time HTTP gates remain separate",
    },
    maintenanceWitness,
    workload: {
      apps: 3,
      environmentsPerApp: 2,
      servicesPerScope: 2,
      instancesPerService: 2,
      bootsPerInstance: 2,
      metricsPerPacket: 4,
      logicalDays: days,
      logicalMinutes: minutes,
      retentionDays: policyDays,
      viewerCount,
      timers: "explicit logical-minute maintenance and invalidations",
    },
    acceptedPackets,
    retained,
    rowAndMathAssertionsPassed: true,
    appBudgetAssertionsPassed: true,
    expiredMetricBacklog: false,
    latency: {
      ingest: summary(latencies.ingest),
      cleanupWholeTick: cleanupSummary,
      authenticatedHttpReadWithWriter: summary(latencies.read),
    },
    readers: {
      requests: readRequests,
      snapshots: streamSnapshots,
      changes: streamChanges,
      crossAppDenied: true,
      restartRetainedLedger: true,
    },
    backup: {
      integrity: "ok",
      ledgerConsistent: true,
      acceptedWritesWhileRunning:
        backupCompletedAtPacket - backupStartedAtPacket,
    },
    storage: {
      peakDirectoryBytes,
      finalDirectoryBytes: store.storage().bytes,
      softBytes: config.softBytes,
      hardBytes: config.hardBytes,
      peakRssBytes,
    },
    wallMs: performance.now() - startedAt,
    combinedCpuMs: (cpu.user + cpu.system) / 1000,
    performanceAcceptance: false,
    realTimeSoak: false,
    limitations: [
      "Logical time is accelerated; direct protocol-validated Store ingestion excludes ingestion HTTP parsing and source SDK overhead",
      "Writer, viewers and collector share one process; CPU/RSS are combined and do not measure source overhead",
      "Controlled finite cardinality and retention policy; this does not prove arbitrary configured limits or worst-case packet/WAL growth",
    ],
  };
  const output = qualificationReport();
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  if (!report.passed) process.exitCode = 1;
  process.stdout.write(
    JSON.stringify({
      passed: report.passed,
      output,
      acceptedPackets,
      wallMs: report.wallMs,
    }) + "\n",
  );
} catch (error) {
  const failure = error as {
    code?: string;
    name?: string;
    stack?: string;
    cause?: { code?: string };
  };
  saveProgress({
    code: String(failure.code ?? failure.name ?? "unknown"),
    causeCode: /^[A-Z_0-9]{1,64}$/.test(failure.cause?.code ?? "")
      ? failure.cause!.code
      : undefined,
    location: failure.stack?.match(/qualify-retention\.(?:ts|js):\d+:\d+/)?.[0],
  });
  process.exitCode = 1;
} finally {
  await pendingReads?.catch(() => undefined);
  await backup?.catch(() => undefined);
  // Retain committed-state evidence even after restart/transport/assertion failure.
  // These reads concern this invocation's owned fixture only.
  const result = JSON.parse(readFileSync(qualificationReport(), "utf8"));
  const finalEvidence: Record<string, unknown> = {};
  const checks = await collectQualificationChecks([
    {
      name: "storage.integrity-and-ledger",
      run: () => {
        const reader = new Database(join(directory, "monitor.sqlite"), {
          readonly: true,
        });
        try {
          reader.exec("BEGIN");
          const integrity = reader.pragma("quick_check", { simple: true });
          const ledger = reader
            .prepare(
              "SELECT SUM(rows) AS rows,SUM(bytes) AS bytes FROM metric_storage",
            )
            .get();
          const actual = reader
            .prepare(
              "SELECT COUNT(*) AS rows,SUM(estimated_bytes) AS bytes FROM rollups",
            )
            .get();
          finalEvidence.integrity = integrity;
          finalEvidence.ledger = ledger;
          finalEvidence.actual = actual;
          finalEvidence.history = reader
            .prepare(
              "SELECT app,environment,resolution,COUNT(*) AS rows,MIN(bucket) AS first,MAX(bucket) AS last FROM rollups GROUP BY app,environment,resolution",
            )
            .all();
          assert.equal(integrity, "ok");
          assert.deepEqual(ledger, actual);
        } finally {
          reader.close();
        }
      },
    },
    {
      name: "backup.final-integrity",
      run: async () => {
        const filename = await backup;
        assert.ok(filename, "Backup milestone was not completed");
        const reader = new Database(filename, { readonly: true });
        try {
          assert.equal(reader.pragma("quick_check", { simple: true }), "ok");
        } finally {
          reader.close();
        }
      },
    },
    {
      name: "storage.graceful-close",
      run: async () => {
        try {
          await stopApi();
        } finally {
          store.close();
        }
      },
    },
  ]);
  result.finalEvidence = finalEvidence;
  result.finalChecks = checks;
  if (checks.some((check) => !check.passed)) {
    result.passed = false;
    result.completed = false;
    process.exitCode = 1;
  }
  writeFileSync(qualificationReport(), JSON.stringify(result) + "\n");
  // The external owner removes the allocation after this process exits,
  // including setup failures and an unresponsive event loop.
}
