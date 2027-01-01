import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness } from "./harness.js";
import { actorSignature } from "../../src/actor.js";

test("slow trace searches have separate admission from Console reads and login", async (t) => {
  let start!: () => void, resume!: () => void;
  const busy = new Promise<void>((resolve) => { start = resolve; });
  const release = new Promise<void>((resolve) => { resume = resolve; });
  let waiting = 0;
  const h = await harness(t, {
    beforeMount: (app) => {
      app.addHook("onRequest", async (request) => {
        if (request.url.startsWith("/v1/traces?")) {
          if (++waiting === 4) start();
          await release;
        }
      });
    },
  });
  const { cookie } = await h.login();
  await h.operator("Viewer");
  const scope = "app=restaurant&environment=production";
  const read = (limit: number) =>
    h.get(`/console/api/traces?${scope}&limit=${limit}`, cookie);
  const held = [1, 2, 3, 4].map(read);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    resume();
  }, 5000);
  try {
    await Promise.race([busy, release]);
    assert.equal(waiting, 4);
    assert.equal((await read(5)).response.statusCode, 429);
    const other = await h.get(`/console/api/services?${scope}`, cookie);
    assert.equal(other.response.statusCode, 200);
    assert.ok((await h.login("viewer")).session.verified);
    assert.equal(timedOut, false, "other reads and login must finish before trace reads resume");
  } finally {
    clearTimeout(timeout);
    resume();
    await Promise.all(held);
  }
});

test("Console read cache observes newly accepted source telemetry within its TTL", async (t) => {
  const h = await harness(t),
    owner = await h.login(),
    scope = { app: "restaurant", environment: "production" };
  h.store.register({
    ...scope,
    service: "worker",
    type: "worker",
    displayName: "Queue cache regression",
    metricNames: ["queue.waiting"],
    labels: { engine: ["sql-jobs"], queue: ["notification-due"] },
    dependencies: [],
    expectedCadenceSeconds: 60,
    queues: [
      {
        engine: "sql-jobs",
        queue: "notification-due",
        displayName: "Owned queue cache",
        capabilities: ["waiting_capped"],
      },
    ],
  });
  const issued = h.store.issue({
      role: "ingest",
      owner: "queue-cache-regression",
      service: "worker",
      scopes: [scope],
    }),
    boot = randomUUID(),
    now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ingest = async (sequence: number, value: number) => {
    const result = await h.app.inject({
      method: "POST",
      url: "/v1/ingest/queues",
      headers: { authorization: "Bearer " + issued.token },
      payload: {
        version: 1,
        ...scope,
        service: "worker",
        instance: "node-1",
        boot,
        sequence,
        start: now - 2,
        end: now - 1,
        queues: [
          {
            engine: "sql-jobs",
            queue: "notification-due",
            observedAt: now - 3 + sequence,
            capabilities: [
              {
                name: "waiting_capped",
                state: "available",
                source: "queue",
                value,
                unit: "count",
              },
            ],
          },
        ],
      },
    });
    assert.equal(result.statusCode, 200);
  };
  const read = async () => {
    const response = await h.app.inject({
      url:
        "/console/api/queues/notification-due?" +
        new URLSearchParams({
          ...scope,
          service: "worker",
          engine: "sql-jobs",
          vhost: "",
        }),
      headers: { cookie: owner.cookie },
    });
    assert.equal(response.statusCode, 200);
    return response.json().data.current.capabilities[0].value;
  };
  await ingest(1, 0);
  assert.equal(await read(), 0);
  await ingest(2, 1);
  assert.equal(await read(), 1);
});

test("in-process Console reads have their own budget; network callers stay limited even with a valid signature (#69)", async (t) => {
  const h = await harness(t),
    owner = await h.login();
  await h.operator("Viewer");
  const viewer = await h.login("viewer");
  const scope = { app: "restaurant", environment: "production" };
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
  assert.equal(h.store.config.requestsPerMinute, 120);
  const now = Math.floor(Date.now() / 60000) * 60000 + 1000;
  t.mock.method(Date, "now", () => now);
  const path = (index: number) =>
    "/console/api/metrics?" +
    new URLSearchParams({
      ...scope,
      metric: "http.requests",
      from: String(now - 60000 - index),
      to: String(now),
      limit: "250",
      aggregate: "1",
    });
  // Distinct ranges miss the read cache, so every request reaches the
  // collector. Far past its 120-a-minute read ceiling, the Console's own
  // 600-a-minute user limit is the only one that applies.
  for (let index = 0; index < 600; index++) {
    const response = await h.app.inject({
      url: path(index),
      headers: { cookie: owner.cookie },
    });
    assert.equal(response.statusCode, 200, response.body);
  }
  const limited = await h.app.inject({
    url: path(600),
    headers: { cookie: owner.cookie },
  });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error, "console_rate_limit");
  assert.equal(
    (
      await h.app.inject({
        url: path(1000),
        headers: { cookie: viewer.cookie },
      })
    ).statusCode,
    200,
  );
  // An unsigned or forged identity claim is refused, not exempted.
  assert.equal(
    (
      await h.app.inject({
        url: "/v1/apps",
        headers: {
          authorization: "Bearer " + h.secrets.readToken,
          "x-monitor-actor": "console:" + h.owner.id,
        },
      })
    ).statusCode,
    403,
  );
  // A correctly signed Console read that arrives over the network (a leaked
  // header set, a local process) is still limited per principal.
  const address = new URL(await h.app.listen({ host: "127.0.0.1", port: 0 }));
  const credential = h.store.authenticate("Bearer " + h.secrets.readToken);
  const signed = (nonce: number) => {
    const assertion = {
      actor: "console:" + h.owner.id,
      timestamp: now,
      nonce: nonce.toString(16).padStart(32, "0"),
    };
    return fetch(new URL("/v1/apps", address), {
      headers: {
        authorization: "Bearer " + h.secrets.readToken,
        "x-monitor-actor": assertion.actor,
        "x-monitor-time": String(assertion.timestamp),
        "x-monitor-nonce": assertion.nonce,
        "x-monitor-signature": actorSignature(
          h.secrets.actorKey,
          credential.id,
          "GET",
          "/v1/apps",
          null,
          assertion,
        ),
      },
    });
  };
  for (let index = 0; index < 120; index++)
    assert.equal((await signed(index)).status, 200);
  const external = await signed(120);
  assert.equal(external.status, 429);
  assert.equal((await external.json()).error, "rate_limit");
});

test("scoped read cache coalesces simultaneous views, revalidates authority and cannot leak a foreign scope", async (t) => {
  let calls = 0;
  const h = await harness(t, {
      beforeMount: (app) => {
        app.addHook("onRequest", async (request) => {
          if (request.url.startsWith("/v1/metrics")) calls++;
        });
      },
    }),
    owner = await h.login();
  await h.operator("Viewer");
  const viewer = await h.login("viewer");
  const path =
    "/console/api/metrics?app=restaurant&environment=production&metric=http.requests&aggregate=1&limit=250";
  const foreign = path.replace("restaurant", "hotel");
  assert.equal(
    (await h.app.inject({ url: foreign, headers: { cookie: owner.cookie } }))
      .statusCode,
    200,
  );
  const responses = await Promise.all(
    Array.from({ length: 25 }, (_, index) =>
      h.app.inject({
        url: path,
        headers: { cookie: index % 2 ? viewer.cookie : owner.cookie },
      }),
    ),
  );
  assert.ok(responses.every((response) => response.statusCode === 200));
  assert.equal(
    calls,
    2,
    "one upstream call for each exact scoped read identity",
  );
  assert.equal(
    (await h.app.inject({ url: foreign, headers: { cookie: viewer.cookie } }))
      .statusCode,
    403,
  );
  const credential = h.store.authenticate("Bearer " + h.secrets.readToken);
  h.store.run(
    "UPDATE credentials SET revoked_at=? WHERE id=?",
    Date.now(),
    credential.id,
  );
  assert.equal(
    (await h.app.inject({ url: path, headers: { cookie: owner.cookie } }))
      .statusCode,
    401,
    "a cache hit must revalidate installed authority",
  );
});
