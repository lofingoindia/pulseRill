import { test } from "node:test";
import assert from "node:assert/strict";
import {
  health,
  errorTone,
  errorRateOf,
  failedOf,
  formatPercent,
  checkShare,
  problemsFirst,
  rangeLabel,
  DEGRADED_ERROR_RATE,
  ELEVATED_ERROR_RATE,
  MIN_REQUESTS_FOR_DEGRADED,
} from "../src/lib/health.js";

const range = "the last hour";

test("thresholds are the documented values", () => {
  assert.equal(DEGRADED_ERROR_RATE, 5);
  assert.equal(ELEVATED_ERROR_RATE, 1);
  assert.equal(MIN_REQUESTS_FOR_DEGRADED, 20);
});

test("any Down heartbeat wins, even with healthy traffic", () => {
  const result = health({
    statuses: ["Healthy", "Down", "Degraded"],
    requests: 1000,
    errors: 0,
    range,
  });
  assert.equal(result.state, "Down");
  assert.equal(result.tone, "down");
  assert.equal(result.text, "1 service down");
  assert.match(result.detail, /Heartbeat reports Down/);
  assert.match(result.detail, /1 service degraded/);
});

test("a Degraded heartbeat makes the scope Degraded", () => {
  const result = health({
    statuses: ["Healthy", "Degraded"],
    requests: null,
    errors: null,
    range,
  });
  assert.equal(result.state, "Degraded");
  assert.equal(result.text, "1 service degraded");
  assert.match(result.detail, /Heartbeat reports Degraded/);
});

test("5% or more errors with enough traffic is Degraded even when heartbeats are healthy", () => {
  const result = health({
    statuses: ["Healthy"],
    requests: 200,
    errors: 12,
    range,
  });
  assert.equal(result.state, "Degraded");
  assert.equal(result.text, "High error rate");
  assert.equal(
    result.detail,
    "6% of requests failed in the last hour (12 of 200)",
  );
});

test("5.56% errors next to an Unknown heartbeat is explained, never 'Waiting'", () => {
  const result = health({
    statuses: ["Unknown"],
    requests: 18,
    errors: 1,
    range,
  });
  // 18 requests is below the minimum for Degraded, so it is a warning.
  assert.equal(result.state, "Elevated errors");
  assert.equal(result.tone, "warning");
  assert.notEqual(result.tone, "unknown");
  assert.match(result.detail, /5\.6% of requests failed in the last hour/);
  assert.match(result.detail, /\(1 of 18\)/);
  assert.match(result.detail, /No heartbeat yet/);
  assert.match(result.detail, /Low traffic/);
  assert.doesNotMatch(result.detail, /Only 18 requests/);
});

test("5.56% errors with an Unknown heartbeat and enough traffic is Degraded with the reason", () => {
  const result = health({
    statuses: ["Unknown"],
    requests: 180,
    errors: 10,
    range,
  });
  assert.equal(result.state, "Degraded");
  assert.match(result.detail, /5\.6% of requests failed/);
  assert.match(result.detail, /No heartbeat yet/);
});

test("low traffic never flaps to Degraded on one failure", () => {
  const result = health({
    statuses: ["Healthy"],
    requests: 2,
    errors: 1,
    range,
  });
  assert.equal(result.state, "Elevated errors");
  assert.match(result.detail, /50% of requests failed/);
  assert.match(result.detail, /\(1 of 2\) · Low traffic/);
});

test("1% to 5% errors is Elevated errors", () => {
  const result = health({
    statuses: ["Healthy", "Healthy"],
    requests: 1000,
    errors: 20,
    range,
  });
  assert.equal(result.state, "Elevated errors");
  assert.equal(
    result.detail,
    "2% of requests failed in the last hour (20 of 1,000)",
  );
});

test("healthy heartbeats with low errors are Healthy and say why", () => {
  const one = health({
    statuses: ["Healthy"],
    requests: 1000,
    errors: 5,
    range,
  });
  assert.equal(one.state, "Healthy");
  assert.equal(one.text, "Your service is healthy");
  assert.match(one.detail, /0\.5% of requests failed/);
  const clean = health({
    statuses: ["Healthy", "Healthy"],
    requests: 50,
    errors: 0,
    range,
  });
  assert.equal(clean.text, "All 2 services are healthy");
  assert.equal(clean.detail, "No failed requests in the last hour");
});

test("requests without heartbeats are never green, and say so", () => {
  const result = health({
    statuses: ["Unknown"],
    requests: 400,
    errors: null,
    range,
  });
  assert.equal(result.state, "No heartbeat");
  assert.equal(result.tone, "unknown");
  assert.equal(result.text, "Requests are arriving · no heartbeat yet");
  assert.match(result.detail, /No heartbeat yet, but requests are arriving/);
  // Nothing registered but traffic arriving: the same, never green.
  const unregistered = health({
    statuses: [],
    requests: 50,
    errors: 0,
    range,
  });
  assert.equal(unregistered.tone, "unknown");
  assert.equal(unregistered.text, "Requests are arriving · no heartbeat yet");
});

test("a service with no heartbeat keeps the headline off green", () => {
  const quiet = health({
    statuses: ["Idle", "Healthy", "Unknown"],
    requests: null,
    errors: null,
    range,
  });
  assert.equal(quiet.state, "No heartbeat");
  assert.equal(quiet.tone, "unknown");
  assert.equal(quiet.text, "2 of 3 services healthy · 1 has no heartbeat");
  assert.equal(
    quiet.detail,
    "No requests in the last hour · 1 service not reporting",
  );
  const busy = health({
    statuses: ["Healthy", "Unknown", "Unknown"],
    requests: 1000,
    errors: 0,
    range,
  });
  assert.equal(busy.tone, "unknown");
  assert.equal(busy.text, "1 of 3 services healthy · 2 have no heartbeat");
  // No green chip beside an unconfirmed headline either.
  assert.ok(busy.parts.every((part) => part.tone !== "healthy"));
  const idle = health({
    statuses: ["Idle", "Unknown"],
    requests: null,
    errors: null,
    range,
  });
  assert.equal(idle.text, "1 of 2 services idle · 1 has no heartbeat");
  assert.equal(idle.tone, "unknown");
});

test("the healthy tone needs every heartbeat, whatever the traffic", () => {
  const shapes: string[][] = [
    ["Unknown"],
    ["Healthy", "Unknown"],
    ["Idle", "Unknown"],
    ["Healthy", "Idle", "Unknown"],
    [],
  ];
  for (const statuses of shapes)
    for (const [requests, errors] of [
      [null, null],
      [500, 0],
      [500, 2],
      [undefined, undefined],
      [500, undefined],
    ] as const) {
      const result = health({ statuses, requests, errors, range });
      assert.notEqual(result.tone, "healthy", JSON.stringify(statuses));
      assert.notEqual(result.state, "Healthy", JSON.stringify(statuses));
    }
  for (const statuses of [["Healthy"], ["Idle"], ["Healthy", "Idle"]])
    assert.equal(
      health({ statuses, requests: 500, errors: 2, range }).tone,
      "healthy",
    );
});

test("Waiting for data only without heartbeats and without requests", () => {
  const waiting = health({
    statuses: ["Unknown", "Unknown"],
    requests: null,
    errors: null,
    range,
  });
  assert.equal(waiting.state, "Waiting for data");
  assert.equal(waiting.tone, "unknown");
  assert.equal(waiting.detail, "No heartbeats or requests yet.");
  const none = health({ statuses: [], requests: 0, errors: 0, range });
  assert.equal(none.state, "Waiting for data");
  assert.equal(none.text, "No services yet");
});

test("a non-zero error rate is always explained, never 'Waiting'", () => {
  for (const statuses of [[], ["Unknown"], ["Unknown", "Unknown"]])
    for (const [requests, errors] of [
      [1, 1],
      [18, 1],
      [100, 1],
      [1000, 3],
    ]) {
      const result = health({ statuses, requests, errors, range });
      assert.notEqual(result.state, "Waiting for data");
      assert.match(result.detail, /requests? failed/);
      // 1% or more is a warning or worse; below that, no heartbeat keeps it
      // neutral (never green).
      if ((errors / requests) * 100 >= 1)
        assert.notEqual(result.tone, "unknown");
      else assert.equal(result.tone, "unknown");
    }
});

test("error rate and range helpers", () => {
  assert.equal(errorRateOf(null, 3), null);
  assert.equal(errorRateOf(0, 0), null);
  assert.equal(errorRateOf(200, null), 0);
  assert.equal(errorRateOf(18, 1)?.toFixed(2), "5.56");
  assert.equal(rangeLabel("1h"), "the last hour");
  assert.equal(rangeLabel(undefined), "the last hour");
  assert.equal(rangeLabel("custom"), "the selected range");
});

test("the reasons come as chips with short labels, tones and full text", () => {
  const result = health({
    statuses: ["Unknown"],
    requests: 18,
    errors: 1,
    range,
  });
  assert.deepEqual(
    result.parts.map(({ kind, tone, label }) => ({ kind, tone, label })),
    [
      { kind: "errors", tone: "warning", label: "5.6% errors" },
      { kind: "volume", tone: "neutral", label: "Low traffic" },
      { kind: "no-heartbeat", tone: "unknown", label: "No heartbeat" },
    ],
  );
  // The joined detail stays the screen-reader sentence, built from the parts.
  assert.equal(
    result.detail,
    result.parts.map((part) => part.text).join(" · "),
  );
  assert.equal(
    result.detail,
    "5.6% of requests failed in the last hour (1 of 18) · Low traffic · No heartbeat yet",
  );
});

test("every state has at least one part, and labels stay short", () => {
  const cases = [
    { statuses: ["Down", "Degraded"], requests: 100, errors: 9 },
    { statuses: ["Degraded", "Unknown"], requests: null, errors: null },
    { statuses: ["Healthy"], requests: 200, errors: 12 },
    { statuses: ["Healthy", "Unknown"], requests: 1000, errors: 20 },
    { statuses: ["Healthy"], requests: 1000, errors: 0 },
    { statuses: ["Unknown"], requests: 40, errors: null },
    { statuses: ["Unknown"], requests: null, errors: null },
    { statuses: [], requests: null, errors: null },
  ];
  for (const input of cases) {
    const result = health({ ...input, range });
    assert.ok(result.parts.length > 0, result.state);
    for (const part of result.parts)
      assert.ok(part.label.length <= 24, `${part.label} is too long`);
  }
  const down = health({ ...cases[0], range });
  assert.deepEqual(
    down.parts.map((part) => part.label),
    ["1 down", "1 degraded", "9% errors"],
  );
  const notReporting = health({ ...cases[3], range });
  assert.deepEqual(
    notReporting.parts.map((part) => [part.label, part.tone]),
    [
      ["2% errors", "warning"],
      ["1 not reporting", "unknown"],
    ],
  );
  assert.deepEqual(
    health({ ...cases[4], range }).parts.map((part) => [part.label, part.tone]),
    [["No errors", "healthy"]],
  );
});

test("error chip tone follows the same thresholds as the rule", () => {
  assert.equal(errorTone(0), "healthy");
  assert.equal(errorTone(0.5), "neutral");
  assert.equal(errorTone(ELEVATED_ERROR_RATE), "warning");
  assert.equal(errorTone(DEGRADED_ERROR_RATE), "down");
});

test("a request count that failed to load is unknown, never zero", () => {
  // http.errors failed: no "No failed requests" claim, no traffic green.
  const errorsFailed = health({
    statuses: ["Healthy"],
    requests: 500,
    errors: undefined,
    range,
  });
  assert.equal(errorsFailed.state, "Healthy");
  assert.equal(errorsFailed.countsKnown, false);
  assert.equal(errorsFailed.errorRate, null);
  assert.doesNotMatch(errorsFailed.detail, /No failed requests|No errors/);
  assert.deepEqual(
    errorsFailed.parts.map((part) => [part.kind, part.tone]),
    [["no-request-data", "warning"]],
  );
  assert.equal(errorsFailed.detail, "Couldn't load request data");
  // http.requests failed: never "No requests".
  const requestsFailed = health({
    statuses: ["Healthy", "Healthy"],
    requests: undefined,
    errors: 3,
    range,
  });
  assert.doesNotMatch(requestsFailed.detail, /No requests/);
  assert.match(requestsFailed.detail, /Couldn't load request data/);
  // Without heartbeats, unknown counts can't make it green.
  for (const [requests, errors] of [
    [undefined, undefined],
    [400, undefined],
    [undefined, 0],
  ] as const) {
    const result = health({ statuses: ["Unknown"], requests, errors, range });
    assert.notEqual(result.state, "Healthy");
    assert.notEqual(result.tone, "healthy");
    assert.match(result.detail, /Couldn't load request data/);
  }
  // Heartbeats still win.
  const down = health({
    statuses: ["Down"],
    requests: undefined,
    errors: undefined,
    range,
  });
  assert.equal(down.state, "Down");
  assert.match(down.detail, /Couldn't load request data/);
});

test("non-finite counts are unknown and never render NaN", () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const result = health({
      statuses: ["Healthy"],
      requests: bad,
      errors: 1,
      range,
    });
    assert.equal(result.countsKnown, false);
    assert.doesNotMatch(result.detail, /NaN|Infinity/);
    const other = health({
      statuses: ["Healthy"],
      requests: 100,
      errors: bad,
      range,
    });
    assert.equal(other.countsKnown, false);
    assert.doesNotMatch(other.detail, /NaN|Infinity/);
  }
  assert.equal(errorRateOf(NaN, 1), null);
  assert.equal(errorRateOf(100, NaN), null);
  assert.equal(formatPercent(NaN), "—");
});

test("more failures than requests never gives more than 100%", () => {
  const result = health({
    statuses: ["Healthy"],
    requests: 3,
    errors: 5,
    range,
  });
  assert.equal(result.errorRate, 100);
  assert.match(
    result.detail,
    /100% of requests failed in the last hour \(3 of 3\)/,
  );
  assert.equal(failedOf(3, 5), 3);
  assert.equal(failedOf(3, -2), 0);
  assert.equal(errorRateOf(3, 5), 100);
});

test("tiny non-zero rates read <0.1%, never 0%", () => {
  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(0.01), "<0.1%");
  assert.equal(formatPercent(0.049), "<0.1%");
  assert.equal(formatPercent(0.05), "0.1%");
  assert.equal(formatPercent(5.56), "5.6%");
  assert.equal(formatPercent(12.4), "12%");
  const result = health({
    statuses: ["Healthy"],
    requests: 100000,
    errors: 1,
    range,
  });
  assert.deepEqual(
    result.parts.map((part) => part.label),
    ["<0.1% errors"],
  );
});

test("idle services are idle, not healthy, and still not a problem", () => {
  const all = health({
    statuses: ["Idle", "Idle"],
    requests: null,
    errors: null,
    range,
  });
  assert.equal(all.state, "Healthy");
  assert.equal(all.tone, "healthy");
  assert.equal(all.text, "All services idle");
  const one = health({
    statuses: ["Idle"],
    requests: null,
    errors: null,
    range,
  });
  assert.equal(one.text, "Your service is idle");
  const mixed = health({
    statuses: ["Idle", "Healthy"],
    requests: null,
    errors: null,
    range,
  });
  assert.equal(mixed.text, "All 2 services are healthy");
});

test("the error chip is amber whenever the headline is Elevated", () => {
  for (const [requests, errors] of [
    [18, 1],
    [2, 1],
    [1000, 20],
  ]) {
    const result = health({ statuses: ["Healthy"], requests, errors, range });
    assert.equal(result.state, "Elevated errors");
    assert.equal(
      result.parts.find((part) => part.kind === "errors")?.tone,
      "warning",
    );
  }
  const degraded = health({
    statuses: ["Healthy"],
    requests: 200,
    errors: 12,
    range,
  });
  assert.equal(
    degraded.parts.find((part) => part.kind === "errors")?.tone,
    "down",
  );
});

test("checks healthy counts idle as fine and leaves out checks with no heartbeat", () => {
  const point = (
    healthy: number,
    idle: number,
    unknown: number,
    other = 0,
  ) => ({
    samples: healthy + idle + unknown + other,
    healthy,
    idle,
    unknown,
  });
  // Only unknown and idle: nothing failed, so it is not "0% healthy".
  assert.deepEqual(checkShare([point(0, 4, 6)]), {
    fine: 4,
    reported: 4,
    percent: 100,
  });
  // Nothing reported a status: no figure at all.
  assert.equal(checkShare([point(0, 0, 5)]).percent, null);
  assert.equal(checkShare([]).percent, null);
  // One degraded check out of four reported; unknown checks don't count.
  assert.equal(checkShare([point(2, 1, 3, 1)]).percent, 75);
});

test("services with a problem come first, the others stay in their order", () => {
  const services = [
    "Healthy",
    "Unknown",
    "Idle",
    "Down",
    "Degraded",
    "Down",
  ].map((status, index) => ({ status, index }));
  assert.deepEqual(
    problemsFirst(services).map((service) => service.index),
    [3, 5, 4, 1, 0, 2],
  );
  assert.equal(services[0].index, 0);
});
