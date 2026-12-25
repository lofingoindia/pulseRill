import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness } from "./harness.js";
import { evictMetricStorage } from "../../src/storage-capacity.js";
import {
  change,
  counterTotal,
  coverage,
  histogramSummary,
  perMinute,
} from "../src/lib/metrics.js";
import type { Metrics } from "../src/api/types.js";

const minute = 60000,
  hour = 60 * minute,
  scope = { app: "restaurant", environment: "production" };
type Window = { from: number; to: number };

// What the services recorded must be what the Console's own helpers make of
// the answers to its requests, whatever resolution those are read at.
test("range figures are the numbers recorded, for one and 40 services, at any clock time and after eviction", async (t) => {
  // 20 minutes and 37 seconds past an hour: no range starts on a stored slot.
  let now = Math.floor(Date.now() / hour) * hour - hour + 20 * minute + 37123;
  t.mock.method(Date, "now", () => now);
  const h = await harness(t);
  const services = Array.from({ length: 40 }, (_, i) => `service-${i}`);
  const credentials = services.map((service) => {
    h.store.register({
      ...scope,
      service,
      displayName: service,
      type: "api",
      metricNames: ["http.requests", "http.errors", "http.duration"],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 300,
    });
    const { token } = h.store.issue({
      role: "ingest",
      owner: "tests",
      service,
      scopes: [scope],
    });
    return h.store.authenticate("Bearer " + token);
  });
  const recorded: {
    at: number;
    service: string;
    requests: number;
    errors: number;
    samples: number;
  }[] = [];
  // 800 requests every minute: from one service, and in the last hours from
  // eight. Errors and latency vary, so a neighbouring slot never passes for
  // the right one.
  const busy = Math.floor(now / hour) * hour - 4 * hour,
    boot = randomUUID();
  let next = busy - 45 * hour,
    sequence = 0;
  const record = (until: number) =>
    h.store.transaction(() => {
      for (; next < until; next += minute) {
        const index = next / minute,
          every = next < busy ? 40 : 5,
          end = Math.min(next + minute, until);
        sequence++;
        for (let i = index % every; i < services.length; i += every) {
          const row = {
            at: next,
            service: services[i],
            requests: every * 20,
            errors: 1 + ((index + i) % 7),
            samples: 100 + (index % 60) + i,
          };
          recorded.push(row);
          h.store.ingestMetrics(
            {
              version: 1,
              ...scope,
              service: row.service,
              instance: "one",
              boot,
              sequence,
              start: next,
              end,
              metrics: [
                { name: "http.requests", labels: {}, value: row.requests },
                { name: "http.errors", labels: {}, value: row.errors },
                {
                  name: "http.duration",
                  labels: {},
                  count: row.samples,
                  sum: row.samples * 7,
                  buckets: [0, row.samples, ...Array(11).fill(0)],
                },
              ],
            },
            credentials[i],
            end,
          );
        }
      }
    });
  record(now);
  let { cookie } = await h.login();
  /** One range as a page reads it, with every figure made of it checked. */
  const read = async ({ from, to }: Window, service?: string) => {
    const answer = async (metric: string) => {
      const reply = await h.app.inject({
        url: `/console/api/metrics?${new URLSearchParams({
          ...scope,
          ...(service ? { service } : {}),
          metric,
          from: `${from}`,
          to: `${to}`,
          aggregate: "1",
          limit: "250",
          downsample: "1",
          compare: "previous",
        })}`,
        headers: { cookie },
      });
      assert.equal(reply.statusCode, 200, reply.body);
      return reply.json<{ data: Metrics }>().data;
    };
    const requests = await answer("http.requests"),
      errors = await answer("http.errors"),
      latency = await answer("http.duration");
    const sent = (field: "requests" | "errors" | "samples", window: Window) =>
      recorded
        .filter(
          (row) =>
            row.at >= window.from &&
            row.at < window.to &&
            (!service || row.service === service),
        )
        .reduce((sum, row) => sum + row[field], 0);
    const window = { from: requests.total!.from, to: requests.total!.to };
    // Requests and errors cover the same time, or their rate would be wrong.
    assert.partialDeepStrictEqual(errors.total, window);
    assert.partialDeepStrictEqual(latency.total, window);
    assert.equal(counterTotal(requests), sent("requests", window));
    assert.equal(counterTotal(errors), sent("errors", window));
    assert.equal(
      histogramSummary(latency.total).count,
      sent("samples", window),
    );
    assert.equal(
      perMinute(requests),
      sent("requests", window) / ((window.to - window.from) / minute),
    );
    if (errors.comparison) {
      const { current, previous } = errors.comparison,
        before = sent("errors", previous);
      assert.equal(previous.to, current.from);
      assert.equal(previous.to - previous.from, current.to - current.from);
      assert.equal(
        change(errors.comparison, (total) => total.value),
        ((sent("errors", current) - before) / before) * 100,
      );
    }
    const requestChange = change(requests.comparison, (total) => total.value);
    // All services together send the same number of requests every minute.
    if (!service && requests.comparison) assert.equal(requestChange, 0);
    return { ...requests, window, requestChange };
  };
  const everyRange = async (
    label: string,
    check: (range: Window, answer: Awaited<ReturnType<typeof read>>) => void,
  ) => {
    for (const [name, length] of [
      ["15m", 15 * minute],
      ["1h", hour],
      ["6h", 6 * hour],
      ["24h", 24 * hour],
    ] as const)
      for (const service of [undefined, "service-3"])
        await t.test(
          `${label}: ${name}, ${service ?? "40 services"}`,
          async () => {
            const range = { from: now - length, to: now };
            check(range, await read(range, service));
          },
        );
  };
  const exact = (
    { from, to }: Window,
    answer: Awaited<ReturnType<typeof read>>,
  ) => {
    assert.deepEqual(answer.window, {
      from: Math.floor(from / minute) * minute,
      to,
    });
    assert.equal(coverage(answer), null);
    const { current } = answer.comparison!;
    assert.equal(current.to - current.from, to - from);
    assert.ok(to - current.to < 2 * minute);
  };
  await everyRange("20 minutes past an hour", exact);
  now = Math.ceil(now / hour) * hour + 4000;
  record(now);
  ({ cookie } = await h.login());
  await everyRange("four seconds past an hour", exact);
  await t.test("no comparison without history for both periods", async () => {
    const range = { from: now - 30 * hour, to: now };
    assert.equal((await read(range)).requestChange, null);
  });

  // The app's share fills up: maintenance evicts its finest rows first.
  const oldest = (resolution: number) =>
    h.store.one<{ bucket: number }>(
      "SELECT MIN(bucket) AS bucket FROM rollups WHERE resolution=?",
      resolution,
    )!.bucket;
  const full: typeof h.store = Object.create(h.store, {
    config: { value: { ...h.store.config, softBytes: 0 } },
  });
  while (oldest(minute) < now - 5 * hour)
    evictMetricStorage(full, [scope], now, 64);
  assert.ok(oldest(5 * minute) < now - 10 * hour);
  assert.ok(oldest(5 * minute) > now - 24 * hour);
  // Later than any range read so far: the Console may repeat a recent answer.
  now += 1000;
  await everyRange("after eviction", ({ from, to }, { window }) => {
    assert.ok(Math.abs(window.from - from) < hour);
    assert.equal(window.to, to);
  });
  await t.test(
    "after eviction: a minute of which rows are left does not count",
    async () => {
      const from = oldest(minute);
      assert.equal((await read({ from, to: now })).window.from, from + minute);
    },
  );
  for (const [name, age, slot] of [
    ["five-minute", 9 * hour, 5 * minute],
    ["hourly", 30 * hour, hour],
  ] as const)
    await t.test(
      `a past range with only ${name} rows says what it covers`,
      async () => {
        const from = now - age - 13 * minute,
          to = from + 100 * minute,
          answer = await read({ from, to });
        assert.deepEqual(answer.window, {
          from: Math.floor(from / slot) * slot,
          to: Math.ceil(to / slot) * slot,
        });
        assert.match(coverage(answer)!, /^from .+ to .+$/);
      },
    );
});
