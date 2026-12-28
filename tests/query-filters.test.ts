import test from "node:test";
import assert from "node:assert/strict";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { buckets } from "../src/protocol.js";

function queueFixture() {
  const f = fixture();
  f.store.register({
    ...f.scope,
    service: "consumer",
    type: "worker",
    displayName: "Reviewed queue consumer",
    metricNames: ["queue.processed", "queue.processing_duration"],
    expectedCadenceSeconds: 60,
    dependencies: [],
    labels: {
      engine: ["rabbitmq", "bullmq"],
      queue: ["orders", "bookings"],
      vhost: ["blue", "green"],
      operation: ["consume", "publish"],
      stage: ["dispatch", "settle"],
      dependency: ["mysql", "redis"],
    },
  });
  const source = f.store.issue({
    role: "ingest",
    owner: "tests",
    scopes: [f.scope],
    service: "consumer",
  });
  return { ...f, source, credential: f.store.authenticate("Bearer " + source.token) };
}

test("historical queue label filters preserve engine/vhost identity and merge histogram buckets only after selection", async () => {
  const f = queueFixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const batch = { ...metricBatch(), service: "consumer" },
      end = batch.end,
      minute = Math.floor(end / 60000) * 60000;
    const labels = {
      engine: "rabbitmq" as const,
      queue: "orders",
      vhost: "blue",
      operation: "consume",
      stage: "dispatch",
      dependency: "mysql",
    };
    const distribution = Array(buckets.length + 1).fill(0);
    distribution[2] = 2;
    f.store.ingestMetrics(
      {
        ...batch,
        metrics: [
          { name: "queue.processed", labels, value: 2 },
          {
            name: "queue.processed",
            labels: { ...labels, vhost: "green" },
            value: 9,
          },
          {
            name: "queue.processed",
            labels: { ...labels, engine: "bullmq" },
            value: 7,
          },
          {
            name: "queue.processing_duration",
            labels,
            count: 2,
            sum: 4,
            buckets: distribution,
          },
          {
            name: "queue.processing_duration",
            labels: { ...labels, vhost: "green" },
            count: 2,
            sum: 4,
            buckets: distribution,
          },
        ],
      },
      f.credential,
    );
    f.store.ingestMetrics(
      {
        ...batch,
        instance: "node-2",
        metrics: [
          { name: "queue.processed", labels, value: 3 },
          {
            name: "queue.processing_duration",
            labels,
            count: 2,
            sum: 4,
            buckets: distribution,
          },
        ],
      },
      f.credential,
    );
    const headers = { authorization: "Bearer " + f.read.token },
      scope = new URLSearchParams({
        ...f.scope,
        service: "consumer",
        from: String(minute),
        to: String(end + 1),
        engine: "rabbitmq",
        queue: "orders",
        vhost: "blue",
        operation: "consume",
        stage: "dispatch",
        dependency: "mysql",
      });
    const counter = await monitor.app.inject({
      url: `/v1/metrics?${scope}&metric=queue.processed`,
      headers,
    });
    assert.equal(counter.statusCode, 200, counter.body);
    assert.equal(counter.json().data.points.length, 1);
    assert.equal(counter.json().data.points[0].value, 5);
    const histogram = await monitor.app.inject({
      url: `/v1/metrics?${scope}&metric=queue.processing_duration&aggregate=1`,
      headers,
    });
    assert.equal(histogram.statusCode, 200, histogram.body);
    const point = histogram.json().data.points[0];
    assert.equal(point.count, 4);
    assert.equal(point.sum, 8);
    assert.equal(point.buckets[2], 4);
    assert.equal(point.labels.engine, "rabbitmq");
    assert.equal(point.labels.vhost, "blue");
    const invalid = new URLSearchParams(scope);
    invalid.set("engine", "arbitrary!");
    assert.equal(
      (
        await monitor.app.inject({
          url: `/v1/metrics?${invalid}&metric=queue.processed`,
          headers,
        })
      ).statusCode,
      400,
    );
    scope.set("queue", "unknown");
    assert.deepEqual(
      (
        await monitor.app.inject({
          url: `/v1/metrics?${scope}&metric=queue.processed`,
          headers,
        })
      ).json().data.points,
      [],
    );
    scope.set("app", "foreign");
    assert.equal(
      (await monitor.app.inject({ url: `/v1/metrics?${scope}`, headers }))
        .statusCode,
      403,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("trace search matches combined filters on one span, preserves selected trace summaries, ties and exact scope", async () => {
  const f = queueFixture(),
    monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
  try {
    const batch = { ...metricBatch(), service: "consumer" },
      now = Date.now() - 1000;
    const spans = [1, 2, 3].flatMap((n) => {
      const traceId = n.toString(16).padStart(32, "0"),
        parent = (n * 10).toString(16).padStart(16, "0");
      return [
        {
          traceId,
          spanId: parent,
          name: "http.request",
          kind: "server" as const,
          start: now,
          durationMs: 10,
          attributes: {},
          boundary: "public" as const,
        },
        {
          traceId,
          spanId: (n * 10 + 1).toString(16).padStart(16, "0"),
          parentId: parent,
          name: "queue.process",
          kind: "worker" as const,
          start: now + 1,
          durationMs: 5,
          error: "failed" as const,
          attributes: {
            engine: "rabbitmq" as const,
            queue: "orders",
            vhost: n === 3 ? "green" : "blue",
          },
          boundary: "local" as const,
        },
      ];
    });
    const {metrics,...identity} = batch;
    const stored = await monitor.app.inject({method:"POST",url:"/v1/ingest/traces",
      headers:{authorization:"Bearer "+f.source.token},payload:{...identity,spans}});
    assert.equal(stored.statusCode,200,stored.body);
    const headers = { authorization: "Bearer " + f.read.token },
      query = new URLSearchParams({
        ...f.scope,
        service: "consumer",
        instance: "node-1",
        queue: "orders",
        engine: "rabbitmq",
        vhost: "blue",
        kind: "worker",
        boundary: "local",
        error: "failed",
        limit: "1",
      });
    const first = await monitor.app.inject({
      url: `/v1/traces?${query}`,
      headers,
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().data.length, 1);
    assert.equal(
      first.json().data[0].spans,
      2,
      "Nonmatching retained parent remains included in the trace summary",
    );
    query.set("cursor", first.json().nextCursor);
    const second = await monitor.app.inject({
      url: `/v1/traces?${query}`,
      headers,
    });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().data.length, 1);
    assert.notEqual(second.json().data[0].id, first.json().data[0].id);
    assert.equal(second.json().nextCursor, null);
    query.delete("cursor");
    query.set("instance", "unobserved");
    assert.deepEqual(
      (await monitor.app.inject({ url: `/v1/traces?${query}`, headers })).json()
        .data,
      [],
    );
    query.set("instance", "node-1");
    query.set("boundary", "public");
    assert.deepEqual(
      (await monitor.app.inject({ url: `/v1/traces?${query}`, headers })).json()
        .data,
      [],
    );
    query.set("boundary", "local");
    query.set("vhost", "blue' OR 1=1 --");
    assert.equal(
      (await monitor.app.inject({ url: `/v1/traces?${query}`, headers }))
        .statusCode,
      400,
    );
    query.set("vhost", "blue");
    query.set("app", "foreign");
    assert.equal(
      (await monitor.app.inject({ url: `/v1/traces?${query}`, headers }))
        .statusCode,
      403,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});
