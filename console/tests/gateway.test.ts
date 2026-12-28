import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness } from "./harness.js";
import { MonitorClient } from "../../sdk/index.js";
import { jobRunner } from "../../sdk/jobs.js";
import { attrs, otlpRequest, otlpSpan } from "../../tests/otlp-encode.js";
import type {
  Registry,
  KeyChange,
  Metrics,
  Credentials,
  Settings,
  Trace,
  TraceDetail,
  ServiceMap,
} from "../src/api/types.js";

test("real registration, description, key issuance, SDK ingestion, metrics and signed audit work without a sample app", async (t) => {
  const h = await harness(t),
    user = await h.login(),
    scope = { app: "restaurant", environment: "production" };
  for (const kind of ["application", "environment"]) {
    const response = await h.app.inject({
      method: "POST",
      url: "/console/api/registrations",
      headers: user.headers,
      payload: {
        ...scope,
        kind,
        displayName: kind,
        revision: 0,
        reason: "Reviewed console onboarding",
      },
    });
    assert.equal(response.statusCode, 200, response.body);
  }
  const created = await h.app.inject({
    method: "POST",
    url: "/console/onboarding",
    headers: user.headers,
    payload: {
      ...scope,
      name: "Orders API",
      description: "Handles approved order operations",
      profile: "api",
      routes: ["/health"],
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const registration = created.json<{ data: Registry }>().data.services[0];
  const metadata = h.store.one<{ description: string }>(
    "SELECT description FROM console_service_metadata WHERE service='orders-api'",
  );
  assert.equal(metadata?.description, "Handles approved order operations");
  const issue = await h.app.inject({
    method: "POST",
    url: "/console/api/credentials",
    headers: user.headers,
    payload: {
      ...scope,
      action: "issue",
      service: registration.service,
      owner: "browser-invented-actor",
      revision: registration.revision,
      reason: "Reviewed onboarding credential",
    },
  });
  assert.equal(issue.statusCode, 200, issue.body);
  const key = issue.json<{ data: KeyChange }>().data;
  assert.equal(key.credential.owner, "owner");
  assert(key.token);
  const client = new MonitorClient({
    ...scope,
    service: registration.service,
    instance: "api-1",
    endpoint: h.origin,
    token: key.token!,
    timers: false,
    runtimeMetrics: false,
    transport: async (url, options) => {
      const response = await h.app.inject({
        method: "POST",
        url: new URL(String(url)).pathname,
        headers: {
          authorization: String(
            (options!.headers as Record<string, string>).Authorization ??
              (options!.headers as Record<string, string>).authorization,
          ),
          "content-type": "application/json",
        },
        payload: String(options!.body),
      });
      return new Response(response.body, { status: response.statusCode });
    },
  });
  client.heartbeat("Healthy", "process_alive");
  const handler = client.request("/health", async () => new Response("OK"));
  await handler(new Request("http://source.local/health"));
  await client.flush();
  await client.shutdown();
  const metrics = await h.get<Metrics>(
    "/console/api/metrics?app=restaurant&environment=production&service=orders-api&metric=http.requests&aggregate=1",
    user.cookie,
  );
  assert.equal(metrics.response.statusCode, 200, metrics.response.body);
  assert.equal(
    metrics.value.data.points.reduce((sum, value) => sum + value.value, 0),
    1,
  );
  const credentials = await h.get<Credentials>(
    "/console/api/credentials?app=restaurant&environment=production",
    user.cookie,
  );
  assert.equal(credentials.response.statusCode, 200);
  assert(!credentials.response.body.includes(key.token!));
  assert(credentials.value.data.credentials[0].lastUsed);
  const audits = h.store.all<{ actor: string }>("SELECT actor FROM audit");
  assert(audits.every((value) => value.actor === `console:${h.owner.id}`));
});

test("reviewed native queue profiles register bounded tuples and the generated SQL job SDK path ingests real measurements", async (t) => {
  const h = await harness(t),
    user = await h.login(),
    scope = { app: "restaurant", environment: "production" };
  for (const kind of ["application", "environment"]) {
    const result = await h.app.inject({
      method: "POST",
      url: "/console/api/registrations",
      headers: user.headers,
      payload: {
        ...scope,
        kind,
        displayName: kind,
        revision: 0,
        reason: "Reviewed queue application setup",
      },
    });
    assert.equal(result.statusCode, 200, result.body);
  }
  for (const profile of ["rabbitmq", "bullmq", "jobs"]) {
    const response = await h.app.inject({
      method: "POST",
      url: "/console/onboarding",
      headers: user.headers,
      payload: {
        ...scope,
        name: `${profile} source`,
        profile,
        queue: "orders",
        queueRole: "consumer",
        ...(profile === "rabbitmq" ? { vhost: "reviewed" } : {}),
        description: "Reviewed bounded queue source",
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const registry = response.json<{ data: Registry; service: string }>();
    const source = registry.data.services.find(
      (value) => value.service === registry.service,
    )!;
    assert(
      source.queues?.length === 1 && source.queues[0].metrics.length <= 32,
    );
    assert.equal(
      source.queues[0].engine,
      profile === "jobs" ? "sql-jobs" : profile,
    );
    if (profile !== "jobs") continue;
    const issue = await h.app.inject({
      method: "POST",
      url: "/console/api/credentials",
      headers: user.headers,
      payload: {
        ...scope,
        action: "issue",
        service: source.service,
        owner: "ignored",
        revision: source.revision,
        reason: "Reviewed native SDK validation",
      },
    });
    assert.equal(issue.statusCode, 200, issue.body);
    const token = issue.json<{ data: KeyChange }>().data.token!;
    const client = new MonitorClient({
      ...scope,
      service: source.service,
      instance: "existing-owner-1",
      endpoint: h.origin,
      token,
      timers: false,
      runtimeMetrics: false,
      transport: async (url, options) => {
        const result = await h.app.inject({
          method: "POST",
          url: new URL(String(url)).pathname,
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          payload: String(options!.body),
        });
        assert.equal(result.statusCode, 200, result.body);
        return new Response(result.body, { status: result.statusCode });
      },
    });
    const run = jobRunner(client, { engine: "sql-jobs", queue: "orders" });
    assert.equal(
      await run(async () => 42, {
        attempt: 2,
        eligibleAt: Date.now() - 10,
        retryDelayMs: 100,
      }),
      42,
    );
    await client.flush();
    await client.shutdown();
    const result = await h.get<Metrics>(
      `/console/api/metrics?${new URLSearchParams({ ...scope, service: source.service, metric: "queue.processed", aggregate: "1" })}`,
      user.cookie,
    );
    assert.equal(result.response.statusCode, 200, result.response.body);
    assert.equal(
      result.value.data.points.reduce((sum, point) => sum + point.value, 0),
      1,
    );
  }
});
test("restricted Viewer and Admin cannot escape app/environment scope through paths, mutations or key IDs", async (t) => {
  const h = await harness(t);
  for (const app of ["restaurant", "hotel"])
    h.store.register({
      app,
      environment: "production",
      service: "api",
      type: "api",
      displayName: app,
      metricNames: ["http.requests"],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
  await h.operator("Viewer");
  await h.operator("Admin");
  const viewer = await h.login("viewer"),
    admin = await h.login("admin");
  for (const resource of [
    "overview",
    "services",
    "metrics",
    "traces",
    "incidents",
    "credentials",
    "settings",
    "capacity",
    "registrations",
    "diagnostics",
    "queues",
  ]) {
    const response = await h.app.inject({
      url: `/console/api/${resource}?app=hotel&environment=production&service=api`,
      headers: { cookie: viewer.cookie },
    });
    assert.equal(response.statusCode, 403, resource);
  }
  assert.equal(
    (
      await h.app.inject({
        url:
          "/console/api/traces/" +
          "a".repeat(32) +
          "?app=hotel&environment=production",
        headers: { cookie: viewer.cookie },
      })
    ).statusCode,
    403,
  );
  const catalog = await h.app.inject({
    url: "/console/api/catalog",
    headers: { cookie: viewer.cookie },
  });
  assert(!catalog.body.includes("hotel"));
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/onboarding",
        headers: viewer.headers,
        payload: {
          app: "restaurant",
          environment: "production",
          name: "Forbidden",
        },
      })
    ).statusCode,
    403,
  );
  const foreign = h.store.issue({
    role: "ingest",
    owner: "tests",
    service: "api",
    scopes: [{ app: "hotel", environment: "production" }],
  });
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/credentials",
        headers: admin.headers,
        payload: {
          action: "revoke",
          app: "restaurant",
          environment: "production",
          id: foreign.id,
          revision: 1,
          reason: "Attempt foreign credential control",
        },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/registrations",
        headers: admin.headers,
        payload: {
          kind: "application",
          app: "restaurant",
          environment: "production",
          displayName: "Hijack",
          revision: 0,
          reason: "Attempt application control",
        },
      })
    ).statusCode,
    403,
  );
});
test("a mutation resource named like an Object.prototype member is not found, not an outage", async (t) => {
  const h = await harness(t),
    owner = await h.login();
  for (const resource of [
    "toString",
    "constructor",
    "hasOwnProperty",
    "__proto__",
    "unknown",
  ]) {
    const response = await h.app.inject({
      method: "POST",
      url: `/console/api/${resource}`,
      headers: owner.headers,
      payload: { app: "restaurant", environment: "production" },
    });
    assert.equal(response.statusCode, 404, `${resource}: ${response.body}`);
    assert.equal(response.json().error, "not_found");
  }
});
test("credential rotation overlap and permanent revocation preserve metrics and reject revoked ingestion", async (t) => {
  const h = await harness(t),
    user = await h.login(),
    scope = { app: "restaurant", environment: "production" };
  h.store.register({
    ...scope,
    service: "api",
    type: "api",
    displayName: "API",
    metricNames: ["http.requests"],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const source = h.store.sourcePolicy({ ...scope, service: "api" });
  const issue = await h.app.inject({
    method: "POST",
    url: "/console/api/credentials",
    headers: user.headers,
    payload: {
      ...scope,
      action: "issue",
      service: "api",
      owner: "owner",
      revision: source.revision,
      reason: "Approved additional scoped key",
    },
  });
  assert.equal(issue.statusCode, 200, issue.body);
  const old = issue.json<{ data: KeyChange }>().data;
  const rotate = await h.app.inject({
    method: "POST",
    url: "/console/api/credentials",
    headers: user.headers,
    payload: {
      ...scope,
      action: "rotate",
      id: old.credential.id,
      revision: old.credential.revision,
      overlapSeconds: 60,
      reason: "Approved safe key rotation",
    },
  });
  assert.equal(rotate.statusCode, 200, rotate.body);
  const next = rotate.json<{ data: KeyChange }>().data;
  const end = Date.now() - 1;
  const packet = {
    version: 1,
    ...scope,
    service: "api",
    instance: "one",
    boot: randomUUID(),
    sequence: 1,
    start: Math.floor(end / 60000) * 60000,
    end,
    metrics: [{ name: "http.requests", value: 3, labels: {} }],
  };
  for (const key of [old.token!, next.token!])
    assert.equal(
      (
        await h.app.inject({
          method: "POST",
          url: "/v1/ingest/metrics",
          headers: { authorization: "Bearer " + key },
          payload: packet,
        })
      ).statusCode,
      200,
    );
  const revoke = await h.app.inject({
    method: "POST",
    url: "/console/api/credentials",
    headers: user.headers,
    payload: {
      ...scope,
      action: "revoke",
      id: old.credential.id,
      revision: next.previous!.revision,
      reason: "Replacement ingestion verified",
    },
  });
  assert.equal(revoke.statusCode, 200, revoke.body);
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        headers: { authorization: "Bearer " + old.token! },
        payload: packet,
      })
    ).statusCode,
    401,
  );
  const history = await h.get<Metrics>(
    "/console/api/metrics?app=restaurant&environment=production&metric=http.requests",
    user.cookie,
  );
  assert.equal(history.value.data.points[0].value, 3);
  const inactive = await h.app.inject({
    method: "POST",
    url: "/console/api/credentials",
    headers: user.headers,
    payload: {
      ...scope,
      action: "disable",
      id: old.credential.id,
      revision: 3,
      reason: "Reject suspension of a permanently revoked key",
    },
  });
  assert.equal(inactive.statusCode, 409);
  assert.equal(inactive.json().error, "credential_inactive");
});
test("settings enforce exact revisions, server actor, audited scope and invalid proxy targets", async (t) => {
  const h = await harness(t),
    user = await h.login();
  h.store.register({
    app: "restaurant",
    environment: "production",
    service: "api",
    type: "api",
    displayName: "API",
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const { value } = await h.get<Settings>(
    "/console/api/settings?app=restaurant&environment=production",
    user.cookie,
  );
  const payload = {
    app: "restaurant",
    environment: "production",
    revision: value.data.revision,
    reason: "Reviewed alert policy change",
    policy: { ...value.data.policy, alertsEnabled: false },
  };
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/settings",
        headers: user.headers,
        payload,
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/settings",
        headers: user.headers,
        payload,
      })
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/openapi?app=restaurant&environment=production",
        headers: { cookie: user.cookie },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/metrics?app=restaurant&environment=production&url=https://evil.example",
        headers: { cookie: user.cookie },
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/settings",
        headers: user.headers,
        payload: { ...payload, actor: "invented" },
      })
    ).statusCode,
    422,
  );
});
test("trace search passes the collector's trace filters through and rejects bad values", async (t) => {
  const h = await harness(t),
    user = await h.login(),
    scope = { app: "restaurant", environment: "production" };
  h.store.register({
    ...scope,
    service: "api",
    type: "api",
    displayName: "api",
    metricNames: [],
    labels: { route: ["/orders"] },
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const key = h.store.issue({
    role: "ingest",
    owner: "tests",
    service: "api",
    scopes: [scope],
  });
  const now = Date.now(),
    span = (trace: string, id: string, extra: Record<string, unknown>) => ({
      traceId: trace.repeat(32),
      spanId: id.repeat(16),
      kind: "server",
      start: now - 30000,
      attributes: {},
      ...extra,
    });
  const ingest = await h.app.inject({
    method: "POST",
    url: "/v1/ingest/traces",
    headers: { authorization: "Bearer " + key.token },
    payload: {
      version: 2,
      ...scope,
      service: "api",
      instance: "api-1",
      boot: randomUUID(),
      sequence: 1,
      start: Math.floor((now - 1) / 60000) * 60000,
      end: now - 1,
      resource: { attributes: { "service.name": "api" } },
      spans: [
        span("1", "1", { name: "GET /orders", durationMs: 40 }),
        span("2", "2", {
          name: "POST /orders",
          durationMs: 1800,
          status: { code: "error", message: "boom" },
        }),
        span("3", "3", { name: "GET /orders", durationMs: 2500 }),
      ],
    },
  });
  assert.equal(ingest.statusCode, 200, ingest.body);
  const list = async (params: Record<string, string>) => {
    const result = await h.get<{ id: string; rootName: string }[]>(
      `/console/api/traces?${new URLSearchParams({ ...scope, ...params })}`,
      user.cookie,
    );
    return result;
  };
  const ids = async (params: Record<string, string>) => {
    const result = await list(params);
    assert.equal(result.response.statusCode, 200, result.response.body);
    return result.value.data.map((row) => row.id[0]).sort();
  };
  assert.deepEqual(await ids({}), ["1", "2", "3"]);
  assert.deepEqual(await ids({ status: "error" }), ["2"]);
  assert.deepEqual(await ids({ minDurationMs: "1000" }), ["2", "3"]);
  assert.deepEqual(await ids({ rootName: "GET /orders" }), ["1", "3"]);
  assert.deepEqual(
    await ids({ rootName: "GET /orders", minDurationMs: "1000" }),
    ["3"],
  );
  assert.deepEqual(await ids({ spanKind: "server" }), ["1", "2", "3"]);
  assert.deepEqual(await ids({ spanKind: "consumer" }), []);
  for (const bad of [
    { minDurationMs: "-1" },
    { minDurationMs: "1.5" },
    { minDurationMs: "12345678901" },
    { rootName: "" },
    { rootName: "x".repeat(513) },
    { spanKind: "database" },
    { status: "failed" },
    { unknown: "1" },
  ] as Record<string, string>[])
    assert.equal(
      (await list(bad)).response.statusCode,
      422,
      JSON.stringify(bad),
    );
  // Trace-level filters belong to trace search only.
  for (const resource of ["incidents", "services"])
    assert.equal(
      (
        await h.get(
          `/console/api/${resource}?${new URLSearchParams({ ...scope, minDurationMs: "1" })}`,
          user.cookie,
        )
      ).response.statusCode,
      422,
      resource,
    );
  assert.equal(
    (
      await h.get(
        `/console/api/incidents?${new URLSearchParams({ ...scope, status: "error" })}`,
        user.cookie,
      )
    ).response.statusCode,
    422,
  );
  // An unknown trace is a plain 404 the detail page can explain.
  const missing = await h.get(
    `/console/api/traces/${"f".repeat(32)}?${new URLSearchParams(scope)}`,
    user.cookie,
  );
  assert.equal(missing.response.statusCode, 404);
  assert.deepEqual(missing.response.json(), { error: "trace_not_found" });
});

test("Console follows tied trace pages and distinguishes missing roots from truncated detail", async (t) => {
  const h = await harness(t, {
      environment: { HM_MAX_SPANS: "1", HM_OTLP_MAX_SPAN_AGE_SECONDS: "7200" },
    }),
    user = await h.login(),
    scope = { app: "restaurant", environment: "production" };
  h.store.register({
    ...scope,
    service: "api",
    type: "api",
    displayName: "API",
    metricNames: [],
    dependencies: [],
    labels: {},
    expectedCadenceSeconds: 60,
  });
  const key = h.store.issue({
    role: "ingest",
    owner: "tests",
    service: "api",
    scopes: [scope],
  });
  const now = Date.now(),
    at = now - 90 * 60000;
  const first = "a".repeat(32),
    second = "b".repeat(32);
  const response = await h.app.inject({
    method: "POST",
    url: "/v1/traces",
    headers: { authorization: "Bearer " + key.token },
    payload: otlpRequest([{
      resource: { "service.name": "api" },
      spans: [
        otlpSpan(at, { traceId: first, spanId: "1".repeat(16) }),
        otlpSpan(at + 1, { traceId: first, parentSpanId: "1".repeat(16) }),
        otlpSpan(at, { traceId: second, parentSpanId: "2".repeat(16) }),
      ],
    }]),
  });
  assert.equal(response.statusCode, 200);
  assert.equal(h.store.memoryTraces.rows.length, 3);
  const query = new URLSearchParams({
    ...scope,
    service: "api",
    from: String(now - 7200000),
    to: String(now),
    limit: "1",
  });
  const rows: Trace[] = [];
  for (let page = 0; ; page++) {
    assert.ok(page < 10, "trace cursor failed to advance");
    const result = await h.get<Trace[]>(`/console/api/traces?${query}`, user.cookie);
    assert.equal(result.response.statusCode, 200, result.response.body);
    // The newest trace is 90 minutes old: the first page finds it all the same.
    if (!page) assert.deepEqual(result.value.data.map((row) => row.id), [second]);
    assert.ok(result.value.data.length <= 1);
    rows.push(...result.value.data);
    if (!result.value.nextCursor) break;
    query.set("cursor", result.value.nextCursor);
  }
  assert.deepEqual(rows.map(({ id, partial, spans }) => ({ id, partial, spans })), [
    { id: second, partial: true, spans: 1 },
    { id: first, partial: false, spans: 2 },
  ]);
  const detail = await h.get<TraceDetail>(
    `/console/api/traces/${first}?${new URLSearchParams(scope)}`,
    user.cookie,
  );
  assert.equal(detail.response.statusCode, 200);
  assert.equal(detail.value.data.partial, true);
  assert.deepEqual(detail.value.data.spans.map((span) => span.id), ["1".repeat(16)]);
});

test("Console filters traces and service connections on the same exact span attribute", async (t) => {
  const h = await harness(t),
    user = await h.login(),
    scope = { app: "restaurant", environment: "production" },
    services = ["api", "orders"];
  for (const service of services)
    h.store.register({
      ...scope, service, type: "api", displayName: service,
      metricNames: [], dependencies: [], labels: {}, expectedCadenceSeconds: 60,
    });
  const key = h.store.issue({ role: "ingest", owner: "tests", services, scopes: [scope] });
  const now = Date.now(), traceId = "a".repeat(32), spanId = "1".repeat(16);
  const pair = { attributeKey: "user.id", attributeValue: "abc=42 & x" };
  const resource = {
    "service.namespace": scope.app,
    "deployment.environment.name": scope.environment,
  };
  const response = await h.app.inject({
    method: "POST",
    url: "/v1/traces",
    headers: { authorization: "Bearer " + key.token },
    payload: otlpRequest([
      {
        resource: { ...resource, "service.name": "api" },
        spans: [otlpSpan(now - 1, { traceId, spanId, kind: 3 })],
      },
      {
        resource: { ...resource, "service.name": "orders" },
        spans: [otlpSpan(now, {
          traceId, parentSpanId: spanId, status: { code: 2 },
          attributes: attrs({ [pair.attributeKey]: pair.attributeValue }),
        })],
      },
    ]),
  });
  assert.equal(response.statusCode, 200, response.body);
  const query = new URLSearchParams({
    ...scope, ...pair, service: "orders", from: String(now - 30000), to: String(now),
  });
  const traces = await h.get<Trace[]>("/console/api/traces?" + query, user.cookie);
  assert.equal(traces.response.statusCode, 200, traces.response.body);
  assert.deepEqual(traces.value.data.map((trace) => trace.id), [traceId]);
  const readMap = () => h.get<ServiceMap>("/console/api/service-map?" + query, user.cookie);
  const map = await readMap();
  assert.equal(map.response.statusCode, 200, map.response.body);
  assert.deepEqual(map.value.data, {
    traces: 1, partial: false,
    edges: [{ source: "api", target: "orders", calls: 1, errors: 1, durationMs: 40 }],
  });
  query.set("attributeValue", "abc");
  assert.deepEqual((await readMap()).value.data.edges, []);
  query.set("attributeValue", "x".repeat(2049));
  assert.equal((await readMap()).response.statusCode, 422);
  query.delete("attributeValue");
  assert.equal((await readMap()).response.statusCode, 422);
  const missing = await h.get("/console/api/traces?" + query, user.cookie);
  assert.equal(missing.response.statusCode, 422);
});
