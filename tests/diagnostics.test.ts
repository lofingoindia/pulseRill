import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { Store } from "../src/store.js";
import { configuration } from "../src/config.js";
import { createMonitor } from "../src/server.js";
import { actorSignature } from "../src/actor.js";
import {
  changeDiagnostics,
  diagnosticView,
  samplingAcknowledgment,
  expireDiagnostics,
} from "../src/diagnostics.js";
import { MonitorClient, type MonitorOptions } from "../sdk/index.js";

const sourceOptions: MonitorOptions = {
  app: "restaurant",
  environment: "test",
  service: "api",
  instance: "node-1",
  endpoint: "http://127.0.0.1:1",
  token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
  timers: false,
  sampleRate: 0.01,
};
// Diagnostics raise sampling temporarily, so these tests run a collector whose
// ordinary sampling is low (the default is now 100%).
const lowSampling = {
  NODE_ENV: "test",
  HM_MAX_SAMPLE_RATE: "0.01",
  HM_MAX_DIAGNOSTIC_SAMPLE_RATE: "0.05",
};
const actor = () => ({
  actor: "operator",
  nonce: randomBytes(16).toString("hex"),
});
const start = (revision = 0) => ({
  app: "restaurant",
  environment: "test",
  service: "api",
  action: "start" as const,
  revision,
  reason: "Investigate safe latency aggregate",
  rate: 0.05,
  durationSeconds: 60,
});

test("diagnostics are finite, revision-bound, audited and expire once without losing historical intent", () => {
  const f = fixture(lowSampling),
    now = Date.now(),
    source = { ...f.scope, service: "api" };
  try {
    const desired = changeDiagnostics(f.store, start(), actor(), now);
    assert.equal(desired.desired.revision, 1);
    assert.equal(desired.desired.active, true);
    assert.equal(desired.appliedCoverage, "unobserved");
    assert.equal(desired.budget.estimatedAdditionalTraces, null);
    assert.throws(
      () => changeDiagnostics(f.store, start(), actor(), now),
      /revision_conflict/,
    );
    assert.throws(
      () =>
        changeDiagnostics(
          f.store,
          { ...start(1), durationSeconds: 901 },
          actor(),
          now,
        ),
      /diagnostic_bound/,
    );
    assert.throws(
      () =>
        changeDiagnostics(f.store, { ...start(1), rate: 0.1 }, actor(), now),
      /diagnostic_bound/,
    );
    assert.throws(
      () =>
        changeDiagnostics(f.store, { ...start(1), rate: 0.001 }, actor(), now),
      /diagnostic_bound/,
    );
    assert.throws(
      () =>
        changeDiagnostics(
          f.store,
          { ...start(), service: "missing" },
          actor(),
          now,
        ),
      /service_not_found/,
    );
    const revision = f.store.sequence();
    expireDiagnostics(f.store, now + 59999);
    assert.equal(f.store.sequence(), revision);
    expireDiagnostics(f.store, now + 60000);
    assert.equal(f.store.sequence(), revision + 1);
    expireDiagnostics(f.store, now + 60001);
    assert.equal(f.store.sequence(), revision + 1);
    const expired = diagnosticView(f.store, source, now + 60000);
    assert.equal(expired.desired.active, false);
    assert.equal(expired.desired.rate, 0.05);
    assert.equal(expired.desired.effectiveRate, 0.01);
    assert.equal(expired.desired.actor, "operator");
    assert.equal(
      samplingAcknowledgment(f.store, source, now + 60000).diagnosticRate,
      null,
    );
    const audit = f.store.all<{ kind: string; before: string; after: string }>(
      "SELECT * FROM audit",
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].kind, "diagnostic");
    const used = actor();
    changeDiagnostics(
      f.store,
      {
        ...source,
        action: "stop",
        revision: 1,
        reason: "Conclude the diagnostic investigation",
      },
      used,
      now + 60000,
    );
    assert.throws(
      () => changeDiagnostics(f.store, start(2), used, now + 60000),
      /assertion_replayed/,
    );
  } finally {
    f.destroy();
  }
});

test("diagnostic settings survive SQLite restart and runtime environment ceilings clamp historical policy", () => {
  const f = fixture(lowSampling),
    now = Date.now();
  let restored: Store | undefined;
  try {
    changeDiagnostics(
      f.store,
      { ...start(), durationSeconds: 900 },
      actor(),
      now,
    );
    f.store.close();
    restored = new Store({
      ...f.config,
      maxDiagnosticSampleRate: 0.02,
      maxDiagnosticSeconds: 60,
    });
    const view = diagnosticView(
      restored,
      { ...f.scope, service: "api" },
      now + 100,
    );
    assert.equal(view.desired.revision, 1);
    assert.equal(view.desired.effectiveRate, 0.02);
    assert.equal(view.desired.expiresAt, now + 900000);
    assert.equal(view.desired.effectiveExpiresAt, now + 60000);
    assert.equal(
      samplingAcknowledgment(
        restored,
        { ...f.scope, service: "api" },
        now + 100,
      ).expiresAt,
      now + 60000,
    );
    const sequence = restored.sequence();
    expireDiagnostics(restored, now + 60000);
    assert.equal(restored.sequence(), sequence + 1);
    assert.equal(
      samplingAcknowledgment(
        restored,
        { ...f.scope, service: "api" },
        now + 60000,
      ).diagnosticRate,
      null,
    );
    assert.throws(() =>
      configuration({
        HM_MAX_SAMPLE_RATE: "0.03",
        HM_MAX_DIAGNOSTIC_SAMPLE_RATE: "0.02",
      }),
    );
    assert.throws(() => configuration({ HM_MAX_DIAGNOSTIC_SECONDS: "3601" }));
  } finally {
    restored?.close();
    f.destroy();
  }
});

test("sampling reports are scoped, transactional, freshest per boot and bounded by declared source ceilings", () => {
  const f = fixture(lowSampling),
    now = Date.now(),
    source = { ...f.scope, service: "api" };
  try {
    changeDiagnostics(f.store, start(), actor(), now);
    const sampling = {
      ordinaryCeiling: 0.01,
      diagnosticCeiling: 0.03,
      maxDiagnosticSeconds: 900,
      ordinaryRate: 0.01,
      appliedRate: 0.03,
      revision: 1,
      expiresAt: now + 59000,
    };
    const body = {
      ...metricBatch(now),
      metrics: undefined,
      status: "Healthy" as const,
      reason: "connected",
      capabilities: [],
      dependencies: [],
      sampling,
    };
    const { metrics: _, ...heartbeat } = body;
    f.store.ingestHeartbeat(heartbeat, f.credential, now);
    const limited = diagnosticView(f.store, source, now);
    assert.equal(limited.applied[0].state, "limited");
    assert.equal(limited.applied[0].appliedRate, 0.03);
    f.store.ingestHeartbeat(
      {
        ...heartbeat,
        sequence: 2,
        end: now - 200,
        sampling: { ...sampling, revision: 0 },
      },
      f.credential,
      now,
    );
    assert.equal(diagnosticView(f.store, source, now).applied[0].revision, 1);
    assert.throws(
      () =>
        f.store.ingestHeartbeat(
          {
            ...heartbeat,
            sequence: 3,
            sampling: { ...sampling, appliedRate: 0.04 },
          },
          f.credential,
          now,
        ),
      /invalid_sampling_report/,
    );
    assert.equal(
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM receipts WHERE kind='heartbeat'",
      )?.n,
      2,
    );
    assert.equal(
      diagnosticView(f.store, source, now + 121000).applied[0].state,
      "stale",
    );
    f.store.cleanup(now + 86401000);
    assert.equal(f.store.all("SELECT * FROM source_sampling").length, 0);
    assert.equal(
      f.store.all("SELECT * FROM audit WHERE kind='diagnostic'").length,
      1,
    );
  } finally {
    f.destroy();
  }
});

test("SDK negotiates explicit diagnostic ceilings, automatically expires offline and never resurrects an old revision", async (context) => {
  let mono = 100,
    wall = Date.now(),
    revision = 1,
    diagnosticRate: number | null = 0.08,
    remaining = 60000;
  context.mock.method(performance, "now", () => mono);
  context.mock.method(Date, "now", () => wall);
  const client = new MonitorClient({
    ...sourceOptions,
    diagnosticSampleRate: 0.03,
    maxDiagnosticSeconds: 60,
    transport: async () =>
      new Response(
        JSON.stringify({
          data: {
            sampleRate: 0.005,
            sampling: {
              revision,
              ordinaryRate: 0.005,
              diagnosticRate,
              expiresAt: diagnosticRate === null ? null : wall + remaining,
              serverTime: wall,
              maxDurationSeconds: 900,
            },
          },
        }),
      ),
  });
  const deliver = async () => {
    client.heartbeat("Healthy", "connected");
    await client.flush();
  };
  try {
    await deliver();
    assert.equal(client.sampleRate, 0.03);
    assert.equal(client.samplingSnapshot().ordinaryRate, 0.005);
    client.options.sampleRate = 0.1;
    client.options.diagnosticSampleRate = 0.1;
    assert.equal(client.samplingSnapshot().ordinaryCeiling, 0.01);
    mono += 30000;
    wall -= 86400000;
    remaining = 300000;
    await deliver();
    assert.ok(client.samplingSnapshot().expiresAt! <= wall + 30000);
    mono += 30001;
    assert.equal(client.sampleRate, 0.005);
    await deliver();
    assert.equal(
      client.sampleRate,
      0.005,
      "Repeated expired revision cannot extend capture",
    );
    revision = 2;
    remaining = 60000;
    await deliver();
    assert.equal(client.sampleRate, 0.03);
    revision = 3;
    diagnosticRate = null;
    await deliver();
    assert.equal(client.sampleRate, 0.005);
    revision = 2;
    diagnosticRate = 0.08;
    await deliver();
    assert.equal(client.sampleRate, 0.005);
  } finally {
    await client.shutdown();
  }
});

test("SDK defaults preserve the V1 ceiling and V1 collector heartbeat compatibility", async () => {
  const packets: { sampling?: unknown }[] = [];
  const client = new MonitorClient({
    ...sourceOptions,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: { sampleRate: 0.1 } }));
    },
  });
  try {
    for (let i = 0; i < 2; i++) {
      client.heartbeat("Healthy", "connected");
      await client.flush();
    }
    assert.ok(packets.every((packet) => packet.sampling === undefined));
    assert.equal(client.sampleRate, 0.01);
    client.sampleRate = 0.1;
    assert.equal(client.sampleRate, 0.01);
    assert.throws(
      () =>
        new MonitorClient({ ...sourceOptions, diagnosticSampleRate: 0.001 }),
    );
    assert.throws(
      () => new MonitorClient({ ...sourceOptions, maxDiagnosticSeconds: 3601 }),
    );
  } finally {
    await client.shutdown();
  }
});

test("SDK deducts acknowledgment latency and rejects malformed or older policy without changing ordinary sampling", async (context) => {
  let mono = 100,
    wall = Date.now();
  context.mock.method(performance, "now", () => mono);
  context.mock.method(Date, "now", () => wall);
  let sampling = {
    revision: 1,
    ordinaryRate: 0.003,
    diagnosticRate: 0.05,
    expiresAt: wall + 60000,
    serverTime: wall,
    maxDurationSeconds: 60,
  };
  const client = new MonitorClient({
    ...sourceOptions,
    diagnosticSampleRate: 0.03,
    maxDiagnosticSeconds: 60,
    transport: async () => {
      mono += 7000;
      return new Response(
        JSON.stringify({ data: { sampleRate: 0.1, sampling } }),
      );
    },
  });
  const deliver = async () => {
    client.heartbeat("Healthy", "connected");
    await client.flush();
  };
  try {
    await deliver();
    assert.equal(client.sampleRate, 0.03);
    assert.equal(client.samplingSnapshot().expiresAt, wall + 53000);
    sampling = { ...sampling, revision: 0, ordinaryRate: 0.01 };
    await deliver();
    assert.equal(client.samplingSnapshot().ordinaryRate, 0.003);
    sampling = {
      ...sampling,
      revision: 2,
      ordinaryRate: 0.01,
      diagnosticRate: 0.001,
    };
    await deliver();
    assert.equal(client.samplingSnapshot().revision, 1);
    assert.equal(client.samplingSnapshot().ordinaryRate, 0.003);
    wall += 86400000;
    mono = 60101;
    assert.equal(client.sampleRate, 0.003);
  } finally {
    await client.shutdown();
  }
});

test("real SSE signals diagnostic start and offline expiry, and revocation closes the protected stream", async () => {
  const f = fixture(lowSampling),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint =
      "http://127.0.0.1:" +
      (monitor.app.server.address() as { port: number }).port;
    const response = await fetch(
      endpoint + "/v1/stream?app=restaurant&environment=test",
      {
        headers: { authorization: "Bearer " + f.read.token },
        signal: controller.signal,
      },
    );
    assert.equal(response.status, 200);
    const reader = response.body!.getReader(),
      decoder = new TextDecoder();
    assert.match(
      decoder.decode((await reader.read()).value),
      /event: snapshot/,
    );
    const now = Date.now();
    changeDiagnostics(f.store, start(), actor(), now);
    monitor.publish();
    const changed = decoder.decode((await reader.read()).value);
    assert.match(changed, /event: change/);
    assert.ok(!changed.includes(f.ingest.token));
    expireDiagnostics(f.store, now + 60000);
    monitor.publish();
    const expired = decoder.decode((await reader.read()).value);
    assert.match(expired, /event: change/);
    assert.notEqual(expired, changed);
    assert.equal(
      diagnosticView(f.store, { ...f.scope, service: "api" }, now + 60000)
        .desired.active,
      false,
    );
    f.store.revoke(f.read.id);
    monitor.publish("heartbeat");
    assert.equal((await reader.read()).done, true);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await monitor.close();
    f.destroy();
  }
});

test("collector maintenance automatically signals an expired persisted investigation without a source or query poll", async () => {
  const f = fixture(lowSampling);
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    logger: false,
  });
  const controller = new AbortController(),
    timeout = setTimeout(() => controller.abort(), 5000);
  try {
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint =
      "http://127.0.0.1:" +
      (monitor.app.server.address() as { port: number }).port;
    const response = await fetch(
      endpoint + "/v1/stream?app=restaurant&environment=test",
      {
        headers: { authorization: "Bearer " + f.read.token },
        signal: controller.signal,
      },
    );
    const reader = response.body!.getReader(),
      decoder = new TextDecoder();
    assert.match(
      decoder.decode((await reader.read()).value),
      /event: snapshot/,
    );
    // Stored already expired, and only now that the stream listens: a change
    // published before a client connects is not sent to it again.
    changeDiagnostics(f.store, start(), actor(), Date.now() - 60001);
    assert.match(decoder.decode((await reader.read()).value), /event: change/);
    assert.equal(
      f.store.one<{ notified: number }>(
        "SELECT notified FROM diagnostic_policies",
      )!.notified,
      1,
    );
    assert.equal(
      diagnosticView(f.store, { ...f.scope, service: "api" }).desired.active,
      false,
    );
    assert.equal(f.store.all("SELECT * FROM source_sampling").length, 0);
    assert.equal(
      f.store.all("SELECT * FROM audit WHERE kind='diagnostic'").length,
      1,
    );
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await monitor.close();
    f.destroy();
  }
});

test("real HTTP diagnostic controls require exact admin scope and signed actor, negotiate applied state, and expose audit safely", async () => {
  const f = fixture(lowSampling),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const admin = f.store.issue({
    role: "admin",
    scopes: [f.scope],
    owner: "operator",
  });
  let client: MonitorClient | undefined;
  try {
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint =
      "http://127.0.0.1:" +
      (monitor.app.server.address() as { port: number }).port;
    const assertion = { ...actor(), actor: ".operator", timestamp: Date.now() },
      body = start();
    const headers = {
      authorization: "Bearer " + admin.token,
      "content-type": "application/json",
      "x-monitor-actor": assertion.actor,
      "x-monitor-time": String(assertion.timestamp),
      "x-monitor-nonce": assertion.nonce,
      "x-monitor-signature": actorSignature(
        f.config.actorKey!,
        admin.id,
        "PATCH",
        "/v1/diagnostics",
        body,
        assertion,
      ),
    };
    assert.equal(
      (
        await monitor.app.inject({
          method: "PATCH",
          url: "/v1/diagnostics",
          headers: { authorization: "Bearer " + admin.token },
          payload: body,
        })
      ).statusCode,
      403,
    );
    const created = await fetch(endpoint + "/v1/diagnostics", {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(created.status, 200);
    assert.equal((await created.json()).data.desired.active, true);
    assert.equal(
      (
        await monitor.app.inject({
          method: "PATCH",
          url: "/v1/diagnostics",
          headers,
          payload: body,
        })
      ).statusCode,
      409,
    );
    const readHeaders = { authorization: "Bearer " + f.read.token },
      query = "/v1/diagnostics?app=restaurant&environment=test&service=api";
    const read = () =>
      monitor.app.inject({ method: "GET", url: query, headers: readHeaders });
    client = new MonitorClient({
      ...sourceOptions,
      endpoint,
      token: f.ingest.token,
      diagnosticSampleRate: 0.03,
    });
    client.heartbeat("Healthy", "connected");
    await client.flush();
    assert.equal(client.sampleRate, 0.03);
    assert.equal((await read()).json().data.appliedCoverage, "unobserved");
    client.heartbeat("Healthy", "connected");
    await client.flush();
    const observed = await read();
    assert.equal(observed.statusCode, 200);
    assert.equal(observed.json().data.applied[0].state, "limited");
    assert.equal(observed.json().data.applied[0].evidence, "source_reported");
    assert.equal(
      (
        await monitor.app.inject({
          method: "GET",
          url: "/v1/diagnostics?app=foreign&environment=test&service=api",
          headers: readHeaders,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await monitor.app.inject({
          method: "GET",
          url: "/v1/diagnostics?app=restaurant&environment=test",
          headers: readHeaders,
        })
      ).statusCode,
      422,
    );
    const audit = await monitor.app.inject({
      method: "GET",
      url: "/v1/settings/audit?app=restaurant&environment=test",
      headers: readHeaders,
    });
    assert.equal(audit.statusCode, 200);
    assert.equal(audit.json().data[0].kind, "diagnostic");
    assert.equal(audit.json().data[0].after.actor, ".operator");
    assert.equal(
      JSON.stringify(observed.json()).includes(f.ingest.token),
      false,
    );
    assert.match(observed.headers["cache-control"] as string, /no-store/);
  } finally {
    if (client) await client.shutdown();
    await monitor.close();
    f.destroy();
  }
});
