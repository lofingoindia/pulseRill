import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import Database from "better-sqlite3";
import { configuration } from "../dist/src/config.js";
import { Store } from "../dist/src/store.js";
import { createStorageRuntime } from "../dist/src/storage-runtime.js";
import { MonitorClient } from "../sdk/dist/index.js";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { collectorPeakRssBytes } from "./qualification-metrics.mjs";
import { collectQualificationChecks } from "./qualification-checks.mjs";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

// Real cadence/HTTP/SSE operational sample. Never an abbreviated long-soak pass.
if (process.argv.includes("--collector")) {
  const config = configuration({
    HM_DATA_DIR: process.env.HM_HTTP_STORAGE_DATA,
    HM_DISK_HEADROOM_MB: "0",
  });
  const monitor = await createStorageRuntime({
    config,
    background: false,
  });
  await monitor.app.listen({
    host: "127.0.0.1",
    port: Number(process.env.HM_HTTP_STORAGE_PORT ?? 0),
  });
  process.send({ ready: true, port: monitor.app.server.address().port });
  monitor.app.server.once("storageFailure", (reason) =>
    process.send({ storageFailure: reason }),
  );
  process.on("message", async ({ action, id }) => {
    try {
      if (action === "snapshot")
        process.send({ id, ...(await monitor.snapshot()) });
      if (action === "backup") {
        // An online copy through its own read-only connection, as the
        // operator command makes offline. The open read transaction keeps
        // one snapshot, so ingest cannot restart the copy.
        const filename = join(config.dataDir, "backup-1.sqlite");
        const source = new Database(join(config.dataDir, "monitor.sqlite"), {
          readonly: true,
        });
        try {
          source.exec("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1");
          await source.backup(filename);
        } finally {
          source.close();
        }
        process.send({ id, filename });
      }
      if (action === "stop") {
        await monitor.close();
        if (id) process.send({ id, stopped: true });
        process.disconnect();
      }
    } catch {
      process.send({ id, failed: true });
    }
  });
} else {
  const directory = qualificationDirectory("http-storage");
  const data = join(directory, "data");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const config = configuration({ HM_DATA_DIR: data, HM_DISK_HEADROOM_MB: "0" });
  const setup = new Store(config);
  const scopes = [];
  const sources = [];
  for (let app = 0; app < 3; app++)
    for (const environment of ["production", "staging"]) {
      const scope = { app: "http-storage-" + app, environment };
      setup.register({
        ...scope,
        service: "api",
        type: "api",
        displayName: "Qualification",
        metricNames: ["http.requests", "http.duration", "http.active"],
        labels: {},
        dependencies: [],
        expectedCadenceSeconds: 15,
      });
      scopes.push({
        ...scope,
        token: setup.issue({
          role: "read",
          owner: "qualification",
          scopes: [scope],
        }).token,
      });
      const token = setup.issue({
        role: "ingest",
        owner: "qualification",
        scopes: [scope],
        service: "api",
      }).token;
      for (let instance = 0; instance < 2; instance++)
        sources.push({
          ...scope,
          service: "api",
          instance: "instance-" + instance,
          token,
        });
    }
  // Twenty independent readers must have independent credentials. Sharing the
  // same credential across four viewers consumes its unchanged 120/minute
  // quota, including SSE reconnects; that is fixture overload, not data loss.
  const viewers = Array.from({ length: 20 }, (_, index) => {
    const scope = scopes[index % scopes.length];
    return {
      app: scope.app,
      environment: scope.environment,
      token: setup.issue({
        role: "read",
        owner: "viewer-" + index,
        scopes: [{ app: scope.app, environment: scope.environment }],
      }).token,
    };
  });
  setup.close();
  const report = {
    version: 1,
    completed: false,
    longSoakQualified: false,
    productionQualified: false,
    startedAt: new Date().toISOString(),
    node: process.version,
    workload: {
      seconds: 180,
      applications: 3,
      environments: 2,
      sourceInstances: 12,
      viewers: 20,
      sourceCadenceSeconds: 1,
      sdkFlushSeconds: 15,
      sseReconnectSeconds: 20,
      collectorOutageSeconds: 10,
    },
    targets: {
      readP95Ms: 250,
      httpP99Ms: 500,
      completeMaintenanceCriterion:
        "retired-2026-10-12-duration-diagnostic-only",
      collectorPeakRssBytes: 512 * 1024 ** 2,
      directoryHardBytes: 768 * 1024 ** 2,
    },
    reads: [],
    readFailureCount: 0,
    readFailureExamples: [],
    delivery: [],
    finalChecks: [],
    snapshots: [],
    sdk: [],
    sseSnapshots: 0,
    sseChanges: 0,
    sseReconnects: 0,
    sseSnapshotLatencyMs: [],
    sseFailures: [],
    sourceIterations: 0,
    directoryPeakBytes: 0,
    sourceSha256: {},
  };
  for (const file of [
    "scripts/qualify-http-storage.mjs",
    "sdk/dist/index.js",
    "dist/src/store.js",
    "dist/src/server.js",
    "dist/src/storage-runtime.js",
    "dist/src/storage-worker.js",
  ])
    report.sourceSha256[file] = createHash("sha256")
      .update(readFileSync(file))
      .digest("hex");
  const save = () =>
    writeFileSync(
      qualificationReport(),
      JSON.stringify(report, null, 2) + "\n",
    );
  let child, endpoint, fixedPort, pinned, backup;
  const streams = [],
    clients = [];
  const command = (action) =>
    new Promise((accept, reject) => {
      const owner = child;
      if (!owner?.connected || owner.exitCode !== null) {
        reject(Error("owned_collector_unavailable"));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        owner.off("message", receive);
        reject(Error("owned_collector_deadline"));
      }, 10000);
      const receive = (message) => {
        if (message.id !== id) return;
        clearTimeout(timer);
        owner.off("message", receive);
        if (message.failed) reject(Error("owned_collector_command_failed"));
        else accept(message);
      };
      owner.on("message", receive);
      owner.send({ action, id }, (error) => {
        if (!error) return;
        clearTimeout(timer);
        owner.off("message", receive);
        reject(Error("owned_collector_unavailable"));
      });
    });
  const start = async () => {
    child = fork(new URL(import.meta.url), ["--collector"], {
      env: {
        ...process.env,
        HM_HTTP_STORAGE_DATA: data,
        HM_HTTP_STORAGE_PORT: String(fixedPort ?? 0),
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const ready = await new Promise((accept, reject) => {
      const timer = setTimeout(
        () => reject(Error("owned_collector_startup_deadline")),
        10000,
      );
      child.once("error", reject);
      child.on("message", (message) => {
        if (message.ready) {
          clearTimeout(timer);
          accept(message);
        }
      });
    });
    fixedPort = ready.port;
    endpoint = `http://127.0.0.1:${fixedPort}`;
  };
  const stopStreams = async () => {
    for (const stream of streams) stream.controller.abort();
    await Promise.all(streams.map((stream) => stream.done));
    streams.length = 0;
  };
  const stop = async () => {
    let streamFailure;
    try {
      await stopStreams();
    } catch (error) {
      streamFailure = error;
    }
    const owner = child;
    let timer;
    try {
      if (owner && owner.exitCode === null) {
        const exit = once(owner, "exit");
        await command("stop");
        await Promise.race([
          exit,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Error("owned_collector_stop_deadline")),
              5000,
            );
          }),
        ]);
      }
    } finally {
      clearTimeout(timer);
      if (owner?.exitCode === null) owner.kill();
      child = undefined;
    }
    if (streamFailure) throw streamFailure;
  };
  const connectStreams = async () => {
    await stopStreams();
    for (const scope of scopes) {
      const started = performance.now();
      const controller = new AbortController();
      const query = new URLSearchParams({
        app: scope.app,
        environment: scope.environment,
      });
      const response = await fetch(`${endpoint}/v1/stream?${query}`, {
        signal: controller.signal,
        headers: { authorization: "Bearer " + scope.token },
      });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const done = (async () => {
        let text = "";
        try {
          for (;;) {
            const item = await reader.read();
            if (item.done) break;
            text += decoder.decode(item.value, { stream: true });
            assert.ok(text.length < 65536);
            let index;
            while ((index = text.indexOf("\n\n")) >= 0) {
              const event = text.slice(0, index);
              text = text.slice(index + 2);
              if (event.includes("event: snapshot")) {
                report.sseSnapshots++;
                report.sseSnapshotLatencyMs.push(performance.now() - started);
              }
              if (event.includes("event: change")) report.sseChanges++;
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            report.sseFailures.push({
              code: error.cause?.code ?? error.name,
              at: performance.now(),
            });
            throw error;
          }
        } finally {
          reader.releaseLock();
        }
      })();
      done.catch(() => {});
      streams.push({ controller, done });
      report.sseReconnects++;
    }
  };
  const directoryBytes = () =>
    readdirSync(data, { withFileTypes: true }).reduce(
      (sum, item) =>
        sum + (item.isFile() ? statSync(join(data, item.name)).size : 0),
      0,
    );
  const view = async (scope, metric = "http.requests", token = scope.token) => {
    const query = new URLSearchParams({
      app: scope.app,
      environment: scope.environment,
      service: "api",
      metric,
      aggregate: "1",
    });
    const at = performance.now();
    const response = await fetch(`${endpoint}/v1/metrics?${query}`, {
      headers: { authorization: "Bearer " + token },
      signal: AbortSignal.timeout(2000),
    });
    const body = await response.json();
    report.reads.push(performance.now() - at);
    return { status: response.status, body };
  };
  try {
    save();
    await start();
    for (const source of sources) {
      const client = new MonitorClient({
        ...source,
        endpoint,
        sampleRate: 0,
        runtimeMetrics: false,
        transport: async (url, init) => {
          const started = performance.now();
          const attempt = { started, status: null, elapsedMs: 0 };
          try {
            const response = await fetch(url, init);
            attempt.status = response.status;
            // Qualification measures the complete acknowledgment body; the SDK
            // consumes its original stream independently. No payload is retained.
            assert.ok(
              (await response.clone().arrayBuffer()).byteLength <= 4096,
            );
            return response;
          } catch (error) {
            attempt.error = /^[A-Za-z_0-9]{1,60}$/.test(
              error.cause?.code ?? error.name,
            )
              ? (error.cause?.code ?? error.name)
              : "transport_failure";
            throw error;
          } finally {
            attempt.elapsedMs = performance.now() - started;
            report.delivery.push(attempt);
          }
        },
      });
      clients.push(client);
      client.heartbeat("Healthy", "connected");
      await client.flush();
    }
    await connectStreams();
    const at = performance.now();
    report.measuredStartedAt = new Date().toISOString();
    let outageStart;
    for (let second = 0; second < 180; second++) {
      for (const client of clients) {
        client.record("http.requests", 1);
        client.record("http.duration", 20);
        client.record("http.active", 1);
        if (second % 15 === 0) client.heartbeat("Healthy", "connected");
      }
      report.sourceIterations++;
      if (second === 60) {
        pinned = new Database(join(data, "monitor.sqlite"), { readonly: true });
        pinned.exec("BEGIN");
        pinned.prepare("SELECT count(*) FROM rollups").get();
      }
      if (second === 80) {
        pinned.exec("ROLLBACK");
        pinned.close();
        pinned = undefined;
      }
      if (second === 90) {
        report.snapshots.push(await command("snapshot"));
        report.outageStarted = performance.now();
        await stop();
        outageStart = performance.now();
      }
      if (second === 100) {
        await start();
        report.outageEnded = performance.now();
        await connectStreams();
        report.actualOutageMs = performance.now() - outageStart;
      }
      if (child) {
        if (second % 20 === 0) await connectStreams();
        if (second % 2 === 0)
          await Promise.all(
            Array.from({ length: 20 }, async (_, index) => {
              try {
                const result = await view(viewers[index]);
                assert.equal(result.status, 200);
              } catch (error) {
                report.readFailureCount++;
                if (report.readFailureExamples.length < 32)
                  report.readFailureExamples.push({
                    second,
                    viewer: index,
                    code: error.code ?? error.name,
                    ...(typeof error.actual === "number"
                      ? { status: error.actual }
                      : {}),
                  });
              }
            }),
          );
        if (second === 120) backup = command("backup");
        if (second % 10 === 0) {
          report.snapshots.push(await command("snapshot"));
          report.directoryPeakBytes = Math.max(
            report.directoryPeakBytes,
            directoryBytes(),
          );
          save();
        }
      }
      await pause(Math.max(0, at + (second + 1) * 1000 - performance.now()));
    }
    report.actualMeasuredMs = performance.now() - at;
  } catch (error) {
    report.failure = {
      name: error.name,
      message: "http_storage_workload_failed",
      ...(typeof error.actual === "number" ? { actual: error.actual } : {}),
    };
    process.exitCode = 1;
  }
  try {
    const recordCheck = (result) => {
      report.finalChecks.push(result);
      save();
    };
    await collectQualificationChecks(
      clients.map((client, index) => ({
        name: "source-" + index + ".final-flush",
        run: () => client.flush(),
      })),
      recordCheck,
    );
    await pause(1000);
    const finalChecks = scopes.map((scope, index) => ({
      name: "scope-" + index + ".exact-history",
      run: async () => {
        const value = await view(scope);
        assert.equal(value.status, 200);
        assert.equal(
          value.body.data.points.reduce((sum, point) => sum + point.value, 0),
          360,
        );
        assert.equal(
          (
            await view(
              scope,
              "http.requests",
              scopes.find((other) => other.app !== scope.app).token,
            )
          ).status,
          403,
        );
      },
    }));
    finalChecks.push({
      name: "backup.integrity",
      run: async () => {
        const filename = (await backup)?.filename;
        assert.ok(filename, "Backup must have completed");
        const database = new Database(filename, { readonly: true });
        try {
          assert.equal(
            database.pragma("integrity_check", { simple: true }),
            "ok",
          );
          report.backupIntegrity = "ok";
        } finally {
          database.close();
        }
      },
    });
    finalChecks.push({
      name: "collector.final-snapshot",
      run: async () => {
        assert.ok(child, "Collector must be available for final measurements");
        report.snapshots.push(await command("snapshot"));
      },
    });
    await collectQualificationChecks(finalChecks, recordCheck);
    report.directoryPeakBytes = Math.max(
      report.directoryPeakBytes,
      directoryBytes(),
    );
    report.sdk = clients.map((client) => ({
      sampling: client.samplingSnapshot(),
      stats: client.stats(),
    }));
    const reads = [...report.reads].sort((a, b) => a - b);
    report.readP95Ms = reads[Math.ceil(reads.length * 0.95) - 1];
    report.readP99Ms = reads[Math.ceil(reads.length * 0.99) - 1];
    report.maxMaintenanceTickMs = Math.max(
      0,
      ...report.snapshots.flatMap((snapshot) => snapshot.ticks),
    );
    report.collectorPeakRssBytes = collectorPeakRssBytes(report.snapshots);
    const cpuByPid = new Map();
    for (const snapshot of report.snapshots) {
      const cpuMs = (snapshot.cpu.user + snapshot.cpu.system) / 1000;
      cpuByPid.set(
        snapshot.pid,
        Math.max(cpuByPid.get(snapshot.pid) ?? 0, cpuMs),
      );
    }
    report.collectorCpuMs = [...cpuByPid.values()].reduce(
      (sum, value) => sum + value,
      0,
    );
    report.collectorMeanCpuPercentOfOneCore = report.actualMeasuredMs
      ? (100 * report.collectorCpuMs) / report.actualMeasuredMs
      : null;
    const healthy = report.delivery.filter(
      (attempt) =>
        !(
          report.outageStarted !== undefined &&
          attempt.started <= (report.outageEnded ?? Infinity) &&
          attempt.started + attempt.elapsedMs >= report.outageStarted
        ),
    );
    report.healthyDeliveryFailures = healthy.filter(
      (attempt) => attempt.status !== 200 || attempt.error,
    ).length;
    const ingestion = healthy
      .filter((attempt) => attempt.status === 200)
      .map((attempt) => attempt.elapsedMs)
      .sort((a, b) => a - b);
    report.ingestionP95Ms = ingestion[Math.ceil(ingestion.length * 0.95) - 1];
    report.ingestionP99Ms = ingestion[Math.ceil(ingestion.length * 0.99) - 1];
    const snapshots = [...report.sseSnapshotLatencyMs].sort((a, b) => a - b);
    report.sseSnapshotP99Ms = snapshots[Math.ceil(snapshots.length * 0.99) - 1];
    const gates = {
      workloadCompleted: !report.failure,
      readAvailability: report.readFailureCount === 0,
      sse:
        report.sseSnapshots >= 54 &&
        report.sseChanges > 0 &&
        report.sseSnapshotP99Ms <= report.targets.httpP99Ms &&
        report.sseFailures.length === 0,
      delivery:
        report.sdk.length === sources.length &&
        report.sdk.every(
          (client) => client.stats.dropped === 0 && client.stats.pending === 0,
        ) &&
        report.healthyDeliveryFailures === 0,
      readLatency:
        report.readP95Ms <= report.targets.readP95Ms &&
        report.readP99Ms <= report.targets.httpP99Ms,
      ingestionLatency:
        report.ingestionP95Ms <= report.targets.readP95Ms &&
        report.ingestionP99Ms <= report.targets.httpP99Ms,
      memory:
        report.collectorPeakRssBytes <= report.targets.collectorPeakRssBytes,
      disk: report.directoryPeakBytes <= report.targets.directoryHardBytes,
    };
    await collectQualificationChecks(
      Object.entries(gates).map(([name, passed]) => ({
        name: "gate." + name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
        run: () => assert.equal(passed, true),
      })),
      recordCheck,
    );
    report.finalChecksCompleted = true;
    report.completed = report.finalChecks.every((check) => check.passed);
    if (!report.completed) process.exitCode = 1;
  } catch (error) {
    report.finalFailure = {
      name: error.name,
      message: "http_storage_qualification_failed",
      ...(typeof error.actual === "number" ? { actual: error.actual } : {}),
      ...(typeof error.expected === "number"
        ? { expected: error.expected }
        : {}),
    };
    report.failure ??= report.finalFailure;
    process.exitCode = 1;
  } finally {
    await collectQualificationChecks(
      [
        {
          name: "pinned-reader.release",
          run: () => {
            if (pinned) {
              pinned.exec("ROLLBACK");
              pinned.close();
            }
          },
        },
        ...clients.map((client, index) => ({
          name: "source-" + index + ".shutdown",
          run: async () => {
            await client.shutdown();
            report.shutdown ??= [];
            report.shutdown[index] = client.stats().shutdown;
            assert.equal(client.stats().shutdown?.state, "drained");
          },
        })),
        {
          name: "collector.graceful-stop",
          run: async () => {
            if (child) await stop();
          },
        },
      ],
      (check) => {
        report.finalChecks.push(check);
        save();
      },
    );
    if (report.finalChecks.some((check) => !check.passed)) {
      report.completed = false;
      process.exitCode = 1;
    }
    report.finishedAt = new Date().toISOString();
    save();
    console.log(
      JSON.stringify({
        completed: report.completed,
        longSoakQualified: false,
        directory,
        reads: report.reads.length,
        readP95Ms: report.readP95Ms,
        maxMaintenanceTickMs: report.maxMaintenanceTickMs,
        sseSnapshots: report.sseSnapshots,
        failure: report.failure,
      }),
    );
  }
}
