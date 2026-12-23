import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import {
  MonitorClient,
  bucketProfiles,
  compileCustomDefinition,
  type CustomDefinition,
} from "../sdk/index.js";
import {
  canonicalLabels,
  customMutationSchema,
  metricsSchema,
  type MetricsBatch,
} from "../src/protocol.js";
import { createMonitor } from "../src/server.js";
import { actorSignature } from "../src/actor.js";
import { Store } from "../src/store.js";
import { storageCapacity } from "../src/storage-capacity.js";

function definition(
  overrides: Partial<CustomDefinition> = {},
): CustomDefinition {
  return {
    app: "restaurant",
    environment: "test",
    service: "api",
    name: "custom.order.retries",
    kind: "counter",
    unit: "count",
    description: "Approved order retry deltas",
    labels: { stage: ["checkout"] },
    updateBehavior: "interval_delta",
    signed: false,
    maxSeries: 1,
    maxSamplesPerMinute: 1000,
    expectedCadenceSeconds: 15,
    enabled: true,
    revision: 1,
    ...overrides,
  };
}
function register(
  f: ReturnType<typeof fixture>,
  input = definition(),
  revision = 0,
  nonce = randomBytes(16).toString("hex"),
) {
  const { revision: _revision, ...approved } = input;
  void _revision;
  return f.store.changeCustomDefinition(
    {
      definition: approved,
      revision,
      reason: "Approved fixed operational metric",
    },
    "operator",
    nonce,
  );
}
const smallRetention = { HM_MAX_RETENTION_DAYS: "3" };

test("an extra instance neither turns off custom metrics nor writes the definitions' estimates (#189)", () => {
  // The issue's repro at the defaults: one counter; node-1 and node-2 store
  // it, then node-3 arrives and node-1 and node-2 resend with new boots.
  const f = fixture();
  try {
    register(f);
    register(f, definition({ name: "custom.other.counter" }));
    const ledger = () =>
      f.store.all("SELECT * FROM custom_definitions ORDER BY name");
    const before = ledger();
    const batch = metricsSchema.parse({
      ...metricBatch(),
      metrics: [
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 1,
          definitionRevision: 1,
        },
      ],
    });
    for (const [instance, boot] of [
      ["node-1", batch.boot],
      ["node-2", batch.boot],
      ["node-3", batch.boot],
      ["node-1", "00000000-0000-4000-8000-000000000011"],
      ["node-2", "00000000-0000-4000-8000-000000000012"],
    ]) {
      const ack = f.store.ingestMetrics(
        { ...batch, instance, boot },
        f.credential,
      );
      assert.equal(ack.duplicate, false);
      assert.deepEqual(ack.rejectReasons, {}, instance);
    }
    // Instances never write the estimates admission recorded.
    assert.deepEqual(ledger(), before);
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE metric='custom.order.retries' AND resolution=60000",
      )!.count,
      3,
    );
    assert.deepEqual(
      storageCapacity(f.store, f.scope).custom.map((row) => [
        row.name,
        row.instances,
        row.fits,
      ]),
      [
        ["custom.order.retries", 3, true],
        ["custom.other.counter", 3, true],
      ],
    );
  } finally {
    f.destroy();
  }
});

test("disabled custom definitions, revisions, audit and historical math survive restart", () => {
  const f = fixture(smallRetention);
  let reopened: Store | undefined;
  try {
    register(f);
    const batch = metricsSchema.parse({
      ...metricBatch(),
      metrics: [
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 7,
          definitionRevision: 1,
        },
      ],
    });
    f.store.ingestMetrics(batch, f.credential);
    register(f, definition({ enabled: false }), 1);
    f.store.close();
    reopened = new Store(f.config);
    const retained = reopened.customDefinition(
      { ...f.scope, service: "api" },
      "custom.order.retries",
    )!;
    assert.equal(retained.enabled, false);
    assert.equal(retained.revision, 2);
    assert.equal(
      reopened.metrics({
        ...f.scope,
        from: batch.start,
        to: batch.end + 1000,
        resolution: 60000,
        limit: 10,
      })[0].value,
      7,
    );
    assert.equal(
      reopened.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM audit WHERE kind='custom_metric'",
      )!.count,
      2,
    );
    assert.equal(
      reopened.ingestMetrics(
        batch,
        reopened.authenticate("Bearer " + f.ingest.token),
      ).duplicate,
      true,
    );
  } finally {
    reopened?.close();
    f.destroy();
  }
});

test("two apps can own the same custom name without sharing definitions or history", () => {
  const f = fixture(smallRetention);
  try {
    register(f);
    f.store.register({
      ...f.scope,
      app: "hotel",
      service: "api",
      type: "api",
      displayName: "Hotel",
      metricNames: [],
    });
    const hotel = definition({
      app: "hotel",
      kind: "gauge",
      updateBehavior: "latest",
      signed: true,
    });
    register(f, hotel);
    const hotelToken = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [{ app: "hotel", environment: "test" }],
      service: "api",
    });
    const restaurantBatch = metricsSchema.parse({
      ...metricBatch(),
      metrics: [
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 4,
          definitionRevision: 1,
        },
      ],
    });
    const hotelBatch = {
      ...restaurantBatch,
      app: "hotel",
      metrics: [{ ...restaurantBatch.metrics[0], value: -4 }],
    };
    assert.throws(
      () => f.store.ingestMetrics(hotelBatch, f.credential),
      /scope_denied/,
    );
    f.store.ingestMetrics(restaurantBatch, f.credential);
    f.store.ingestMetrics(
      hotelBatch,
      f.store.authenticate("Bearer " + hotelToken.token),
    );
    const query = {
      ...f.scope,
      service: "api",
      metric: "custom.order.retries",
      from: restaurantBatch.start,
      to: restaurantBatch.end + 1000,
      resolution: 60000,
      limit: 10,
    };
    assert.equal(f.store.metrics(query)[0].value, 4);
    assert.equal(f.store.metrics({ ...query, app: "hotel" })[0].value, -4);
    assert.throws(
      () => f.store.metrics({ ...query, app: "hotel", aggregate: "1" }),
      /counter_or_histogram/,
    );
    assert.throws(
      () => f.store.metrics({ ...query, service: undefined, aggregate: "1" }),
      /counter_or_histogram/,
    );
  } finally {
    f.destroy();
  }
});

test("custom metric protocol rejects arbitrary names, metadata, labels, units and changed math", () => {
  const f = fixture(smallRetention);
  try {
    register(f);
    assert.throws(
      () =>
        register(f, definition({ kind: "gauge", updateBehavior: "latest" }), 1),
      /custom_semantics_immutable/,
    );
    assert.throws(
      () => register(f, definition({ unit: "seconds" }), 1),
      /custom_semantics_immutable/,
    );
    assert.throws(
      () => compileCustomDefinition(definition({ signed: true })),
      /Invalid custom metric definition: signed must be false unless kind is "gauge"/,
    );
    // Each rejection names the option and what it accepts (#159).
    assert.throws(
      () => compileCustomDefinition(definition({ description: "" })),
      /description must be 1-240 characters/,
    );
    assert.throws(
      () => compileCustomDefinition(definition({ labels: { Stage: ["a"] } })),
      /labels keys must be 1-32 lowercase letters/,
    );
    assert.throws(
      () =>
        compileCustomDefinition(
          definition({ labels: { stage: ["checkout", "dispatch"] } }),
        ),
      /series reservation/,
    );
    assert.throws(
      () =>
        compileCustomDefinition(
          definition({
            kind: "histogram",
            updateBehavior: "samples",
            unit: "seconds",
            bucketProfile: "duration-ms",
          }),
        ),
      /histogram profile/,
    );
    assert.throws(
      () =>
        compileCustomDefinition(
          definition({ labels: { customer_id: ["someone@example.com"] } }),
        ),
      /fixed labels/,
    );
    const batch = metricBatch();
    for (const invalid of [
      { name: "arbitrary", labels: {}, value: 1 },
      { name: "custom.order.retries", labels: { stage: "checkout" }, value: 1 },
      {
        name: "custom.order.retries",
        labels: { stage: "checkout" },
        value: 1,
        definitionRevision: 1,
        payload: "forbidden",
      },
    ])
      assert.throws(() =>
        metricsSchema.parse({ ...batch, metrics: [invalid] }),
      );
    assert.throws(() =>
      customMutationSchema.parse({
        definition: { ...definition(), unit: "dollars" },
        revision: 0,
        reason: "Approved metric",
      }),
    );
  } finally {
    f.destroy();
  }
});

test("custom deltas and signed gauges are transactional, idempotent and scoped", () => {
  const f = fixture(smallRetention);
  try {
    register(f);
    register(
      f,
      definition({
        name: "custom.balance.offset",
        kind: "gauge",
        updateBehavior: "latest",
        signed: true,
        labels: {},
      }),
    );
    const batch = metricsSchema.parse({
      ...metricBatch(),
      metrics: [
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 3,
          definitionRevision: 1,
        },
        {
          name: "custom.balance.offset",
          labels: {},
          value: -2.5,
          definitionRevision: 1,
        },
      ],
    });
    assert.equal(f.store.ingestMetrics(batch, f.credential).duplicate, false);
    assert.equal(f.store.ingestMetrics(batch, f.credential).duplicate, true);
    const query = {
      ...f.scope,
      from: batch.start,
      to: batch.end + 1000,
      resolution: 60000,
      limit: 20,
    };
    const points = f.store.metrics(query);
    assert.equal(
      points.find((point) => point.metric === "custom.order.retries")!.value,
      3,
    );
    assert.equal(
      points.find((point) => point.metric === "custom.balance.offset")!.value,
      -2.5,
    );
    assert.equal(f.store.metrics({ ...query, app: "hotel" }).length, 0);
    // A label outside the definition drops only that entry (#180).
    for (const [labels, value] of [
      [{ stage: "customer-specific" }, "customer-specific"],
      [{}, null],
    ] as const) {
      const ack = f.store.ingestMetrics(
        metricsSchema.parse({
          ...metricBatch(),
          metrics: [{ ...batch.metrics[0], labels }, batch.metrics[1]],
        }),
        f.credential,
      );
      assert.deepEqual(
        [ack.rejectReasons, ack.rejectedSamples, ack.rejectedLabels],
        [
          { label_not_registered: 1 },
          3,
          [{ metric: "custom.order.retries", label: "stage", value }],
        ],
      );
    }
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM series WHERE metric='custom.order.retries'",
      )!.count,
      1,
    );
    for (const invalid of [
      { ...batch.metrics[0], value: -1 },
      { ...batch.metrics[0], definitionRevision: 2 },
      { ...batch.metrics[0], name: "custom.unknown" },
    ]) {
      const rejected = metricsSchema.parse({
        ...metricBatch(),
        metrics: [invalid],
      });
      const receipts = f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM receipts",
      )!.count;
      assert.throws(() => f.store.ingestMetrics(rejected, f.credential));
      assert.equal(
        f.store.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM receipts",
        )!.count,
        receipts,
      );
    }
  } finally {
    f.destroy();
  }
});

test("custom histogram profiles preserve disjoint math across instances and resolutions", () => {
  const f = fixture(smallRetention);
  try {
    const approved = definition({
      name: "custom.checkout.duration",
      kind: "histogram",
      unit: "seconds",
      bucketProfile: "duration-seconds",
      updateBehavior: "samples",
      labels: {},
    });
    register(f, approved);
    const buckets = bucketProfiles["duration-seconds"].map(() => 0).concat(0);
    buckets[3] = 2;
    const base = metricBatch();
    for (const instance of ["a", "b"])
      f.store.ingestMetrics(
        metricsSchema.parse({
          ...base,
          instance,
          metrics: [
            {
              name: approved.name,
              labels: {},
              count: 2,
              sum: 0.08,
              buckets,
              definitionRevision: 1,
            },
          ],
        }),
        f.credential,
      );
    for (const resolution of [60000, 300000, 3600000, 86400000]) {
      const points = f.store.metrics({
        ...f.scope,
        service: "api",
        metric: approved.name,
        from: Math.floor(base.start / resolution) * resolution,
        to: base.end + 1000,
        resolution,
        aggregate: "1",
        limit: 20,
      });
      assert.equal(points[0].count, 4);
      assert.equal(points[0].sum, 0.16);
      assert.equal(points[0].buckets[3], 4);
      assert.equal(points[0].p95, 0.04875);
    }
    assert.throws(
      () =>
        f.store.ingestMetrics(
          metricsSchema.parse({
            ...metricBatch(),
            metrics: [
              {
                name: approved.name,
                labels: {},
                count: 1,
                sum: 1,
                buckets: [0, 1],
                definitionRevision: 1,
              },
            ],
          }),
          f.credential,
        ),
      /invalid_histogram/,
    );
    register(
      f,
      {
        ...approved,
        enabled: false,
        description: "Disabled after approved rollout",
      },
      1,
    );
    assert.equal(
      f.store.metrics({
        ...f.scope,
        service: "api",
        metric: approved.name,
        from: base.start,
        to: base.end + 1000,
        resolution: 60000,
        limit: 20,
      })[0].count,
      4,
    );
    assert.throws(
      () =>
        f.store.ingestMetrics(
          metricsSchema.parse({
            ...metricBatch(),
            metrics: [
              {
                name: approved.name,
                labels: {},
                count: 2,
                sum: 0.08,
                buckets,
                definitionRevision: 1,
              },
            ],
          }),
          f.credential,
        ),
      /stale_or_disabled/,
    );
  } finally {
    f.destroy();
  }
});

test("custom per-minute sample limits cover all instances and drop only the over-quota samples", () => {
  const f = fixture(smallRetention);
  try {
    register(f, definition({ maxSamplesPerMinute: 4 }));
    const batch = metricsSchema.parse({
      ...metricBatch(),
      metrics: [
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 3,
          definitionRevision: 1,
        },
      ],
    });
    assert.deepEqual(f.store.ingestMetrics(batch, f.credential), {
      duplicate: false,
      sequence: f.store.sequence(),
      rejectedMetrics: 0,
      rejectedSamples: 0,
      rejectReasons: {},
      rejectedMetricNames: [],
      rejectedLabels: [],
    });
    // The quota is shared by every instance: node-2's 3 samples would make 6 > 4.
    const second = f.store.ingestMetrics(
      { ...batch, instance: "node-2" },
      f.credential,
    );
    assert.equal(second.duplicate, false);
    assert.equal(second.rejectedMetrics, 1);
    assert.equal(second.rejectedSamples, 3);
    assert.deepEqual(second.rejectReasons, { custom_sample_limit: 1 });
    assert.deepEqual(second.rejectedMetricNames, ["custom.order.retries"]);
    // Dropped samples are neither counted against the quota nor stored.
    assert.equal(
      f.store.one<{ samples: number }>("SELECT samples FROM custom_quota")!
        .samples,
      3,
    );
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE metric='custom.order.retries' AND instance='node-2'",
      )!.count,
      0,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")!
        .count,
      2,
    );
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM instances")!
        .count,
      2,
    );
  } finally {
    f.destroy();
  }
});

test("custom definition admission rejects capacity attacks, replay and stale revisions", () => {
  const f = fixture({
    ...smallRetention,
    HM_MAX_CUSTOM_DEFINITIONS: "1",
    HM_MAX_CUSTOM_SAMPLES_PER_MINUTE: "10",
  });
  try {
    const nonce = randomBytes(16).toString("hex");
    const approved = definition({ maxSamplesPerMinute: 10 });
    register(f, approved, 0, nonce);
    assert.throws(() => register(f, approved), /revision_conflict/);
    assert.throws(() => register(f, approved, 1, nonce), /assertion_replayed/);
    assert.throws(
      () =>
        register(
          f,
          definition({ name: "custom.other", maxSamplesPerMinute: 10 }),
        ),
      /custom_definition_limit/,
    );
    assert.throws(
      () => register(f, { ...approved, maxSamplesPerMinute: 11 }, 1),
      /definition_bound/,
    );
    assert.equal(f.store.customDefinitions(f.scope).length, 1);
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM audit WHERE kind='custom_metric'",
      )!.count,
      1,
    );
    assert.equal(f.store.db.pragma("quick_check", { simple: true }), "ok");
  } finally {
    f.destroy();
  }
  const bounded = fixture();
  try {
    assert.throws(
      () => register(bounded, definition({ maxSeries: 32 })),
      /custom_storage_reservation/,
    );
  } finally {
    bounded.destroy();
  }
});

test("custom SDK binds reviewed definitions without network and keeps built-in APIs", async () => {
  const calls: object[] = [];
  const original = definition({
    name: "custom.inventory.offset",
    kind: "gauge",
    updateBehavior: "latest",
    signed: true,
  });
  const client = new MonitorClient({
    app: original.app,
    environment: original.environment,
    service: original.service,
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "a".repeat(24) + "." + "b".repeat(43),
    timers: false,
    customDefinitions: [original],
    transport: async (_url, init) => {
      calls.push(JSON.parse(init!.body as string));
      return new Response("{}", { status: 200 });
    },
  });
  try {
    const record = client.bindCustom(original.name, { stage: "checkout" });
    assert.equal(
      record,
      client.bindCustom(original.name, { stage: "checkout" }),
    );
    assert.throws(() =>
      client.bindCustom(original.name, { stage: "random-id" }),
    );
    assert.throws(() => client.bindCustom("custom.not_registered"));
    original.kind = "counter";
    record(-5);
    client.bind("http.requests", { route: "/health" })(1);
    assert.equal(calls.length, 0);
    await client.flush();
    const payload = calls[0] as {
      metrics: { name: string; value: number; definitionRevision?: number }[];
    };
    assert.equal(
      payload.metrics.find((metric) => metric.name === original.name)!.value,
      -5,
    );
    assert.equal(
      payload.metrics.find((metric) => metric.name === original.name)!
        .definitionRevision,
      1,
    );
    assert.equal(
      payload.metrics.find((metric) => metric.name === "http.requests")!.value,
      1,
    );
  } finally {
    await client.shutdown();
  }
  assert.ok(Object.isFrozen(compileCustomDefinition(definition()).labels));
  assert.ok(Object.isFrozen(bucketProfiles.bytes));
});

test("custom HTTP management requires exact admin scope and signed actor while read APIs include history", async () => {
  const f = fixture(smallRetention);
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const admin = f.store.issue({
      role: "admin",
      owner: "tests",
      scopes: [f.scope],
    });
    const { revision: _revision, ...approved } = definition();
    void _revision;
    const body = {
      definition: approved,
      revision: 0,
      reason: "Approved fixed operational metric",
    };
    const assertion = {
      actor: "superadmin-1",
      timestamp: Date.now(),
      nonce: randomBytes(16).toString("hex"),
    };
    const headers = {
      authorization: "Bearer " + admin.token,
      "x-monitor-actor": assertion.actor,
      "x-monitor-time": String(assertion.timestamp),
      "x-monitor-nonce": assertion.nonce,
      "x-monitor-signature": actorSignature(
        f.config.actorKey!,
        admin.id,
        "POST",
        "/v1/metric-definitions",
        body,
        assertion,
      ),
    };
    for (const token of [f.ingest.token, f.read.token])
      assert.equal(
        (
          await monitor.app.inject({
            method: "POST",
            url: "/v1/metric-definitions",
            payload: body,
            headers: { ...headers, authorization: "Bearer " + token },
          })
        ).statusCode,
        403,
      );
    const created = await monitor.app.inject({
      method: "POST",
      url: "/v1/metric-definitions",
      payload: body,
      headers,
    });
    assert.equal(created.statusCode, 200, created.body);
    assert.match(created.headers["cache-control"] as string, /no-store/);
    assert.equal(created.json().data.definition.revision, 1);
    const read = await monitor.app.inject({
      method: "GET",
      url: "/v1/metric-definitions?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().data.definitions.length, 1);
    const batch = metricsSchema.parse({
      ...metricBatch(),
      metrics: [
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 3,
          definitionRevision: 1,
        },
      ],
    });
    const ingested = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/metrics",
      payload: batch,
      headers: { authorization: "Bearer " + f.ingest.token },
    });
    assert.equal(ingested.statusCode, 200, ingested.body);
    const history = await monitor.app.inject({
      method: "GET",
      url: "/v1/metrics?app=restaurant&environment=test&service=api&metric=custom.order.retries",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.json().data.points[0].value, 3);
    const audit = await monitor.app.inject({
      method: "GET",
      url: "/v1/settings/audit?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(audit.statusCode, 200, audit.body);
    assert.equal(audit.json().data[0].kind, "custom_metric");
    const wrongScope = { ...body, definition: { ...approved, app: "hotel" } };
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: "/v1/metric-definitions",
          payload: wrongScope,
          headers,
        })
      ).statusCode,
      403,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});
test("an over-quota custom series is dropped alone over HTTP; built-in metrics in the packet are kept", async () => {
  const f = fixture(smallRetention);
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    // Two series of one counter, each at 60% of the definition's quota: each
    // passes a per-series check, but together they exceed the per-metric quota.
    register(
      f,
      definition({
        maxSeries: 2,
        maxSamplesPerMinute: 10,
        labels: { stage: ["checkout", "payment"] },
      }),
    );
    const body = {
      ...metricBatch(),
      metrics: [
        { name: "http.requests", value: 5, labels: { route: "/orders/:id" } },
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 6,
          definitionRevision: 1,
        },
        {
          name: "custom.order.retries",
          labels: { stage: "payment" },
          value: 6,
          definitionRevision: 1,
        },
      ],
    };
    const send = () =>
      monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        payload: body,
        headers: { authorization: "Bearer " + f.ingest.token },
      });
    const response = await send();
    assert.equal(response.statusCode, 200, response.body);
    const ack = response.json().data;
    assert.equal(ack.duplicate, false);
    assert.equal(typeof ack.sequence, "number");
    assert.equal(typeof ack.sampleRate, "number");
    assert.equal(ack.rejectedMetrics, 1);
    assert.equal(ack.rejectedSamples, 6);
    assert.deepEqual(ack.rejectReasons, { custom_sample_limit: 1 });
    assert.deepEqual(ack.rejectedMetricNames, ["custom.order.retries"]);
    const stored = (metric: string, labels: string) =>
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE metric=? AND labels=? AND resolution=60000",
        metric,
        labels,
      )!.count;
    assert.equal(stored("http.requests", '{"route":"/orders/:id"}'), 1);
    assert.equal(stored("custom.order.retries", '{"stage":"checkout"}'), 1);
    assert.equal(stored("custom.order.retries", '{"stage":"payment"}'), 0);
    assert.equal(
      f.store.one<{ samples: number }>("SELECT samples FROM custom_quota")!
        .samples,
      6,
    );
    // An identical replay is a duplicate and drops nothing more.
    const replay = (await send()).json().data;
    assert.equal(replay.duplicate, true);
    assert.equal(replay.rejectedMetrics, 0);
    assert.deepEqual(replay.rejectReasons, {});
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a custom metric whose daily growth stops fitting at more instances is dropped alone; every instance keeps its built-in metrics (#49)", async () => {
  // Defaults. One counter definition; eight instances of the service each send
  // their built-in http.requests and the custom counter in one packet, as the
  // SDK does. The daily estimate grows with every active instance and stops
  // fitting the 8 MiB bound.
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    register(f);
    const boots = new Map<string, string>();
    const send = (instance: string, sequence: number, at: number) => {
      const batch = metricBatch(at);
      if (!boots.has(instance)) boots.set(instance, batch.boot);
      return monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        payload: {
          ...batch,
          instance,
          boot: boots.get(instance),
          sequence,
          metrics: [
            ...batch.metrics,
            {
              name: "custom.order.retries",
              labels: { stage: "checkout" },
              value: 1,
              definitionRevision: 1,
            },
          ],
        },
        headers: { authorization: "Bearer " + f.ingest.token },
      });
    };
    const rows = (instance: string, metric: string) =>
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE instance=? AND metric=?",
        instance,
        metric,
      )!.count;
    const dropped: boolean[] = [];
    for (let node = 1; node <= 8; node++) {
      const instance = `node-${node}`;
      const response = await send(instance, 1, Date.now() - 60000);
      assert.equal(response.statusCode, 200, `${instance} ${response.body}`);
      const ack = response.json().data;
      // Minute, five-minute and hourly rows of the built-in metric.
      assert.equal(rows(instance, "http.requests"), 3, instance);
      if (ack.rejectedMetrics) {
        assert.equal(ack.rejectedMetrics, 1);
        assert.equal(ack.rejectedSamples, 1);
        assert.deepEqual(ack.rejectReasons, { custom_storage_reservation: 1 });
        assert.deepEqual(ack.rejectedMetricNames, ["custom.order.retries"]);
        assert.equal(rows(instance, "custom.order.retries"), 0, instance);
      } else assert.equal(rows(instance, "custom.order.retries"), 3, instance);
      dropped.push(ack.rejectedMetrics === 1);
    }
    // The first instance fits; once the estimate stops fitting, it stays over
    // while every instance is active.
    assert.equal(dropped[0], false);
    assert.equal(dropped.at(-1), true);
    assert.deepEqual(
      dropped,
      [...dropped].sort((a, b) => Number(a) - Number(b)),
    );
    // Instances whose entries were stored earlier now drop the custom entry
    // too, and still store their built-in metrics.
    const again = await send("node-1", 2, Date.now());
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json().data.rejectReasons, {
      custom_storage_reservation: 1,
    });
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE instance='node-1' AND metric='http.requests' AND resolution=60000",
      )!.count,
      2,
    );
    assert.equal(f.store.db.pragma("quick_check", { simple: true }), "ok");
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a definition that stops fitting at more instances drops only its own entries, writes nothing and recovers once an instance goes away (#189)", () => {
  const f = fixture();
  try {
    // Three series: two instances fit the daily bound (8 MiB), three do not.
    const wide = register(
      f,
      definition({
        name: "custom.order.wide",
        maxSeries: 3,
        labels: { stage: ["checkout", "payment", "refund"] },
      }),
    );
    register(f);
    const limit = f.config.maxCustomDailyBytes;
    assert.ok(2 * wide.dailyBytes <= limit && 3 * wide.dailyBytes > limit);
    const ledger = () =>
      f.store.all("SELECT * FROM custom_definitions ORDER BY name");
    const before = ledger();
    const start = Math.floor(Date.now() / 60000) * 60000 - 60 * 60000;
    const sequences = new Map<string, number>();
    const send = (instance: string, minute: number) => {
      const now = start + minute * 60000 + 1000;
      const sequence = (sequences.get(instance) ?? 0) + 1;
      sequences.set(instance, sequence);
      return f.store.ingestMetrics(
        metricsSchema.parse({
          ...metricBatch(now),
          instance,
          sequence,
          start: now - 1000,
          end: now - 100,
          metrics: [
            { name: "http.requests", value: 1, labels: { route: "/health" } },
            {
              name: "custom.order.wide",
              labels: { stage: "checkout" },
              value: 1,
              definitionRevision: 1,
            },
            {
              name: "custom.order.retries",
              labels: { stage: "checkout" },
              value: 1,
              definitionRevision: 1,
            },
          ],
        }),
        f.credential,
        now,
      );
    };
    const stored = (instance: string, metric: string) =>
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups WHERE instance=? AND metric=? AND resolution=60000",
        instance,
        metric,
      )!.count;
    const fits = (minute: number) =>
      Object.fromEntries(
        storageCapacity(
          f.store,
          f.scope,
          start + minute * 60000 + 1000,
        ).custom.map((row) => [row.name, [row.instances, row.fits]]),
      );
    assert.deepEqual(send("node-1", 0).rejectReasons, {});
    assert.deepEqual(send("node-2", 0).rejectReasons, {});
    // A third instance: only the wide definition's entry is dropped, for
    // every instance while three are active; the other definition and the
    // built-in metrics are stored.
    for (const [instance, minute] of [
      ["node-3", 1],
      ["node-1", 2],
      ["node-2", 2],
      ["node-3", 3],
    ] as const) {
      const ack = send(instance, minute);
      assert.deepEqual(ack.rejectReasons, { custom_storage_reservation: 1 });
      assert.deepEqual(ack.rejectedMetricNames, ["custom.order.wide"]);
      assert.equal(
        f.store.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM rollups WHERE instance=? AND metric='custom.order.retries' AND resolution=60000 AND bucket=?",
          instance,
          start + minute * 60000,
        )!.count,
        1,
      );
    }
    assert.deepEqual(fits(3), {
      "custom.order.retries": [3, true],
      "custom.order.wide": [3, false],
    });
    // Nothing was written to the definitions on a failed admission.
    assert.deepEqual(ledger(), before);
    // node-3 goes away. Five minutes after its last packet it no longer
    // counts, and the wide definition is stored again with no manual step.
    assert.deepEqual(send("node-1", 4).rejectReasons, {
      custom_storage_reservation: 1,
    });
    assert.deepEqual(send("node-2", 7).rejectReasons, {
      custom_storage_reservation: 1,
    });
    assert.deepEqual(send("node-1", 9).rejectReasons, {});
    assert.deepEqual(send("node-2", 9).rejectReasons, {});
    assert.deepEqual(fits(9), {
      "custom.order.retries": [2, true],
      "custom.order.wide": [2, true],
    });
    assert.equal(stored("node-1", "custom.order.wide"), 2);
    assert.equal(stored("node-3", "custom.order.wide"), 0);
    assert.equal(stored("node-3", "custom.order.retries"), 2);
    assert.deepEqual(ledger(), before);
  } finally {
    f.destroy();
  }
});

test("the SDK reports a custom_storage_reservation drop to onError and keeps the built-in metrics (#189)", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const wide = definition({
      name: "custom.order.wide",
      maxSeries: 3,
      labels: { stage: ["checkout", "payment", "refund"] },
    });
    register(f, wide);
    // Two active instances already: a third one does not fit.
    for (const instance of ["node-1", "node-2"])
      f.store.ingestMetrics({ ...metricBatch(), instance }, f.credential);
    const errors: object[] = [];
    const client = new MonitorClient({
      app: "restaurant",
      environment: "test",
      service: "api",
      instance: "node-3",
      endpoint: "http://127.0.0.1:1",
      token: f.ingest.token,
      timers: false,
      customDefinitions: [wide],
      onError: (event) => errors.push(event),
      transport: async (_url, init) => {
        const answer = await monitor.app.inject({
          method: "POST",
          url: "/v1/ingest/metrics",
          payload: JSON.parse(init!.body as string),
          headers: { authorization: "Bearer " + f.ingest.token },
        });
        return new Response(answer.body, { status: answer.statusCode });
      },
    });
    try {
      client.bindCustom(wide.name, { stage: "checkout" })(1);
      client.bind("http.requests", { route: "/health" })(1);
      await client.flush();
      assert.deepEqual(errors, [
        { kind: "rejected", status: 200, code: "custom_storage_reservation" },
      ]);
      assert.equal(client.stats().dropped, 1);
      assert.equal(client.stats().pending, 0);
      assert.equal(
        f.store.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM rollups WHERE instance='node-3' AND metric='http.requests'",
        )!.count,
        3,
      );
    } finally {
      await client.shutdown();
    }
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a custom entry that would add a series past maxSeries is dropped alone (#49)", () => {
  const f = fixture();
  try {
    register(f);
    // A series the definition's labels no longer produce (not reachable
    // through the API, which caps label combinations at maxSeries).
    f.store.run(
      "INSERT INTO series VALUES('restaurant','test','api','custom.order.retries','{\"stage\":\"retired\"}',?)",
      Date.now(),
    );
    const ack = f.store.ingestMetrics(
      metricsSchema.parse({
        ...metricBatch(),
        metrics: [
          { name: "http.requests", value: 1, labels: { route: "/orders/:id" } },
          {
            name: "custom.order.retries",
            labels: { stage: "checkout" },
            value: 4,
            definitionRevision: 1,
          },
        ],
      }),
      f.credential,
    );
    assert.equal(ack.rejectedMetrics, 1);
    assert.equal(ack.rejectedSamples, 4);
    assert.deepEqual(ack.rejectReasons, { custom_series_limit: 1 });
    assert.deepEqual(ack.rejectedMetricNames, ["custom.order.retries"]);
    assert.deepEqual(
      f.store.all("SELECT metric FROM rollups WHERE resolution=60000"),
      [{ metric: "http.requests" }],
    );
    assert.equal(f.store.one("SELECT samples FROM custom_quota"), undefined);
  } finally {
    f.destroy();
  }
});

test("a custom label its definition does not declare drops only that entry over HTTP; built-in labels need no registration (#180)", async () => {
  const f = fixture(smallRetention);
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    register(f);
    const inject = (payload: unknown) =>
      monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        payload: payload as object,
        headers: { authorization: "Bearer " + f.ingest.token },
      });
    const rollups = (metric: string, labels: string) =>
      f.store.one<{ count: number; total: number | null }>(
        "SELECT COUNT(*) AS count, SUM(value) AS total FROM rollups WHERE metric=? AND labels=? AND resolution=60000",
        metric,
        labels,
      )!;
    // App code ships a route and a label before the service's registration
    // lists them: built-in entries are stored all the same. A custom entry
    // with a label value its definition does not declare is the one dropped.
    const batch = metricBatch();
    const response = await inject({
      ...batch,
      metrics: [
        { name: "http.requests", value: 5, labels: { route: "/orders/:id" } },
        { name: "http.requests", value: 2, labels: { route: "/new-route" } },
        {
          name: "http.errors",
          value: 3,
          labels: { route: "/health", operation: "export" },
        },
        {
          name: "custom.order.retries",
          labels: { stage: "checkout" },
          value: 4,
          definitionRevision: 1,
        },
        {
          name: "custom.order.retries",
          labels: { stage: "refund" },
          value: 6,
          definitionRevision: 1,
        },
      ],
    });
    assert.equal(response.statusCode, 200, response.body);
    const ack = response.json().data;
    assert.equal(ack.rejectedMetrics, 1);
    assert.equal(ack.rejectedSamples, 6);
    assert.deepEqual(ack.rejectReasons, { label_not_registered: 1 });
    assert.deepEqual(ack.rejectedMetricNames, ["custom.order.retries"]);
    assert.deepEqual(ack.rejectedLabels, [
      { metric: "custom.order.retries", label: "stage", value: "refund" },
    ]);
    assert.equal(rollups("http.requests", '{"route":"/orders/:id"}').total, 5);
    assert.equal(rollups("http.requests", '{"route":"/new-route"}').total, 2);
    assert.equal(
      rollups("http.errors", '{"operation":"export","route":"/health"}').total,
      3,
    );
    assert.equal(
      rollups("custom.order.retries", '{"stage":"checkout"}').total,
      4,
    );
    assert.equal(
      f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM series WHERE labels LIKE '%refund%'",
      )!.count,
      0,
    );
    // The dropped entry is refunded to the point budgets.
    assert.equal(
      f.store.one<{ points: number }>("SELECT points FROM source_ingest_quota")!
        .points,
      4,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("past the service series ceiling, a custom or a built-in entry is dropped alone (#180)", () => {
  const f = fixture({ HM_MAX_SERIES: "2" });
  try {
    // Admitted while the service had no built-in series; built-in series
    // that arrive later fill the ceiling.
    register(f);
    let sequence = 0;
    const boot = metricBatch().boot;
    // One packet per minute, oldest first, from one instance.
    const send = (metrics: MetricsBatch["metrics"]) =>
      f.store.ingestMetrics(
        metricsSchema.parse({
          ...metricBatch(Date.now() - (3 - sequence) * 60000),
          boot,
          sequence: ++sequence,
          metrics,
        }),
        f.credential,
      );
    send([
      { name: "http.requests", value: 1, labels: { route: "/orders/:id" } },
      { name: "http.requests", value: 1, labels: { route: "/health" } },
    ]);
    const ack = send([
      { name: "http.requests", value: 1, labels: { route: "/orders/:id" } },
      {
        name: "custom.order.retries",
        labels: { stage: "checkout" },
        value: 4,
        definitionRevision: 1,
      },
      { name: "http.errors", value: 7, labels: { route: "/health" } },
    ]);
    assert.equal(ack.rejectedMetrics, 2);
    assert.equal(ack.rejectedSamples, 11);
    assert.deepEqual(ack.rejectReasons, { series_limit: 2 });
    assert.deepEqual(ack.rejectedMetricNames, [
      "custom.order.retries",
      "http.errors",
    ]);
    assert.equal(
      f.store.one<{ total: number }>(
        "SELECT SUM(value) AS total FROM rollups WHERE metric='http.requests' AND labels=? AND resolution=60000",
        '{"route":"/orders/:id"}',
      )!.total,
      2,
    );
    assert.equal(f.store.one("SELECT samples FROM custom_quota"), undefined);
    assert.equal(
      f.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM series")!
        .count,
      2,
    );
  } finally {
    f.destroy();
  }
});

test("dropped custom entries do not use up the app and source point budgets (#169)", () => {
  const f = fixture({
    ...smallRetention,
    HM_MAX_APPS: "1",
    HM_MAX_CUSTOM_DAILY_MB: "128",
    HM_MAX_APP_POINTS_PER_MINUTE: "500",
    HM_MAX_APP_BATCHES_PER_MINUTE: "60",
  });
  try {
    const stages = Array.from({ length: 20 }, (_, i) => `stage${i}`);
    register(
      f,
      definition({
        labels: { stage: stages },
        maxSeries: 20,
        maxSamplesPerMinute: 1,
      }),
    );
    // Every packet in one quota minute, one boot, intervals that do not overlap.
    const minute = Math.floor(Date.now() / 60000) * 60000 - 120000,
      now = minute + 59000,
      boot = metricBatch().boot;
    const send = (sequence: number) =>
      f.store.ingestMetrics(
        metricsSchema.parse({
          ...metricBatch(),
          boot,
          sequence,
          start: minute + sequence * 900,
          end: minute + sequence * 900 + 800,
          metrics: [
            {
              name: "http.requests",
              value: 1,
              labels: { route: "/orders/:id" },
            },
            ...stages.map((stage) => ({
              name: "custom.order.retries",
              labels: { stage },
              value: 1,
              definitionRevision: 1,
            })),
          ],
        }),
        f.credential,
        now,
      );
    let accepted = 0,
      dropped = 0;
    for (let sequence = 1; sequence <= 61; sequence++) {
      try {
        dropped += send(sequence).rejectedMetrics;
        accepted++;
      } catch (error) {
        assert.match((error as Error).message, /ingest_quota/);
        break;
      }
    }
    // The batch budget ends it, not points spent on entries that were dropped.
    assert.equal(accepted, 60);
    assert.equal(dropped, 60 * 20 - 1);
    const stored = 60 + 1;
    assert.deepEqual(
      f.store.all(
        "SELECT app,points FROM ingest_quota WHERE bucket=? ORDER BY app",
        minute,
      ),
      [
        { app: "*", points: stored },
        { app: "restaurant", points: stored },
      ],
    );
    assert.equal(
      f.store.one<{ points: number }>(
        "SELECT points FROM source_ingest_quota WHERE bucket=?",
        minute,
      )!.points,
      stored,
    );
  } finally {
    f.destroy();
  }
});

test("a custom definition's full-retention estimate covers the bytes of its full retention (#154)", (t) => {
  // Every row the definition can keep, written, updated and expired the way
  // ingestion does it, with the widest content the definition allows, for two
  // interleaved instances with 96-character names (the reservation assumes
  // that length). Retention 7/30/30 days keeps the run short; the row mix and
  // the expiry of minute rows around the rows that stay match the default.
  const cases = [
    { alias: "short counter", size: 12, kind: "counter" as const },
    { alias: "duration-ms histogram", size: 12, kind: "histogram" as const },
    { alias: "maximum-length counter", size: 96, kind: "counter" as const },
  ];
  for (const shape of cases) {
    const f = fixture({
      HM_MAX_APPS: "2",
      HM_MAX_RETENTION_DAYS: "30",
      HM_MAX_CUSTOM_DAILY_MB: "128",
      HM_MAX_CUSTOM_SAMPLES_PER_MINUTE: "100000",
    });
    try {
      const long = shape.size === 96;
      const scope = {
        app: "app".padEnd(shape.size, "a"),
        environment: "test".padEnd(shape.size, "e"),
      };
      const service = "metrics".padEnd(shape.size, "s");
      const labels: Record<string, string> = long
        ? Object.fromEntries(
            Array.from({ length: 4 }, (_, i) => [
              `dimension${i}`.padEnd(32, "x"),
              "reviewed".padEnd(96, "v"),
            ]),
          )
        : { stage: "reviewed" };
      f.store.register({
        ...scope,
        service,
        type: "api",
        displayName: "Reservation bound",
        metricNames: [],
        labels: {},
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
      const maxSamplesPerMinute = 100000;
      const histogram = shape.kind === "histogram";
      const { definition, retainedBytes } = f.store.changeCustomDefinition(
        {
          definition: {
            ...scope,
            service,
            name: `custom.${long ? "m".repeat(56) : "measured"}`,
            kind: shape.kind,
            unit: histogram ? "ms" : "count",
            description: "Reviewed reservation bound",
            labels: Object.fromEntries(
              Object.entries(labels).map(([key, value]) => [key, [value]]),
            ),
            ...(histogram ? { bucketProfile: "duration-ms" as const } : {}),
            signed: false,
            updateBehavior: histogram ? "samples" : "interval_delta",
            maxSeries: 1,
            maxSamplesPerMinute,
            expectedCadenceSeconds: 60,
            enabled: true,
          },
          revision: 0,
          reason: "Prove the reservation bound",
        },
        "operator",
        randomBytes(16).toString("hex"),
      );
      const policy = f.store.policy(scope).policy;
      assert.deepEqual(
        [policy.minuteDays, policy.fiveMinuteDays, policy.hourlyDays],
        [7, 30, 30],
      );
      const trees = () =>
        f.store
          .all<{ bytes: number }>(
            "SELECT pgsize AS bytes FROM dbstat WHERE aggregate=TRUE AND name IN (SELECT name FROM sqlite_schema WHERE tbl_name='rollups')",
          )
          .reduce((total, tree) => total + tree.bytes, 0);
      const before = trees();
      // The widest values the definition allows: an hourly bucket holds at
      // most 120 quota minutes of samples.
      const buckets = bucketProfiles["duration-ms"].length + 1,
        most = 120 * maxSamplesPerMinute;
      const content = histogram
        ? [
            0,
            most * buckets,
            999999999999999.5,
            JSON.stringify(Array(buckets).fill(most)),
          ]
        : [most, 0, 0, "[]"];
      const small = histogram
        ? [0, buckets, 1.5, JSON.stringify(Array(buckets).fill(1))]
        : [1, 0, 0, "[]"];
      const insert = f.store.db.prepare(
        "INSERT INTO rollups(app,environment,service,instance,metric,labels,resolution,bucket,value,count,sum,buckets,measured,received,estimated_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      );
      const update = f.store.db.prepare(
        "UPDATE rollups SET value=?,count=?,sum=?,buckets=?,measured=?,received=? WHERE app=? AND environment=? AND service=? AND instance=? AND metric=? AND labels=? AND resolution=? AND bucket=?",
      );
      const expire = f.store.db.prepare(
        "DELETE FROM rollups WHERE resolution=? AND bucket<?",
      );
      const instances = ["node-1", "node-2"].map((name) =>
        name.padEnd(96, "n"),
      );
      const day = 1440,
        minutes = 30 * day,
        keep = [7, 30, 30].map((days) => days * day * 60000),
        start = Math.floor(Date.now() / 3600000) * 3600000 - minutes * 60000;
      const write = f.store.db.transaction((from: number, to: number) => {
        for (let minute = from; minute < to; minute++) {
          const at = start + minute * 60000;
          for (const instance of instances) {
            const key = [
              scope.app,
              scope.environment,
              service,
              instance,
              definition.name,
              canonicalLabels(labels),
            ];
            insert.run(
              ...key,
              60000,
              at,
              ...content,
              at + 59000,
              at + 60000,
              1,
            );
            for (const [resolution, length] of [
              [300000, 5],
              [3600000, 60],
            ]) {
              const bucket = Math.floor(at / resolution) * resolution;
              if (at === bucket)
                insert.run(...key, resolution, bucket, ...small, at, at, 1);
              if ((at - bucket) / 60000 === length - 1)
                update.run(
                  ...content,
                  at + 59000,
                  at + 60000,
                  ...key,
                  resolution,
                  bucket,
                );
            }
          }
          if (minute % 60 === 59)
            for (const [index, resolution] of [
              60000, 300000, 3600000,
            ].entries())
              expire.run(resolution, at + 60000 - keep[index]);
        }
      });
      for (let minute = 0; minute < minutes; minute += day)
        write(minute, minute + day);
      const rows = f.store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM rollups",
      )!.count;
      // Full retention: 7 days of minute rows, 30 of five-minute and hourly.
      assert.equal(rows, 2 * (7 * 1440 + 30 * 288 + 30 * 24));
      const measured = trees() - before,
        reserved = 2 * retainedBytes;
      t.diagnostic(
        `${shape.alias}: ${(measured / rows).toFixed(0)} B/row measured, ${retainedBytes / (rows / 2)} B/row reserved, ratio ${(measured / reserved).toFixed(3)}`,
      );
      // Honest (an upper bound) and tight (not a worst-case row).
      assert.ok(
        measured <= reserved,
        `${shape.alias}: ${measured} > ${reserved}`,
      );
      assert.ok(measured >= 0.7 * reserved, `${shape.alias}: loose bound`);
    } finally {
      f.destroy();
    }
  }
});

test("a default install admits 32 one-series counters per service; its 409 custom_storage_reservation says how many series fit the daily bound (#154, #190)", async () => {
  // Custom history follows the app's size-based retention, so the app share
  // no longer limits how many definitions fit (two before #190).
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const admin = f.store.issue({
      role: "admin",
      owner: "tests",
      scopes: [f.scope],
    });
    const post = (input: CustomDefinition) => {
      const { revision: _revision, ...approved } = input;
      void _revision;
      const body = {
        definition: approved,
        revision: 0,
        reason: "Approved fixed operational metric",
      };
      const assertion = {
        actor: "reviewed-operator",
        timestamp: Date.now(),
        nonce: randomBytes(16).toString("hex"),
      };
      return monitor.app.inject({
        method: "POST",
        url: "/v1/metric-definitions",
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
            "/v1/metric-definitions",
            body,
            assertion,
          ),
        },
      });
    };
    // A 32-series counter is over the 8 MiB daily bound.
    const response = await post(
      definition({
        name: "custom.order.wide",
        maxSeries: 32,
        labels: {
          zone: ["z0", "z1", "z2", "z3"],
          step: ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"],
        },
      }),
    );
    assert.equal(response.statusCode, 409, response.body);
    const { error, capacity } = response.json();
    assert.equal(error, "custom_storage_reservation");
    assert.equal(capacity.dailyLimitBytes, 8 * 1048576);
    assert.equal(capacity.instances, 1);
    assert.equal(capacity.requestedDailyBytes, 32 * capacity.seriesDailyBytes);
    assert.equal(
      capacity.seriesFit,
      Math.floor(capacity.dailyLimitBytes / capacity.seriesDailyBytes),
    );
    assert.equal(capacity.seriesFit, 6);
    for (let index = 0; index < 32; index++) {
      const accepted = await post(
        definition({ name: `custom.order.retries_${index}` }),
      );
      assert.equal(accepted.statusCode, 200, accepted.body);
    }
    assert.equal(f.store.customDefinitions(f.scope, "api").length, 32);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("seriesFit in a 409 custom_storage_reservation is exact for the daily bound at the active instances (#154, #189)", () => {
  const f = fixture({ NODE_ENV: "test", HM_MAX_APPS: "1" });
  try {
    // Same key and value lengths at every size, so one series costs the same.
    const shaped = (name: `custom.${string}`, series: number) =>
      definition({
        name,
        maxSeries: series,
        labels: {
          zone: ["z0", "z1", "z2", "z3"].slice(0, Math.min(series, 4)),
          step: ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"].slice(
            0,
            Math.max(1, Math.floor(series / 4)),
          ),
        },
      });
    const refusal = (input: CustomDefinition) => {
      let capacity: { seriesFit: number; instances: number } | undefined;
      assert.throws(
        () => register(f, input),
        (error: Error & { details?: { capacity: typeof capacity } }) => {
          assert.match(error.message, /custom_storage_reservation/);
          capacity = error.details!.capacity;
          return true;
        },
      );
      return capacity!;
    };
    // The daily ceiling (8 MiB per definition) allows 7 series per
    // definition at one instance, for every definition: other definitions
    // and the retained history do not count.
    for (const index of [0, 1, 2]) {
      const { seriesFit } = refusal(shaped(`custom.fit_${index}`, 32));
      assert.equal(seriesFit, 7);
      refusal(shaped(`custom.fit_${index}`, 8));
      assert.equal(
        register(f, shaped(`custom.fit_${index}`, 7)).definition.maxSeries,
        7,
      );
    }
    // Two active instances halve it.
    for (const instance of ["node-1", "node-2"])
      f.store.ingestMetrics({ ...metricBatch(), instance }, f.credential);
    assert.deepEqual(refusal(shaped("custom.fit_3", 32)).seriesFit, 3);
    assert.equal(refusal(shaped("custom.fit_3", 4)).instances, 2);
    register(f, shaped("custom.fit_3", 3));
  } finally {
    f.destroy();
  }
});
