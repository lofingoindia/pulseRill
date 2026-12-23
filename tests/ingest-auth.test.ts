// Ingest authorization and identity for every route (#100, #160, #166, #167,
// #168): one admission (Store.admitSource) for protocol v1, v2 and OTLP, the
// signals each credential kind may send, the per-source checks that a services
// (Collector) credential keeps, and resource identity on OTLP and v2.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fixture, metricBatch } from "./fixture.js";
import {
  encode,
  otlpRequest,
  otlpSpan,
  spanId,
  traceId,
  type Encoding,
} from "./otlp-encode.js";
import { createMonitor } from "../src/server.js";
import { serviceEvidence } from "../src/health.js";
import { changeCredential, registrationView } from "../src/management.js";
import type { Credential } from "../src/store.js";
import type { Heartbeat, TracesBatchV2 } from "../src/protocol.js";

const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: "test",
  HM_REQUESTS_PER_MINUTE: "1000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
  ...extra,
});
const scopeResource = {
  "service.namespace": "restaurant",
  "deployment.environment.name": "test",
};
type Fixture = ReturnType<typeof fixture>;
function register(f: Fixture, service: string) {
  f.store.register({
    ...f.scope,
    service,
    type: "api",
    displayName: service,
    metricNames: ["http.requests"],
    labels: { route: ["/orders/:id"] },
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
}
const codeOf = (run: () => unknown) => {
  try {
    run();
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};
const identity = (f: Fixture, service: string, now: number) => ({
  version: 1 as const,
  ...f.scope,
  service,
  instance: "node-1",
  boot: randomUUID(),
  sequence: 1,
  start: now,
  end: now,
});
const v2Packet = (
  f: Fixture,
  service: string,
  now: number,
  resource: Record<string, string> = {},
): TracesBatchV2 => ({
  ...identity(f, service, now),
  version: 2,
  resource: { attributes: resource },
  spans: [
    {
      traceId: traceId(),
      spanId: spanId(),
      name: "op",
      kind: "internal",
      start: now - 10,
      durationMs: 1,
    },
  ],
});
/** The outcome of each signal kind sent by `credential` for `service`. */
function kinds(f: Fixture, credential: Credential, service: string) {
  const now = Date.now();
  return {
    metrics: codeOf(() =>
      f.store.ingestMetrics({ ...metricBatch(now), service }, credential, now),
    ),
    heartbeat: codeOf(() =>
      f.store.ingestHeartbeat(
        {
          ...identity(f, service, now),
          status: "Healthy",
          reason: "connected",
          capabilities: [],
          dependencies: [],
        },
        credential,
        now,
      ),
    ),
    events: codeOf(() =>
      f.store.ingestEvents(
        {
          ...identity(f, service, now),
          events: [{ code: "worker_failed", severity: "warning" }],
        },
        credential,
        now,
      ),
    ),
    // A queue packet for an unregistered queue: admitted sources fail later
    // (not an authorization refusal), refused ones at admission.
    queues: (() => {
      const result = codeOf(() =>
        f.store.ingestQueues(
          {
            ...identity(f, service, now),
            queues: [
              { engine: "redis", queue: "jobs", observedAt: now, capabilities: [] },
            ],
          },
          credential,
          now,
        ),
      );
      return ["source_denied", "scope_denied", "source_disabled"].includes(result)
        ? result
        : "admitted";
    })(),
    tracesV1: codeOf(() =>
      f.store.ingestTraces(
        {
          ...identity(f, service, now),
          spans: [
            {
              traceId: traceId(),
              spanId: spanId(),
              name: "http.request",
              kind: "server",
              start: now - 10,
              durationMs: 1,
              attributes: {},
            },
          ],
        },
        credential,
        now,
      ),
    ),
    tracesV2: codeOf(() =>
      f.store.ingestTraces(v2Packet(f, service, now), credential, now),
    ),
  };
}
const all = (outcome: string) => ({
  metrics: outcome,
  heartbeat: outcome,
  events: outcome,
  queues: outcome === "ok" ? "admitted" : outcome,
  tracesV1: outcome,
  tracesV2: outcome,
});
const tracesOnly = {
  ...all("source_denied"),
  tracesV1: "ok",
  tracesV2: "ok",
};

test("a known credential id with a wrong secret is refused (401) on reads and ingest", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const ask = async (token: string, body?: object) => {
      const response = await monitor.app.inject({
        method: body ? "POST" : "GET",
        url: body
          ? "/v1/ingest/metrics"
          : "/v1/settings?" + new URLSearchParams(f.scope),
        headers: { authorization: "Bearer " + token },
        payload: body,
      });
      return [response.statusCode, response.json().error];
    };
    for (const [{ token }, body] of [
      [f.read, undefined],
      [f.ingest, metricBatch()],
    ] as const) {
      const at = token.indexOf(".") + 1;
      const flip = (i: number) =>
        token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
      for (const wrong of [flip(at), flip(at + 20), token.slice(0, at) + "A".repeat(43)])
        assert.deepEqual(await ask(wrong, body), [401, "unauthorized"]);
      assert.deepEqual(await ask(token, body), [200, undefined]);
    }
    // Another credential's secret does not open this one.
    const [id] = f.read.token.split("."),
      [, secret] = f.ingest.token.split(".");
    assert.deepEqual(await ask(`${id}.${secret}`), [401, "unauthorized"]);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a trace packet may be gzip-compressed: same receipt, bounded inflation, nothing inflated before authentication (#115)", async () => {
  const f = fixture(env({ HM_MAX_BODY_BYTES: "65536", HM_MAX_TRACE_BODY_BYTES: "262144" }));
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const send = async (
      body: Buffer,
      encoding?: string,
      { token = f.ingest.token, path = "traces" } = {},
    ) => {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/" + path,
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          ...(encoding === undefined ? {} : { "content-encoding": encoding }),
        },
        payload: body,
      });
      const { error, data } = response.json();
      return [response.statusCode, error ?? data.duplicate];
    };
    const packet = v2Packet(f, "api", Date.now()),
      plain = Buffer.from(JSON.stringify(packet)),
      gzip = gzipSync(plain);
    assert.deepEqual(await send(gzip, "gzip"), [200, false]);
    assert.equal(f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spans")!.n, packet.spans.length);
    // The same packet again, compressed or not, is a replay.
    assert.deepEqual(await send(gzipSync(plain, { level: 1 }), "GZIP"), [200, true]);
    assert.deepEqual(await send(plain), [200, true]);
    assert.deepEqual(await send(plain, "identity"), [200, true]);
    // Other compression, damage, and a body that lies about its encoding.
    assert.deepEqual(await send(gzip, "br"), [415, "unsupported_encoding"]);
    assert.deepEqual(await send(gzip, "gzip, gzip"), [415, "unsupported_encoding"]);
    for (const [body, encoding] of [
      [gzip.subarray(0, gzip.length - 12), "gzip"],
      [plain, "gzip"],
      [Buffer.alloc(0), "gzip"],
      [gzip, undefined],
      [gzipSync('{"__proto__":{"a":1}}'), "gzip"],
      [gzipSync("not json"), "gzip"],
    ] as const)
      assert.deepEqual(await send(body, encoding), [400, "invalid_request"]);
    // The limit holds for the inflated body: one of 100 MiB in 100 KiB.
    const bomb = gzipSync(Buffer.alloc(100 * 1024 * 1024, 32));
    assert.ok(bomb.length < 262144);
    assert.deepEqual(await send(bomb, "gzip"), [413, "decoded_body_limit"]);
    const spaced = (size: number) => gzipSync(Buffer.concat([plain, Buffer.alloc(size - plain.length, 32)]));
    assert.deepEqual(await send(spaced(262144), "gzip"), [200, true]);
    assert.deepEqual(await send(spaced(262145), "gzip"), [413, "decoded_body_limit"]);
    // Refused for its credential, not its content: it was never inflated.
    assert.deepEqual(await send(bomb, "gzip", { token: "wrong" }), [401, "unauthorized"]);
    // Compression belongs to the trace route only.
    assert.equal((await send(gzipSync(JSON.stringify(metricBatch())), "gzip", { path: "metrics" }))[0], 400);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("#167: a services credential sends traces only, for the services it lists; a source credential sends everything for its own service", () => {
  // Every packet is a new boot of one instance.
  const f = fixture(env({ HM_MAX_INSTANCES: "100" }));
  try {
    register(f, "billing");
    register(f, "cart");
    const issue = (spec: Record<string, unknown>) =>
      f.store.authenticate(
        "Bearer " +
          f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], ...spec })
            .token,
      );
    const listed = issue({ services: ["api", "billing"] });
    const star = issue({ services: "*" });
    const billing = issue({ service: "billing" });
    // Source credentials: every kind, own service only.
    assert.deepEqual(kinds(f, f.credential, "api"), all("ok"));
    assert.deepEqual(kinds(f, f.credential, "billing"), all("source_denied"));
    assert.deepEqual(kinds(f, billing, "billing"), all("ok"));
    // Services credentials: traces (v1 and v2) for what they list, never
    // metrics, heartbeats, queues or events (health and incidents).
    assert.deepEqual(kinds(f, listed, "api"), tracesOnly);
    assert.deepEqual(kinds(f, listed, "billing"), tracesOnly);
    assert.deepEqual(kinds(f, listed, "cart"), all("source_denied"));
    for (const service of ["api", "billing", "cart"])
      assert.deepEqual(kinds(f, star, service), tracesOnly, service);
    // "*" covers a service registered after the credential was issued.
    register(f, "later");
    assert.deepEqual(kinds(f, star, "later"), tracesOnly);
    // Another environment is never covered.
    assert.equal(
      codeOf(() =>
        f.store.ingestTraces(
          { ...v2Packet(f, "api", Date.now()), environment: "production" },
          star,
        ),
      ),
      "scope_denied",
    );
  } finally {
    f.destroy();
  }
});

test("#167: the HTTP ingest routes refuse a services credential's metrics, heartbeats, queues and events with 403", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const token = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" }).token;
    const now = Date.now();
    const bodies: Record<string, unknown> = {
      metrics: metricBatch(now),
      heartbeat: {
        ...identity(f, "api", now),
        status: "Healthy",
        reason: "connected",
        capabilities: [],
        dependencies: [],
      },
      queues: {
        ...identity(f, "api", now),
        queues: [{ engine: "redis", queue: "jobs", observedAt: now, capabilities: [] }],
      },
      events: { ...identity(f, "api", now), events: [{ code: "worker_failed", severity: "warning" }] },
      traces: v2Packet(f, "api", now),
    };
    const statuses: Record<string, [number, string]> = {};
    for (const [kind, body] of Object.entries(bodies)) {
      const response = await monitor.app.inject({
        method: "POST",
        url: `/v1/ingest/${kind}`,
        headers: { authorization: "Bearer " + token },
        payload: body as object,
      });
      statuses[kind] = [response.statusCode, response.json().error ?? "ok"];
    }
    assert.deepEqual(statuses, {
      metrics: [403, "source_denied"],
      heartbeat: [403, "source_denied"],
      queues: [403, "source_denied"],
      events: [403, "source_denied"],
      traces: [200, "ok"],
    });
    assert.equal(f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts WHERE kind<>'traces'")!.count, 0);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("#167: source_disabled applies to each source a services credential sends for, on every trace route", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    register(f, "billing");
    const issued = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" });
    const credential = f.store.authenticate("Bearer " + issued.token);
    f.store.run("UPDATE services SET policy=json_set(policy,'$.enabled',json('false')) WHERE id='billing'");
    assert.equal(codeOf(() => f.store.ingestTraces(v2Packet(f, "billing", Date.now()), credential)), "source_disabled");
    assert.equal(codeOf(() => f.store.ingestTraces(v2Packet(f, "api", Date.now()), credential)), "ok");
    const now = Date.now();
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/traces",
      headers: { authorization: "Bearer " + issued.token, "content-type": "application/json" },
      payload: encode(
        otlpRequest([
          { resource: { ...scopeResource, "service.name": "api" }, spans: [otlpSpan(now)] },
          { resource: { ...scopeResource, "service.name": "billing" }, spans: [otlpSpan(now), otlpSpan(now)] },
        ]),
        "json",
      ),
    });
    assert.equal(response.statusCode, 200);
    assert.match(response.json().partialSuccess.errorMessage, /^2 of 3 spans rejected: source_disabled 2 \(the service is disabled: restaurant\/test\/billing\)$/);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("#167: the per-source credential cap counts every credential that can send for the source, services credentials included", () => {
  const f = fixture(env());
  try {
    register(f, "billing");
    const operator = f.store.authenticate(
      "Bearer " + f.store.issue({ role: "admin", owner: "operator", scopes: [f.scope], provisioning: true }).token,
    );
    const actor = () => ({ actor: "operator", nonce: randomBytes(16).toString("hex") });
    const environmentRevision = () => registrationView(f.store, f.scope).environment!.revision;
    const sourceRevision = (service: string) => f.store.sourcePolicy({ ...f.scope, service }).revision;
    const reason = "Approved collector credential";
    const issueServices = (services: string[] | "*") =>
      codeOf(() =>
        changeCredential(
          f.store,
          operator,
          { ...f.scope, action: "issue", services, owner: "collector", revision: environmentRevision(), reason },
          actor(),
        ),
      );
    // Online issuance of a services credential, against the environment's revision.
    const issued = changeCredential(
      f.store,
      operator,
      { ...f.scope, action: "issue", services: ["billing"], owner: "collector", revision: environmentRevision(), reason },
      actor(),
    );
    assert.ok(issued.token);
    assert.deepEqual(issued.credential.services, ["billing"]);
    assert.equal(
      codeOf(() =>
        changeCredential(
          f.store,
          operator,
          { ...f.scope, action: "issue", services: ["billing"], owner: "collector", revision: environmentRevision() - 1, reason },
          actor(),
        ),
      ),
      "revision_conflict",
    );
    assert.equal(issueServices(["ghost"]), "unknown_source");
    assert.equal(
      codeOf(() =>
        changeCredential(
          f.store,
          operator,
          { ...f.scope, action: "issue", service: "billing", services: ["billing"], owner: "x", revision: 0, reason },
          actor(),
        ),
      ),
      "credential_services_invalid",
    );
    // billing: the services credential plus three source credentials is the cap of four.
    for (let index = 0; index < 3; index++)
      f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], service: "billing" });
    assert.equal(
      codeOf(() =>
        changeCredential(
          f.store,
          operator,
          { ...f.scope, action: "issue", service: "billing", owner: "x", revision: sourceRevision("billing"), reason },
          actor(),
        ),
      ),
      "source_credential_limit",
    );
    assert.equal(issueServices("*"), "source_credential_limit", "* covers billing");
    assert.equal(issueServices(["api"]), "ok", "api has room");
    // Rotation with an overlap would hold a fifth credential for billing.
    const id = issued.credential.id;
    const revision = () => f.store.one<{ revision: number }>("SELECT revision FROM credentials WHERE id=?", id)!.revision;
    const rotate = (overlapSeconds: number) =>
      codeOf(() =>
        changeCredential(
          f.store,
          operator,
          { ...f.scope, action: "rotate", id, revision: revision(), overlapSeconds, reason },
          actor(),
        ),
      );
    assert.equal(rotate(60), "source_credential_limit");
    assert.equal(rotate(0), "ok");
  } finally {
    f.destroy();
  }
});

test("#166: instance admission and HM_MAX_INSTANCES apply to OTLP resources", async () => {
  const f = fixture(env({ HM_MAX_INSTANCES: "2" }));
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const now = Date.now();
    const send = async (instance: string, encoding: Encoding = "protobuf") => {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/traces",
        headers: { authorization: "Bearer " + f.ingest.token, "content-type": encoding === "json" ? "application/json" : "application/x-protobuf" },
        payload: encode(
          otlpRequest([
            { resource: { ...scopeResource, "service.name": "api", "service.instance.id": instance }, spans: [otlpSpan(now)] },
          ]),
          encoding,
        ),
      });
      return response;
    };
    assert.equal((await send("pod-1")).statusCode, 200);
    assert.equal((await send("pod-2", "json")).statusCode, 200);
    // A third instance: nothing of the request is stored and a retry can
    // succeed once an instance ages out, so the request is refused as 429.
    const third = await send("pod-3", "json");
    assert.equal(third.statusCode, 429, third.body);
    assert.match(third.json().message, /^instance_identity_limit: 1 of 1 spans rejected: instance_identity_limit 1 \(restaurant\/test\/api\)$/);
    assert.ok(Number(third.headers["retry-after"]) >= 1);
    assert.deepEqual(
      f.store.all("SELECT instance,boot FROM instances ORDER BY instance"),
      [
        { instance: "pod-1", boot: "traces" },
        { instance: "pod-2", boot: "traces" },
      ],
    );
    // Known instances keep sending.
    assert.equal((await send("pod-1")).statusCode, 200);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("#160: a v2 packet's resource may repeat its identity but never contradict it", () => {
  const f = fixture(env());
  try {
    const now = Date.now();
    const send = (resource: Record<string, string>) =>
      codeOf(() => f.store.ingestTraces(v2Packet(f, "api", now, resource), f.credential, now));
    assert.equal(
      send({
        "service.name": "api",
        "service.namespace": "restaurant",
        "deployment.environment.name": "test",
        "service.instance.id": "node-1",
      }),
      "ok",
    );
    assert.equal(send({ "service.name": "billing" }), "resource_service_mismatch");
    assert.equal(send({ "service.namespace": "other" }), "resource_identity_mismatch");
    assert.equal(send({ "deployment.environment.name": "production" }), "resource_identity_mismatch");
    assert.equal(send({ "service.instance.id": "node-2" }), "resource_identity_mismatch");
    assert.equal(f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count, 1);
  } finally {
    f.destroy();
  }
});

test("#160/#168: OTLP identity comes from the resource; a stored resource never contradicts where its spans are stored", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    register(f, "order-service");
    const services = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" }).token;
    const now = Date.now();
    const post = async (token: string, resource: Record<string, unknown>) => {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/traces",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        payload: encode(otlpRequest([{ resource, spans: [otlpSpan(now)] }]), "json"),
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().partialSuccess?.errorMessage ?? "stored";
    };
    // Canonical ids are written back to the identity keys that were sent.
    assert.equal(
      await post(services, { ...scopeResource, "service.name": "order service", "service.instance.id": "pod 1" }),
      "stored",
    );
    // An SDK default name with a source credential means that credential's service.
    assert.equal(await post(f.ingest.token, { "service.name": "unknown_service:node", "host.name": "web-1" }), "stored");
    const resources = f.store
      .all<{ service: string; instance: string; attributes: string }>(
        "SELECT s.service,s.instance,r.attributes FROM spans s JOIN span_resources r ON r.id=s.resource ORDER BY s.service",
      )
      .map((row) => ({ ...row, attributes: JSON.parse(row.attributes) }));
    assert.deepEqual(resources, [
      { service: "api", instance: "web-1", attributes: { "service.name": "api", "host.name": "web-1" } },
      {
        service: "order-service",
        instance: "pod-1",
        attributes: { ...scopeResource, "service.name": "order-service", "service.instance.id": "pod-1" },
      },
    ]);
    // A services credential cannot guess a forgotten OTEL_SERVICE_NAME (#168).
    for (const resource of [{ ...scopeResource }, { ...scopeResource, "service.name": "unknown_service:python" }])
      assert.equal(
        await post(services, resource),
        "1 of 1 spans rejected: missing_service_name 1 (the resource has no service.name: set OTEL_SERVICE_NAME (or the service.name resource attribute))",
      );
    // A resource the credential does not cover is refused, never re-labelled.
    assert.match(await post(f.ingest.token, { ...scopeResource, "service.name": "order-service" }), /source_denied 1/);
    assert.match(await post(f.ingest.token, { "service.namespace": "other", "service.name": "api" }), /scope_denied 1 .*other\/test\/api/);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("per-trace caps hold across the services a services credential sends for", async () => {
  const f = fixture(env({ HM_MAX_SPANS: "3" }));
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    register(f, "billing");
    const token = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" }).token;
    const now = Date.now(),
      trace = traceId();
    const response = await monitor.app.inject({
      method: "POST",
      url: "/v1/traces",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      payload: encode(
        otlpRequest([
          { resource: { ...scopeResource, "service.name": "api" }, spans: [0, 1].map(() => otlpSpan(now, { traceId: trace })) },
          { resource: { ...scopeResource, "service.name": "billing" }, spans: [0, 1].map(() => otlpSpan(now, { traceId: trace })) },
        ]),
        "json",
      ),
    });
    assert.equal(response.json().partialSuccess.errorMessage, "1 of 4 spans rejected: trace_span_limit 1");
    assert.equal(f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!.count, 3);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

// The instance budget (HM_MAX_INSTANCES, 8 by default) counts identities
// active in the last five minutes, and trace identities apart from the health
// identities of heartbeats, metrics, queues and events.
const heartbeat = (f: Fixture, instance: string, now: number, boot = randomUUID()): Heartbeat => ({
  ...identity(f, "api", now),
  instance,
  boot,
  status: "Healthy",
  reason: "connected",
  capabilities: [],
  dependencies: [],
});
const otlpExport = (token: string, groups: { instance: string }[], now = Date.now()) =>
  encode(
    otlpRequest(
      groups.map(({ instance }) => ({
        resource: { ...scopeResource, "service.name": "api", "service.instance.id": instance },
        spans: [otlpSpan(now)],
      })),
    ),
    "json",
  );
const postOtlp = (monitor: Awaited<ReturnType<typeof createMonitor>>, token: string, body: Buffer | string) =>
  monitor.app.inject({
    method: "POST",
    url: "/v1/traces",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    payload: body,
  });

test("a services credential cannot use up a source's instance budget: trace identities are counted apart and never shown in health", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const star = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" }).token;
    const now = Date.now();
    f.store.ingestHeartbeat(heartbeat(f, "pod-real-1", now), f.credential, now);
    // One request, 12 resources of the service, each its own instance.
    const flood = await postOtlp(
      monitor,
      star,
      otlpExport(star, Array.from({ length: 12 }, (_, i) => ({ instance: `evil-${i}` }))),
    );
    assert.equal(flood.statusCode, 200, flood.body);
    // The source's health instances are untouched (#167): a new pod and a new
    // boot are admitted, and health lists only them.
    const later = Date.now();
    assert.equal(codeOf(() => f.store.ingestHeartbeat(heartbeat(f, "pod-real-2", later), f.credential, later)), "ok");
    assert.equal(codeOf(() => f.store.ingestHeartbeat(heartbeat(f, "pod-real-1", later), f.credential, later)), "ok");
    const evidence = serviceEvidence(f.store, f.store.service({ ...f.scope, service: "api" })!, later);
    assert.deepEqual([...evidence.instances].sort(), ["pod-real-1", "pod-real-2"]);
    assert.equal(evidence.candidate, "Healthy");
    // Over HTTP too: a heartbeat from a third pod is stored.
    const third = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/heartbeat",
      headers: { authorization: "Bearer " + f.ingest.token, "content-type": "application/json" },
      payload: heartbeat(f, "pod-real-3", Date.now()),
    });
    assert.equal(third.statusCode, 200, third.body);
    // Trace instance cardinality stays bounded (#166): 8 admitted, 4 refused.
    assert.match(flood.json().partialSuccess.errorMessage, /^4 of 12 spans rejected: instance_identity_limit 4/);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("an OTLP flood of 12 instance ids from a services credential changes neither custom-metric admission nor health of the real service", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    // Five series: one active instance fits the daily bound, two do not, so
    // a single trace identity counted as an instance would drop the entry.
    const wide = {
      ...f.scope,
      service: "api",
      name: "custom.order.wide",
      kind: "counter" as const,
      unit: "count",
      description: "Approved order stage deltas",
      labels: { stage: ["checkout", "payment", "refund", "dispatch", "delivery"] },
      updateBehavior: "interval_delta" as const,
      signed: false,
      maxSeries: 5,
      maxSamplesPerMinute: 1000,
      expectedCadenceSeconds: 15,
      enabled: true,
    };
    const estimate = f.store.changeCustomDefinition(
      { definition: wide, revision: 0, reason: "Approved fixed operational metric" },
      "operator",
      randomBytes(16).toString("hex"),
    );
    const limit = f.config.maxCustomDailyBytes;
    assert.ok(estimate.dailyBytes <= limit && 2 * estimate.dailyBytes > limit);
    const send = (instance: string, now: number) =>
      f.store.ingestMetrics(
        {
          ...metricBatch(now),
          instance,
          metrics: [
            ...metricBatch(now).metrics,
            { name: "custom.order.wide", labels: { stage: "checkout" }, value: 1, definitionRevision: 1 },
          ],
        },
        f.credential,
        now,
      ).rejectReasons;
    assert.deepEqual(send("pod-real-1", Date.now()), {});
    const star = f.store.issue({ role: "ingest", owner: "tests", scopes: [f.scope], services: "*" }).token;
    const flood = await postOtlp(
      monitor,
      star,
      otlpExport(star, Array.from({ length: 12 }, (_, i) => ({ instance: `evil-${i}` }))),
    );
    assert.equal(flood.statusCode, 200, flood.body);
    assert.match(flood.json().partialSuccess.errorMessage, /^4 of 12 spans rejected: instance_identity_limit 4/);
    const later = Date.now();
    // The definition is still estimated at the one real instance and its
    // entries are still stored; health lists only the real instance.
    assert.equal(f.store.customEstimate(f.store.customDefinition({ ...f.scope, service: "api" }, wide.name)!, later).instances, 1);
    assert.deepEqual(send("pod-real-1", later), {});
    const evidence = serviceEvidence(f.store, f.store.service({ ...f.scope, service: "api" })!, later);
    assert.deepEqual([...evidence.instances], ["pod-real-1"]);
    // A second real instance does count: the bound is live, not bypassed.
    assert.deepEqual(send("pod-real-2", later), { custom_storage_reservation: 1 });
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("identities idle for days do not hold the instance budget: a 9th process with a new id is admitted", async () => {
  const f = fixture(env());
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const twoDaysAgo = Date.now() - 2 * 86400000;
    for (let i = 0; i < 8; i++) {
      // Eight earlier processes, each with a random id (the Java and .NET
      // agents' default, or a Kubernetes pod name), for traces and health.
      f.store.run("INSERT INTO instances VALUES(?,?,?,?,?,?)", ...Object.values(f.scope), "api", `trace-run-${i}`, "traces", twoDaysAgo);
      f.store.run("INSERT INTO instances VALUES(?,?,?,?,?,?)", ...Object.values(f.scope), "api", `run-${i}`, randomUUID(), twoDaysAgo);
    }
    const ninth = await postOtlp(monitor, f.ingest.token, otlpExport(f.ingest.token, [{ instance: "trace-run-9" }]));
    assert.equal(ninth.statusCode, 200, ninth.body);
    const now = Date.now();
    assert.equal(codeOf(() => f.store.ingestHeartbeat(heartbeat(f, "run-9", now), f.credential, now)), "ok");
    assert.equal(codeOf(() => f.store.ingestMetrics({ ...metricBatch(now), instance: "run-10" }, f.credential, now)), "ok");
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a rolling deploy: 20 restarts with new instance ids, each past the active window, are all admitted", () => {
  const f = fixture(env());
  try {
    const start = Date.now() - 20 * 360000;
    for (let i = 0; i < 20; i++) {
      // Eight pods replaced at once; the old ones stopped six minutes ago.
      const now = start + i * 360000;
      for (let pod = 0; pod < 8; pod++) {
        const instance = `deploy-${i}-pod-${pod}`,
          boot = randomUUID();
        assert.equal(codeOf(() => f.store.ingestHeartbeat(heartbeat(f, instance, now, boot), f.credential, now)), "ok", instance);
        assert.equal(
          codeOf(() => f.store.ingestTraces({ ...v2Packet(f, "api", now), instance, boot }, f.credential, now)),
          "ok",
          instance,
        );
      }
    }
  } finally {
    f.destroy();
  }
});

test("an instance that keeps restarting is never refused, keeps its newest 8 boots, and takes one identity slot", async () => {
  const f = fixture(env({ HM_MAX_INSTANCES: "2" }));
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const boots: string[] = [];
    const send = async (path: string, payload: object) => {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/" + path,
        headers: { authorization: "Bearer " + f.ingest.token },
        payload,
      });
      return [response.statusCode, response.json().error];
    };
    const stored = (instance: string) =>
      f.store
        .all<{ boot: string }>("SELECT boot FROM instances WHERE instance=? AND boot<>'traces' ORDER BY rowid", instance)
        .map((row) => row.boot);
    for (let restart = 0; restart < 12; restart++) {
      const boot = randomUUID();
      boots.push(boot);
      assert.deepEqual(await send("heartbeat", heartbeat(f, "crash-loop", Date.now(), boot)), [200, undefined]);
      assert.deepEqual(await send("metrics", { ...metricBatch(), instance: "crash-loop", boot }), [200, undefined]);
      assert.ok(stored("crash-loop").includes(boot), "the running boot is kept");
    }
    assert.deepEqual(stored("crash-loop"), boots.slice(-8));
    // One slot of two: another identity fits, with rows of its own, a third does not.
    assert.deepEqual(await send("heartbeat", heartbeat(f, "steady", Date.now())), [200, undefined]);
    assert.deepEqual(await send("heartbeat", heartbeat(f, "third", Date.now())), [429, "instance_identity_limit"]);
    assert.deepEqual(await send("heartbeat", heartbeat(f, "crash-loop", Date.now())), [200, undefined]);
    assert.equal(stored("crash-loop").length, 8);
    assert.equal(stored("steady").length, 1);
    assert.deepEqual(
      [...serviceEvidence(f.store, f.store.service({ ...f.scope, service: "api" })!).instances].sort(),
      ["crash-loop", "steady"],
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("the trim to 8 boots spares the traces row and does not count the boot that came back", async () => {
  const f = fixture(env());
  try {
    const t0 = Date.now() - 400000;
    const boots = Array.from({ length: 8 }, () => randomUUID());
    const beat = (boot: ReturnType<typeof randomUUID>, now: number) =>
      f.store.ingestHeartbeat(
        { ...heartbeat(f, "node", now, boot), sequence: now },
        f.credential,
        now,
      );
    const rows = () =>
      f.store
        .all<{ boot: string }>("SELECT boot FROM instances WHERE instance='node' ORDER BY rowid")
        .map((row) => row.boot);
    // The oldest row is the instance's trace activity.
    f.store.ingestTraces({ ...v2Packet(f, "api", t0), instance: "node" }, f.credential, t0);
    boots.forEach((boot, i) => beat(boot, t0 + 1 + i));
    assert.deepEqual(rows(), ["traces", ...boots]);
    // Idle for six minutes, then the newest boot sends again: still 8 boots.
    beat(boots[7], t0 + 360000);
    assert.deepEqual(rows(), ["traces", ...boots]);
    const next = randomUUID();
    beat(next, t0 + 360001);
    assert.deepEqual(rows(), ["traces", ...boots.slice(1), next]);
  } finally {
    f.destroy();
  }
});

test("distinct instance ids within the active window stay bounded, also when idle ones come back; Retry-After is when the oldest goes idle", async () => {
  const f = fixture(env({ HM_MAX_INSTANCES: "3" }));
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const t0 = Date.now() - 400000;
    const beat = (instance: string, now: number) =>
      codeOf(() => f.store.ingestHeartbeat(heartbeat(f, instance, now), f.credential, now));
    const trace = (instance: string, now: number) =>
      codeOf(() => f.store.ingestTraces({ ...v2Packet(f, "api", now), instance }, f.credential, now));
    for (const send of [beat, trace]) {
      // A flood: 3 admitted, the rest refused.
      const flood = Array.from({ length: 20 }, (_, i) => send(`flood-${send.name}-${i}`, t0 + i));
      assert.deepEqual(flood.slice(0, 3), ["ok", "ok", "ok"]);
      assert.deepEqual(new Set(flood.slice(3)), new Set(["instance_identity_limit"]));
    }
    // Six minutes later the flood is idle: three new ids fit, and the idle
    // ones cannot come back on top of them.
    const t1 = t0 + 360000;
    for (const send of [beat, trace]) {
      for (let i = 0; i < 3; i++) assert.equal(send(`next-${send.name}-${i}`, t1 + i), "ok");
      for (let i = 0; i < 3; i++) assert.equal(send(`flood-${send.name}-${i}`, t1 + 10), "instance_identity_limit");
    }
    // A restart of an active identity takes no other slot.
    assert.equal(beat("next-beat-0", t1 + 20), "ok");
    // Over HTTP, Retry-After is when the oldest active identity goes idle.
    const now = Date.now();
    const oldest = t1;
    const refused = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/heartbeat",
      headers: { authorization: "Bearer " + f.ingest.token, "content-type": "application/json" },
      payload: heartbeat(f, "late", now),
    });
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.json().error, "instance_identity_limit");
    const expected = Math.ceil((oldest + 300000 - now) / 1000);
    assert.ok(Math.abs(Number(refused.headers["retry-after"]) - expected) <= 1, `${refused.headers["retry-after"]} vs ${expected}`);
    const otlp = await postOtlp(monitor, f.ingest.token, otlpExport(f.ingest.token, [{ instance: "late" }]));
    assert.equal(otlp.statusCode, 429, otlp.body);
    assert.match(otlp.json().message, /^instance_identity_limit/);
    assert.ok(Math.abs(Number(otlp.headers["retry-after"]) - expected) <= 1, `${otlp.headers["retry-after"]} vs ${expected}`);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
