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
  metrics: (index: number) => Metric[] = (index) => [
    { name: "http.requests", labels: {}, value: index + 1 },
  ],
) {
  t.mock.method(Date, "now", () => clock);
  const f = fixture();
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  t.after(async () => {
    await monitor?.close();
    f.destroy();
  });
  const start = clock - hours * hour,
    boot = randomUUID();
  f.store.transaction(() => {
    for (let index = 0; index < hours * 60; index++)
      f.store.ingestMetrics(
        {
          version: 1,
          ...f.scope,
          service: "api",
          instance: "node-1",
          boot,
          sequence: index + 1,
          start: start + index * minute,
          end: start + (index + 1) * minute - 1,
          metrics: metrics(index),
        },
        f.credential,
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
          service: string;
          value: number;
          count: number;
          p95: number | null;
          labels: Record<string, string>;
        }[];
      };
    },
  };
}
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
