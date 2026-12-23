import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { buckets } from "../sdk/metrics.js";
import { randomBytes } from "node:crypto";

for (const [name, minutes] of [
  ["15m", 15],
  ["1h", 60],
  ["6h", 360],
  ["24h", 1440],
  ["7d", 10080],
  ["30d", 43200],
] as const) {
  test(`negotiated ${name} charts bound three services/two instances while preserving count, histogram and gauge mathematics`, async () => {
    const f = fixture(),
      to = Math.floor(Date.now() / 3600000) * 3600000,
      from = to - minutes * 60000;
    let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
    try {
      for (const service of ["api", "api-2", "api-3"])
        if (service !== "api")
          f.store.register({
            ...f.store.service({ ...f.scope, service: "api" })!,
            service,
            displayName: service,
          });
      // Owned, deterministic persisted history. All representations describe the
      // same source totals; no source-performance or live-load claim is made.
      f.store.transaction(() => {
        for (const resolution of minutes <= 1440
          ? [60000, 300000, 3600000]
          : [3600000]) {
          for (let bucket = from; bucket < to; bucket += resolution) {
            const count = Math.min(resolution / 60000, (to - bucket) / 60000);
            for (const service of ["api", "api-2", "api-3"]) {
              for (const instance of ["node-1", "node-2"]) {
                for (const metric of [
                  "http.requests",
                  "http.duration",
                  "http.active",
                ]) {
                  const gauge = metric === "http.active",
                    histogram = metric === "http.duration";
                  f.store.run(
                    "INSERT INTO rollups(app,environment,service,instance,metric,labels,resolution,bucket,value,count,sum,buckets,measured,received) VALUES(?,?,?,?,?,'{}',?,?,?,?,?,?,?,?)",
                    f.scope.app,
                    f.scope.environment,
                    service,
                    instance,
                    metric,
                    resolution,
                    bucket,
                    gauge
                      ? instance === "node-1"
                        ? 7
                        : 11
                      : histogram
                        ? 0
                        : count,
                    histogram ? count : 0,
                    histogram ? count : 0,
                    JSON.stringify(
                      histogram ? [count, ...buckets.map(() => 0)] : [],
                    ),
                    bucket + Math.min(resolution, to - bucket) - 1,
                    bucket + Math.min(resolution, to - bucket),
                  );
                }
              }
              f.store.run(
                "INSERT INTO availability VALUES(?,?,?,?,?, ?,0,0,0,0,?)",
                f.scope.app,
                f.scope.environment,
                service,
                resolution,
                bucket,
                count,
                count,
              );
            }
          }
        }
      });
      monitor = await createMonitor({
        store: f.store,
        config: f.config,
        timers: false,
        logger: false,
      });
      const read = (resource: string, extra: Record<string, string> = {}) =>
        monitor!.app.inject({
          url:
            `/v1/${resource}?` +
            new URLSearchParams({
              ...f.scope,
              from: String(from),
              to: String(to),
              limit: "250",
              downsample: "1",
              ...extra,
            }),
          headers: { authorization: "Bearer " + f.read.token },
        });
      const counter = await read("metrics", {
        metric: "http.requests",
        aggregate: "1",
      });
      assert.equal(counter.statusCode, 200, counter.body);
      assert.ok(
        counter.json().data.points.length > 0 &&
          counter.json().data.points.length <= 250,
      );
      assert.equal(
        counter
          .json()
          .data.points.reduce(
            (sum: number, row: { value: number }) => sum + row.value,
            0,
          ),
        minutes * 6,
      );
      const histogram = await read("metrics", {
        metric: "http.duration",
        aggregate: "1",
      });
      assert.equal(histogram.statusCode, 200, histogram.body);
      assert.ok(histogram.json().data.points.length <= 250);
      assert.equal(
        histogram
          .json()
          .data.points.reduce(
            (sum: number, row: { count: number }) => sum + row.count,
            0,
          ),
        minutes * 6,
      );
      const gauge = await read("metrics", { metric: "http.active" });
      assert.equal(gauge.statusCode, 200, gauge.body);
      assert.ok(
        gauge.json().data.points.length > 0 &&
          gauge.json().data.points.length <= 250,
      );
      for (const row of gauge.json().data.points)
        assert.equal(row.value, row.instance === "node-1" ? 7 : 11);
      assert.equal(
        new Set(
          gauge
            .json()
            .data.points.map(
              (row: { service: string; instance: string }) =>
                row.service + "/" + row.instance,
            ),
        ).size,
        6,
      );
      const availability = await read("availability");
      assert.equal(availability.statusCode, 200, availability.body);
      assert.ok(
        availability.json().data.length > 0 &&
          availability.json().data.length <= 250,
      );
      assert.equal(
        availability
          .json()
          .data.reduce(
            (sum: number, row: { samples: number }) => sum + row.samples,
            0,
          ),
        minutes * 3,
      );
      assert.equal(f.store.db.pragma("quick_check", { simple: true }), "ok");
    } finally {
      await monitor?.close();
      f.destroy();
    }
  });
}

test("custom gauge downsampling keeps the last original value per instance, never an average or sum", async () => {
  const f = fixture({ HM_MAX_APPS: "1", HM_MAX_INSTANCES: "2" });
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  try {
    const name = "custom.observer.depth",
      to = Math.floor(Date.now() / 14400000) * 14400000,
      from = to - 14400000;
    f.store.changeCustomDefinition(
      {
        definition: {
          ...f.scope,
          service: "api",
          name,
          kind: "gauge",
          unit: "count",
          description: "Reviewed original depth observations",
          labels: {},
          updateBehavior: "latest",
          signed: false,
          maxSeries: 1,
          maxSamplesPerMinute: 100,
          expectedCadenceSeconds: 60,
          enabled: true,
        },
        revision: 0,
        reason: "Review bounded custom gauge history",
      },
      "operator",
      randomBytes(16).toString("hex"),
    );
    f.store.transaction(() => {
      for (let hour = 0; hour < 4; hour++)
        for (const [instance, initial] of [
          ["node-1", 1],
          ["node-2", 11],
        ] as const)
          f.store.run(
            "INSERT INTO rollups(app,environment,service,instance,metric,labels,resolution,bucket,value,count,sum,buckets,measured,received) VALUES(?,?,'api',?,?,'{}',3600000,?,?,0,0,'[]',?,?)",
            f.scope.app,
            f.scope.environment,
            instance,
            name,
            from + hour * 3600000,
            initial + hour,
            from + (hour + 1) * 3600000 - 1,
            from + (hour + 1) * 3600000,
          );
    });
    monitor = await createMonitor({
      store: f.store,
      config: f.config,
      timers: false,
      logger: false,
    });
    const response = await monitor.app.inject({
      url:
        "/v1/metrics?" +
        new URLSearchParams({
          ...f.scope,
          service: "api",
          metric: name,
          from: String(from),
          to: String(to),
          downsample: "1",
          limit: "2",
        }),
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.resolution, 14400000);
    assert.deepEqual(
      response
        .json()
        .data.points.map(
          (row: { instance: string; value: number; measured: number }) => [
            row.instance,
            row.value,
            row.measured,
          ],
        ),
      [
        ["node-1", 4, to - 1],
        ["node-2", 14, to - 1],
      ],
    );
  } finally {
    await monitor?.close();
    f.destroy();
  }
});
