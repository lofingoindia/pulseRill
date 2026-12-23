import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { actorSignature } from "../src/actor.js";
import { changeCredential, credentialMetadata } from "../src/management.js";
import { MonitorClient } from "../sdk/index.js";
import { Store } from "../src/store.js";
import { configuration } from "../src/config.js";

test("explicit installation authority onboards future apps over HTTP without widening source tokens", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const admin = f.store.issue({
    role: "admin",
    owner: "installation-operator",
    scopes: [f.scope],
    provisioning: true,
    authority: "installation",
  });
  const read = f.store.issue({
    role: "read",
    owner: "installation-dashboard",
    scopes: [f.scope],
    authority: "installation",
  });
  let client: MonitorClient | undefined;
  const streamAbort = new AbortController();
  await monitor.app.listen({ port: 0, host: "127.0.0.1" });
  const address = monitor.app.server.address();
  if (!address || typeof address === "string")
    throw Error("Missing disposable collector port");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const mutate = async (path: string, body: unknown, method = "POST") => {
    const assertion = {
      actor: "operator",
      timestamp: Date.now(),
      nonce: randomBytes(16).toString("hex"),
    };
    const response = await fetch(endpoint + path, {
      method,
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + admin.token,
        "x-monitor-actor": assertion.actor,
        "x-monitor-time": String(assertion.timestamp),
        "x-monitor-nonce": assertion.nonce,
        "x-monitor-signature": actorSignature(
          f.config.actorKey!,
          admin.id,
          method,
          path,
          body,
          assertion,
        ),
      },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control")!, /no-store/);
    return response.json() as Promise<{
      data: { token?: string; credential?: { id: string } };
    }>;
  };
  try {
    const scope = { app: "hotel", environment: "test" };
    const reason = "Approved future application onboarding";
    await mutate("/v1/registrations", {
      ...scope,
      kind: "application",
      displayName: "Hotel",
      revision: 0,
      reason,
    });
    await mutate("/v1/registrations", {
      ...scope,
      kind: "environment",
      displayName: "Test",
      revision: 0,
      reason,
    });
    await mutate("/v1/registrations", {
      ...scope,
      kind: "service",
      registration: {
        ...scope,
        service: "api",
        type: "api",
        displayName: "Hotel API",
        metricNames: ["http.requests"],
        labels: { route: ["/health"] },
        dependencies: [],
        expectedCadenceSeconds: 60,
      },
      revision: 0,
      reason,
    });
    const issued = await mutate("/v1/credentials", {
      ...scope,
      action: "issue",
      service: "api",
      owner: "hotel-operators",
      revision: 1,
      reason,
    });
    assert.ok(issued.data.token);
    client = new MonitorClient({
      ...scope,
      service: "api",
      instance: "hotel-1",
      endpoint,
      token: issued.data.token!,
      timers: false,
    });
    const record = client.bind("http.requests", { route: "/health" });
    record(3);
    await client.flush();
    const headers = { authorization: "Bearer " + read.token };
    const settings = await fetch(
      endpoint + "/v1/settings?app=hotel&environment=test",
      { headers },
    );
    const currentSettings = (await settings.json()) as {
      data: { revision: number; policy: object };
    };
    await mutate(
      "/v1/settings",
      {
        ...scope,
        revision: currentSettings.data.revision,
        policy: currentSettings.data.policy,
        reason,
      },
      "PATCH",
    );
    const history = await fetch(
      endpoint + "/v1/metrics?app=hotel&environment=test&metric=http.requests",
      { headers },
    );
    assert.equal(history.status, 200);
    const points = (await history.json()) as {
      data: { points: { value: number }[] };
    };
    assert.equal(points.data.points[0].value, 3);
    const apps = await fetch(endpoint + "/v1/apps", { headers });
    assert.equal(apps.status, 200);
    assert.equal(((await apps.json()) as { data: object[] }).data.length, 2);
    for (const token of [f.read.token, issued.data.token!, admin.token]) {
      const denied = await fetch(
        endpoint + "/v1/metrics?app=hotel&environment=test",
        { headers: { authorization: "Bearer " + token } },
      );
      assert.equal(denied.status, 403);
      await denied.body?.cancel();
    }
    const stream = await fetch(
      endpoint + "/v1/stream?app=hotel&environment=test",
      { headers, signal: streamAbort.signal },
    );
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    assert.equal((await reader.read()).done, false);
    await mutate("/v1/credentials", {
      ...f.scope,
      action: "revoke",
      id: read.id,
      revision: 1,
      reason: "Approved immediate dashboard credential revocation",
    });
    monitor.publish();
    const completed = await reader.read();
    assert.equal(completed.done, true);
    await reader.cancel();
  } finally {
    streamAbort.abort();
    await client?.shutdown();
    await monitor.close();
    f.destroy();
  }
});

test("scoped operators cannot revoke installation credentials or bootstrap broader authorities", () => {
  const f = fixture();
  try {
    const admin = f.store.issue({
      role: "admin",
      owner: "scoped-operator",
      scopes: [f.scope],
      provisioning: true,
    });
    const rootRead = f.store.issue({
      role: "read",
      owner: "dashboard",
      scopes: [f.scope],
      authority: "installation",
    });
    assert.throws(
      () =>
        changeCredential(
          f.store,
          f.store.authenticate("Bearer " + admin.token),
          {
            ...f.scope,
            action: "revoke",
            id: rootRead.id,
            revision: 1,
            reason: "Attempted unauthorized installation revocation",
          },
          { actor: "scoped", nonce: randomBytes(16).toString("hex") },
        ),
      /credential_scope_denied/,
    );
    for (const role of ["ingest", "admin"] as const)
      assert.throws(
        () =>
          f.store.issue({
            role,
            owner: "unsafe",
            scopes: [f.scope],
            authority: "installation",
            ...(role === "ingest" ? { service: "api" } : {}),
          }),
        /installation_authority_invalid/,
      );
    f.store.authenticate("Bearer " + rootRead.token);
  } finally {
    f.destroy();
  }
});

test("cached source authorization cannot survive a committed revocation", () => {
  const f = fixture();
  try {
    const cached = f.credential;
    f.store.revoke(f.ingest.id);
    assert.throws(
      () => f.store.ingestMetrics(metricBatch(), cached),
      /unauthorized/,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")!
        .count,
      0,
    );
  } finally {
    f.destroy();
  }
});

test("online registry requires separate scoped provisioning, signed actors and atomic revisions", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const admin = f.store.issue({
    role: "admin",
    owner: "tests",
    scopes: [f.scope],
    provisioning: true,
  });
  const settingsOnly = f.store.issue({
    role: "admin",
    owner: "tests",
    scopes: [f.scope],
  });
  const sign = (token: typeof admin, path: string, body: unknown) => {
    const assertion = {
      actor: "operator",
      timestamp: Date.now(),
      nonce: randomBytes(16).toString("hex"),
    };
    return {
      authorization: "Bearer " + token.token,
      "x-monitor-actor": assertion.actor,
      "x-monitor-time": String(assertion.timestamp),
      "x-monitor-nonce": assertion.nonce,
      "x-monitor-signature": actorSignature(
        f.config.actorKey!,
        token.id,
        "POST",
        path,
        body,
        assertion,
      ),
    };
  };
  try {
    const body = {
      ...f.scope,
      kind: "service",
      revision: 0,
      reason: "Approved independent worker integration",
      registration: {
        ...f.scope,
        service: "worker",
        type: "worker",
        displayName: "Kitchen worker",
        metricNames: ["worker.processed"],
        labels: {},
        dependencies: ["api"],
        expectedCadenceSeconds: 60,
      },
    };
    for (const issued of [f.ingest, f.read, settingsOnly]) {
      const denied = await monitor.app.inject({
        method: "POST",
        url: "/v1/registrations",
        payload: body,
        headers: sign(issued, "/v1/registrations", body),
      });
      assert.equal(denied.statusCode, 403);
    }
    const results = await Promise.all(
      [1, 2].map(() =>
        monitor.app.inject({
          method: "POST",
          url: "/v1/registrations",
          payload: body,
          headers: sign(admin, "/v1/registrations", body),
        }),
      ),
    );
    assert.deepEqual(
      results.map((result) => result.statusCode).sort(),
      [200, 409],
    );
    assert.equal(f.store.services(f.scope).length, 2);
    const worker = f.store.service({ ...f.scope, service: "worker" })!;
    const cycle = {
      ...body,
      revision: 0,
      registration: {
        ...f.store.service({ ...f.scope, service: "api" })!,
        dependencies: [worker.service],
      },
    };
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: "/v1/registrations",
          payload: cycle,
          headers: sign(admin, "/v1/registrations", cycle),
        })
      ).statusCode,
      422,
    );
    const wrong = { ...body, app: "hotel" };
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: "/v1/registrations",
          payload: wrong,
          headers: sign(admin, "/v1/registrations", wrong),
        })
      ).statusCode,
      403,
    );
    const read = await monitor.app.inject({
      method: "GET",
      url: "/v1/registrations?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(read.statusCode, 200);
    assert.equal(read.json().data.services.length, 2);
    const audit = await monitor.app.inject({
      method: "GET",
      url: "/v1/settings/audit?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(audit.statusCode, 200);
    assert.equal(audit.json().data[0].kind, "registration");
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("online credentials reveal once, rotate with bounded expiry and revoke without restarting", () => {
  const f = fixture();
  try {
    const admin = f.store.issue({
      role: "admin",
      owner: "tests",
      scopes: [f.scope],
      provisioning: true,
    });
    const authority = f.store.authenticate("Bearer " + admin.token);
    const now = Date.now();
    const actor = () => ({
      actor: "operator",
      nonce: randomBytes(16).toString("hex"),
    });
    const created = changeCredential(
      f.store,
      authority,
      {
        ...f.scope,
        action: "issue",
        service: "api",
        owner: "worker-team",
        revision: 0,
        reason: "Approved source credential issuance",
      },
      actor(),
      now,
    );
    assert.ok(created.token);
    const stored = f.store.one<{ verifier: string }>(
      "SELECT verifier FROM credentials WHERE id=?",
      created.credential.id,
    )!;
    assert.notEqual(stored.verifier, created.token);
    assert.ok(
      !JSON.stringify(credentialMetadata(f.store, f.scope)).includes(
        created.token!,
      ),
    );
    const rotated = changeCredential(
      f.store,
      authority,
      {
        ...f.scope,
        action: "rotate",
        id: created.credential.id,
        revision: 1,
        overlapSeconds: 30,
        reason: "Approved secret-manager credential rotation",
      },
      actor(),
      now + 1,
    );
    assert.ok(rotated.token);
    assert.equal(rotated.previous!.expiresAt, now + 30001);
    f.store.authenticate("Bearer " + created.token, now + 30000);
    assert.throws(
      () => f.store.authenticate("Bearer " + created.token, now + 30001),
      /unauthorized/,
    );
    f.store.authenticate("Bearer " + rotated.token, now + 30001);
    changeCredential(
      f.store,
      authority,
      {
        ...f.scope,
        action: "revoke",
        id: rotated.credential.id,
        revision: 1,
        reason: "Approved immediate source revocation",
      },
      actor(),
      now + 2,
    );
    assert.throws(
      () => f.store.authenticate("Bearer " + rotated.token),
      /unauthorized/,
    );
    const audit = JSON.stringify(
      f.store.all("SELECT before,after FROM audit WHERE kind='credential'"),
    );
    assert.ok(
      !audit.includes(created.token!) && !audit.includes(rotated.token!),
    );
    assert.ok(audit.includes(String(now + 30001)));
  } finally {
    f.destroy();
  }
});

test("online source policies fail closed and share quotas across credentials", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const admin = f.store.issue({
    role: "admin",
    owner: "tests",
    scopes: [f.scope],
    provisioning: true,
  });
  const mutate = async (
    enabled: boolean,
    revision: number,
    maxBatchesPerMinute = 1,
  ) => {
    const body = {
      ...f.scope,
      kind: "policy",
      service: "api",
      revision,
      reason: "Approved bounded source observation policy",
      policy: {
        ...f.store.sourcePolicy({ ...f.scope, service: "api" }).policy,
        enabled,
        maxBatchesPerMinute,
      },
    };
    const assertion = {
      actor: "operator",
      timestamp: Date.now(),
      nonce: randomBytes(16).toString("hex"),
    };
    return monitor.app.inject({
      method: "POST",
      url: "/v1/registrations",
      payload: body,
      headers: {
        authorization: "Bearer " + admin.token,
        "x-monitor-actor": assertion.actor,
        "x-monitor-time": String(assertion.timestamp),
        "x-monitor-nonce": assertion.nonce,
        "x-monitor-signature": actorSignature(
          f.config.actorKey!,
          admin.id,
          "POST",
          "/v1/registrations",
          body,
          assertion,
        ),
      },
    });
  };
  try {
    assert.equal((await mutate(true, 0)).statusCode, 200);
    const batch = metricBatch();
    f.store.ingestMetrics(batch, f.credential);
    const extra = f.store.issue({
      role: "ingest",
      service: "api",
      owner: "tests",
      scopes: [f.scope],
    });
    assert.throws(
      () =>
        f.store.ingestMetrics(
          { ...metricBatch(), instance: "second" },
          f.store.authenticate("Bearer " + extra.token),
        ),
      /source_ingest_quota/,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")!
        .count,
      1,
    );
    assert.equal((await mutate(false, 1)).statusCode, 200);
    assert.throws(
      () => f.store.ingestMetrics(batch, f.credential),
      /source_disabled/,
    );
    assert.equal(
      (await mutate(true, 2, f.config.requestsPerMinute + 1)).statusCode,
      422,
    );
    assert.equal((await mutate(true, 2)).statusCode, 200);
    assert.equal(f.store.ingestMetrics(batch, f.credential).duplicate, true);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
test("a saved source policy is clamped to lowered environment ceilings after restart", () => {
  const f = fixture();
  let reopened: Store | undefined;
  try {
    f.store.run(
      "UPDATE services SET policy=? WHERE app=? AND environment=? AND id=?",
      JSON.stringify({
        enabled: true,
        maxSeries: 200,
        maxInstances: 8,
        maxBatchesPerMinute: 120,
        maxPointsPerMinute: 10000,
      }),
      f.scope.app,
      f.scope.environment,
      "api",
    );
    f.store.close();
    reopened = new Store(
      configuration({
        HM_DATA_DIR: f.directory,
        HM_DISK_HEADROOM_MB: "0",
        HM_ACTOR_KEY: "a".repeat(64),
        HM_MAX_INSTANCES: "2",
        HM_MAX_SERIES: "20",
        HM_REQUESTS_PER_MINUTE: "60",
        HM_MAX_APP_POINTS_PER_MINUTE: "5000",
      }),
    );
    assert.deepEqual(
      reopened.sourcePolicy({ ...f.scope, service: "api" }).policy,
      {
        enabled: true,
        maxSeries: 20,
        maxInstances: 2,
        maxBatchesPerMinute: 60,
        maxPointsPerMinute: 5000,
      },
    );
    const credential = reopened.authenticate("Bearer " + f.ingest.token);
    reopened.ingestMetrics({ ...metricBatch(), instance: "one" }, credential);
    reopened.ingestMetrics({ ...metricBatch(), instance: "two" }, credential);
    assert.throws(
      () =>
        reopened!.ingestMetrics(
          { ...metricBatch(), instance: "three" },
          credential,
        ),
      /instance_identity_limit/,
    );
  } finally {
    if (reopened?.db.open) reopened.close();
    f.destroy();
  }
});
