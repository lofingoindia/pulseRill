// The incident and service routes over HTTP: scope and role checks, filters,
// and the acknowledgment's rules (signed actor, one-time nonce, first
// acknowledger kept).
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { actorSignature } from "../src/actor.js";

const reason = "Looking into the failing checks";

async function setup() {
  const f = fixture();
  f.store.register({
    ...f.scope,
    service: "worker",
    type: "worker",
    displayName: "Worker",
    metricNames: ["http.requests"],
    labels: {},
    dependencies: ["api"],
    expectedCadenceSeconds: 60,
  });
  const other = { app: "hotel", environment: "test" };
  f.store.register({
    ...other,
    service: "api",
    type: "api",
    displayName: "Hotel",
    metricNames: ["http.requests"],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const admin = f.store.issue({ role: "admin", owner: "gateway", scopes: [f.scope] });
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  const query = new URLSearchParams(f.scope).toString();
  const get = async (path: string, token = f.read.token, search = query) => {
    const response = await monitor.app.inject({
      method: "GET",
      url: `${path}?${search}`,
      headers: { authorization: "Bearer " + token },
    });
    return { status: response.statusCode, ...response.json() };
  };
  const incident = (
    opened: number,
    options: { resolved?: number; service?: string; app?: string } = {},
  ) =>
    Number(
      f.store.run(
        "INSERT INTO incidents(app,environment,service,status,reason,opened,updated,resolved) VALUES(?,?,?,'Down','probe_failed',?,?,?)",
        options.app ?? f.scope.app,
        f.scope.environment,
        options.service ?? "api",
        opened,
        opened,
        options.resolved ?? null,
      ).lastInsertRowid,
    );
  const sign = (id: number, actor: string, nonce = randomBytes(16).toString("hex")) => {
    const url = `/v1/incidents/${id}/acknowledge?${query}`;
    const assertion = { actor, timestamp: Date.now(), nonce };
    return {
      method: "POST" as const,
      url,
      payload: { reason },
      headers: {
        authorization: "Bearer " + admin.token,
        "x-monitor-actor": actor,
        "x-monitor-time": String(assertion.timestamp),
        "x-monitor-nonce": nonce,
        "x-monitor-signature": actorSignature(
          f.config.actorKey!,
          admin.id,
          "POST",
          url,
          { reason },
          assertion,
        ),
      },
    };
  };
  const send = async (request: ReturnType<typeof sign>) => {
    const response = await monitor.app.inject(request);
    return { status: response.statusCode, ...response.json() };
  };
  return {
    f,
    other,
    query,
    get,
    incident,
    sign,
    send,
    close: async () => {
      await monitor.close();
      f.destroy();
    },
  };
}

test("incidents list by status, service, scope and page, and the detail has its timeline and alerts", async () => {
  const r = await setup();
  try {
    const now = Date.now();
    const first = r.incident(now - 5000, { resolved: now - 4000 });
    const second = r.incident(now - 3000);
    const third = r.incident(now - 2000, { service: "worker" });
    const foreign = r.incident(now - 1000, { app: "hotel" });
    r.incident(now - 7200000, { resolved: now - 7100000 }); // before the default hour
    const ids = async (extra: string) =>
      (await r.get("/v1/incidents", undefined, `${r.query}${extra}`)).data.map(
        (row: { id: number }) => row.id,
      );
    assert.deepEqual(await ids(""), [third, second, first]);
    assert.deepEqual(await ids("&status=all"), [third, second, first]);
    assert.deepEqual(await ids("&status=open"), [third, second]);
    assert.deepEqual(await ids("&status=resolved"), [first]);
    assert.deepEqual(await ids("&service=worker"), [third]);
    assert.deepEqual(await ids(`&to=${now - 2500}`), [second, first]);
    const page = await r.get("/v1/incidents", undefined, `${r.query}&limit=2`);
    assert.equal(page.nextCursor, String(second));
    assert.deepEqual(await ids(`&limit=2&cursor=${page.nextCursor}`), [first]);

    r.f.store.run(
      "INSERT INTO incident_events(incident,at,code) VALUES(?,?,'opened')",
      second,
      now - 3000,
    );
    r.f.store.run("INSERT INTO alerts(incident,event,due) VALUES(?,'opened',0)", second);
    const detail = await r.get(`/v1/incidents/${second}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.service, "api");
    assert.deepEqual(detail.data.timeline, [
      { at: now - 3000, code: "opened", actor: null, reason: null },
    ]);
    assert.deepEqual(detail.data.alerts, [
      { event: "opened", attempts: 0, delivered: null, outcome: null },
    ]);
    // Nothing sends that alert: this collector has no receiver.
    assert.equal(detail.data.externalAlertsConfigured, false);
    assert.equal((await r.get("/v1/settings")).data.externalAlertsConfigured, false);

    // Another scope's incident is not found, and its scope is refused.
    assert.deepEqual(
      [(await r.get(`/v1/incidents/${foreign}`)).status, (await r.get(`/v1/incidents/${foreign}`)).error],
      [404, "incident_not_found"],
    );
    const denied = await r.get("/v1/incidents", undefined, new URLSearchParams(r.other).toString());
    assert.deepEqual([denied.status, denied.error], [403, "scope_denied"]);
    const ingest = await r.get("/v1/incidents", r.f.ingest.token);
    assert.deepEqual([ingest.status, ingest.error], [403, "credential_scope_denied"]);
  } finally {
    await r.close();
  }
});

test("an open incident is acknowledged once, by a signed actor; the first acknowledger stays on the record", async () => {
  const r = await setup();
  try {
    const now = Date.now();
    const id = r.incident(now - 5000);
    const state = () => ({
      incident: r.f.store.one("SELECT resolved,acknowledged,actor FROM incidents WHERE id=?", id),
      events: r.f.store.all("SELECT code,actor,reason FROM incident_events WHERE incident=?", id),
      nonces: r.f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM actor_nonces")!.n,
      sequence: r.f.store.sequence(),
    });
    const refused = async (request: ReturnType<typeof r.sign>, status: number, error: string) => {
      const before = state();
      const answer = await r.send(request);
      assert.deepEqual([answer.status, answer.error], [status, error]);
      assert.deepEqual(state(), before, `${error} must change nothing`);
    };
    const signed = r.sign(id, "alice");
    // Only an admin credential, and only with a signature over this request.
    await refused(
      { ...signed, headers: { ...signed.headers, authorization: "Bearer " + r.f.read.token } },
      403,
      "credential_scope_denied",
    );
    await refused(
      { ...signed, headers: { ...signed.headers, "x-monitor-actor": "mallory" } },
      403,
      "actor_assertion_invalid",
    );
    await refused(r.sign(id + 1000, "alice"), 404, "incident_not_found");

    const accepted = await r.send(signed);
    assert.deepEqual([accepted.status, accepted.data], [200, { acknowledged: true }]);
    const recorded = state();
    assert.equal((recorded.incident as { actor: string }).actor, "alice");
    assert.ok((recorded.incident as { acknowledged: number }).acknowledged >= now);
    assert.deepEqual(recorded.events, [{ code: "acknowledged", actor: "alice", reason }]);

    // The same signed request again is a replay; a new one is too late.
    await refused(signed, 409, "assertion_replayed");
    await refused(r.sign(id, "bob"), 409, "incident_acknowledged");
    await refused(r.sign(id, "alice"), 409, "incident_acknowledged");
    r.f.store.run("UPDATE incidents SET resolved=? WHERE id=?", Date.now(), id);
    await refused(r.sign(id, "bob"), 409, "incident_resolved");
  } finally {
    await r.close();
  }
});

test("a resolved incident nobody acknowledged can no longer be acknowledged", async () => {
  const r = await setup();
  try {
    const now = Date.now();
    const id = r.incident(now - 5000, { resolved: now - 1000 });
    const answer = await r.send(r.sign(id, "alice"));
    assert.deepEqual([answer.status, answer.error], [409, "incident_resolved"]);
    assert.deepEqual(
      r.f.store.one("SELECT acknowledged,actor FROM incidents WHERE id=?", id),
      { acknowledged: null, actor: null },
    );
    assert.equal(
      r.f.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM incident_events")!.n,
      0,
    );
  } finally {
    await r.close();
  }
});

test("an app's services and dependencies, and one service, are read only inside the credential's scope", async () => {
  const r = await setup();
  try {
    const services = await r.get("/v1/apps/restaurant/services");
    assert.equal(services.status, 200);
    assert.deepEqual(
      services.data.map((row: { app: string; service: string; status: string }) => [
        row.app,
        row.service,
        row.status,
      ]),
      [
        ["restaurant", "api", "Unknown"],
        ["restaurant", "worker", "Unknown"],
      ],
    );
    assert.deepEqual((await r.get("/v1/apps/restaurant/dependencies")).data, [
      { from: "worker", to: "api" },
    ]);
    const service = await r.get("/v1/services/worker");
    assert.deepEqual(
      [service.status, service.data.service, service.data.type, service.data.dependencies],
      [200, "worker", "worker", ["api"]],
    );
    const missing = await r.get("/v1/services/absent");
    assert.deepEqual([missing.status, missing.error], [404, "service_not_found"]);

    // The path must name the queried app, and the scope must be granted.
    for (const path of ["/v1/apps/hotel/services", "/v1/apps/hotel/dependencies"]) {
      const mismatch = await r.get(path);
      assert.deepEqual([mismatch.status, mismatch.error], [403, "scope_denied"], path);
      const foreign = await r.get(path, undefined, new URLSearchParams(r.other).toString());
      assert.deepEqual([foreign.status, foreign.error], [403, "scope_denied"], path);
    }
    const foreign = await r.get("/v1/services/api", undefined, new URLSearchParams(r.other).toString());
    assert.deepEqual([foreign.status, foreign.error], [403, "scope_denied"]);
  } finally {
    await r.close();
  }
});

test("a `to` in the future is read as now on every ranged read, and an empty or future range stays query_bound", async () => {
  const s = await setup();
  try {
    const read = (path: string, range: Record<string, number>) => {
      const search = new URLSearchParams({ ...s.f.scope, service: "api" });
      if (path === "/v1/metrics") search.set("metric", "http.requests");
      for (const [key, value] of Object.entries(range)) search.set(key, String(value));
      return s.get(path, undefined, search.toString());
    };
    const hour = 3600000;
    for (const path of ["/v1/metrics", "/v1/traces", "/v1/events", "/v1/availability"])
      for (const ahead of [1000, 10000, 400 * 24 * hour]) {
        const now = Date.now();
        assert.equal((await read(path, { to: now + ahead })).status, 200, path);
        assert.equal((await read(path, { from: now - hour, to: now + ahead })).status, 200, path);
        const future = await read(path, { from: now + ahead, to: now + ahead + hour });
        assert.deepEqual([future.status, future.error], [422, "query_bound"], path);
      }
    // The range that was used is the one reported, its start included.
    const before = Date.now();
    const { data } = await read("/v1/metrics", { to: before + hour });
    assert.ok(data.to >= before && data.to <= Date.now(), String(data.to));
    assert.equal(data.from, data.to - hour);
    // The other bounds hold: an inverted range and one that is too long.
    for (const range of [
      { from: before - 1000, to: before - 2000 },
      { from: before - 181 * 24 * hour, to: before + hour },
    ])
      assert.equal((await read("/v1/metrics", range)).error, "query_bound");
  } finally {
    await s.close();
  }
});
