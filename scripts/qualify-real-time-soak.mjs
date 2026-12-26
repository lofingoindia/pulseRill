import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { cpus, freemem } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import Database from "better-sqlite3";
import { DatabaseSync } from "node:sqlite";
import { MonitorClient } from "../sdk/dist/index.js";
import { configuration } from "../dist/src/config.js";
import { Store } from "../dist/src/store.js";
import { fileURLToPath } from "node:url";
import { openQualificationStream } from "./qualification-stream.mjs";
import { collectQualificationChecks } from "./qualification-checks.mjs";
import { writeQualificationReport } from "./qualification-report.mjs";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

// A newly agreed 60-minute local window. It never substitutes for a longer
// original requirement or establishes production readiness.
if (process.argv.includes("--source")) {
  const options = JSON.parse(process.env.HM_SOAK_PRIVATE_SOURCE);
  const delivery = [];
  let deliveryOverflow = 0;
  const pair = Object.fromEntries(
    ["api", "worker"].map((role) => [
      role,
      new MonitorClient({
        app: options.kind + "-demo",
        environment: "demo",
        service: role === "api" ? "http-api" : "queue-worker",
        instance: "soak-" + options.runId,
        endpoint: options.endpoint,
        token: options.tokens[role],
        sampleRate: 0.01,
        runtimeMetrics: true,
        transport: async (url, init) => {
          const started = performance.now();
          const attempt = { role, startedAt: Date.now(), status: null };
          try {
            const response = await fetch(url, init);
            attempt.status = response.status;
            assert.ok(
              (await response.clone().arrayBuffer()).byteLength <= 4096,
            );
            return response;
          } catch (error) {
            const code = String(error.cause?.code ?? error.name);
            attempt.error = /^[A-Za-z_0-9]{1,60}$/.test(code)
              ? code
              : "transport_failure";
            throw error;
          } finally {
            attempt.elapsedMs = performance.now() - started;
            if (delivery.length < 4096) delivery.push(attempt);
            else deliveryOverflow++;
          }
        },
      }),
    ]),
  );
  const start =
    options.kind === "restaurant"
      ? (await import("../examples/messaging/restaurant.mjs")).startRestaurant
      : (await import("../examples/messaging/hotel.mjs")).startHotel;
  const application = await start({ ...options, monitors: pair });
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const heartbeat = () => {
    for (const client of Object.values(pair))
      client.heartbeat(
        application.healthy() ? "Healthy" : "Down",
        application.healthy() ? "connected" : "unavailable",
      );
  };
  heartbeat();
  await Promise.all(Object.values(pair).map((c) => c.flush()));
  const timer = setInterval(heartbeat, 30000);
  const snapshot = () => ({
    cpu: process.cpuUsage(),
    rss: process.memoryUsage().rss,
    peakRssBytes: process.resourceUsage().maxRSS * 1024,
    eventLoopP95Ms: delay.percentile(95) / 1e6,
    eventLoopP99Ms: delay.percentile(99) / 1e6,
    healthy: application.healthy(),
    sdk: Object.values(pair).map((c) => ({
      stats: c.stats(),
      sampling: c.samplingSnapshot(),
    })),
  });
  process.send({
    ready: true,
    url: application.url,
    directory: application.directory,
    snapshot: snapshot(),
  });
  process.on("message", async ({ action, id }) => {
    try {
      if (action === "flush")
        await Promise.all(Object.values(pair).map((c) => c.flush()));
      if (action === "snapshot" || action === "flush")
        process.send({ id, ...snapshot() });
      if (action === "delivery")
        process.send({ id, delivery, deliveryOverflow });
      if (action === "stop") {
        clearInterval(timer);
        delay.disable();
        await application.close();
        await Promise.all(Object.values(pair).map((c) => c.shutdown()));
        process.send({ id, ...snapshot() });
        process.disconnect();
      }
    } catch {
      process.send({ id, failed: true });
    }
  });
} else {
  const directory = qualificationDirectory("real-time-soak");
  const data = join(directory, "data");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const report = {
    version: 1,
    completed: false,
    productionQualified: false,
    longerDurabilityQualified: false,
    startedAt: new Date().toISOString(),
    node: process.version,
    targets: {
      durationMs: 3600000,
      httpP95Ms: 250,
      httpP99Ms: 500,
      businessCompletionP99Ms: 2000,
      collectorPeakRssBytes: 512 * 1024 ** 2,
      sourcePeakRssBytes: 256 * 1024 ** 2,
      directoryHardBytes: 768 * 1024 ** 2,
      completeMaintenanceCriterion:
        "retired-2026-10-12-duration-diagnostic-only",
      healthyDrops: 0,
      businessLosses: 0,
      collectorMeanCpuPercentOfOneCore: 25,
      sourceMeanCpuPercentOfOneCore: 25,
    },
    workload: {
      applications: 2,
      services: 4,
      nativeEngines: ["RabbitMQ 4.3.6", "Redis 8.0.5 / BullMQ 6.3.12"],
      businessCadenceMs: 2000,
      readers: 10,
      readCadenceMs: 6000,
      sseReconnectMs: 60000,
      sdkFlushMs: 15000,
      heartbeatMs: 30000,
      collectorOutageSeconds: 10,
      pinnedReaderSeconds: 20,
    },
    raw: { create: [], businessRead: [], completion: [], monitorRead: [] },
    samples: [],
    failures: [],
    milestones: [],
    sse: { snapshots: 0, changes: 0, reconnections: 0, failures: [] },
    expected: { restaurant: 0, hotel: 0 },
    businessFailures: 0,
    operations: [],
    readFailures: 0,
    storageFailures: [],
    directoryPeakBytes: 0,
    sourceSha256: {},
  };
  for (const file of [
    "scripts/qualify-real-time-soak.mjs",
    "scripts/qualify-http-storage.mjs",
    "scripts/qualification-stream.mjs",
    "sdk/dist/index.js",
    "sdk/dist/rabbitmq.js",
    "sdk/dist/bullmq.js",
    "dist/src/store.js",
    "dist/src/server.js",
    "dist/src/storage-runtime.js",
    "dist/src/storage-worker.js",
    "examples/messaging/restaurant.mjs",
    "examples/messaging/hotel.mjs",
  ])
    report.sourceSha256[file] = createHash("sha256")
      .update(readFileSync(file))
      .digest("hex");
  const save = () => writeQualificationReport(qualificationReport(), report);
  const setup = new Store(
    configuration({ HM_DATA_DIR: data, HM_DISK_HEADROOM_MB: "0" }),
  );
  for (const source of JSON.parse(
    readFileSync(
      new URL("../examples/messaging/sources.json", import.meta.url),
    ),
  ))
    setup.register(source);
  const scopes = ["restaurant", "hotel"].map((kind) => ({
    kind,
    app: kind + "-demo",
    environment: "demo",
  }));
  const sources = scopes.map((scope) => ({
    ...scope,
    runId: randomBytes(4).toString("hex"),
    apiKey: randomBytes(32).toString("hex"),
    messageKey: randomBytes(32).toString("hex"),
    tokens: Object.fromEntries(
      ["api", "worker"].map((role) => [
        role,
        setup.issue({
          role: "ingest",
          owner: "soak",
          scopes: [{ app: scope.app, environment: scope.environment }],
          service: role === "api" ? "http-api" : "queue-worker",
        }).token,
      ]),
    ),
    token: setup.issue({
      role: "read",
      owner: "soak-stream",
      scopes: [{ app: scope.app, environment: scope.environment }],
    }).token,
  }));
  const viewers = Array.from({ length: 10 }, (_, i) => ({
    ...scopes[i % 2],
    token: setup.issue({
      role: "read",
      owner: "soak-viewer-" + i,
      scopes: [
        { app: scopes[i % 2].app, environment: scopes[i % 2].environment },
      ],
    }).token,
  }));
  setup.close();
  save();
  let collector, fixedPort, endpoint, rabbit, redis, pinned, backup;
  const streams = [],
    children = [];
  const command = (child, action) =>
    new Promise((accept, reject) => {
      if (!child?.connected || child.exitCode !== null) {
        reject(Error("owned_child_unavailable"));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        child.off("message", receive);
        reject(Error("owned_command_deadline"));
      }, 10000);
      const receive = (message) => {
        if (message.id !== id) return;
        clearTimeout(timer);
        child.off("message", receive);
        if (message.failed) reject(Error("owned_command_failed"));
        else accept(message);
      };
      child.on("message", receive);
      child.send({ id, action }, (error) => {
        if (!error) return;
        clearTimeout(timer);
        child.off("message", receive);
        reject(Error("owned_child_unavailable"));
      });
    });
  const launch = async (file, args, env) => {
    const child = fork(file, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const ready = await new Promise((accept, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(Error("owned_startup_deadline"));
      }, 30000);
      child.once("error", reject);
      child.once("exit", () => reject(Error("owned_startup_exit")));
      child.on("message", (m) => {
        if (m.ready) {
          clearTimeout(timer);
          accept(m);
        }
      });
    });
    return { child, ready };
  };
  const startCollector = async () => {
    const launched = await launch(
      new URL("qualify-http-storage.mjs", import.meta.url),
      ["--collector"],
      {
        HM_HTTP_STORAGE_DATA: data,
        HM_HTTP_STORAGE_PORT: String(fixedPort ?? 0),
      },
    );
    collector = launched.child;
    collector.on("message", (message) => {
      if (typeof message?.storageFailure === "string")
        report.storageFailures.push({
          reason: message.storageFailure,
          at: new Date().toISOString(),
        });
    });
    fixedPort = launched.ready.port;
    endpoint = `http://127.0.0.1:${fixedPort}`;
  };
  const stopStreams = async () => {
    for (const stream of streams) stream.controller.abort();
    await Promise.allSettled(streams.map((s) => s.done));
    streams.length = 0;
  };
  const stopChild = async (child) => {
    const exit = once(child, "exit");
    await command(child, "stop").catch(() => {});
    await Promise.race([
      exit,
      pause(5000).then(() => {
        if (child.exitCode === null) child.kill();
      }),
    ]);
  };
  const stopCollector = async () => {
    await stopStreams();
    if (collector) {
      await stopChild(collector);
      collector = undefined;
    }
  };
  const connectStreams = async () => {
    await stopStreams();
    for (const scope of sources) {
      let stream;
      try {
        stream = await openQualificationStream(
          `${endpoint}/v1/stream?${new URLSearchParams({ app: scope.app, environment: scope.environment })}`,
          { authorization: "Bearer " + scope.token },
          (event) => {
            if (event.includes("event: snapshot")) report.sse.snapshots++;
            if (event.includes("event: change")) report.sse.changes++;
          },
          (phase, code) =>
            report.sse.failures.push({
              phase,
              code,
              app: scope.app,
              at: new Date().toISOString(),
            }),
        );
      } catch (error) {
        if (!report.measuredStartedAt) throw error;
        continue;
      }
      streams.push(stream);
      report.sse.reconnections++;
    }
  };
  const bytes = () =>
    readdirSync(data, { withFileTypes: true }).reduce(
      (n, f) => n + (f.isFile() ? statSync(join(data, f.name)).size : 0),
      0,
    );
  const query = async (scope, service, metric) => {
    const at = performance.now();
    const response = await fetch(
      `${endpoint}/v1/metrics?${new URLSearchParams({ app: scope.app, environment: scope.environment, service, metric, aggregate: "1", from: String(Date.now() - 7200000) })}`,
      {
        headers: { authorization: "Bearer " + scope.token },
        signal: AbortSignal.timeout(2000),
      },
    );
    const body = await response.json();
    report.raw.monitorRead.push(performance.now() - at);
    return { status: response.status, body };
  };
  const work = async (source) => {
    const id = randomUUID(),
      path = source.kind === "restaurant" ? "/orders" : "/checkins",
      started = performance.now();
    const operation = {
      id,
      kind: source.kind,
      attemptedAt: Date.now(),
      stage: "submit",
      acknowledged: false,
      completionObserved: false,
    };
    report.operations.push(operation);
    const request = async (path, options = {}) => {
      const at = performance.now();
      const response = await fetch(source.url + path, {
        ...options,
        headers: {
          authorization: "Bearer " + source.apiKey,
          "content-type": "application/json",
        },
        signal: AbortSignal.timeout(5000),
      });
      const body = await response.json();
      if (options.method) {
        operation.submitMs = performance.now() - at;
        operation.submitStatus = response.status;
        operation.acknowledged = response.status === 202;
        if (typeof body.error === "string" && /^[a-z_]{1,60}$/.test(body.error))
          operation.submitError = body.error;
      }
      report.raw[options.method ? "create" : "businessRead"].push(
        performance.now() - at,
      );
      return { status: response.status, body };
    };
    try {
      assert.equal(
        (
          await request(path, {
            method: "POST",
            body: JSON.stringify({ id, delayMs: 0 }),
          })
        ).status,
        202,
      );
      operation.stage = "completion-read";
      let result;
      do {
        result = await request(path + "/" + id);
        if (result.status === 200 && result.body.state === "completed") break;
        assert.equal(result.status, 404);
        await pause(20);
      } while (performance.now() - started < 5000);
      assert.equal(result.status, 200);
      assert.equal(result.body.state, "completed");
      assert.equal(result.body.id, id);
      report.expected[source.kind]++;
      operation.completionObserved = true;
      operation.stage = "completed";
      report.raw.completion.push(performance.now() - started);
    } catch (error) {
      report.businessFailures++;
      operation.failureCode = String(error.code ?? error.name);
      operation.timedOut =
        error.name === "TimeoutError" || error.code === "ETIMEDOUT";
      report.failures.push({
        kind: source.kind,
        operationId: id,
        boundary: operation.stage,
        phase: "business",
        code: String(error.code ?? error.name),
        location: error.stack?.match(
          /qualify-real-time-soak\.mjs:\d+:\d+/,
        )?.[0],
        ...(Number.isFinite(error.actual) ? { actual: error.actual } : {}),
        ...(Number.isFinite(error.expected)
          ? { expected: error.expected }
          : {}),
      });
    } finally {
      operation.elapsedMs = performance.now() - started;
    }
  };
  let previousHost = cpus();
  const host = () => {
    const next = cpus();
    let total = 0,
      idle = 0;
    for (let i = 0; i < next.length; i++) {
      for (const key of Object.keys(next[i].times))
        total += next[i].times[key] - previousHost[i].times[key];
      idle += next[i].times.idle - previousHost[i].times.idle;
    }
    previousHost = next;
    return {
      cpuPercent: total ? 100 * (1 - idle / total) : 0,
      freeRamBytes: freemem(),
    };
  };
  const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * p) - 1] ?? 0;
  };
  let measuredStart;
  const failureEvidence = (error) => ({
    code: String(error.code ?? error.name),
    causeCode: error.cause?.code,
    location: error.stack?.match(/qualify-real-time-soak\.mjs:\d+:\d+/)?.[0],
    ...(typeof error.actual === "number" ? { actual: error.actual } : {}),
    ...(typeof error.expected === "number" ? { expected: error.expected } : {}),
  });
  try {
    rabbit = await (
      await import("../dist/tests/rabbitmq-native-fixture.js")
    ).nativeRabbitFixture(false);
    redis = await (
      await import("../dist/tests/bullmq-native-fixture.js")
    ).nativeBullRedisFixture();
    report.nativeFixtures = {
      rabbitmq: rabbit.directory,
      redis: redis.directory,
    };
    await startCollector();
    for (const source of sources) {
      const url = new URL(`redis://127.0.0.1:${redis.port}`);
      url.password = redis.connection.password;
      const launched = await launch(new URL(import.meta.url), ["--source"], {
        HM_SOAK_PRIVATE_SOURCE: JSON.stringify({
          ...source,
          endpoint,
          brokerUrl: source.kind === "restaurant" ? rabbit.amqpUrl : url.href,
        }),
      });
      source.child = launched.child;
      source.url = launched.ready.url;
      source.directory = launched.ready.directory;
      children.push(source.child);
      assert.ok(
        launched.ready.snapshot.sdk.every(
          (c) => c.stats.dropped === 0 && c.stats.flushFailures === 0,
        ),
      );
    }
    await connectStreams();
    const started = performance.now();
    measuredStart = started;
    report.directoryStartBytes = bytes();
    report.measuredStartedAt = new Date().toISOString();
    save();
    let outageAt, pinnedAt;
    const milestone = (name, details = {}) =>
      report.milestones.push({
        name,
        at: new Date().toISOString(),
        measuredMs: performance.now() - started,
        ...details,
      });
    for (let tick = 0; tick < 1800; tick++) {
      if (tick === 600) {
        pinned = new Database(join(data, "monitor.sqlite"), { readonly: true });
        pinned.exec("BEGIN");
        pinned.prepare("SELECT count(*) FROM rollups").get();
        pinnedAt = performance.now();
        milestone("pinned_reader_opened");
      }
      if (tick === 610) {
        pinned.exec("ROLLBACK");
        pinned.close();
        pinned = undefined;
        milestone("pinned_reader_released", {
          durationMs: performance.now() - pinnedAt,
        });
      }
      // The SDKs flush every 15 seconds from just before the first tick: these
      // ticks hold a flush, so its packets are refused and have to be sent again.
      if (tick === 903) {
        report.beforeOutage = await Promise.all(
          sources.map((s) => command(s.child, "snapshot")),
        );
        milestone("collector_stop_requested");
        report.outageStartedAt = Date.now();
        await stopCollector();
        outageAt = performance.now();
        milestone("collector_unavailable");
      }
      if (tick === 908) {
        await startCollector();
        report.outageEndedAt = Date.now();
        await connectStreams();
        report.actualOutageMs = performance.now() - outageAt;
        milestone("collector_and_streams_restarted", {
          unavailableMs: report.actualOutageMs,
        });
      }
      await Promise.all(sources.map(work));
      if (collector) {
        if (tick % 30 === 0) await connectStreams();
        if (tick % 3 === 0)
          for (const viewer of viewers) {
            try {
              assert.equal(
                (await query(viewer, "http-api", "http.requests")).status,
                200,
              );
            } catch (error) {
              report.readFailures++;
              report.failures.push({
                phase: "monitor_read",
                code: String(error.code ?? error.name),
                location: error.stack?.match(
                  /qualify-real-time-soak\.mjs:\d+:\d+/,
                )?.[0],
                ...(Number.isFinite(error.actual)
                  ? { actual: error.actual }
                  : {}),
                ...(Number.isFinite(error.expected)
                  ? { expected: error.expected }
                  : {}),
              });
            }
          }
        if (tick === 1350) {
          milestone("online_backup_requested");
          backup = command(collector, "backup")
            .then((result) => {
              milestone("online_backup_completed");
              return result;
            })
            .catch((error) => ({
              failed: true,
              code: String(error.code ?? error.name),
            }));
        }
        if (tick % 5 === 0) {
          report.samples.push({
            elapsedMs: performance.now() - started,
            host: host(),
            collector: await command(collector, "snapshot"),
            sources: await Promise.all(
              sources.map((s) => command(s.child, "snapshot")),
            ),
          });
          report.directoryPeakBytes = Math.max(
            report.directoryPeakBytes,
            bytes(),
          );
          save();
        }
      }
      await pause(Math.max(0, started + (tick + 1) * 2000 - performance.now()));
    }
    // Node timers may fire up to ~1 ms before performance.now() reaches the
    // deadline (run 02 measured 3,599,999.82 ms), so wait out the remainder.
    while (performance.now() - started < report.targets.durationMs)
      await pause(1);
    report.actualMeasuredMs = performance.now() - started;
    report.measuredFinishedAt = new Date().toISOString();
    milestone("measured_window_completed", {
      actualMeasuredMs: report.actualMeasuredMs,
    });
  } catch (error) {
    report.failure = failureEvidence(error);
    if (measuredStart !== undefined)
      report.actualMeasuredMs = performance.now() - measuredStart;
    process.exitCode = 1;
    save();
  }
  // Setup/milestone failures must also reach all independent final checks.
  try {
    report.finalChecks = [];
    const recordFinalCheck = (result) => {
      report.finalChecks.push(result);
      save();
    };
    report.finalSources = [];
    const finalSampling = sources.flatMap((source, index) => [
      {
        name: source.kind + ".final-flush",
        run: async () => {
          for (let pass = 0; pass < 2; pass++) {
            const result = await command(source.child, "flush");
            assert.equal(result.failed, undefined);
            await pause(1000);
          }
        },
      },
      {
        name: source.kind + ".final-snapshot",
        run: async () => {
          const snapshot = await command(source.child, "snapshot");
          assert.equal(snapshot.failed, undefined);
          assert.ok(Array.isArray(snapshot.sdk));
          report.finalSources[index] = snapshot;
        },
      },
      {
        name: source.kind + ".delivery-evidence",
        run: async () => {
          const result = await command(source.child, "delivery");
          report.delivery ??= {};
          report.delivery[source.kind] = result.delivery;
          assert.ok(Array.isArray(result.delivery));
          assert.equal(result.deliveryOverflow, 0);
        },
      },
    ]);
    finalSampling.push({
      name: "collector.final-snapshot",
      run: async () => {
        const snapshot = await command(collector, "snapshot");
        assert.equal(snapshot.failed, undefined);
        assert.ok(snapshot.cpu && Array.isArray(snapshot.ticks));
        report.finalCollector = snapshot;
      },
    });
    await collectQualificationChecks(finalSampling, recordFinalCheck);
    report.directoryPeakBytes = Math.max(report.directoryPeakBytes, bytes());
    report.directoryFinalBytes = bytes();
    report.directoryGrowthBytes =
      report.directoryFinalBytes - report.directoryStartBytes;
    report.history = [];
    report.businessHistory = [];
    const finalChecks = [];
    for (const source of sources) {
      finalChecks.push({
        name: source.kind + ".business-history",
        run: () => {
          const db = new DatabaseSync(
            join(source.directory, "business.sqlite"),
            {
              readOnly: true,
            },
          );
          try {
            const rows = db
              .prepare("SELECT id,completed_at FROM completed_work")
              .all();
            const committed = new Map(
              rows.map((row) => [row.id, row.completed_at]),
            );
            const operations = report.operations.filter(
              (operation) => operation.kind === source.kind,
            );
            const attempted = new Set(
              operations.map((operation) => operation.id),
            );
            for (const operation of operations) {
              operation.committed = committed.has(operation.id);
              operation.committedAt = committed.get(operation.id);
              operation.outcome = operation.committed
                ? operation.acknowledged
                  ? "committed-acknowledged"
                  : "committed-unacknowledged"
                : operation.submitStatus >= 400
                  ? "rejected-uncommitted"
                  : "unknown";
            }
            const count = rows.length;
            const integrity = db
              .prepare("PRAGMA quick_check")
              .get().quick_check;
            report.businessHistory.push({
              kind: source.kind,
              count,
              expected: report.expected[source.kind],
              attempted: operations.length,
              acknowledged: operations.filter(
                (operation) => operation.acknowledged,
              ).length,
              committedUnacknowledged: operations.filter(
                (operation) => operation.outcome === "committed-unacknowledged",
              ).length,
              unknown: operations.filter(
                (operation) => operation.outcome === "unknown",
              ).length,
              rejectedUncommitted: operations.filter(
                (operation) => operation.outcome === "rejected-uncommitted",
              ).length,
              integrity,
            });
            assert.equal(
              rows.filter((row) => !attempted.has(row.id)).length,
              0,
            );
            assert.equal(
              operations.filter(
                (operation) =>
                  operation.completionObserved && !operation.committed,
              ).length,
              0,
            );
            assert.equal(
              count,
              operations.length,
              "Every attempted business operation must commit; failed acknowledgements remain separate failures",
            );
            assert.equal(integrity, "ok");
          } finally {
            db.close();
          }
        },
      });
      for (const [service, metric] of [
        ["queue-worker", "db.operations"],
        ["queue-worker", "queue.processed"],
      ])
        finalChecks.push({
          name: source.kind + ".history." + metric.replaceAll(".", "-"),
          run: async () => {
            const result = await query(source, service, metric);
            assert.equal(result.status, 200);
            const count = result.body.data.points.reduce(
              (n, p) => n + p.value,
              0,
            );
            report.history.push({
              kind: source.kind,
              service,
              metric,
              count,
              expected: report.businessHistory.find(
                (entry) => entry.kind === source.kind,
              )?.count,
            });
            assert.equal(
              count,
              report.businessHistory.find((entry) => entry.kind === source.kind)
                ?.count,
            );
          },
        });
      finalChecks.push({
        name: source.kind + ".cross-scope",
        run: async () => {
          assert.equal(
            (
              await query(
                {
                  ...source,
                  token: sources.find((s) => s.kind !== source.kind).token,
                },
                "http-api",
                "http.requests",
              )
            ).status,
            403,
          );
        },
      });
    }
    finalChecks.push({
      name: "backup.integrity",
      run: async () => {
        const backupResult = await backup;
        assert.ok(
          backupResult?.filename && !backupResult.failed,
          "Owned backup must complete",
        );
        const database = new Database(backupResult.filename, {
          readonly: true,
        });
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
    await collectQualificationChecks(finalChecks, recordFinalCheck);
    // Integrity/history/backup checks above always run, even if final IPC fails.
    // Missing measurement inputs cannot be manufactured into a resource PASS.
    if (
      !report.finalCollector ||
      report.finalSources.filter(Boolean).length !== sources.length
    ) {
      report.finalChecksCompleted = true;
      save();
      throw Error("final_measurement_unavailable");
    }
    report.latency = Object.fromEntries(
      Object.entries(report.raw).map(([key, values]) => [
        key,
        {
          count: values.length,
          p50Ms: percentile(values, 0.5),
          p95Ms: percentile(values, 0.95),
          p99Ms: percentile(values, 0.99),
        },
      ]),
    );
    report.collectorPeakRssBytes = Math.max(
      report.finalCollector.peakRssBytes,
      ...report.samples.map((s) => s.collector.peakRssBytes),
    );
    report.sourcePeakRssBytes = Math.max(
      ...report.finalSources.map((s) => s.peakRssBytes),
    );
    report.maxMaintenanceTickMs = Math.max(
      0,
      ...report.finalCollector.ticks,
      ...report.samples.flatMap((s) => s.collector.ticks),
    );
    const collectorCpu = new Map();
    for (const sample of [
      ...report.samples.map((s) => s.collector),
      report.finalCollector,
    ]) {
      const total = (sample.cpu.user + sample.cpu.system) / 1000;
      collectorCpu.set(
        sample.pid,
        Math.max(collectorCpu.get(sample.pid) ?? 0, total),
      );
    }
    report.collectorCpuMs = [...collectorCpu.values()].reduce(
      (a, b) => a + b,
      0,
    );
    report.collectorMeanCpuPercentOfOneCore =
      (100 * report.collectorCpuMs) / report.actualMeasuredMs;
    report.sourceCpu = report.finalSources.map((s) => ({
      totalCpuMs: (s.cpu.user + s.cpu.system) / 1000,
      meanCpuPercentOfOneCore:
        (100 * (s.cpu.user + s.cpu.system)) / 1000 / report.actualMeasuredMs,
      eventLoopP95Ms: s.eventLoopP95Ms,
      eventLoopP99Ms: s.eventLoopP99Ms,
      peakRssBytes: s.peakRssBytes,
    }));
    report.host = {
      meanCpuPercent:
        report.samples.reduce((n, s) => n + s.host.cpuPercent, 0) /
        report.samples.length,
      minimumFreeRamBytes: Math.min(
        ...report.samples.map((s) => s.host.freeRamBytes),
      ),
    };
    report.flushFailures = report.finalSources.map((s) =>
      s.sdk.map((c) => c.stats.flushFailures),
    );
    const delivery = Object.values(report.delivery ?? {}).flat();
    report.healthyTransportFailures = delivery.filter(
      (attempt) =>
        (attempt.status !== 200 || attempt.error) &&
        !(
          report.outageStartedAt !== undefined &&
          attempt.startedAt <= (report.outageEndedAt ?? Infinity) &&
          attempt.startedAt + attempt.elapsedMs >= report.outageStartedAt
        ),
    ).length;
    report.gates = {
      workloadCompleted: !report.failure,
      measuredDuration: report.actualMeasuredMs >= report.targets.durationMs,
      businessFailures: report.businessFailures === 0,
      readFailures: report.readFailures === 0,
      storageFailures: report.storageFailures.length === 0,
      healthyTransportFailures: report.healthyTransportFailures === 0,
      collectorCpu:
        Number.isFinite(report.collectorMeanCpuPercentOfOneCore) &&
        report.collectorMeanCpuPercentOfOneCore <=
          report.targets.collectorMeanCpuPercentOfOneCore,
      sourceCpu: report.sourceCpu.every(
        (s) =>
          Number.isFinite(s.meanCpuPercentOfOneCore) &&
          s.meanCpuPercentOfOneCore <=
            report.targets.sourceMeanCpuPercentOfOneCore,
      ),
      exactBusinessCount:
        report.expected.restaurant === 1800 && report.expected.hotel === 1800,
      finalSources: report.finalSources.every(
        (s) =>
          s.healthy &&
          s.sdk.every((c) => c.stats.dropped === 0 && c.stats.pending === 0),
      ),
      sseDelivery: report.sse.snapshots >= 118 && report.sse.changes > 0,
      sseTransport: report.sse.failures.length === 0,
      httpLatency: ["create", "businessRead", "monitorRead"].every(
        (key) =>
          report.latency[key].p95Ms <= report.targets.httpP95Ms &&
          report.latency[key].p99Ms <= report.targets.httpP99Ms,
      ),
      completionLatency:
        report.latency.completion.p99Ms <=
        report.targets.businessCompletionP99Ms,
      collectorMemory:
        report.collectorPeakRssBytes <= report.targets.collectorPeakRssBytes,
      sourceMemory:
        report.sourcePeakRssBytes <= report.targets.sourcePeakRssBytes,
      collectorDirectory:
        report.directoryPeakBytes <= report.targets.directoryHardBytes,
    };
    await collectQualificationChecks(
      Object.entries(report.gates).map(([name, passed]) => ({
        name: "gate." + name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
        run: () => assert.equal(passed, true, name),
      })),
      recordFinalCheck,
    );
    report.finalChecksCompleted = true;
    save();
    assert.ok(
      report.finalChecks.every((result) => result.passed),
      "Final qualification checks failed",
    );
    report.completed = true;
  } catch (error) {
    report.finalFailure = failureEvidence(error);
    report.failure ??= report.finalFailure;
    process.exitCode = 1;
  } finally {
    if (pinned) {
      pinned.exec("ROLLBACK");
      pinned.close();
    }
    await stopStreams().catch(() => {});
    for (const child of children)
      await stopChild(child).catch(() => {
        child.kill();
      });
    await stopCollector().catch(() => {
      collector?.kill();
    });
    await rabbit?.close().catch(() => {});
    await redis?.close().catch(() => {});
    report.finishedAt = new Date().toISOString();
    save();
    console.log(
      JSON.stringify({
        completed: report.completed,
        directory,
        measuredMs: report.actualMeasuredMs,
        latency: report.latency,
        failure: report.failure,
      }),
    );
  }
}
