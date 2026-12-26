import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { queueList, queueDetail } from "../src/queues.js";
import { registrationSchema, type QueueBatch } from "../src/protocol.js";
import { changeRegistration } from "../src/management.js";
import { MonitorClient } from "../sdk/index.js";
import { recordQueueObservation } from "../sdk/queues.js";

function queueFixture(env: NodeJS.ProcessEnv = {}) {
  const f = fixture(env);
  const registration = registrationSchema.parse({
    ...f.scope,
    service: "consumer",
    type: "worker",
    displayName: "Reviewed worker",
    expectedCadenceSeconds: 30,
    dependencies: [],
    metricNames: [
      "queue.waiting",
      "queue.processed",
      "queue.processing_duration",
    ],
    labels: {
      engine: ["rabbitmq", "bullmq", "sql-jobs"],
      queue: ["orders", "reminders"],
      vhost: ["blue", "green"],
    },
    queues: [
      ...["blue", "green"].map((vhost) => ({
        engine: "rabbitmq",
        queue: "orders",
        vhost,
        displayName: vhost,
        capabilities: [
          "waiting",
          "oldest",
          "workers",
          "permission",
          "configuration",
          "offline",
        ],
        metrics: ["queue.waiting"],
      })),
      {
        engine: "bullmq",
        queue: "orders",
        displayName: "Bull orders",
        capabilities: ["waiting"],
        metrics: ["queue.waiting"],
      },
      {
        engine: "bullmq",
        queue: "orders",
        vhost: "blue",
        displayName: "Explicit named namespace",
        capabilities: ["waiting"],
        metrics: ["queue.waiting"],
      },
      {
        engine: "sql-jobs",
        queue: "reminders",
        displayName: "Existing SQL jobs",
        capabilities: ["waiting"],
        metrics: [],
      },
    ],
  });
  f.store.register(registration);
  const ingest = f.store.issue({
    role: "ingest",
    owner: "tests",
    scopes: [f.scope],
    service: "consumer",
  });
  return {
    ...f,
    registration,
    ingest,
    credential: f.store.authenticate("Bearer " + ingest.token),
  };
}
function batch(now = Date.now()): QueueBatch {
  const { metrics: _, ...identity } = metricBatch(now);
  return {
    ...identity,
    service: "consumer",
    queues: [
      {
        engine: "rabbitmq",
        queue: "orders",
        vhost: "blue",
        observedAt: identity.end,
        capabilities: [
          {
            name: "waiting",
            state: "available",
            source: "queue",
            value: 4,
            unit: "count",
          },
        ],
      },
    ],
  };
}

test("queue registrations admit exact reviewed tuples and audited updates reject ambiguous or undeclared metadata atomically", () => {
  const f = queueFixture();
  try {
    assert.equal(queueList(f.store, f.scope).data.length, 5);
    for (const queues of [
      [f.registration.queues![0], f.registration.queues![0]],
      [{ ...f.registration.queues![0], capabilities: ["waiting", "waiting"] }],
      [{ ...f.registration.queues![0], metrics: ["queue.ready"] }],
      [{ ...f.registration.queues![0], vhost: "unreviewed" }],
    ])
      assert.throws(() =>
        f.store.register({ ...f.registration, service: "invalid", queues }),
      );
    assert.equal(
      f.store.service({ ...f.scope, service: "invalid" }),
      undefined,
    );
    const admin = f.store.issue({
      role: "admin",
      provisioning: true,
      scopes: [f.scope],
      owner: "operator",
    });
    const credential = f.store.authenticate("Bearer " + admin.token);
    const actor = {
      actor: "operator",
      timestamp: Date.now(),
      nonce: randomUUID().replaceAll("-", ""),
    };
    const mutation = {
      ...f.scope,
      kind: "service",
      revision: 0,
      reason: "Reviewed existing queue metadata change",
      registration: {
        ...f.registration,
        queues: [{ ...f.registration.queues![0], metrics: ["queue.ready"] }],
      },
    };
    assert.throws(
      () => changeRegistration(f.store, credential, mutation, actor),
      /queue_metric_not_registered/,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM audit")!
        .count,
      0,
    );
    changeRegistration(
      f.store,
      credential,
      { ...mutation, registration: f.registration },
      actor,
    );
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM audit WHERE kind='registration'",
      )!.count,
      1,
    );
    assert.throws(
      () =>
        changeRegistration(
          f.store,
          credential,
          { ...mutation, registration: f.registration },
          { ...actor, nonce: randomUUID() },
        ),
      /revision_conflict/,
    );
  } finally {
    f.destroy();
  }
});

test("queue snapshots are transactional, independently sequenced, idempotent and charged to shared source quotas", () => {
  const f = queueFixture(),
    now = Date.now(),
    original = batch(now);
  try {
    const before = f.store.sequence();
    assert.equal(
      f.store.ingestQueues(original, f.credential, now).duplicate,
      false,
    );
    assert.equal(f.store.sequence(), before + 1);
    assert.equal(
      f.store.ingestQueues(original, f.credential, now + 100).duplicate,
      true,
    );
    assert.equal(f.store.sequence(), before + 1);
    assert.equal(
      f.store.one<{ points: number }>(
        "SELECT points FROM source_ingest_quota WHERE service='consumer'",
      )!.points,
      2,
    );
    assert.throws(
      () =>
        f.store.ingestQueues({ ...original, queues: [] }, f.credential, now),
      /batch_conflict/,
    );
    for (const observation of [
      { ...original.queues[0], queue: "unreviewed" },
      {
        ...original.queues[0],
        capabilities: [
          {
            name: "secret",
            state: "available" as const,
            source: "queue" as const,
          },
        ],
      },
      {
        ...original.queues[0],
        capabilities: [
          {
            name: "waiting",
            state: "unavailable" as const,
            source: "queue" as const,
            value: 0,
          },
        ],
      },
      { ...original.queues[0], observedAt: original.end + 5001 },
      { ...original.queues[0], observedAt: now - 86400001 },
    ])
      assert.throws(() =>
        f.store.ingestQueues(
          {
            ...original,
            sequence: 2,
            queues: [original.queues[0], observation],
          },
          f.credential,
          now,
        ),
      );
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM receipts WHERE kind='queues'",
      )!.count,
      1,
    );
    assert.equal(
      f.store.one<{ points: number }>(
        "SELECT points FROM source_ingest_quota WHERE service='consumer'",
      )!.points,
      2,
    );
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM queue_latest",
      )!.count,
      1,
    );
    f.store.run(
      "UPDATE services SET policy=? WHERE id='consumer'",
      JSON.stringify({ maxPointsPerMinute: 2 }),
    );
    assert.throws(
      () =>
        f.store.ingestQueues({ ...original, sequence: 2 }, f.credential, now),
      /source_ingest_quota/,
    );
    // A SQL-backed queue is a registered alias; no native broker dependency is required.
    f.store.run("UPDATE services SET policy='{}' WHERE id='consumer'");
    f.store.ingestQueues(
      {
        ...original,
        sequence: 3,
        queues: [
          {
            engine: "sql-jobs",
            queue: "reminders",
            observedAt: original.end,
            capabilities: [],
          },
        ],
      },
      f.credential,
      now,
    );
    assert.equal(
      queueDetail(
        f.store,
        { ...f.scope, service: "consumer", engine: "sql-jobs" },
        "reminders",
        now,
      ).coverage,
      "partial",
    );
  } finally {
    f.destroy();
  }
});

test("current queue views keep original timestamps, explicit missing states and separate observers without summing backlog", () => {
  const f = queueFixture(),
    now = Date.now(),
    original = batch(now);
  const query = {
    ...f.scope,
    service: "consumer",
    engine: "rabbitmq",
    vhost: "blue",
  };
  try {
    original.queues[0].capabilities.push(
      { name: "oldest", state: "unsupported", source: "queue" },
      { name: "permission", state: "permission_denied", source: "queue" },
      { name: "configuration", state: "not_configured", source: "queue" },
      { name: "offline", state: "unavailable", source: "queue" },
    );
    f.store.ingestQueues(original, f.credential, now);
    f.store.ingestQueues(
      {
        ...original,
        instance: "node-2",
        boot: randomUUID(),
        queues: [
          {
            ...original.queues[0],
            observedAt: original.end + 1,
            capabilities: [
              {
                name: "waiting",
                state: "available",
                source: "queue",
                value: 7,
              },
            ],
          },
        ],
      },
      f.credential,
      now + 1,
    );
    const latest = queueDetail(f.store, query, "orders", now + 2);
    assert.equal(latest.current!.instance, "node-2");
    assert.equal(latest.current!.capabilities[0].value, 7);
    assert.equal(latest.aggregation, "latest_observer_never_summed");
    const own = queueDetail(
      f.store,
      { ...query, instance: "node-1" },
      "orders",
      now,
    );
    assert.equal(own.coverage, "partial");
    assert.deepEqual(own.missingCapabilities, ["workers"]);
    assert.deepEqual(
      own.current!.capabilities.map((c) => c.state),
      [
        "available",
        "unsupported",
        "permission_denied",
        "not_configured",
        "unavailable",
      ],
    );
    f.store.ingestQueues(
      {
        ...original,
        sequence: 2,
        queues: [
          {
            ...original.queues[0],
            capabilities: [
              {
                name: "waiting",
                state: "available",
                source: "queue",
                value: 99,
              },
            ],
          },
        ],
      },
      f.credential,
      now + 500,
    );
    const retained = queueDetail(
      f.store,
      { ...query, instance: "node-1" },
      "orders",
      now + 500,
    );
    assert.equal(retained.current!.receivedAt, now);
    assert.equal(retained.current!.capabilities[0].value, 4);
    const stale = queueDetail(
      f.store,
      { ...query, instance: "node-1" },
      "orders",
      now + 120001,
    );
    assert.equal(stale.observationState, "stale");
    assert.equal(stale.current!.capabilities[0].state, "stale");
    assert.equal(stale.current!.capabilities[0].value, 4);
    assert.equal(stale.current!.capabilities[1].state, "unsupported");
    assert.equal(
      queueDetail(f.store, { ...query, instance: "missing" }, "orders", now)
        .current,
      null,
    );
    assert.equal(
      queueDetail(f.store, { ...query, vhost: "green" }, "orders", now)
        .observationState,
      "unobserved",
    );
    assert.throws(
      () => queueDetail(f.store, { ...query, vhost: "foreign" }, "orders", now),
      /queue_not_found/,
    );
    // Updating the reviewed schema does not re-expose removed capability names from an old snapshot.
    f.store.run(
      "UPDATE services SET config=? WHERE id='consumer'",
      JSON.stringify({
        ...f.registration,
        queues: [{ ...f.registration.queues![0], capabilities: ["waiting"] }],
      }),
    );
    assert.equal(
      queueDetail(f.store, { ...query, instance: "node-1" }, "orders", now)
        .current!.capabilities.length,
      1,
    );
    f.store.run("DELETE FROM instances WHERE instance='node-1'");
    assert.equal(
      queueDetail(f.store, { ...query, instance: "node-1" }, "orders", now)
        .current,
      null,
    );
    f.store.cleanup(now + 86400002);
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM queue_latest",
      )!.count,
      0,
    );
    assert.equal(
      queueDetail(f.store, query, "orders", now + 86400002).observationState,
      "unobserved",
    );
  } finally {
    f.destroy();
  }
});

test("authenticated queue HTTP APIs paginate exact tuples and distinguish omitted vhost history from all vhosts", async () => {
  const f = queueFixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const headers = { authorization: "Bearer " + f.read.token },
      base = new URLSearchParams(f.scope);
    const first = await monitor.app.inject({
      url: `/v1/queues?${base}&limit=2`,
      headers,
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().data.length, 2);
    assert.match(first.json().nextCursor, /^q1_/);
    assert.equal(first.json().data[0].historyQuery.vhost, "");
    assert.equal("limit" in first.json().data[0], false);
    const second = await monitor.app.inject({
      url: `/v1/queues?${base}&limit=2&cursor=${first.json().nextCursor}`,
      headers,
    });
    assert.equal(second.statusCode, 200, second.body);
    const third = await monitor.app.inject({
      url: `/v1/queues?${base}&limit=2&cursor=${second.json().nextCursor}`,
      headers,
    });
    assert.equal(third.statusCode, 200, third.body);
    assert.equal(third.json().nextCursor, null);
    assert.equal(
      new Set(
        [...first.json().data, ...second.json().data, ...third.json().data].map(
          (q) => JSON.stringify([q.service, q.engine, q.queue, q.vhost]),
        ),
      ).size,
      5,
    );
    for (const suffix of [
      `&engine=rabbitmq&cursor=${first.json().nextCursor}`,
      "&cursor=q1_aA",
      "&limit=21",
      "&limit=0",
    ])
      assert.equal(
        (
          await monitor.app.inject({
            url: `/v1/queues?${base}${suffix}`,
            headers,
          })
        ).statusCode,
        422,
      );
    assert.equal(
      (
        await monitor.app.inject({
          url: "/v1/queues?app=foreign&environment=test",
          headers,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await monitor.app.inject({
          url: `/v1/queues?${base}`,
          headers: { authorization: "Bearer " + f.ingest.token },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await monitor.app.inject({ url: `/v1/queues/orders?${base}`, headers }))
        .statusCode,
      422,
    );
    assert.equal(
      (
        await monitor.app.inject({
          url: `/v1/queues/orders?${base}&service=consumer&engine=rabbitmq&vhost=unknown`,
          headers,
        })
      ).statusCode,
      404,
    );
    const original = batch();
    const ingest = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/queues",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: original,
    });
    assert.equal(ingest.statusCode, 200, ingest.body);
    const detail = await monitor.app.inject({
      url: `/v1/queues/orders?${base}&service=consumer&engine=rabbitmq&vhost=blue`,
      headers,
    });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().data.current.capabilities[0].value, 4);
    assert.equal(
      (
        await monitor.app.inject({
          url: `/v1/queues/orders?${base}&service=consumer&engine=rabbitmq&vhost=blue&limit=2`,
          headers,
        })
      ).statusCode,
      400,
    );
    const extra = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/queues",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: {
        ...original,
        sequence: 2,
        queues: [{ ...original.queues[0], payload: "private-message" }],
      },
    });
    assert.equal(extra.statusCode, 400);
    const metric = {
      ...metricBatch(),
      service: "consumer",
      metrics: [
        {
          name: "queue.processed" as const,
          value: 2,
          labels: { engine: "bullmq", queue: "orders" },
        },
        {
          name: "queue.processed" as const,
          value: 9,
          labels: { engine: "bullmq", queue: "orders", vhost: "blue" },
        },
      ],
    };
    f.store.ingestMetrics(metric, f.credential);
    const noVhost = (
      await monitor.app.inject({
        url: `/v1/queues/orders?${base}&service=consumer&engine=bullmq`,
        headers,
      })
    ).json().data.historyQuery;
    const history = new URLSearchParams({
      ...noVhost,
      metric: "queue.processed",
      aggregate: "1",
      from: String(Math.floor(metric.end / 60000) * 60000),
      to: String(metric.end + 1),
    });
    const selected = await monitor.app.inject({
      url: `/v1/metrics?${history}`,
      headers,
    });
    assert.equal(selected.statusCode, 200, selected.body);
    assert.equal(selected.json().data.points[0].value, 2);
    assert.equal("vhost" in selected.json().data.points[0].labels, false);
    history.delete("vhost");
    assert.equal(
      (
        await monitor.app.inject({ url: `/v1/metrics?${history}`, headers })
      ).json().data.points[0].value,
      11,
    );
    const { metrics: _, ...traceIdentity } = metric;
    f.store.ingestTraces(
      {
        ...traceIdentity,
        spans: [
          {
            traceId: "a".repeat(32),
            spanId: "a".repeat(16),
            name: "queue.process",
            kind: "worker",
            start: metric.end,
            durationMs: 1,
            attributes: { engine: "bullmq", queue: "orders" },
            boundary: "local",
          },
          {
            traceId: "b".repeat(32),
            spanId: "b".repeat(16),
            name: "queue.process",
            kind: "worker",
            start: metric.end,
            durationMs: 1,
            attributes: { engine: "bullmq", queue: "orders", vhost: "blue" },
            boundary: "local",
          },
        ],
      },
      f.credential,
    );
    history.delete("metric");
    history.delete("aggregate");
    history.set("vhost", "");
    const traces = await monitor.app.inject({
      url: `/v1/traces?${history}`,
      headers,
    });
    assert.equal(traces.statusCode, 200, traces.body);
    assert.deepEqual(
      traces.json().data.map((trace: { id: string }) => trace.id),
      ["a".repeat(32)],
    );
    f.store.revoke(f.ingest.id);
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: "/v1/ingest/queues",
          headers: { authorization: "Bearer " + f.ingest.token },
          payload: original,
        })
      ).statusCode,
      401,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("SDK queue snapshots coalesce only the latest bounded safe fields, use background transport and preserve retry identity", async (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  context.mock.method(performance, "now", () => now);
  const packets: { kind: string; body: string }[] = [];
  const client = new MonitorClient({
    endpoint: "http://127.0.0.1:4187",
    token: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    app: "restaurant",
    environment: "test",
    service: "consumer",
    instance: "node-1",
    timers: false,
    runtimeMetrics: false,
    transport: async (url, init) => {
      packets.push({
        kind: new URL(String(url)).pathname,
        body: init!.body as string,
      });
      return new Response(null, { status: packets.length === 1 ? 503 : 200 });
    },
  });
  try {
    const observation = {
      engine: "sql-jobs",
      queue: "reminders",
      observedAt: now,
      capabilities: [
        {
          name: "waiting",
          state: "available" as const,
          source: "queue" as const,
          value: 5,
        },
      ],
      payload: "private-job",
      credential: "private-token",
    };
    recordQueueObservation(client, observation);
    assert.equal(client.stats().dropped, 0);
    assert.equal(client.stats().series, 1);
    observation.capabilities[0].value = 999;
    client.queueObservation({ ...observation, observedAt: now - 1 });
    assert.equal(packets.length, 0);
    assert.equal(client.stats().queueSnapshots, 1);
    await client.flush();
    assert.equal(packets[0].kind, "/v1/ingest/queues");
    const serialized = JSON.parse(packets[0].body);
    assert.equal(serialized.queues[0].capabilities[0].value, 5);
    assert.equal(packets[0].body.includes("private-"), false);
    now += 15001;
    await client.flush();
    assert.equal(packets[1].body, packets[0].body);
    assert.equal(client.stats().queueSnapshots, 0);
    for (let i = 0; i < 24; i++)
      client.queueObservation({
        engine: "sql-jobs",
        queue: "q" + i,
        observedAt: now,
        capabilities: [],
      });
    assert.equal(client.stats().queueSnapshots, 20);
    const drops = client.stats().dropped;
    client.queueObservation({
      ...observation,
      observedAt: now,
      capabilities: [
        { name: "waiting", state: "unavailable", source: "queue", value: 0 },
      ],
    });
    assert.equal(client.stats().dropped, drops + 1);
  } finally {
    await client.shutdown();
  }
});

test("real SSE signals committed queue observations and revoked read authority closes the stream", async () => {
  const f = queueFixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 5000);
  try {
    await monitor.app.listen({ host: "127.0.0.1", port: 0 });
    const endpoint =
      "http://127.0.0.1:" +
      (monitor.app.server.address() as { port: number }).port;
    const response = await fetch(
      `${endpoint}/v1/stream?${new URLSearchParams(f.scope)}`,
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
    f.store.ingestQueues(batch(), f.credential);
    monitor.publish();
    assert.match(decoder.decode((await reader.read()).value), /event: change/);
    const result = await fetch(
      `${endpoint}/v1/queues/orders?${new URLSearchParams({ ...f.scope, service: "consumer", engine: "rabbitmq", vhost: "blue" })}`,
      { headers: { authorization: "Bearer " + f.read.token } },
    );
    assert.equal(result.status, 200);
    assert.equal(
      (await result.json()).data.current.evidence,
      "source_reported",
    );
    f.store.revoke(f.read.id);
    monitor.publish("heartbeat");
    assert.equal((await reader.read()).done, true);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await monitor.close();
    f.destroy();
  }
});
