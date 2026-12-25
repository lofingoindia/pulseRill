import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { fixture } from "../../dist/tests/fixture.js";
import { nativeRabbitFixture } from "../../dist/tests/rabbitmq-native-fixture.js";
import { nativeBullRedisFixture } from "../../dist/tests/bullmq-native-fixture.js";
import { createMonitor } from "../../dist/src/server.js";
import { MonitorClient } from "./common.mjs";
import { startRestaurant } from "./restaurant.mjs";
import { startHotel } from "./hotel.mjs";
import {
  qualificationDirectory,
  qualificationReport,
} from "../../scripts/qualification-directory.mjs";

// Native functional evidence, never a latency/CPU/sampling-rate benchmark.
qualificationDirectory("messaging-functional");
const registrations = JSON.parse(
  readFileSync(new URL("sources.json", import.meta.url), "utf8"),
);
const report = {
  measuredAt: new Date().toISOString(),
  completed: false,
  productionQualified: false,
  performanceEvidence: false,
  sampling:
    "0.01 ceilings; enabled functional fixtures send a caller's sampled traceparent, which is followed at any ceiling",
  versions: { node: process.versions.node, rabbitmq: "4.3.6", redis: "8.0.5" },
  checks: [],
  workloads: [],
  sourceSha256: {},
};
for (const file of [
  "common.mjs",
  "restaurant.mjs",
  "hotel.mjs",
  "run.mjs",
  "qualify.mjs",
  "sources.json",
  "package.json",
  "package-lock.json",
])
  report.sourceSha256[file] = createHash("sha256")
    .update(readFileSync(new URL(file, import.meta.url)))
    .digest("hex");
for (const file of [
  "index.js",
  "metrics.js",
  "trace.js",
  "trust.js",
  "message-trace.js",
  "rabbitmq.js",
  "bullmq.js",
  "queues.js",
  "jobs.js",
  "custom.js",
])
  report.sourceSha256["sdk/" + file] = createHash("sha256")
    .update(
      readFileSync(
        new URL(
          "node_modules/@pulserill/sdk/dist/" + file,
          import.meta.url,
        ),
      ),
    )
    .digest("hex");
for (const [name, directory] of [
  ["amqplib", "amqplib"],
  ["bullmq", "bullmq"],
  ["redisDriver", "redis"],
  ["sdk", "@pulserill/sdk"],
])
  report.versions[name] = JSON.parse(
    readFileSync(
      new URL(`node_modules/${directory}/package.json`, import.meta.url),
      "utf8",
    ),
  ).version;
const record = (name) => report.checks.push({ name, passed: true });
const sleep = (ms) => new Promise((accept) => setTimeout(accept, ms));
async function until(check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(30);
  }
  throw Error("Native messaging condition deadline exceeded");
}
const f = fixture();
let collector,
  rabbit,
  redis,
  slowServer,
  closed = false;
const slowSockets = new Set();
const applications = new Set(),
  clients = new Set();
const credentials = new Map();
const captured = [];
let endpoint;
async function query(kind, path, service, extra = {}) {
  const scope = { app: kind + "-demo", environment: "demo" };
  const parameters = new URLSearchParams({
    ...scope,
    ...(service ? { service } : {}),
    from: String(Date.now() - 60000),
    limit: "1000",
    ...extra,
  });
  const response = await fetch(endpoint + path + "?" + parameters, {
    headers: { Authorization: "Bearer " + credentials.get(kind).read.token },
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(
    response.status,
    200,
    "Authorized monitoring query must succeed",
  );
  return (await response.json()).data;
}
function monitors(kind) {
  return Object.fromEntries(
    ["api", "worker"].map((role) => {
      const credential = credentials.get(kind)[role];
      const client = new MonitorClient({
        app: kind + "-demo",
        environment: "demo",
        service: role === "api" ? "http-api" : "queue-worker",
        instance: "native-example",
        endpoint,
        token: credential.token,
        sampleRate: 0.01,
        timers: false,
        timeoutMs: 500,
        transport: async (url, options) => {
          captured.push(String(options.body));
          return fetch(url, options);
        },
      });
      clients.add(client);
      return [role, client];
    }),
  );
}
async function flush(pair) {
  await Promise.all(Object.values(pair).map((client) => client.flush()));
}
async function exercise(kind, mode) {
  const pair = mode === "disabled" ? {} : monitors(kind);
  const apiKey = randomBytes(32).toString("hex"),
    messageKey = randomBytes(32).toString("hex");
  const redisUrl = redis
    ? new URL(`redis://127.0.0.1:${redis.port}`)
    : undefined;
  if (redisUrl) redisUrl.password = redis.connection.password;
  const start = kind === "restaurant" ? startRestaurant : startHotel;
  const application = await start({
    runId: randomBytes(4).toString("hex"),
    apiKey,
    messageKey,
    monitors: pair,
    brokerUrl: kind === "restaurant" ? rabbit.amqpUrl : redisUrl.href,
  });
  applications.add(application);
  const resource = kind === "restaurant" ? "/orders" : "/checkins";
  const request = (path, options = {}) =>
    fetch(application.url + path, {
      ...options,
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        ...options.headers,
      },
      signal: AbortSignal.timeout(5000),
    });
  try {
    for (const client of Object.values(pair))
      client.heartbeat("Healthy", "connected");
    await flush(pair); // Cold negotiation; business operations never flush/await monitoring.
    if (mode === "enabled")
      for (const client of Object.values(pair)) {
        assert.equal(client.stats().flushFailures, 0);
        assert.equal(client.samplingSnapshot().appliedRate, 0.01);
      }
    if (["unavailable", "slow"].includes(mode))
      for (const client of Object.values(pair))
        assert.ok(client.stats().flushFailures > 0);
    let response = await fetch(application.url + resource, {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 401);
    await response.body.cancel();
    response = await request(resource, {
      method: "POST",
      body: JSON.stringify({ id: "invalid" }),
    });
    assert.equal(response.status, 400);
    await response.body.cancel();
    response = await request(resource, {
      method: "POST",
      body: JSON.stringify({ id: randomUUID(), extra: true }),
    });
    assert.equal(response.status, 400);
    await response.body.cancel();
    response = await request(resource, {
      method: "POST",
      body: JSON.stringify({ id: randomUUID(), padding: "x".repeat(5000) }),
    });
    assert.equal(response.status, 413);
    await response.body.cancel();
    record(
      `${kind}/${mode}: authentication, exact input contract and body bound`,
    );
    const id = randomUUID(),
      delayMs = kind === "hotel" ? 600 : 0;
    const businessIds = [id];
    // At a ceiling of 0.01 almost no root is kept. A caller's sampled traceparent is
    // followed at any ceiling, so exactly these requests are traced.
    const callerTrace = randomBytes(16).toString("hex");
    const traced = mode === "enabled" && {
      headers: {
        traceparent: `00-${callerTrace}-${randomBytes(8).toString("hex")}-01`,
      },
    };
    let completed;
    const sentAt = Date.now();
    response = await request(resource, {
      method: "POST",
      ...traced,
      body: JSON.stringify({ id, delayMs }),
    });
    assert.equal(
      response.status,
      202,
      "Native producer must actually accept work",
    );
    await response.body.cancel();
    await until(async () => {
      const result = await request(resource + "/" + id);
      if (result.status === 404) {
        await result.body.cancel();
        return false;
      }
      assert.equal(result.status, 200);
      completed = await result.json();
      return completed.state === "completed";
    });
    assert.equal(completed.id, id);
    assert.equal(completed.delay_ms, delayMs);
    assert.equal(
      application.database.read(id).completed_at,
      completed.completed_at,
    );
    if (delayMs)
      assert.ok(
        completed.completed_at >= sentAt + delayMs - 10,
        "Delayed jobs cannot complete before source eligibility",
      );
    response = await request(resource, {
      method: "POST",
      ...traced,
      body: JSON.stringify({ id, delayMs }),
    });
    assert.equal(response.status, 202);
    await response.body.cancel();
    await sleep(150);
    assert.equal(
      application.database.read(id).completed_at,
      completed.completed_at,
      "Duplicate business work must preserve original completion",
    );
    if (kind === "hotel") {
      const regularId = randomUUID();
      businessIds.push(regularId);
      response = await request(resource, {
        method: "POST",
        ...traced,
        body: JSON.stringify({ id: regularId }),
      });
      assert.equal(response.status, 202);
      await response.body.cancel();
      await until(async () => {
        const result = await request(resource + "/" + regularId);
        if (result.status === 404) {
          await result.body.cancel();
          return false;
        }
        assert.equal(result.status, 200);
        await result.body.cancel();
        return application.database.read(regularId)?.delay_ms === 0;
      });
      record(
        `hotel/${mode}: regular and delayed jobs both complete through the native worker`,
      );
    }
    record(
      `${kind}/${mode}: real queue-to-durable-database completion and business idempotency`,
    );
    response = await request("/health");
    assert.equal(response.status, 200);
    await response.body.cancel();
    if (mode === "enabled") {
      await until(async () => {
        await flush(pair);
        const points = (await query(kind, "/v1/metrics", "queue-worker"))
          .points;
        return points.some(
          (point) => point.metric === "queue.processed" && point.value >= 1,
        );
      });
      const workerPoints = (await query(kind, "/v1/metrics", "queue-worker"))
        .points;
      const apiPoints = (await query(kind, "/v1/metrics", "http-api")).points;
      for (const [points, name] of [
        [workerPoints, "queue.processed"],
        [workerPoints, "db.operations"],
        [apiPoints, "queue.published"],
        [apiPoints, "http.requests"],
      ])
        assert.ok(
          points.some((point) => point.metric === name && point.value >= 1),
          "Actual source metrics must reach authorized history",
        );
      if (kind === "restaurant")
        assert.ok(
          workerPoints.some(
            (point) => point.metric === "queue.acks" && point.value >= 1,
          ),
        );
      if (kind === "restaurant")
        assert.ok(
          apiPoints.some(
            (point) => point.metric === "queue.confirmed" && point.value >= 1,
          ),
        );
      if (kind === "hotel")
        assert.ok(
          workerPoints.some(
            (point) => point.metric === "queue.queue_wait" && point.count >= 1,
          ),
        );
      const list = await query(kind, "/v1/traces", "queue-worker");
      const spans = [];
      for (const item of list)
        spans.push(...(await query(kind, "/v1/traces/" + item.id)).spans);
      const execution = spans.find(
        (span) =>
          span.kind === "worker" &&
          span.boundary === "internal" &&
          span.producerLink?.retained,
      );
      if (!execution) {
        report.traceFailure = {
          kind,
          receivedSpans: spans.map((span) => ({
            name: span.name,
            kind: span.kind,
            boundary: span.boundary,
            hasProducer: !!span.producerLink,
            retainedProducer: !!span.producerLink?.retained,
          })),
          sdk: Object.fromEntries(
            Object.entries(pair).map(([role, client]) => [
              role,
              client.stats(),
            ]),
          ),
          sentSpans: captured.flatMap((body) => {
            const packet = JSON.parse(body);
            return packet.app === kind + "-demo"
              ? (packet.spans ?? []).map((span) => ({
                  service: packet.service,
                  name: span.name,
                  kind: span.kind,
                  boundary: span.boundary,
                  hasProducer: !!span.producer,
                }))
              : [];
          }),
        };
      }
      assert.ok(
        execution,
        "Protected native producer link must be retained in its exact application",
      );
      assert.equal(execution.producerLink.service, "http-api");
      assert.equal(execution.producerLink.traceId, callerTrace);
      assert.notEqual(
        execution.trace,
        execution.producerLink.traceId,
        "Worker execution has a fresh trace root",
      );
      assert.ok(
        spans.some(
          (span) =>
            span.name === "db.query" &&
            span.parent === execution.id &&
            span.trace === execution.trace,
        ),
      );
      for (const businessId of businessIds)
        assert.ok(
          !JSON.stringify([...spans, ...workerPoints, ...apiPoints]).includes(
            businessId,
          ),
        );
      for (const secret of [
        apiKey,
        messageKey,
        credentials.get(kind).api.token,
        credentials.get(kind).worker.token,
        rabbit.password,
        redis.connection.password,
      ])
        assert.ok(
          !JSON.stringify(captured).includes(secret),
          "Secrets must never enter telemetry bodies",
        );
      for (const businessId of businessIds)
        assert.ok(
          !JSON.stringify(captured).includes(businessId),
          "Business identifiers must never enter telemetry bodies",
        );
      for (const client of Object.values(pair)) {
        assert.equal(
          client.stats().dropped,
          0,
          "Enabled example telemetry must not be rejected or lost",
        );
        assert.equal(client.stats().flushFailures, 0);
      }
      record(
        `${kind}: authenticated historical metrics, retained producer link, database child and telemetry privacy`,
      );
      report.workloads.push({
        kind,
        mode,
        completed: true,
        delayed: !!delayMs,
        linkedWorkerTraces: spans.filter(
          (span) => span.kind === "worker" && span.producerLink?.retained,
        ).length,
        sdk: Object.fromEntries(
          Object.entries(pair).map(([role, client]) => [role, client.stats()]),
        ),
      });
    } else
      report.workloads.push({
        kind,
        mode,
        completed: true,
        delayed: !!delayMs,
      });
    if (["unavailable", "slow"].includes(mode)) {
      assert.ok(
        Object.values(pair).every((client) => client.stats().flushFailures > 0),
      );
      record(
        `${kind}/${mode}: collector transport failure does not prevent native business completion`,
      );
    }
  } finally {
    await application.close();
    applications.delete(application);
    await Promise.all(
      Object.values(pair).map(async (client) => {
        await client.shutdown(1000);
        clients.delete(client);
      }),
    );
  }
}
try {
  for (const registration of registrations) f.store.register(registration);
  for (const kind of ["restaurant", "hotel"]) {
    const scope = { app: kind + "-demo", environment: "demo" };
    credentials.set(kind, {
      read: f.store.issue({
        role: "read",
        owner: "example-tests",
        scopes: [scope],
      }),
      api: f.store.issue({
        role: "ingest",
        owner: "example-tests",
        scopes: [scope],
        service: "http-api",
      }),
      worker: f.store.issue({
        role: "ingest",
        owner: "example-tests",
        scopes: [scope],
        service: "queue-worker",
      }),
    });
  }
  collector = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  await collector.app.listen({ host: "127.0.0.1", port: 0 });
  endpoint = "http://127.0.0.1:" + collector.app.server.address().port;
  rabbit = await nativeRabbitFixture(false);
  const rabbitInfo = await rabbit.request("/api/overview");
  assert.equal(
    (await rabbitInfo.json()).rabbitmq_version,
    report.versions.rabbitmq,
  );
  redis = await nativeBullRedisFixture();
  const redisOwner = redis.client();
  try {
    await redisOwner.connect();
    assert.ok(
      (await redisOwner.info("server")).includes("redis_version:8.0.5"),
    );
  } finally {
    if (redisOwner.isOpen) redisOwner.destroy();
  }
  record("Owned native engine versions verified");
  for (const mode of ["disabled", "enabled"])
    for (const kind of ["restaurant", "hotel"]) await exercise(kind, mode);
  const crossScope = await fetch(
    endpoint + "/v1/traces?app=hotel-demo&environment=demo",
    {
      headers: {
        Authorization: "Bearer " + credentials.get("restaurant").read.token,
      },
      signal: AbortSignal.timeout(3000),
    },
  );
  assert.equal(crossScope.status, 403);
  await crossScope.body.cancel();
  record("Restaurant read authority cannot query Hotel traces");
  await collector.app.close();
  closed = true;
  for (const kind of ["restaurant", "hotel"])
    await exercise(kind, "unavailable");
  slowServer = createServer((request) => {
    request.resume();
  }); // Accept owned HTTP, deliberately never respond.
  slowServer.on("connection", (socket) => {
    if (slowSockets.size >= 16) return socket.destroy();
    slowSockets.add(socket);
    socket.once("close", () => slowSockets.delete(socket));
  });
  slowServer.listen(0, "127.0.0.1");
  await once(slowServer, "listening");
  endpoint = "http://127.0.0.1:" + slowServer.address().port;
  for (const kind of ["restaurant", "hotel"]) await exercise(kind, "slow");
  report.completed = true;
} finally {
  for (const application of applications) await application.close();
  await Promise.all([...clients].map((client) => client.shutdown(1000)));
  if (collector && !closed) await collector.app.close();
  if (slowServer) {
    for (const socket of slowSockets) socket.destroy();
    slowServer.closeAllConnections();
    await new Promise((accept, reject) =>
      slowServer.close((error) => (error ? reject(error) : accept())),
    );
  }
  await rabbit?.close();
  await redis?.close();
  const fixtureDirectory = resolve(f.directory);
  assert.equal(dirname(fixtureDirectory), resolve(tmpdir()));
  assert.ok(basename(fixtureDirectory).startsWith("monitor-fault-"));
  f.destroy(); // Only the verified exact temporary collector directory is removed.
  writeFileSync(qualificationReport(), JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({
      completed: report.completed,
      checks: report.checks.length,
      workloads: report.workloads.length,
      productionQualified: false,
    }),
  );
}
