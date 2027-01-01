import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import type { Metric } from "../src/protocol.js";

const minute = 60000,
  hour = 60 * minute;
// Twenty minutes past an hour, so a range seldom starts on a coarse slot.
const clock = Math.floor(Date.now() / hour) * hour - 40 * minute;
/** One report a minute for `hours` until the clock, one request more each time. */
async function recorded(
  t: TestContext,
  hours: number,
  metrics: (index: number, service: string) => Metric[] = (index) => [
    { name: "http.requests", labels: {}, value: index + 1 },
  ],
  others: string[] = [],
) {
  t.mock.method(Date, "now", () => clock);
  const f = fixture();
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  t.after(async () => {
    await monitor?.close();
    f.destroy();
  });
  const start = clock - hours * hour,
    boot = randomUUID(),
    sources = [{ service: "api", credential: f.credential }];
  for (const service of others) {
    f.store.register({
      ...f.store.service({ ...f.scope, service: "api" })!,
      service,
      displayName: service,
    });
    const { token } = f.store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [f.scope],
      service,
    });
    sources.push({
      service,
      credential: f.store.authenticate("Bearer " + token),
    });
  }
  f.store.transaction(() => {
    for (const { service, credential } of sources)
      for (let index = 0; index < hours * 60; index++)
        f.store.ingestMetrics(
          {
            version: 1,
            ...f.scope,
            service,
            instance: "node-1",
            boot,
            sequence: index + 1,
            start: start + index * minute,
            end: start + (index + 1) * minute - 1,
            metrics: metrics(index, service),
          },
          credential,
          start + (index + 1) * minute,
        );
  });
  monitor = await createMonitor({
    store: f.store,
    config: f.config,
    timers: false,
    logger: false,
  });
  return {
    store: f.store,
    /** Leaves only the last `age` of one resolution, as a full share does. */
    keep(resolution: number, age: number) {
      f.store.run(
        "DELETE FROM rollups WHERE resolution=? AND bucket<?",
        resolution,
        clock - age,
      );
    },
    /** What was sent from `from` to `to`, from the minute of each report. */
    sent(from: number, to: number) {
      let total = 0;
      for (let at = from; at < to; at += minute)
        total += (at - start) / minute + 1;
      return total;
    },
    async read(
      from: number,
      to: number,
      extra: Record<string, string> = { aggregate: "1" },
    ) {
      const reply = await monitor!.app.inject({
        url: `/v1/metrics?${new URLSearchParams({
          ...f.scope,
          metric: "http.requests",
          from: `${from}`,
          to: `${to}`,
          limit: "250",
          downsample: "1",
          ...extra,
        })}`,
        headers: { authorization: `Bearer ${f.read.token}` },
      });
      assert.equal(reply.statusCode, 200, reply.body);
      return reply.json().data as {
        from: number;
        to: number;
        resolution: number;
        points: {
          bucket: number;
          resolution: number;
          service: string | null;
          instance: string | null;
          value: number;
          count: number;
          sum: number;
          buckets: number[];
          p95: number | null;
          labels: Record<string, string>;
        }[];
        total?: Total;
        comparison?: { current: Total; previous: Total };
        routes?: number;
      };
    },
  };
}
type Total = {
  from: number;
  to: number;
  value: number;
  count: number;
  sum: number;
  buckets: number[];
};
const values = (data: { points: { value: number }[] }) =>
  data.points.reduce((sum, point) => sum + point.value, 0);

test("a range is read at the finest resolution that still reaches back to its start", async (t) => {
  const h = await recorded(t, 7);
  assert.equal((await h.read(clock - 2 * hour, clock)).resolution, minute);
  h.keep(minute, hour);
  // Minute rows cover the last hour to the slot: nothing coarser is needed.
  const last = await h.read(clock - hour - 30000, clock);
  assert.equal(last.resolution, minute);
  assert.equal(last.points.length, 60);
  const evicted = await h.read(clock - 2 * hour, clock);
  assert.equal(evicted.resolution, 5 * minute);
  assert.equal(values(evicted), h.sent(clock - 2 * hour, clock));
  h.keep(5 * minute, 2 * hour);
  const hourly = await h.read(clock - 6 * hour, clock);
  assert.equal(hourly.resolution, hour);
  // The first point is the hour that holds the start of the range.
  assert.equal(hourly.points[0].bucket, clock - 6 * hour - 20 * minute);
  assert.equal(values(hourly), h.sent(clock - 6 * hour - 20 * minute, clock));
  // A range inside one hour is that hour, not empty.
  const short = await h.read(clock - 5 * hour, clock - 5 * hour + 15 * minute);
  assert.deepEqual(
    short.points.map((point) => point.bucket),
    [clock - 5 * hour - 20 * minute],
  );
});

test("a new installation stays at one minute, whatever the range", async (t) => {
  const h = await recorded(t, 1);
  // History starts in the middle of an hourly slot; that is not more history.
  for (const length of [2 * hour, 4 * hour]) {
    const data = await h.read(clock - length, clock);
    assert.equal(data.resolution, minute);
    assert.equal(data.points.length, 60);
  }
});

test("a total covers the whole range whatever the resolution of the points", async (t) => {
  const h = await recorded(t, 7);
  const from = clock - 3 * hour - 7 * minute - 12345;
  const fine = await h.read(from, clock),
    coarse = await h.read(from, clock, { aggregate: "1", limit: "4" });
  assert.equal(fine.resolution, minute);
  assert.equal(coarse.resolution, hour);
  assert.deepEqual(coarse.total, fine.total);
  const start = Math.floor(from / minute) * minute;
  assert.deepEqual(fine.total, {
    from: start,
    to: clock,
    value: h.sent(start, clock),
    count: 0,
    sum: 0,
    buckets: Array(13).fill(0),
  });
  // Nothing recorded is no total, unlike a recorded zero.
  assert.equal(
    (await h.read(from, clock, { metric: "http.errors" })).total,
    undefined,
  );
});

test("a total up to now leaves out what a clock that was turned back since dated later", async (t) => {
  const h = await recorded(t, 7),
    now = clock - 30 * minute + 12345;
  t.mock.method(Date, "now", () => now);
  for (const length of [15 * minute, hour, 3 * hour]) {
    const data = await h.read(now - length, now),
      routes = await h.read(now - length, now, { aggregate: "route" }),
      start = clock - 30 * minute - length;
    assert.equal(data.total?.value, h.sent(start, clock - 29 * minute));
    assert.equal(data.total?.value, values(data));
    assert.equal(data.total?.value, values(routes));
  }
});

test("a total says what it covers when finer rows or older history are gone", async (t) => {
  const h = await recorded(t, 7);
  const top = clock - 20 * minute;
  h.keep(minute, hour);
  h.keep(5 * minute, 2 * hour);
  // A past range that starts and ends inside an hour, with hourly rows only.
  const past = await h.read(
    top - 4 * hour + 10 * minute,
    top - 3 * hour + 30 * minute,
  );
  assert.partialDeepStrictEqual(past.total, {
    from: top - 4 * hour,
    to: top - 2 * hour,
    value: h.sent(top - 4 * hour, top - 2 * hour),
  });
  // Up to now, a total ends now and holds everything recorded.
  const recent = await h.read(clock - 90 * minute, clock);
  assert.partialDeepStrictEqual(recent.total, {
    from: clock - 90 * minute,
    to: clock,
    value: h.sent(clock - 90 * minute, clock),
  });
  // Before the first record there is nothing to divide by.
  const all = await h.read(clock - 24 * hour, clock);
  assert.partialDeepStrictEqual(all.total, {
    from: top - 7 * hour,
    to: clock,
    value: h.sent(clock - 7 * hour, clock),
  });
});

test("compare=previous sums two whole periods of the same length on the same slots", async (t) => {
  const h = await recorded(t, 13);
  const compare = async (from: number, to: number) => {
    const { comparison } = await h.read(from, to, {
      aggregate: "1",
      compare: "previous",
    });
    if (!comparison) return undefined;
    const { current, previous } = comparison;
    assert.equal(previous.to, current.from);
    assert.equal(previous.to - previous.from, current.to - current.from);
    for (const period of [current, previous])
      assert.equal(period.value, h.sent(period.from, period.to));
    return [current.from, current.to];
  };
  // The minute that has just ended may still be reported: the one before is the last.
  assert.deepEqual(await compare(clock - hour, clock), [
    clock - hour - minute,
    clock - minute,
  ]);
  const past = clock - 3 * hour + 12345;
  assert.deepEqual(await compare(past - 15 * minute, past), [
    clock - 3 * hour - 15 * minute,
    clock - 3 * hour,
  ]);
  // Minute rows no longer reach the start of the previous hour: both periods
  // move to five-minute slots, and with those gone to hourly ones.
  h.keep(minute, 90 * minute);
  assert.deepEqual(await compare(clock - hour, clock), [
    clock - hour - 5 * minute,
    clock - 5 * minute,
  ]);
  const chart = await h.read(clock - hour, clock, {
    aggregate: "1",
    compare: "previous",
  });
  assert.equal(chart.resolution, 5 * minute);
  h.keep(5 * minute, 3 * hour);
  assert.deepEqual(await compare(clock - 6 * hour, clock), [
    clock - 6 * hour - 20 * minute,
    clock - 20 * minute,
  ]);
  // Thirteen hours of history are no previous period for the last eight.
  assert.equal(await compare(clock - 8 * hour, clock), undefined);
});

test("aggregate=route returns the busiest routes first and says how many there are", async (t) => {
  // Alphabetical order is the opposite of volume.
  const h = await recorded(t, 2, (index) =>
    Array.from({ length: 8 }, (_, route) => [
      {
        name: "http.requests" as const,
        labels: route ? { route: `/r${route}` } : {},
        value: route + 1,
      },
      {
        name: "http.duration" as const,
        labels: route ? { route: `/r${route}` } : {},
        count: route + 1,
        sum: (route + 1) * (index % 3),
        buckets: [route + 1, ...Array(12).fill(0)],
      },
    ]).flat(),
  );
  // An hour and a half minute: 61 reports.
  const from = clock - hour - 30000;
  for (const [metric, field] of [
    ["http.requests", "value"],
    ["http.duration", "count"],
  ] as const) {
    const top = await h.read(from, clock, {
      aggregate: "route",
      metric,
      limit: "3",
    });
    assert.equal(top.routes, 8);
    assert.deepEqual(
      top.points.map((point) => [point.labels.route, point[field]]),
      [
        ["/r7", 8 * 61],
        ["/r6", 7 * 61],
        ["/r5", 6 * 61],
      ],
    );
    assert.equal(top.total, undefined);
    const all = await h.read(from, clock, { aggregate: "route", metric });
    assert.equal(all.routes, 8);
    // Requests recorded without a route are a row of their own.
    assert.deepEqual(all.points.at(-1)!.labels, { route: "" });
    assert.equal(all.points.length, 8);
  }
  assert.equal(
    (await h.read(from, clock, { aggregate: "route", metric: "http.errors" }))
      .routes,
    0,
  );
});

test("aggregate=all merges the services of the query into one series, slot by slot", async (t) => {
  const services = ["api", "web", "worker"];
  const h = await recorded(
    t,
    7,
    (index, service) => {
      const nth = services.indexOf(service) + 1,
        count = nth * (index % 5);
      return [
        // The worker is silent for minutes on end, and api alone reports most.
        ...(nth < 3 || index % 20 > 12
          ? [
              {
                name: "http.requests" as const,
                labels: { route: index % 2 ? "/health" : "/orders/:id" },
                value: index + nth,
              },
            ]
          : []),
        {
          name: "http.duration",
          labels: {},
          count,
          sum: count * 7 * nth,
          buckets: Array.from({ length: 13 }, (_, i) =>
            i === nth ? count : 0,
          ),
        },
      ];
    },
    services.slice(1),
  );
  type Answer = Awaited<ReturnType<typeof h.read>>;
  const figures = (point: Answer["points"][number]) => [
    point.value,
    point.count,
    point.sum,
    ...point.buckets,
  ];
  const check = async (length: number, resolution: number, limit = "250") => {
    // Neither end is the start of a slot.
    const from = clock - length - 12345,
      to = clock - 10 * minute - 12345;
    for (const metric of ["http.requests", "http.duration"]) {
      const read = (extra: Record<string, string>) =>
        h.read(from, to, { metric, limit, ...extra });
      const all = await read({ aggregate: "all" }),
        sums = new Map<number, number[]>();
      assert.equal(all.resolution, resolution);
      for (const service of services) {
        const own = await read({ aggregate: "1", service });
        assert.equal(own.resolution, resolution);
        for (const point of own.points)
          sums.set(
            point.bucket,
            figures(point).map(
              (n, i) => n + (sums.get(point.bucket)?.[i] ?? 0),
            ),
          );
        // Of one service, it is the same answer.
        assert.deepEqual(await read({ aggregate: "all", service }), {
          ...own,
          aggregation: "all",
        });
      }
      assert.deepEqual(
        all.points.map((point) => [point.bucket, figures(point)]),
        [...sums].sort(([a], [b]) => a - b),
      );
      for (const { service, instance } of all.points)
        assert.deepEqual([service, instance], [null, null]);
      assert.deepEqual(all.total, (await read({ aggregate: "1" })).total);
    }
  };
  await check(hour, minute);
  // Three lines of an hour do not fit into 100 points, one does.
  assert.equal(
    (await h.read(clock - hour, clock, { aggregate: "1", limit: "100" }))
      .resolution,
    5 * minute,
  );
  await check(hour, minute, "100");
  h.keep(minute, hour);
  await check(2 * hour, 5 * minute);
  h.keep(5 * minute, 2 * hour);
  await check(6 * hour, hour);
  // Any range can touch two slots of every resolution, so the total of three
  // lines needs room for six points.
  await check(6 * hour, 2 * hour, "6");
  await assert.rejects(
    h.read(clock - hour, clock, { metric: "http.active", aggregate: "all" }),
    /aggregation_requires_counter_or_histogram/,
  );
});
