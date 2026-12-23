import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { harness } from "./harness.js";
import type { Registration, KeyChange } from "../src/api/types.js";

const scope = { app: "restaurant", environment: "production" };
function source(h: Awaited<ReturnType<typeof harness>>) {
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
  return h.store.issue({
    role: "ingest",
    owner: "source",
    scopes: [scope],
    service: "api",
  });
}
async function prepareScope(
  h: Awaited<ReturnType<typeof harness>>,
  headers: Record<string, string>,
) {
  for (const kind of ["application", "environment"]) {
    const response = await h.app.inject({
      method: "POST",
      url: "/console/api/registrations",
      headers,
      payload: {
        ...scope,
        kind,
        displayName: kind,
        revision: 0,
        reason: "Reviewed disposable test environment",
      },
    });
    assert.equal(response.statusCode, 200, response.body);
  }
}
test("Console signs individual key lifecycle and preserves other ingestion and receipt/audit history", async (t) => {
  const h = await harness(t),
    original = source(h),
    user = await h.login();
  const second = h.store.issue({
    role: "ingest",
    owner: "second",
    scopes: [scope],
    service: "api",
  });
  const ingest = (token: string) =>
    h.app.inject({
      method: "POST",
      url: "/v1/ingest/metrics",
      headers: { authorization: "Bearer " + token },
      payload: {
        version: 1,
        ...scope,
        service: "api",
        instance: "lifecycle",
        boot: randomUUID(),
        sequence: 1,
        start: Math.floor((Date.now() - 1) / 60000) * 60000,
        end: Date.now() - 1,
        metrics: [{ name: "http.requests", labels: {}, value: 1 }],
      },
    });
  assert.equal((await ingest(original.token)).statusCode, 200);
  for (const [action, revision, expected] of [
    ["disable", 1, 401],
    ["enable", 2, 200],
    ["revoke", 3, 401],
    ["hide", 4, 401],
  ] as const) {
    const response = await h.app.inject({
      method: "POST",
      url: "/console/api/credentials",
      headers: user.headers,
      payload: {
        ...scope,
        action,
        id: original.id,
        revision,
        reason: "Reviewed source key lifecycle action",
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert(!response.body.includes(original.token));
    assert(!response.json<{ data: KeyChange }>().data.token);
    const metadata = response.json<{ data: KeyChange }>().data.credential;
    assert.equal(
      metadata.eligible,
      action === "disable" || action === "enable",
    );
    assert.equal(metadata.active, action === "enable");
    assert.equal(metadata.disabledAt !== null, action === "disable");
    assert.equal(metadata.hiddenAt !== null, action === "hide");
    assert.equal((await ingest(original.token)).statusCode, expected);
    assert.equal((await ingest(second.token)).statusCode, 200);
  }
  const metadata = await h.app.inject({
    method: "GET",
    url: "/console/api/credentials?app=restaurant&environment=production",
    headers: { cookie: user.cookie },
  });
  assert(!metadata.body.includes(original.id));
  assert(metadata.body.includes(second.id));
  assert(h.store.one("SELECT id FROM credentials WHERE id=?", original.id));
  assert.equal(
    h.store.one<{ n: number }>("SELECT COUNT(*) n FROM receipts")!.n,
    6,
  );
  const audits = h.store.all<{ actor: string }>(
    "SELECT actor FROM audit WHERE kind='credential'",
  );
  assert.equal(audits.length, 4);
  assert(audits.every((row) => row.actor === `console:${h.owner.id}`));
});

test("Console lifecycle uses the verified session and retains CSRF, role, target scope and CAS guards", async (t) => {
  const h = await harness(t),
    key = source(h),
    user = await h.login();
  const body = {
    ...scope,
    action: "disable",
    id: key.id,
    revision: 1,
    reason: "Reviewed source security boundaries",
  };
  const send = (payload: object, headers = user.headers) =>
    h.app.inject({
      method: "POST",
      url: "/console/api/credentials",
      headers,
      payload,
    });
  assert.equal(
    (await send(body, { ...user.headers, origin: "https://foreign.invalid" }))
      .statusCode,
    403,
  );
  assert.equal(
    (await send(body, { ...user.headers, "x-csrf-token": "invalid" }))
      .statusCode,
    403,
  );
  h.store.register({
    ...scope,
    app: "other",
    service: "api",
    type: "api",
    displayName: "Other",
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const foreign = h.store.issue({
    role: "ingest",
    service: "api",
    owner: "foreign",
    scopes: [{ app: "other", environment: "production" }],
  });
  assert.equal((await send({ ...body, id: foreign.id })).statusCode, 404);
  assert.equal(
    (await send({ ...body, id: h.secrets.adminToken.slice(3, 27) })).statusCode,
    404,
  );
  assert.equal((await send({ ...body, actor: "forged" })).statusCode, 422);
  assert.equal((await send({ ...body, revision: 0 })).statusCode, 409);
  await h.operator("Viewer");
  const viewer = await h.login("viewer");
  assert.equal((await send(body, viewer.headers)).statusCode, 403);
  await h.operator("Admin", [{ app: "other", environment: "production" }]);
  const restricted = await h.login("admin");
  assert.equal((await send(body, restricted.headers)).statusCode, 403);
  assert(h.store.authenticate("Bearer " + key.token));
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT COUNT(*) n FROM audit WHERE kind='credential'",
    )!.n,
    0,
  );
  assert.equal((await send(body)).statusCode, 200);
  assert.throws(
    () => h.store.authenticate("Bearer " + key.token),
    /unauthorized/,
  );
});

test("Console onboarding saves complete 35-route sample app registration using existing collector caps", async (t) => {
  const h = await harness(t),
    user = await h.login();
  await prepareScope(h, user.headers);
  const contracts = JSON.parse(
    readFileSync(
      new URL("./fixtures/business-app-registration.json", import.meta.url),
      "utf8",
    ),
  ) as Registration[];
  for (const registration of contracts) {
    const {
      metricNames,
      labels,
      dependencies,
      expectedCadenceSeconds,
      queues,
      diagnostics,
    } = registration;
    const response = await h.app.inject({
      method: "POST",
      url: "/console/onboarding",
      headers: user.headers,
      payload: {
        ...scope,
        name: registration.service,
        profile: registration.type === "worker" ? "worker" : registration.type,
        routes: labels.route ?? [],
        advanced: {
          metricNames,
          labels,
          dependencies,
          expectedCadenceSeconds,
          ...(queues ? { queues } : {}),
          ...(diagnostics ? { diagnostics } : {}),
        },
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const saved = h.store.service({ ...scope, service: registration.service })!;
    assert.deepEqual(saved.metricNames, metricNames);
    assert.deepEqual(saved.labels, labels);
    assert.deepEqual(saved.queues, queues);
    assert.deepEqual(saved.dependencies, dependencies);
  }
  assert.equal(
    h.store.service({ ...scope, service: "web-api" })!.labels.route?.length,
    35,
  );
});

test("advanced onboarding rejects invalid contract, backend caps, foreign scope and duplicate creation", async (t) => {
  const h = await harness(t),
    user = await h.login();
  await prepareScope(h, user.headers);
  const send = (patch: object, headers = user.headers) =>
    h.app.inject({
      method: "POST",
      url: "/console/onboarding",
      headers,
      payload: { ...scope, name: "Reviewed API", profile: "api", ...patch },
    });
  for (const patch of [
    { routes: Array.from({ length: 101 }, (_, i) => `/r/${i}`) },
    { routes: ["/customer?secret=yes"] },
    { advanced: { metricNames: ["unreviewed.metric"] } },
    { advanced: { labels: { customer_id: ["private"] } } },
    { advanced: { expectedCadenceSeconds: 1 } },
    { advanced: { queues: Array.from({ length: 21 }, () => ({})) } },
    { advanced: { app: "foreign" } },
    { advanced: { dependencies: ["missing-source"] } },
    {
      advanced: {
        labels: { queue: Array.from({ length: 101 }, (_, i) => String(i)) },
      },
    },
  ])
    assert.equal((await send(patch)).statusCode, 422);
  assert.equal((await send({})).statusCode, 200);
  assert.equal((await send({})).statusCode, 409);
  await h.operator("Viewer");
  assert.equal(
    (await send({ name: "Forbidden" }, (await h.login("viewer")).headers))
      .statusCode,
    403,
  );
});
