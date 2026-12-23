// Unit tests for the T6v2 decision rules (pre-registration v5). Run: npm run test:bench
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  analyseCase,
  analyseRun,
  boundGate,
  budgetFor,
  calibrate,
  calibrationCheck,
  aaHalfWidths,
  addedCpuPerSecond,
  deriveIoLeg,
  GO_READING_IO_LATENCY,
  goReadingIoLatency,
  ioLatencyGate,
  ioLegFor,
  noiseFloorLegFor,
  latencyGate,
  latencyResolvable,
  latencyUnbiased,
  mulberry32,
  operationsPerRequest,
  pairInterval,
  planFor,
  pooledPercentile,
  quantile,
  ratioInterval,
  renderMarkdown,
  rssGate,
  spanAccounting,
  spansGenerated,
  tQuantile,
  worst,
} from "./analysis.mjs";
import { effectiveDeadlineSeconds, parseRunOptions } from "./options.mjs";

const prereg = JSON.parse(
  readFileSync(new URL("./preregistration.json", import.meta.url), "utf8"),
);
const ci = { confidence: 0.95 };

test("PRNG is deterministic and in [0,1)", () => {
  const a = mulberry32(42),
    b = mulberry32(42);
  for (let i = 0; i < 1000; i++) {
    const x = a();
    assert.equal(x, b());
    assert.ok(x >= 0 && x < 1);
  }
  assert.notEqual(mulberry32(1)(), mulberry32(2)());
});

test("quantile uses linear interpolation", () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([4, 1, 3, 2], 0), 1);
  assert.equal(quantile([4, 1, 3, 2], 1), 4);
  assert.ok(Math.abs(quantile([0, 10], 0.95) - 9.5) < 1e-12);
  assert.throws(() => quantile([], 0.5));
  assert.throws(() => quantile([1], 1.5));
});

test("t quantiles match published tables", () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 5e-6, `${a} vs ${b}`);
  close(tQuantile(0.975, 1), 12.706205);
  close(tQuantile(0.975, 9), 2.262157);
  close(tQuantile(0.975, 19), 2.093024);
  close(tQuantile(0.975, 1000), 1.962339);
  close(tQuantile(0.95, 4), 2.131847);
  close(tQuantile(0.025, 9), -2.262157);
});

test("pair interval is the t interval over pair means", () => {
  // Pair means 1, 2, 3: mean 2, sd 1, half-width t(0.975, 2) / sqrt(3).
  const r = pairInterval([[1, 1], [2, 2, 2], [3]], ci);
  const half = 4.302653 / Math.sqrt(3);
  assert.ok(Math.abs(r.estimate - 2) < 1e-12);
  assert.ok(Math.abs(r.upper - (2 + half)) < 1e-5);
  assert.ok(Math.abs(r.lower - (2 - half)) < 1e-5);
  assert.equal(r.groups, 3);
  assert.equal(r.n, 6);
});

test("intervals reject bad input", () => {
  assert.throws(() => pairInterval([[1, 2, 3]], ci), /2 process pairs/);
  assert.throws(() => pairInterval([[1], [NaN]], ci));
  assert.throws(() => ratioInterval([[1], [0]], ci));
  assert.throws(() => ratioInterval([[1], [-1]], ci));
  assert.throws(() => ratioInterval([[1], [Infinity]], ci));
});

test("a bias that belongs to one process pair widens the interval", () => {
  const noise = (i) => Math.sin(i * 12.9898) * 0.005;
  const offset = (g) => (g % 2 ? 0.03 : -0.03);
  const make = (pairOffset) =>
    Array.from({ length: 6 }, (_, g) =>
      Array.from({ length: 12 }, (_, i) => 1 + pairOffset(g) + noise(g * 12 + i)),
    );
  const steady = ratioInterval(make(() => 0), ci);
  const biased = ratioInterval(make(offset), ci);
  assert.ok(biased.upper - biased.lower > 5 * (steady.upper - steady.lower));
});

test("geometric mean of ratios is symmetric", () => {
  const r = ratioInterval([[2, 0.5], [2, 0.5]], ci);
  assert.ok(Math.abs(r.estimate - 1) < 1e-12);
});

function normal(random) {
  // Box-Muller.
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

for (const [name, pairSd, roundSd] of [
  ["pair-to-pair variation dominates", 0.03, 0.005],
  ["round-to-round variation dominates", 0.002, 0.03],
]) {
  test(`95 % interval covers the true ratio about 95 % of the time when ${name}`, () => {
    const random = mulberry32(99);
    const truth = 0.05;
    const simulations = 4000;
    let covered = 0;
    for (let s = 0; s < simulations; s++) {
      const groups = Array.from({ length: prereg.segments }, () => {
        const pair = truth + pairSd * normal(random);
        return Array.from({ length: prereg.roundsPerSegment }, () =>
          Math.exp(pair + roundSd * normal(random)),
        );
      });
      const r = ratioInterval(groups, ci);
      if (r.lower <= Math.exp(truth) && Math.exp(truth) <= r.upper) covered++;
    }
    const coverage = covered / simulations;
    // Binomial sd at 4000 draws is 0.34 %; allow about 3 sd.
    assert.ok(coverage > 0.94 && coverage < 0.96, `coverage ${coverage}`);
  });
}

test("added CPU per second: treatment minus baseline per second of wall time, over pairs", () => {
  // A fixed 3200 µs/s cost (idle event-loop monitor) at ~50 req/s over 4 s rounds.
  const round = (segment, extra) => ({
    segment,
    baseline: { cpuUs: 400000, wallMs: 4000 },
    treatment: { cpuUs: 400000 + 4 * (3200 + extra), wallMs: 4000 },
  });
  const measured = [0, 1, 2, 3].flatMap((segment) => [round(segment, segment - 1.5), round(segment, segment - 1.5)]);
  const added = addedCpuPerSecond(measured, { confidence: 0.95 });
  assert.ok(Math.abs(added.estimate - 3200) < 1e-6);
  assert.equal(added.groups, 4);
  assert.ok(added.lower < 3200 && added.upper > 3200);
  // The window is the longer arm's wall time (both arms' CPU is read over it).
  const uneven = [0, 1].map((segment) => ({
    segment,
    baseline: { cpuUs: 1000, wallMs: 1000 },
    treatment: { cpuUs: 3000, wallMs: 2000 },
  }));
  assert.ok(Math.abs(addedCpuPerSecond(uneven, { confidence: 0.95 }).estimate - 1000) < 1e-6);
  // No wall time: not reported.
  assert.equal(addedCpuPerSecond([{ segment: 0, baseline: { cpuUs: 1 }, treatment: { cpuUs: 2 } }], { confidence: 0.95 }), null);
  assert.equal(addedCpuPerSecond([], { confidence: 0.95 }), null);
});

test("latency gate passes on ratio or absolute bound, fails only when both exceed", () => {
  const limits = { maxRatio: 1.05, maxAddedMs: 1 };
  const r = (lower, upper) => ({ lower, upper });
  assert.equal(latencyGate(r(1, 1.04), r(2, 3), limits), "PASS");
  assert.equal(latencyGate(r(1.2, 1.3), r(0.2, 0.9), limits), "PASS");
  assert.equal(latencyGate(r(1.2, 1.3), r(1.2, 1.5), limits), "FAIL");
  assert.equal(latencyGate(r(1.2, 1.3), r(0.8, 1.5), limits), "INCONCLUSIVE");
  assert.equal(latencyGate(r(1.0, 1.3), r(1.2, 1.5), limits), "INCONCLUSIVE");
});

test("worst verdict ordering", () => {
  assert.equal(worst([]), "PASS");
  assert.equal(worst(["PASS", "INCONCLUSIVE"]), "INCONCLUSIVE");
  assert.equal(worst(["INCONCLUSIVE", "FAIL", "PASS"]), "FAIL");
});

test("calibration needs both a tight and an unbiased A/A", () => {
  const rule = { maxHalfWidth: 0.02, maxBias: 0.02 };
  assert.equal(calibrationCheck({ estimate: 1, lower: 0.99, upper: 1.01 }, rule).valid, true);
  assert.equal(calibrationCheck({ estimate: 1, lower: 0.97, upper: 1.03 }, rule).valid, false);
  assert.equal(calibrationCheck({ estimate: 1.03, lower: 1.02, upper: 1.04 }, rule).valid, false);
});

test("per-operation budgets belong to the profile: metrics 1.5 µs, tracing at 0.1 3.0 µs, whatever the collector", () => {
  for (const collector of ["healthy", "down", "unresponsive"]) {
    assert.equal(budgetFor(prereg, { profile: "metrics", collector }), 1.5, collector);
    assert.equal(budgetFor(prereg, { profile: "tracing", collector }), 3.0, collector);
  }
  assert.equal(prereg.budgets.cpuPerOperationUs.tracing, 2 * prereg.budgets.cpuPerOperationUs.metrics);
  assert.throws(() => budgetFor(prereg, { profile: "otel-metrics", collector: "healthy" }), /no per-operation/);
  // Every metrics case and every tracing case at sample rate 0.1 is gated per operation.
  for (const c of prereg.cases.filter((c) => c.workload === "memory" && c.role === "gate" && c.cpu !== "comparator"))
    assert.equal(c.cpu, c.sampleRate === 1 ? "reported" : "per-operation", c.id);
});

test("bound gate edges (per-operation and comparator gates)", () => {
  const i = (lower, upper) => ({ lower, upper });
  assert.equal(boundGate(i(1.0, 1.5), 1.5), "PASS");
  assert.equal(boundGate(i(1.0, 1.5001), 1.5), "INCONCLUSIVE");
  assert.equal(boundGate(i(1.5, 1.8), 1.5), "INCONCLUSIVE");
  assert.equal(boundGate(i(1.5001, 1.8), 1.5), "FAIL");
  assert.equal(boundGate(i(0.9, 1.0), 1.0), "PASS");
  assert.equal(boundGate(i(0.99, 1.01), 1.0), "INCONCLUSIVE");
  assert.equal(boundGate(i(1.0001, 1.2), 1.0), "FAIL");
});

test("operations per request come from the pre-registered mix and workload", () => {
  const { perRoute, mean } = operationsPerRequest(prereg);
  assert.deepEqual(perRoute, { read: 11, write: 51, outbound: 4 });
  // 0.5 x (10 + 1) + 0.4 x (50 + 1) + 0.1 x (2 + 1 + 1): queries + wrapper + outbound span.
  assert.ok(Math.abs(mean - 26.3) < 1e-9, String(mean));
  const changed = structuredClone(prereg);
  changed.workload.writeQueries = 30;
  changed.routeMix = { read: 0.6, write: 0.3, outbound: 0.1 };
  assert.ok(Math.abs(operationsPerRequest(changed).mean - (0.6 * 11 + 0.3 * 31 + 0.1 * 4)) < 1e-9);
});

test("latency resolvability: the A/A interval must lie within plus or minus the limit", () => {
  const i = (lower, upper) => ({ lower, upper, estimate: (lower + upper) / 2 });
  assert.equal(latencyResolvable(i(-0.25, 0.25), 0.25), true);
  assert.equal(latencyResolvable(i(-0.1, 0.2), 0.25), true);
  assert.equal(latencyResolvable(i(-0.2501, 0.1), 0.25), false);
  assert.equal(latencyResolvable(i(-0.1, 0.2501), 0.25), false);
  assert.equal(latencyResolvable(undefined, 0.25), false);
  const limits = prereg.budgets.ioLatency;
  const r = (lower, upper) => ({ lower, upper });
  assert.equal(ioLatencyGate(r(1, 1.04), r(0.1, 0.2), limits, true), "PASS");
  assert.equal(ioLatencyGate(r(1, 1.04), r(0.1, 0.2), limits, false), "INCONCLUSIVE");
  assert.equal(ioLatencyGate(r(1.2, 1.3), r(1.1, 1.5), limits, true), "FAIL");
  assert.equal(ioLatencyGate(r(1.2, 1.3), r(1.1, 1.5), limits, false), "INCONCLUSIVE");
  // limits.maxAddedMs is 0.25 ms (restored).
  assert.equal(ioLatencyGate(r(1.2, 1.3), r(0.05, 0.2), limits, true), "PASS");
  assert.equal(ioLatencyGate(r(1.2, 1.3), r(0.05, 0.3), limits, true), "INCONCLUSIVE");
  assert.equal(ioLatencyGate(r(1.2, 1.3), r(0.3, 0.9), limits, true), "FAIL");
});

test("the registered noise-floor rule: K = 3 A/A runs per load, candidates 0.25 / 0.5 / 1.0 / 2.0 ms, margin 0.7", () => {
  const rule = prereg.budgets.ioLatency.calibrationRule;
  assert.equal(rule.runsPerLoad, 3);
  assert.deepEqual(rule.candidatesMs, [0.25, 0.5, 1, 2]);
  assert.equal(rule.marginFactor, 0.7);
  assert.deepEqual(rule.aaCases, { "io-10": "aa-io-10", "io-50": "aa-io-50" });
  for (const [id, aaId] of Object.entries(rule.aaCases)) {
    const spec = prereg.cases.find((c) => c.id === id);
    assert.equal(spec.aa, aaId);
    assert.equal(spec.latency, "io");
  }
  // The gate is 0.25 ms; the rule's leg is informational.
  assert.equal(prereg.budgets.ioLatency.maxAddedMs, 0.25);
});

test("noise-floor rule: the smallest candidate leg whose 0.7 x covers every route's largest A/A half-width", () => {
  const rule = prereg.budgets.ioLatency.calibrationRule;
  const routes = prereg.routes;
  const runs = (read, write, outbound) => [0, 1, 2].map((k) => ({
    read: read[k],
    write: write[k],
    outbound: outbound[k],
  }));
  const same = (v) => [v, v, v];
  // 0.25 ms stays when it qualifies (0.7 x 0.25 = 0.175).
  let d = deriveIoLeg(runs(same(0.1), same(0.17), same(0.05)), rule, routes);
  assert.deepEqual(d, { noiseFloorMs: { read: 0.1, write: 0.17, outbound: 0.05 }, legMs: 0.25, status: "leg" });
  // The noise floor is the largest of the K half-widths, route by route.
  d = deriveIoLeg(runs([0.1, 0.12, 0.11], [0.2, 0.56, 0.3], [0.05, 0.19, 0.1]), rule, routes);
  assert.deepEqual(d.noiseFloorMs, { read: 0.12, write: 0.56, outbound: 0.19 });
  assert.equal(d.legMs, 1);
  assert.equal(d.status, "leg");
  // One route decides for the load; edges are inclusive (<= 0.7 x leg).
  assert.equal(deriveIoLeg(runs(same(0.1), same(0.3), same(0.05)), rule, routes).legMs, 0.5);
  assert.equal(deriveIoLeg(runs(same(0.1), same(0.35), same(0.05)), rule, routes).legMs, 0.5);
  assert.equal(deriveIoLeg(runs(same(0.1), same(0.351), same(0.05)), rule, routes).legMs, 1);
  assert.equal(deriveIoLeg(runs(same(0.1), same(0.7), same(0.05)), rule, routes).legMs, 1);
  assert.equal(deriveIoLeg(runs(same(0.1), same(1.4), same(0.05)), rule, routes).legMs, 2);
  // Nothing up to 2.0 ms qualifies: no noise-floor leg.
  d = deriveIoLeg(runs(same(0.1), [0.5, 1.41, 0.9], same(0.05)), rule, routes);
  assert.deepEqual(d, { noiseFloorMs: { read: 0.1, write: 1.41, outbound: 0.05 }, legMs: null, status: "none" });
  // A missing or unusable half-width never qualifies.
  d = deriveIoLeg(runs(same(0.1), [0.1, NaN, 0.1], same(0.05)), rule, routes);
  assert.equal(d.noiseFloorMs.write, Infinity);
  assert.equal(d.status, "none");
  assert.equal(deriveIoLeg(runs(same(0.1), same(0.1), [0.1, undefined, 0.1]), rule, routes).status, "none");
  // Exactly K runs.
  assert.throws(() => deriveIoLeg(runs(same(0.1), same(0.1), same(0.1)).slice(0, 2), rule, routes), /exactly 3/);
  assert.throws(() => deriveIoLeg([...runs(same(0.1), same(0.1), same(0.1)), { read: 0, write: 0, outbound: 0 }], rule, routes), /exactly 3/);
});

test("A/A half-widths are (upper - lower) / 2 of added p95 per route", () => {
  const i = (lower, upper) => ({ lower, upper, estimate: (lower + upper) / 2 });
  const analysed = { latency: { read: { p95AddedMs: i(-0.1, 0.3) }, write: { p95AddedMs: i(-1, 1) } } };
  const widths = aaHalfWidths(analysed, prereg.routes);
  assert.ok(Math.abs(widths.read - 0.2) < 1e-12);
  assert.equal(widths.write, 1);
  assert.ok(Number.isNaN(widths.outbound));
});

test("span accounting proves silent loss only when the SDK reports nothing", () => {
  const base = { generated: 1000, accepted: 990, buffered: 4, budgetDropped: 6, rejected: 0, rejectedByReason: {}, dropped: 0, pendingPackets: 0, rateIsOne: true };
  assert.equal(spanAccounting(base).verdict, "PASS");
  assert.equal(spanAccounting({ ...base, accepted: 980 }).verdict, "FAIL");
  assert.equal(spanAccounting({ ...base, accepted: 980 }).unaccounted, 10);
  assert.equal(spanAccounting({ ...base, accepted: 995 }).verdict, "FAIL");
  assert.equal(spanAccounting({ ...base, accepted: 980, dropped: 1 }).verdict, "INCONCLUSIVE");
  assert.equal(spanAccounting({ ...base, accepted: 980, pendingPackets: 2 }).verdict, "INCONCLUSIVE");
  assert.equal(spanAccounting({ ...base, rateIsOne: false }).verdict, "INCONCLUSIVE");
  assert.equal(spanAccounting({ ...base, accepted: undefined }).verdict, "INCONCLUSIVE");
  assert.equal(spanAccounting({ ...base, rejected: undefined }).verdict, "INCONCLUSIVE");
});

test("spans the collector rejected one by one are reported, not lost", () => {
  const base = { generated: 1000, accepted: 990, buffered: 4, budgetDropped: 6, rejected: 0, rejectedByReason: {}, dropped: 0, pendingPackets: 0, rateIsOne: true };
  // 25 spans refused by the collector for the per-trace limit, reported in stats().rejectedSpans and by reason by the collector.
  const rejected = spanAccounting({ ...base, accepted: 965, rejected: 25, rejectedByReason: { trace_span_limit: 25 } });
  assert.equal(rejected.verdict, "PASS");
  assert.equal(rejected.unaccounted, 0);
  // A real shortfall with nothing reported (no rejection, drop or pending packet) still FAILs.
  const silent = spanAccounting({ ...base, accepted: 965, rejected: 0 });
  assert.equal(silent.verdict, "FAIL");
  assert.equal(silent.unaccounted, 25);
  // Rejections that do not cover the whole shortfall leave the rest silent.
  const partial = { ...base, accepted: 965, rejected: 20, rejectedByReason: { trace_span_limit: 15, trace_cycle_or_depth: 5 } };
  assert.equal(spanAccounting(partial).verdict, "FAIL");
  assert.equal(spanAccounting(partial).unaccounted, 5);
});

test("span_conflict rejections are unaccounted: they cannot offset silent loss (bias review)", () => {
  const base = { generated: 1000, accepted: 990, buffered: 4, budgetDropped: 6, rejected: 0, rejectedByReason: {}, dropped: 0, pendingPackets: 0, rateIsOne: true };
  // 25 spans missing; the collector rejected 25 as span_conflict (two spans with one id, or a double send).
  const conflict = spanAccounting({ ...base, accepted: 965, rejected: 25, rejectedByReason: { span_conflict: 25 } });
  assert.equal(conflict.verdict, "FAIL");
  assert.equal(conflict.unaccounted, 25);
  assert.equal(conflict.conflicts, 25);
  assert.match(conflict.detail, /span_conflict/);
  // Mixed: the per-trace-limit rejections count, the conflicts do not.
  const mixed = spanAccounting({ ...base, accepted: 965, rejected: 25, rejectedByReason: { span_conflict: 10, trace_span_limit: 15 } });
  assert.equal(mixed.verdict, "FAIL");
  assert.equal(mixed.unaccounted, 10);
  assert.equal(mixed.accountedRejected, 15);
  // The same span sent twice: one copy stored, the repeat rejected as a conflict. Nothing is missing.
  const resent = spanAccounting({ ...base, rejected: 3, rejectedByReason: { span_conflict: 3 } });
  assert.equal(resent.verdict, "PASS");
  assert.equal(resent.unaccounted, 0);
  // With SDK drops reported, missing spans stay INCONCLUSIVE, conflicts or not.
  assert.equal(spanAccounting({ ...base, accepted: 965, rejected: 25, rejectedByReason: { span_conflict: 25 }, dropped: 2 }).verdict, "INCONCLUSIVE");
});

test("rejected spans without the collector's reasons, or disagreeing totals, are INCONCLUSIVE", () => {
  const base = { generated: 1000, accepted: 965, buffered: 4, budgetDropped: 6, rejected: 25, dropped: 0, pendingPackets: 0, rateIsOne: true };
  for (const rejectedByReason of [undefined, null]) {
    const r = spanAccounting({ ...base, rejectedByReason });
    assert.equal(r.verdict, "INCONCLUSIVE");
    assert.match(r.detail, /reasons are missing/);
  }
  // No rejection reported by the SDK: missing reasons mean none.
  assert.equal(spanAccounting({ ...base, accepted: 990, rejected: 0, rejectedByReason: undefined }).verdict, "PASS");
  // The identity closes on the collector's counts, but the SDK counted another total.
  const mismatch = spanAccounting({ ...base, rejected: 30, rejectedByReason: { trace_span_limit: 25 } });
  assert.equal(mismatch.verdict, "INCONCLUSIVE");
  assert.match(mismatch.detail, /SDK reports 30/);
  assert.equal(spanAccounting({ ...base, rejectedByReason: { trace_span_limit: -1 } }).verdict, "INCONCLUSIVE");
});

test("peak RSS gate uses the worst pair", () => {
  const MiB = 2 ** 20;
  const pair = (b, t) => ({ maxRssBytes: { baseline: b * MiB, treatment: t * MiB } });
  assert.equal(rssGate([pair(100, 150), pair(100, 164)], 64).verdict, "PASS");
  assert.equal(rssGate([pair(100, 150), pair(100, 164.5)], 64).verdict, "FAIL");
  assert.equal(rssGate([pair(100, 150), {}], 64).verdict, "INCONCLUSIVE");
  assert.equal(rssGate([], 64).verdict, "INCONCLUSIVE");
});

// ---- synthetic duet data, following the pre-registered plan -------------------
const specs = Object.fromEntries(prereg.cases.map((c) => [c.id, c]));
const aa = specs.aa;
const metrics = specs["metrics-healthy"];
const comparator = specs["pulserill-vs-otel"];
const stress = specs["tracing-stress"];
const operations = operationsPerRequest(prereg).mean;
const BASE_US = 200;

/**
 * Rounds of one case. `addUs` adds CPU µs per request to the treatment,
 * `cpuFactor` scales it; `pairLatencySd` adds a per-pair latency offset to
 * the treatment (an A/A that cannot resolve small latency effects).
 */
function rounds({
  testCase = metrics,
  cpuFactor = 1,
  addUs = 0,
  latencyAddMs = 0,
  pairLatencySd = 0,
  segments = planFor(prereg, testCase).segments,
  warmup = planFor(prereg, testCase).warmupRoundsPerSegment,
  measured = planFor(prereg, testCase).roundsPerSegment,
  requests = planFor(prereg, testCase).requestsPerRound,
  treatmentErrors = 0,
  baselineErrors = 0,
  seed = 1,
} = {}) {
  const random = mulberry32(seed);
  const out = [];
  let index = 0;
  const counts = { read: requests / 2, write: (requests * 2) / 5, outbound: requests / 10 };
  for (let segment = 0; segment < segments; segment++) {
    const pairOffset = pairLatencySd * (segment % 2 ? 1 : -1) * (1 + segment / segments);
    for (let r = 0; r < warmup + measured; r++, index++) {
      const jitter = () => 1 + (random() - 0.5) * 0.01;
      const route = (name, base, add) => ({
        count: counts[name],
        p50: base,
        p95: base + add,
        p99: base + add,
        max: base + add,
        // Real-I/O rounds carry every request's latency; here all at the round's p95.
        ...(testCase.workload === "io" ? { samplesMs: Array(counts[name]).fill(base + add) } : {}),
      });
      const arm = (factor, add, addMs, errors) => ({
        cpuUs: (BASE_US * factor + add) * requests * jitter(),
        requests: requests - errors,
        errors,
        rssBytes: 1,
        latency: {
          read: route("read", 1 * jitter(), addMs),
          write: route("write", 4 * jitter(), addMs),
          outbound: route("outbound", 2 * jitter(), addMs),
        },
      });
      const first = r === warmup && segment === 0;
      out.push({
        index,
        segment,
        warmup: r < warmup,
        baseline: arm(1, 0, 0, first ? baselineErrors : 0),
        treatment: arm(cpuFactor, addUs, latencyAddMs + pairOffset, first ? treatmentErrors : 0),
      });
    }
  }
  return out;
}

/** Healthy per-pair stress data: every generated span stored by the collector. */
function stressEntry(data, { addRssMiB = 10, dropped = 0, pending = 0, lose = 0, rejected = 0, reasons } = {}) {
  const segments = [...new Set(data.map((round) => round.segment))];
  return {
    effectiveSampleRate: 1,
    sdk: segments.map(() => ({ dropped, pending, spans: 0, traceBudgetDropped: 0, rejectedSpans: rejected, flushFailures: 0, shutdown: { state: "drained" } })),
    pairs: segments.map((segment) => ({
      maxRssBytes: { baseline: 100 * 2 ** 20, treatment: (100 + addRssMiB) * 2 ** 20 },
      sampling: { ordinaryRate: 1, appliedRate: 1 },
      acceptedSpans: spansGenerated(prereg, data.filter((round) => round.segment === segment)) - lose - rejected,
      rejectReasons: reasons ?? (rejected ? { trace_span_limit: rejected } : {}),
    })),
  };
}

/** Rounds for case `c` of a synthetic run where every gate passes unless overridden. */
function caseRounds(c, i, { aaFactor, perOpUs, otelRatio, ioAaPairSd, segmentsFor }) {
  const segments = segmentsFor(c);
  if (c.role === "aa") return rounds({ testCase: c, cpuFactor: aaFactor, segments, seed: i + 1 });
  if (c.role === "aa-io") return rounds({ testCase: c, pairLatencySd: ioAaPairSd, segments, seed: i + 1 });
  if (c.cpu === "comparator") return rounds({ testCase: c, cpuFactor: otelRatio, segments, seed: i + 1 });
  return rounds({ testCase: c, addUs: perOpUs * operations, segments, seed: i + 1 });
}

function run({
  aaFactor = 1,
  cases = prereg.cases,
  perOpUs = 1.0,
  otelRatio = 0.9,
  ioAaPairSd = 0,
  segmentsFor = (c) => planFor(prereg, c).segments,
} = {}) {
  return {
    preregistration: prereg,
    counted: true,
    notCountedBecause: [],
    environment: { pinned: true, commit: "abc123", deadlineSeconds: 1200, node: "v24", cpuModel: "cpu", logicalCpus: 4, perf: "unavailable" },
    startedAt: "2026-12-11T00:00:00Z",
    durationMs: 1,
    cases: cases.map((c, i) => {
      const data = caseRounds(c, i, { aaFactor, perOpUs, otelRatio, ioAaPairSd, segmentsFor });
      return { case: c, rounds: data, sdk: [], ...(c.correctness ? stressEntry(data) : {}) };
    }),
  };
}
const entryOf = (raw, id) => raw.cases.find((e) => e.case.id === id);
const caseOf = (result, id) => result.cases.find((c) => c.id === id);
const retried = () => {
  const multiplier = prereg.calibration.retrySegmentsMultiplier;
  const raw = run({
    aaFactor: 1.04,
    // The first (invalid) A/A keeps its pairs; every case after the retry follows its plan's scaleOnRetry.
    segmentsFor: (c) =>
      planFor(prereg, c).segments * (c.role !== "aa" && planFor(prereg, c).scaleOnRetry ? multiplier : 1),
  });
  raw.cases.splice(1, 0, {
    case: aa,
    rounds: rounds({ testCase: aa, segments: prereg.segments * multiplier, seed: 50 }),
    sdk: [],
  });
  return raw;
};

test("per-operation gate: 1.0 µs per operation passes, 2.0 µs fails, and µs per operation is µs per request / 26.3", () => {
  const passed = analyseCase(prereg, metrics, rounds({ addUs: 1.0 * operations }), prereg.segments);
  assert.equal(passed.verdict, "PASS");
  assert.ok(Math.abs(passed.addedCpuUsPerOperation.estimate - passed.addedCpuUsPerRequest.estimate / operations) < 1e-9);
  assert.ok(Math.abs(passed.addedCpuUsPerOperation.estimate - 1.0) < 0.05);
  const failed = analyseCase(prereg, metrics, rounds({ addUs: 2.0 * operations }), prereg.segments);
  assert.equal(failed.verdict, "FAIL");
  assert.equal(failed.gates.find((g) => g.gate === "cpu.per-operation").verdict, "FAIL");
  // Relative CPU is computed but never gated: +13 % passes at 1.0 µs per operation.
  assert.ok(passed.cpu.estimate > 1.1);
  assert.ok(!passed.gates.some((g) => g.gate === "cpu"));
});

test("collector-failure metrics cases use the metrics budget (1.5 µs), tracing ones the tracing budget (3.0 µs)", () => {
  for (const id of ["metrics-down", "metrics-unresponsive"]) {
    const spec = specs[id];
    const result = analyseCase(prereg, spec, rounds({ testCase: spec, addUs: 2.0 * operations }), prereg.segments);
    assert.equal(result.gates.find((g) => g.gate === "cpu.per-operation").budget, 1.5, id);
    assert.equal(result.verdict, "FAIL", id);
  }
  for (const id of ["tracing-down", "tracing-unresponsive"]) {
    const spec = specs[id];
    const passed = analyseCase(prereg, spec, rounds({ testCase: spec, addUs: 2.0 * operations }), prereg.segments);
    assert.equal(passed.gates.find((g) => g.gate === "cpu.per-operation").budget, 3.0, id);
    assert.equal(passed.verdict, "PASS", id);
    assert.equal(analyseCase(prereg, spec, rounds({ testCase: spec, addUs: 3.5 * operations }), prereg.segments).verdict, "FAIL", id);
  }
});

test("tracing-healthy gates CPU at 3.0 µs per operation and keeps the latency gates", () => {
  const tracing = specs["tracing-healthy"];
  const passed = analyseCase(prereg, tracing, rounds({ testCase: tracing, addUs: 2.5 * operations }), prereg.segments);
  assert.equal(passed.gates.find((g) => g.gate === "cpu.per-operation").budget, 3.0);
  assert.equal(passed.verdict, "PASS");
  const failed = analyseCase(prereg, tracing, rounds({ testCase: tracing, addUs: 5 * operations }), prereg.segments);
  assert.equal(failed.gates.find((g) => g.gate === "cpu.per-operation").verdict, "FAIL");
  assert.ok(failed.addedCpuUsPerOperation.estimate > 4.5);
  assert.ok(passed.gates.some((g) => g.gate === "latency.write"));
  const slow = analyseCase(prereg, tracing, rounds({ testCase: tracing, latencyAddMs: 2 }), prereg.segments);
  assert.equal(slow.verdict, "FAIL");
});

test("comparator gate: PulseRill must not cost more CPU than OpenTelemetry", () => {
  assert.equal(comparator.baseline, "otel-metrics");
  const cheaper = analyseCase(prereg, comparator, rounds({ testCase: comparator, cpuFactor: 0.9 }), prereg.segments);
  assert.equal(cheaper.verdict, "PASS");
  const dearer = analyseCase(prereg, comparator, rounds({ testCase: comparator, cpuFactor: 1.1 }), prereg.segments);
  assert.equal(dearer.verdict, "FAIL");
  assert.equal(dearer.gates.find((g) => g.gate === "cpu.comparator").verdict, "FAIL");
  const equal = analyseCase(prereg, comparator, rounds({ testCase: comparator, cpuFactor: 1.0 }), prereg.segments);
  assert.equal(equal.verdict, "INCONCLUSIVE");
  // Latency is reported there, not gated.
  const slow = analyseCase(prereg, comparator, rounds({ testCase: comparator, cpuFactor: 0.9, latencyAddMs: 2 }), prereg.segments);
  assert.equal(slow.verdict, "PASS");
  assert.ok(slow.latency.write.p95AddedMs.estimate > 1.9);
});

test("warm-up rounds never count", () => {
  const data = rounds({ addUs: 1.0 * operations });
  for (const round of data) if (round.warmup) round.treatment.cpuUs *= 10;
  assert.equal(analyseCase(prereg, metrics, data, prereg.segments).verdict, "PASS");
});

test("added latency fails the in-memory latency gate only when large in both terms", () => {
  const slow = analyseCase(prereg, metrics, rounds({ latencyAddMs: 2 }), prereg.segments);
  assert.equal(slow.gates.find((g) => g.gate === "latency.read").verdict, "FAIL");
  const small = analyseCase(prereg, metrics, rounds({ latencyAddMs: 0.3 }), prereg.segments);
  assert.equal(small.gates.find((g) => g.gate === "latency.write").verdict, "PASS");
});

test("requests failing only with the SDK on are a FAIL", () => {
  const result = analyseCase(prereg, metrics, rounds({ treatmentErrors: 3 }), prereg.segments);
  assert.equal(result.verdict, "FAIL");
  assert.ok(result.gates.some((g) => g.gate === "business-errors"));
});

test("any departure from the planned pairs, rounds or requests is INCONCLUSIVE", () => {
  const variants = {
    "fewer pairs": rounds({ segments: 3 }),
    "one measured round per pair": rounds({ measured: 1 }),
    "no warm-up": rounds({ warmup: 0 }),
    "fewer requests": rounds().map((round) => ({
      ...round,
      baseline: { ...round.baseline, requests: 10 },
    })),
  };
  for (const [name, data] of Object.entries(variants)) {
    const result = analyseCase(prereg, metrics, data, prereg.segments);
    assert.equal(result.verdict, "INCONCLUSIVE", name);
    assert.ok(result.problems.length, name);
  }
});

test("new cases are checked against their own plan", () => {
  for (const id of ["aa-io-10", "io-50", "tracing-stress"]) {
    const spec = specs[id];
    const plan = planFor(prereg, spec);
    assert.ok(plan.segments >= 2, id);
    assert.equal(plan.scaleOnRetry, false, id);
    const matching = analyseCase(prereg, spec, rounds({ testCase: spec }), plan.segments);
    assert.deepEqual(matching.departures, [], id);
    const defaultPlan = analyseCase(
      prereg,
      spec,
      rounds({ testCase: spec, segments: prereg.segments, measured: prereg.roundsPerSegment, requests: prereg.requestsPerRound }),
      plan.segments,
    );
    assert.ok(defaultPlan.departures.length, `${id} with the in-memory plan`);
  }
});

test("a case without usable rounds is INCONCLUSIVE", () => {
  const data = rounds();
  for (const round of data) round.baseline.cpuUs = 0;
  assert.equal(analyseCase(prereg, metrics, data, prereg.segments).verdict, "INCONCLUSIVE");
});

test("an A/A without a CPU interval is an invalid calibration, not a crash", () => {
  const { check } = calibrate(prereg, aa, rounds({ testCase: aa, segments: 1 }), prereg.segments);
  const raw = run();
  raw.cases[0].rounds = rounds({ testCase: aa, segments: 1 });
  assert.equal(analyseRun(raw).verdict, "INCONCLUSIVE");
  assert.equal(check.valid, false);
  assert.equal(calibrationCheck(undefined, prereg.calibration).valid, false);
});

test("the 2 % A/A limits: just inside is valid, just outside is not", () => {
  const rule = prereg.calibration;
  assert.equal(calibrationCheck({ estimate: 1, lower: 0.9801, upper: 1.0199 }, rule).valid, true);
  assert.equal(calibrationCheck({ estimate: 1.0199, lower: 1.0, upper: 1.0398 }, rule).valid, true);
  assert.equal(calibrationCheck({ estimate: 1, lower: 0.979, upper: 1.021 }, rule).valid, false);
  assert.equal(calibrationCheck({ estimate: 1.021, lower: 1.01, upper: 1.03 }, rule).valid, false);
});

test("the v5 plan check accepts a run that follows the pre-registration", () => {
  const raw = run();
  const first = analyseRun(JSON.parse(JSON.stringify(raw)), { committedPreregistration: prereg });
  const second = analyseRun(JSON.parse(JSON.stringify(raw)), { committedPreregistration: prereg });
  assert.deepEqual(first, second);
  assert.deepEqual(first.reasons, []);
  assert.equal(first.verdict, "PASS");
  assert.equal(first.cases.length, prereg.cases.length - 1);
  assert.match(renderMarkdown(raw, first), /T6v2 overhead benchmark: PASS/);
  assert.match(renderMarkdown(raw, first), /Instrumented operations per request: 26\.3/);
});

test("the v5 real-I/O plan: io-10 and io-50 latency \"io\", original gate 0.25 ms (restored), each A/A as large as its case", () => {
  assert.equal(prereg.budgets.ioLatency.maxAddedMs, 0.25);
  assert.equal(prereg.budgets.ioLatency.maxRatio, 1.05);
  assert.equal(specs["io-10"].latency, "io");
  assert.equal(specs["io-50"].latency, "io");
  for (const [aaId, id] of [["aa-io-10", "io-10"], ["aa-io-50", "io-50"]]) {
    assert.deepEqual(planFor(prereg, specs[aaId]), planFor(prereg, specs[id]), id);
    assert.equal(specs[id].aa, aaId);
    assert.equal(planFor(prereg, specs[id]).scaleOnRetry, false, id);
  }
  assert.equal(planFor(prereg, specs["io-10"]).segments, 10);
});

test("both real-I/O loads are gated at 0.25 ms; the registered noise-floor legs (io-10 1.0 ms, io-50 none) are informational", () => {
  for (const id of ["io-10", "io-50"]) assert.equal(ioLegFor(prereg, specs[id]).legMs, 0.25, id);
  const io10 = noiseFloorLegFor(prereg, specs["io-10"]);
  assert.equal(io10.status, "leg");
  assert.equal(io10.legMs, 1);
  assert.deepEqual(ioLegFor(prereg, specs["io-10"]).noiseFloor, io10);
  const io50 = noiseFloorLegFor(prereg, specs["io-50"]);
  assert.equal(io50.status, "none");
  assert.equal(io50.legMs, null);
  // Recomputed from the registered per-run half-widths with the pure rule.
  const rule = prereg.budgets.ioLatency.calibrationRule;
  for (const id of ["io-10", "io-50"]) {
    const d = prereg.budgets.ioLatency.derived[id];
    const runs = [0, 1, 2].map((k) => Object.fromEntries(prereg.routes.map((r) => [r, d.halfWidthsMs[r][k]])));
    const again = deriveIoLeg(runs, rule, prereg.routes);
    assert.equal(again.legMs, d.legMs ?? null, id);
    assert.equal(again.status, d.status, id);
    assert.deepEqual(again.noiseFloorMs, d.noiseFloorMs, id);
    assert.equal(d.aa, specs[id].aa);
  }
});

test("a noise-floor leg that is missing, malformed or does not follow from its half-widths is shown as such and changes no verdict", () => {
  const variants = {
    missing: (p) => delete p.budgets.ioLatency.derived["io-10"],
    "no derived block": (p) => delete p.budgets.ioLatency.derived,
    "leg not from its half-widths": (p) => (p.budgets.ioLatency.derived["io-10"].legMs = 0.5),
    "status not from its half-widths": (p) => {
      p.budgets.ioLatency.derived["io-50"].status = "leg";
      p.budgets.ioLatency.derived["io-50"].legMs = 2;
    },
    "old vocabulary": (p) => (p.budgets.ioLatency.derived["io-10"].status = "gated"),
  };
  for (const [name, change] of Object.entries(variants)) {
    const changed = structuredClone(prereg);
    change(changed);
    const id = name === "status not from its half-widths" ? "io-50" : "io-10";
    assert.equal(noiseFloorLegFor(changed, specs[id]).status, "missing", name);
    assert.equal(ioLegFor(changed, specs[id]).legMs, 0.25, name);
    const result = analyseRun({ ...run(), preregistration: changed });
    const c = caseOf(result, id);
    const latency = c.gates.filter((g) => g.gate.startsWith("latency."));
    assert.equal(latency.length, 3, name);
    assert.ok(latency.every((g) => g.verdict === "PASS" && g.limitMs === 0.25), name);
    assert.equal(c.verdict, "PASS", name);
    assert.ok(prereg.routes.every((r) => c.latency[r].noiseFloorLeg.status === "missing"), name);
    assert.match(renderMarkdown({ ...run(), preregistration: changed }, result), /no usable noise-floor leg/, name);
  }
  // Without the noise-floor rule there is no noise-floor leg; the gate is the same.
  const before = structuredClone(prereg);
  delete before.budgets.ioLatency.calibrationRule;
  delete before.budgets.ioLatency.derived;
  assert.deepEqual(ioLegFor(before, specs["io-50"]), { legMs: 0.25, noiseFloor: null });
  const c = caseOf(analyseRun({ ...run(), preregistration: before }), "io-10");
  assert.equal(c.verdict, "PASS");
  assert.equal(c.latency.read.noiseFloorLeg, undefined);
});

test("the real-I/O latency gate cannot PASS when its A/A does not resolve 0.25 ms, on io-10 and io-50 alike", () => {
  const raw = run({ ioAaPairSd: 1.5 });
  const result = analyseRun(raw);
  for (const id of ["io-10", "io-50"]) {
    const c = caseOf(result, id);
    assert.equal(c.verdict, "INCONCLUSIVE", id);
    const latency = c.gates.filter((g) => g.gate.startsWith("latency."));
    assert.equal(latency.length, 3, id);
    assert.ok(latency.every((g) => g.verdict === "INCONCLUSIVE" && g.limitMs === 0.25), JSON.stringify(latency));
    // (The synthetic offsets push read and outbound latencies below 0, so this A/A has no result there.)
    assert.match(latency.find((g) => g.gate === "latency.write").detail, /does not resolve 0\.25 ms/, id);
  }
  const aaIo = caseOf(result, "aa-io-10");
  assert.equal(aaIo.latency.write.resolvesGate, false);
  assert.equal(aaIo.latency.write.resolvesNoiseFloorLeg, false);
  assert.ok(aaIo.latency.write.halfWidthMs > 1);
  // io-50 has no noise-floor leg (none up to 2 ms), so its A/A resolves none.
  assert.equal(caseOf(result, "aa-io-50").latency.write.resolvesNoiseFloorLeg, null);
  assert.equal(caseOf(result, "io-50").latency.write.noiseFloorLeg.status, "none");
  assert.equal(result.verdict, "INCONCLUSIVE");
  // An unresolved informational leg reads "undecided", never a verdict word, in any table cell.
  const markdown = renderMarkdown(raw, result);
  assert.match(markdown, /\| io-10 \| write \| [^\n]*\| INCONCLUSIVE \([^)]*\) \| 1 ms: undecided at noise-floor leg \(/);
  assert.doesNotMatch(markdown, /\| \d+(\.\d+)? ms: (PASS|FAIL|INCONCLUSIVE)\b/);
  const resolving = analyseRun(run());
  for (const aaId of ["aa-io-10", "aa-io-50"]) assert.equal(caseOf(resolving, aaId).latency.write.resolvesGate, true);
  assert.equal(caseOf(resolving, "aa-io-10").latency.write.resolvesNoiseFloorLeg, true);
  assert.equal(caseOf(resolving, "io-10").verdict, "PASS");
  assert.equal(caseOf(resolving, "io-50").verdict, "PASS");
  assert.equal(resolving.verdict, "PASS");
});

test("real-I/O latency: 0.25 ms decides, the noise-floor leg is evaluated beside it and decides nothing", () => {
  const raw = run();
  const spec = specs["io-10"];
  const verdicts = (c) =>
    prereg.routes.map((route) => [c.latency[route].gate.verdict, c.latency[route].noiseFloorLeg.verdict]);
  // 1.5 ms is above both limits and above 5 % on every route: FAIL on both.
  entryOf(raw, "io-10").rounds = rounds({ testCase: spec, latencyAddMs: 1.5 });
  let c = caseOf(analyseRun(raw), "io-10");
  assert.equal(c.verdict, "FAIL");
  assert.deepEqual(verdicts(c), Array(3).fill(["FAIL", "FAIL"]));
  // The informational leg is read as within / outside, never as a verdict.
  assert.match(renderMarkdown(raw, analyseRun(raw)), /\| io-10 \| write \| [^\n]*\| FAIL \| 1 ms: outside noise-floor leg \|/);
  // 0.4 ms (read +40 %, write +10 %, outbound +20 %): FAIL at the 0.25 ms
  // gate, PASS at the 1.0 ms noise-floor leg, which is shown but decides nothing.
  entryOf(raw, "io-10").rounds = rounds({ testCase: spec, latencyAddMs: 0.4 });
  let result = analyseRun(raw);
  c = caseOf(result, "io-10");
  assert.equal(c.verdict, "FAIL");
  assert.equal(result.verdict, "FAIL");
  assert.deepEqual(verdicts(c), Array(3).fill(["FAIL", "PASS"]));
  assert.ok(c.gates.filter((g) => g.gate.startsWith("latency.")).every((g) => g.verdict === "FAIL" && g.limitMs === 0.25));
  let markdown = renderMarkdown(raw, result);
  assert.match(markdown, /## Real-I\/O latency: the 0\.25 ms gate and the noise-floor leg \(informational\)/);
  assert.match(markdown, /- io-10: gated at 0\.25 ms\. Noise-floor leg \(informational, not a gate\): 1 ms \(noise floors read 0\.270, write 0\.457, outbound 0\.450 ms/);
  assert.match(markdown, /\| Gate 0\.25 ms: verdict \| Noise-floor leg \(informational, not a gate\): reading \|/);
  assert.match(markdown, /\| io-10 \| write \| 0\.3\d\d \[[^\]]*\] \| [^|]* \| [^|]* \| FAIL \| 1 ms: within noise-floor leg \|/);
  assert.doesNotMatch(markdown, /noise-floor leg[^|;\n]*: (PASS|FAIL|INCONCLUSIVE)/);
  assert.match(markdown, /p95 ×1\.05 or \+0\.25 ms \(noise-floor leg shown, informational, not a gate\)/);
  assert.match(markdown, /write 0\.3\d\d [^;]*0\.25 ms \(gate\): FAIL; noise-floor leg \(informational, not a gate\) 1 ms: within noise-floor leg/);
  // 0.2 ms: PASS on both.
  entryOf(raw, "io-10").rounds = rounds({ testCase: spec, latencyAddMs: 0.2 });
  assert.deepEqual(verdicts(caseOf(analyseRun(raw), "io-10")), Array(3).fill(["PASS", "PASS"]));
  // io-50 is gated at 0.25 ms too: 5 ms added FAILs it, and the run.
  entryOf(raw, "io-10").rounds = rounds({ testCase: spec });
  entryOf(raw, "io-50").rounds = rounds({ testCase: specs["io-50"], latencyAddMs: 5 });
  result = analyseRun(raw);
  const io50 = caseOf(result, "io-50");
  assert.equal(io50.verdict, "FAIL");
  assert.equal(result.verdict, "FAIL");
  assert.ok(io50.latency.write.p95AddedMs.lower > 4);
  for (const route of prereg.routes) {
    assert.equal(io50.latency[route].gate.verdict, "FAIL");
    assert.equal(io50.latency[route].noiseFloorLeg.status, "none");
  }
  markdown = renderMarkdown(raw, result);
  assert.match(markdown, /- io-50: gated at 0\.25 ms\. Noise-floor leg \(informational, not a gate\): none up to 2 ms qualifies \(noise floors read 0\.751, write 3\.335, outbound 0\.822 ms over 3 A\/A calibration runs\)/);
  assert.match(markdown, /\| io-50 \| write \| 5\.00\d [^|]* \| [^|]* \| [^|]* \| FAIL \| none \([^|]*\) \|/);
  assert.doesNotMatch(markdown, /reported, not gated|NOT gated|derived leg/);
  // A/A routes show resolvability against the gate and the noise-floor leg.
  assert.match(markdown, /resolves 0\.25 ms \(gate\), resolves 1 ms \(noise-floor leg, informational\)/);
});

test("an A/A that resolves the noise-floor leg but not 0.25 ms: the gate is INCONCLUSIVE, so is the run; the informational leg would PASS", () => {
  const raw = run({ ioAaPairSd: 0.4 });
  entryOf(raw, "io-10").rounds = rounds({ testCase: specs["io-10"], latencyAddMs: 0.1 });
  const result = analyseRun(raw);
  const aaIo = caseOf(result, "aa-io-10");
  for (const route of prereg.routes) {
    const l = aaIo.latency[route];
    assert.ok(l.halfWidthMs > 0.25 && l.halfWidthMs < 1, `${route} ${l.halfWidthMs}`);
    assert.equal(l.unbiased, true, route);
    assert.equal(l.resolvesGate, false, route);
    assert.equal(l.resolvesNoiseFloorLeg, true, route);
  }
  const c = caseOf(result, "io-10");
  assert.equal(c.verdict, "INCONCLUSIVE");
  assert.equal(result.verdict, "INCONCLUSIVE");
  for (const route of prereg.routes) {
    const gate = c.gates.find((g) => g.gate === `latency.${route}`);
    assert.equal(gate.verdict, "INCONCLUSIVE");
    assert.match(gate.detail, /does not resolve 0\.25 ms/);
    assert.equal(c.latency[route].noiseFloorLeg.verdict, "PASS");
  }
  assert.match(renderMarkdown(raw, result), /does NOT resolve 0\.25 ms \(gate\), resolves 1 ms \(noise-floor leg, informational\)/);
});

test("real-I/O p95 is pooled over each pair's measured requests, one value per pair", () => {
  const spec = specs["io-10"];
  const plan = planFor(prereg, spec);
  const data = rounds({ testCase: spec });
  // In every pair, one measured round of the treatment has a slow tail on
  // writes: its round p95 jumps, but it holds under 5 % of the pair's writes.
  for (const segment of new Set(data.map((r) => r.segment))) {
    const round = data.find((r) => r.segment === segment && !r.warmup);
    const samples = round.treatment.latency.write.samplesMs;
    for (let i = 0; i < 10; i++) samples[i] = 50;
    round.treatment.latency.write.p95 = 50;
  }
  const c = analyseCase(prereg, spec, data, plan.segments);
  const pooled = c.latency.write.p95AddedMs;
  assert.equal(pooled.groups, plan.segments);
  // 10 slow writes of 4 x 80 per pair are 3 %: the pooled p95 moves little,
  // while the mean of per-round p95 would move by (50 - 4) / 4 = 11.5 ms.
  assert.ok(pooled.estimate < 0.5, String(pooled.estimate));
  const expected = [...new Set(data.map((r) => r.segment))].map((segment) => {
    const measured = data.filter((r) => r.segment === segment && !r.warmup);
    return quantile(measured.flatMap((r) => r.treatment.latency.write.samplesMs), 0.95) -
      quantile(measured.flatMap((r) => r.baseline.latency.write.samplesMs), 0.95);
  });
  assert.ok(Math.abs(pooled.estimate - expected.reduce((a, b) => a + b) / expected.length) < 1e-12);
  // Without per-request latencies the route cannot be gated.
  for (const round of data) delete round.baseline.latency.read.samplesMs;
  const missing = analyseCase(prereg, spec, data, plan.segments);
  assert.equal(missing.gates.find((g) => g.gate === "latency.read").verdict, "INCONCLUSIVE");
  assert.ok(missing.problems.some((p) => p.includes("per-request latencies missing")));
});

test("a real-I/O A/A whose added-p95 interval excludes 0 leaves that route INCONCLUSIVE, never PASS (bias review)", () => {
  const i = (lower, upper) => ({ lower, upper, estimate: (lower + upper) / 2 });
  assert.equal(latencyUnbiased(i(-0.2, 0.3)), true);
  assert.equal(latencyUnbiased(i(0, 0.3)), true);
  assert.equal(latencyUnbiased(i(0.01, 0.3)), false);
  assert.equal(latencyUnbiased(i(-0.3, -0.01)), false);
  assert.equal(latencyUnbiased(undefined), false);
  for (const offset of [0.1, -0.1]) {
    const raw = run();
    // The A/A resolves ±0.25 and ±1.0 ms but one arm is consistently 0.1 ms slower (or faster).
    entryOf(raw, "aa-io-10").rounds = rounds({ testCase: specs["aa-io-10"], latencyAddMs: offset });
    const result = analyseRun(raw);
    const aaIo = caseOf(result, "aa-io-10");
    for (const route of prereg.routes) {
      assert.equal(aaIo.latency[route].resolvesGate, true, `${offset} ${route}`);
      assert.equal(aaIo.latency[route].resolvesNoiseFloorLeg, true, `${offset} ${route}`);
      assert.equal(aaIo.latency[route].unbiased, false, `${offset} ${route}`);
    }
    const io = caseOf(result, "io-10");
    const latency = io.gates.filter((g) => g.gate.startsWith("latency."));
    assert.equal(latency.length, 3);
    assert.ok(latency.every((g) => g.verdict === "INCONCLUSIVE" && /excludes 0/.test(g.detail)), String(offset));
    assert.equal(io.verdict, "INCONCLUSIVE");
    assert.equal(result.verdict, "INCONCLUSIVE");
    assert.match(renderMarkdown(raw, result), /BIASED/);
  }
  // Bias on one route only: only that route is held back.
  const raw = run();
  const data = rounds({ testCase: specs["aa-io-10"] });
  for (const round of data) for (const arm of ["treatment"]) {
    const write = round[arm].latency.write;
    write.p95 += 0.1;
    write.samplesMs = write.samplesMs.map((v) => v + 0.1);
  }
  entryOf(raw, "aa-io-10").rounds = data;
  const io = caseOf(analyseRun(raw), "io-10");
  assert.equal(io.gates.find((g) => g.gate === "latency.write").verdict, "INCONCLUSIVE");
  assert.equal(io.gates.find((g) => g.gate === "latency.read").verdict, "PASS");
  assert.equal(io.gates.find((g) => g.gate === "latency.outbound").verdict, "PASS");
});

test("pooled p95 needs one latency per request served on the route, else the pair's latency is missing", () => {
  const round = (count, samples) => ({ treatment: { latency: { write: { count, samplesMs: samples } } } });
  assert.equal(pooledPercentile([round(3, [1, 2, 3]), round(2, [4, 5])], "treatment", "write", 0.5), 3);
  // A failed request is a null sample and is not counted as served.
  assert.equal(pooledPercentile([round(2, [1, null, 3])], "treatment", "write", 0.5), 2);
  assert.ok(Number.isNaN(pooledPercentile([round(3, [1, 2])], "treatment", "write", 0.5)));
  assert.ok(Number.isNaN(pooledPercentile([round(2, [1, 2, 3])], "treatment", "write", 0.5)));
  assert.ok(Number.isNaN(pooledPercentile([round(undefined, [1, 2])], "treatment", "write", 0.5)));
  assert.ok(Number.isNaN(pooledPercentile([round(0, [])], "treatment", "write", 0.5)));
  // In a case: one measured round of one pair loses a sample, so that route is INCONCLUSIVE.
  const spec = specs["io-10"];
  const plan = planFor(prereg, spec);
  const data = rounds({ testCase: spec });
  data.find((r) => !r.warmup).baseline.latency.outbound.samplesMs.pop();
  const c = analyseCase(prereg, spec, data, plan.segments, { aaIo: caseOf(analyseRun(run()), "aa-io-10") });
  assert.equal(c.gates.find((g) => g.gate === "latency.outbound").verdict, "INCONCLUSIVE");
  assert.equal(c.gates.find((g) => g.gate === "latency.read").verdict, "PASS");
  assert.ok(c.problems.some((p) => p.includes("route outbound") && p.includes("not one per request")));
  assert.equal(c.verdict, "INCONCLUSIVE");
});

test("a real-I/O case without its A/A cannot PASS", () => {
  const raw = run();
  raw.cases = raw.cases.filter((e) => e.case.id !== "aa-io-50");
  const result = analyseRun(raw);
  assert.equal(caseOf(result, "io-50").verdict, "INCONCLUSIVE");
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.ok(result.reasons.some((r) => r.includes("aa-io-50")));
});

// GO reading of an INCONCLUSIVE real-I/O latency gate (decision.goReadingIoLatency). An A/A pair SD of 0.4 ms
// leaves every real-I/O route unresolved at 0.25 ms, so those gates are INCONCLUSIVE.
// The SDK cases get a per-pair spread (`...SdMs`) so their intervals are not degenerate.
function goRun({ io10AddMs = 0, io50AddMs = 0, io10SdMs = 0.2, io50SdMs = 0.2, perOpUs = 1.0, mutate } = {}) {
  const raw = run({ ioAaPairSd: 0.4, perOpUs });
  entryOf(raw, "io-10").rounds = rounds({ testCase: specs["io-10"], latencyAddMs: io10AddMs, pairLatencySd: io10SdMs });
  entryOf(raw, "io-50").rounds = rounds({ testCase: specs["io-50"], latencyAddMs: io50AddMs, pairLatencySd: io50SdMs, seed: 7 });
  mutate?.(raw);
  return { raw, result: analyseRun(raw) };
}
/** The GO reading is read beside the run verdict and never changes it. */
function assertVerdictUnchanged(result, expected) {
  const before = JSON.stringify({ verdict: result.verdict, cases: result.cases.map((c) => [c.id, c.verdict, c.gates]) });
  const again = goReadingIoLatency(result, prereg.routes);
  assert.deepEqual(again, result.goReadingIoLatency);
  assert.equal(result.verdict, expected);
  assert.equal(JSON.stringify({ verdict: result.verdict, cases: result.cases.map((c) => [c.id, c.verdict, c.gates]) }), before);
  assert.ok(["GO-accept", "GO-fail", "none"].includes(result.goReadingIoLatency.reading));
  assert.equal(result.goReadingIoLatency.runVerdict, expected);
}
const ioLatencyGates = (result) =>
  result.cases.flatMap((c) => c.gates.filter((g) => ["io-10", "io-50"].includes(c.id) && g.gate.startsWith("latency.")));

test("the GO reading is pre-registered as decided: 1.0 ms on io-10, regressions on io-10 and io-50, 0.25 ms gate unchanged", () => {
  const text = prereg.decision.goReadingIoLatency;
  assert.ok(
    text.includes(
      "GO accepts it only if the upper 95% bound of every io-10 route's p95 delta is below 1.0 ms and no route shows a significant regression at any bound; otherwise it's FAIL. The 0.25 ms gate stays the verdict-deciding gate and the report states INCONCLUSIVE plainly. Real-application numbers are supporting evidence only.",
    ),
  );
  assert.match(text, /GO-accept/);
  assert.match(text, /GO-fail/);
  assert.ok(prereg.changes.some((change) => /goReadingIoLatency/.test(change)));
  assert.equal(prereg.budgets.ioLatency.maxAddedMs, 0.25);
  assert.equal(GO_READING_IO_LATENCY.maxUpperMs, 1.0);
  assert.deepEqual([...GO_READING_IO_LATENCY.upperBoundCases], ["io-10"]);
  assert.deepEqual([...GO_READING_IO_LATENCY.regressionCases], ["io-10", "io-50"]);
  for (const id of GO_READING_IO_LATENCY.regressionCases) assert.equal(specs[id].latency, "io", id);
});

test("GO reading: INCONCLUSIVE only on real-I/O latency, io-10 upper bounds < 1.0 ms and no regression: GO-accept, run stays INCONCLUSIVE", () => {
  const { raw, result } = goRun();
  assert.ok(ioLatencyGates(result).every((g) => g.verdict === "INCONCLUSIVE"));
  assertVerdictUnchanged(result, "INCONCLUSIVE");
  const go = result.goReadingIoLatency;
  assert.equal(go.reading, "GO-accept", JSON.stringify(go.why));
  assert.equal(go.bounds.length, 6);
  for (const b of go.bounds.filter((b) => b.case === "io-10")) assert.ok(b.upperMs < 1.0 && b.usable);
  for (const b of go.bounds) assert.ok(!(b.lowerMs > 0), `${b.case} ${b.route} ${b.lowerMs}`);
  const markdown = renderMarkdown(raw, result);
  assert.match(markdown, /# T6v2 overhead benchmark: INCONCLUSIVE/);
  assert.match(markdown, /## GO reading of real-I\/O latency \(pre-registered\)/);
  assert.match(markdown, /Run verdict: \*\*INCONCLUSIVE\*\*\. This reading does not change it[^\n]*the run is INCONCLUSIVE/);
  assert.match(markdown, /\| io-10 \| write \| -?\d\.\d{3} \| 0\.\d{3} \| INCONCLUSIVE \|/);
  assert.match(markdown, /GO reading: \*\*GO-accept\*\*/);
  assert.match(markdown, /Real-application numbers are supporting evidence only/);
  assert.doesNotMatch(markdown, /GO reading: \*\*(PASS|FAIL)/);
});

test("GO reading: an io-10 upper bound at or above 1.0 ms is GO-fail; the run stays INCONCLUSIVE", () => {
  const { result } = goRun({ io10AddMs: 1.5 });
  assert.ok(ioLatencyGates(result).every((g) => g.verdict === "INCONCLUSIVE"));
  assertVerdictUnchanged(result, "INCONCLUSIVE");
  const go = result.goReadingIoLatency;
  assert.equal(go.reading, "GO-fail");
  assert.ok(go.why.some((w) => /io-10 \w+: added-p95 upper bound \d+\.\d{3} ms is not below 1\.0 ms/.test(w)), go.why.join("; "));
  // The bound is strict: an upper bound of exactly 1.0 ms does not satisfy (1).
  const atLimit = structuredClone(result);
  atLimit.cases.find((c) => c.id === "io-10").latency.read.p95AddedMs = { estimate: 0.5, lower: -0.1, upper: 1.0 };
  for (const c of atLimit.cases.filter((c) => c.id === "io-10"))
    for (const route of prereg.routes)
      if (route !== "read") c.latency[route].p95AddedMs = { estimate: 0.1, lower: -0.1, upper: 0.3 };
  for (const c of atLimit.cases.filter((c) => c.id === "io-50"))
    for (const route of prereg.routes) c.latency[route].p95AddedMs = { estimate: 0, lower: -0.5, upper: 0.5 };
  const strict = goReadingIoLatency(atLimit, prereg.routes);
  assert.equal(strict.reading, "GO-fail");
  assert.deepEqual(strict.why, ["io-10 read: added-p95 upper bound 1.000 ms is not below 1.0 ms"]);
  assert.equal(atLimit.verdict, "INCONCLUSIVE");
});

test("GO reading: a significant regression on io-50 (added-p95 interval above 0) is GO-fail, whatever its size", () => {
  const { result } = goRun({ io50AddMs: 0.3, io50SdMs: 0.05 });
  assert.ok(ioLatencyGates(result).every((g) => g.verdict === "INCONCLUSIVE"));
  assertVerdictUnchanged(result, "INCONCLUSIVE");
  const go = result.goReadingIoLatency;
  assert.equal(go.reading, "GO-fail");
  assert.ok(go.why.some((w) => /^io-50 \w+: significant regression \(added-p95 lower bound 0\.\d{3} ms > 0\)$/.test(w)), go.why.join("; "));
  assert.ok(go.bounds.filter((b) => b.case === "io-10").every((b) => b.upperMs < 1.0));
  // A tiny but significant regression counts too ("at any bound").
  const tiny = structuredClone(result);
  for (const c of tiny.cases.filter((c) => c.id === "io-10" || c.id === "io-50"))
    for (const route of prereg.routes) c.latency[route].p95AddedMs = { estimate: 0, lower: -0.2, upper: 0.2 };
  assert.equal(goReadingIoLatency(tiny, prereg.routes).reading, "GO-accept");
  tiny.cases.find((c) => c.id === "io-50").latency.outbound.p95AddedMs = { estimate: 0.002, lower: 0.001, upper: 0.003 };
  assert.equal(goReadingIoLatency(tiny, prereg.routes).reading, "GO-fail");
});

test("GO reading: an INCONCLUSIVE CPU gate reads none; the run stays INCONCLUSIVE", () => {
  const { raw, result } = goRun({ perOpUs: 1.5 });
  const cpu = result.cases.flatMap((c) => c.gates.filter((g) => g.gate === "cpu.per-operation"));
  assert.ok(cpu.some((g) => g.verdict === "INCONCLUSIVE"), JSON.stringify(cpu));
  assert.ok(cpu.every((g) => g.verdict !== "FAIL"), JSON.stringify(cpu));
  assertVerdictUnchanged(result, "INCONCLUSIVE");
  const go = result.goReadingIoLatency;
  assert.equal(go.reading, "none");
  assert.ok(go.why.some((w) => /cpu\.per-operation INCONCLUSIVE/.test(w)), go.why.join("; "));
  assert.match(renderMarkdown(raw, result), /GO reading: \*\*none\*\*/);
  // So does an invalid in-memory A/A (a run-level reason).
  const invalidAa = analyseRun(run({ aaFactor: 1.04, ioAaPairSd: 0.4 }));
  assertVerdictUnchanged(invalidAa, "INCONCLUSIVE");
  assert.equal(invalidAa.goReadingIoLatency.reading, "none");
  // And a run whose real-I/O gates all PASS but is INCONCLUSIVE otherwise.
  const otherOnly = analyseRun(run({ aaFactor: 1.04 }));
  assert.equal(otherOnly.goReadingIoLatency.reading, "none");
});

test("GO reading: any FAIL gate is GO-fail and the run is FAIL", () => {
  const { result } = goRun({ perOpUs: 2.0 });
  assert.ok(result.cases.some((c) => c.gates.some((g) => g.gate === "cpu.per-operation" && g.verdict === "FAIL")));
  assertVerdictUnchanged(result, "FAIL");
  assert.equal(result.goReadingIoLatency.reading, "GO-fail");
  assert.ok(result.goReadingIoLatency.why.some((w) => /cpu\.per-operation FAIL/.test(w)));
  // A FAILing real-I/O latency gate (A/A resolved) is GO-fail too.
  const raw = run();
  entryOf(raw, "io-10").rounds = rounds({ testCase: specs["io-10"], latencyAddMs: 1.5 });
  const ioFail = analyseRun(raw);
  assertVerdictUnchanged(ioFail, "FAIL");
  assert.equal(ioFail.goReadingIoLatency.reading, "GO-fail");
});

test("GO reading: a PASS run is GO-accept trivially", () => {
  const result = analyseRun(run());
  assertVerdictUnchanged(result, "PASS");
  assert.equal(result.goReadingIoLatency.reading, "GO-accept");
  assert.deepEqual(result.goReadingIoLatency.why, ["run verdict PASS (trivially)"]);
});

test("GO reading: missing io-10 latency data cannot satisfy the 1.0 ms bound (GO-fail); missing io-50 data counts as no regression, said in the report", () => {
  const dropSample = (id, route) => (raw) =>
    entryOf(raw, id).rounds.find((r) => !r.warmup).treatment.latency[route].samplesMs.pop();
  const missing10 = goRun({ mutate: dropSample("io-10", "write") });
  assertVerdictUnchanged(missing10.result, "INCONCLUSIVE");
  const go10 = missing10.result.goReadingIoLatency;
  const write = go10.bounds.find((b) => b.case === "io-10" && b.route === "write");
  assert.equal(write.usable, false);
  assert.equal(write.upperMs, null);
  assert.equal(go10.reading, "GO-fail");
  assert.deepEqual(go10.why, ["io-10 write: no usable added-p95 interval, so (1) cannot hold"]);
  assert.match(renderMarkdown(missing10.raw, missing10.result), /\| io-10 \| write \| n\/a \(no usable interval\) \| n\/a \(no usable interval\) \| INCONCLUSIVE \|/);
  const missing50 = goRun({ mutate: dropSample("io-50", "outbound") });
  assertVerdictUnchanged(missing50.result, "INCONCLUSIVE");
  const go50 = missing50.result.goReadingIoLatency;
  assert.equal(go50.reading, "GO-accept", go50.why.join("; "));
  assert.deepEqual(go50.notes, ["io-50 outbound: no usable added-p95 interval; treated as not showing a regression"]);
  assert.match(
    renderMarkdown(missing50.raw, missing50.result),
    /- Note: io-50 outbound: no usable added-p95 interval; treated as not showing a regression\./,
  );
});

test("tracing-stress: accounted spans, bounded memory and no failures PASS", () => {
  const c = caseOf(analyseRun(run()), "tracing-stress");
  assert.equal(c.verdict, "PASS");
  assert.deepEqual(
    c.gates.map((g) => g.gate).sort(),
    ["stress.memory", "stress.requests", "stress.spans"],
  );
  const spans = c.gates.find((g) => g.gate === "stress.spans");
  assert.equal(spans.pairs.length, planFor(prereg, stress).segments);
  // Spans generated = requests served per route x (wrapper + queries + outbound span).
  const plan = planFor(prereg, stress);
  const perPair = (plan.warmupRoundsPerSegment + plan.roundsPerSegment) * plan.requestsPerRound * operations;
  assert.ok(Math.abs(spans.pairs[0].generated - perPair) < 1e-6);
});

test("tracing-stress: spans the collector rejected per span (stats().rejectedSpans) close the identity", () => {
  const raw = run();
  Object.assign(entryOf(raw, "tracing-stress"), stressEntry(entryOf(raw, "tracing-stress").rounds, { rejected: 40 }));
  const c = caseOf(analyseRun(raw), "tracing-stress");
  const spans = c.gates.find((g) => g.gate === "stress.spans");
  assert.equal(spans.verdict, "PASS");
  assert.equal(spans.pairs[0].rejected, 40);
  assert.equal(spans.pairs[0].unaccounted, 0);
  assert.equal(c.verdict, "PASS");
});

test("tracing-stress: span_conflict rejections do not close the identity; the report shows rejections by reason", () => {
  const raw = run();
  const entry = entryOf(raw, "tracing-stress");
  Object.assign(entry, stressEntry(entry.rounds, { rejected: 40, reasons: { span_conflict: 40 } }));
  const result = analyseRun(raw);
  const spans = caseOf(result, "tracing-stress").gates.find((g) => g.gate === "stress.spans");
  assert.equal(spans.verdict, "FAIL");
  assert.equal(spans.pairs[0].unaccounted, 40);
  assert.deepEqual(spans.pairs[0].rejectReasons, { span_conflict: 40 });
  assert.match(renderMarkdown(raw, result), /\| 40 \| span_conflict 40 \| 40 \|/);
  // Without the collector's reasons the rejected spans cannot be classified.
  const missing = run();
  const stressMissing = entryOf(missing, "tracing-stress");
  Object.assign(stressMissing, stressEntry(stressMissing.rounds, { rejected: 40 }));
  for (const pair of stressMissing.pairs) delete pair.rejectReasons;
  assert.equal(caseOf(analyseRun(missing), "tracing-stress").gates.find((g) => g.gate === "stress.spans").verdict, "INCONCLUSIVE");
  // SDK drops: INCONCLUSIVE, flagged as structural at this size, not a near-pass.
  const dropped = run();
  const stressDropped = entryOf(dropped, "tracing-stress");
  Object.assign(stressDropped, stressEntry(stressDropped.rounds, { lose: 5000, dropped: 3 }));
  const gate = caseOf(analyseRun(dropped), "tracing-stress").gates.find((g) => g.gate === "stress.spans");
  assert.equal(gate.verdict, "INCONCLUSIVE");
  assert.match(gate.detail, /structural at this size.*not a near-pass/);
});

test("tracing-stress FAILs on silent span loss, memory growth or a failed request in either arm", () => {
  const variants = {
    "silent loss": (raw) => Object.assign(entryOf(raw, "tracing-stress"), stressEntry(entryOf(raw, "tracing-stress").rounds, { lose: 5 })),
    "more stored than generated": (raw) => Object.assign(entryOf(raw, "tracing-stress"), stressEntry(entryOf(raw, "tracing-stress").rounds, { lose: -5 })),
    memory: (raw) => Object.assign(entryOf(raw, "tracing-stress"), stressEntry(entryOf(raw, "tracing-stress").rounds, { addRssMiB: 65 })),
    "baseline request failed": (raw) => (entryOf(raw, "tracing-stress").rounds = rounds({ testCase: stress, baselineErrors: 1 })),
    "treatment request failed": (raw) => (entryOf(raw, "tracing-stress").rounds = rounds({ testCase: stress, treatmentErrors: 1 })),
  };
  for (const [name, change] of Object.entries(variants)) {
    const raw = run();
    change(raw);
    if (name.includes("request failed"))
      Object.assign(entryOf(raw, "tracing-stress"), stressEntry(entryOf(raw, "tracing-stress").rounds));
    const result = analyseRun(raw);
    assert.equal(caseOf(result, "tracing-stress").verdict, "FAIL", name);
    assert.equal(result.verdict, "FAIL", name);
  }
});

test("tracing-stress: loss reported only in packets or mixed units is INCONCLUSIVE, as is a rate below 1.0", () => {
  const raw = run();
  Object.assign(entryOf(raw, "tracing-stress"), stressEntry(entryOf(raw, "tracing-stress").rounds, { lose: 5000, dropped: 3, pending: 1 }));
  const spans = caseOf(analyseRun(raw), "tracing-stress").gates.find((g) => g.gate === "stress.spans");
  assert.equal(spans.verdict, "INCONCLUSIVE");
  const fallback = run();
  entryOf(fallback, "tracing-stress").effectiveSampleRate = 0.1;
  assert.equal(caseOf(analyseRun(fallback), "tracing-stress").verdict, "INCONCLUSIVE");
  const negotiated = run();
  entryOf(negotiated, "tracing-stress").pairs[0].sampling.ordinaryRate = 0.5;
  assert.equal(caseOf(analyseRun(negotiated), "tracing-stress").verdict, "INCONCLUSIVE");
});

test("a treatment arm that crashes FAILs its case and the run, though the case was cut short", () => {
  const raw = run();
  const entry = entryOf(raw, "metrics-healthy");
  entry.rounds = entry.rounds.filter((round) => round.segment < 4);
  entry.crash = { role: "treatment", code: null, signal: "SIGABRT", segment: 4 };
  const result = analyseRun(raw);
  assert.equal(caseOf(result, "metrics-healthy").verdict, "FAIL");
  assert.equal(result.verdict, "FAIL");
  entry.crash.role = "baseline";
  const baselineCrash = analyseRun(raw);
  assert.equal(caseOf(baselineCrash, "metrics-healthy").verdict, "INCONCLUSIVE");
  assert.equal(baselineCrash.verdict, "INCONCLUSIVE");
});

test("an invalid A/A makes the run INCONCLUSIVE even when every case passes", () => {
  const result = analyseRun(run({ aaFactor: 1.04 }));
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.ok(result.cases.every((c) => c.verdict === "PASS"));
});

test("after a valid A/A retry, in-memory cases double their pairs and the new cases keep theirs", () => {
  assert.equal(analyseRun(retried()).verdict, "PASS");
  const doubledIo = retried();
  entryOf(doubledIo, "io-10").rounds = rounds({ testCase: specs["io-10"], segments: planFor(prereg, specs["io-10"]).segments * 2 });
  assert.equal(analyseRun(doubledIo).verdict, "INCONCLUSIVE");
});

test("after an A/A retry, in-memory cases with the original number of pairs are INCONCLUSIVE", () => {
  const raw = retried();
  entryOf(raw, "metrics-healthy").rounds = rounds({ addUs: operations });
  assert.equal(analyseRun(raw).verdict, "INCONCLUSIVE");
});

test("an A/A retry after a valid first attempt is INCONCLUSIVE", () => {
  const raw = retried();
  raw.cases[0].rounds = rounds({ testCase: aa, seed: 77 });
  const result = analyseRun(raw);
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.ok(result.reasons.some((r) => r.includes("repeated")));
});

test("an invalid A/A retry stops the run: INCONCLUSIVE without treatment cases", () => {
  const raw = retried();
  raw.cases[1].rounds = rounds({ testCase: aa, cpuFactor: 1.04, segments: prereg.segments * 2 });
  raw.cases.splice(2);
  assert.equal(analyseRun(raw).verdict, "INCONCLUSIVE");
});

test("a missing pre-registered case cannot PASS", () => {
  for (const id of ["tracing-healthy", "pulserill-vs-otel", "io-10", "tracing-stress"]) {
    const result = analyseRun(run({ cases: prereg.cases.filter((c) => c.id !== id) }));
    assert.equal(result.verdict, "INCONCLUSIVE", id);
    assert.ok(result.reasons.some((r) => r.includes(id)), id);
  }
});

test("only a counted, pinned run of a clean commit can PASS", () => {
  const variants = {
    "not counted": (raw) => {
      raw.counted = false;
      raw.notCountedBecause = ["--warmup 0"];
    },
    "counted flag missing": (raw) => delete raw.counted,
    unpinned: (raw) => (raw.environment.pinned = false),
    "dirty tree": (raw) => (raw.environment.commit = "abc123+dirty"),
    "unknown commit": (raw) => (raw.environment.commit = "unknown"),
    "harness error": (raw) => (raw.error = "boom"),
  };
  for (const [name, change] of Object.entries(variants)) {
    const raw = run();
    change(raw);
    assert.equal(analyseRun(raw).verdict, "INCONCLUSIVE", name);
  }
});

test("a case that is not pre-registered, ran twice, or ran with another configuration is INCONCLUSIVE", () => {
  const extra = run();
  extra.cases.push({ ...extra.cases[1], case: { ...metrics, id: "custom" } });
  assert.equal(analyseRun(extra).verdict, "INCONCLUSIVE");
  const twice = run();
  twice.cases.push(twice.cases[1]);
  assert.equal(analyseRun(twice).verdict, "INCONCLUSIVE");
  for (const change of [
    { collector: "down" },
    { baseline: "disabled" },
    { utilisation: 0.2 },
    { sampleRate: 0.1 },
    { plan: { ...planFor(prereg, metrics), segments: 2 } },
  ]) {
    const changed = run();
    const id = "utilisation" in change ? "io-10" : "sampleRate" in change ? "tracing-stress" : change.baseline ? "pulserill-vs-otel" : "metrics-healthy";
    const entry = entryOf(changed, id);
    entry.case = { ...entry.case, ...change };
    const result = analyseRun(changed);
    assert.equal(result.verdict, "INCONCLUSIVE", JSON.stringify(change));
    assert.ok(result.reasons.some((r) => r.includes("different configuration")), JSON.stringify(change));
  }
});

test("the in-memory A/A is checked against its registered configuration like every other case", () => {
  for (const change of [{ collector: "healthy" }, { profile: "metrics" }, { plan: { segments: 2 } }]) {
    const raw = run();
    raw.cases[0].case = { ...raw.cases[0].case, ...change };
    const result = analyseRun(raw);
    assert.equal(result.verdict, "INCONCLUSIVE", JSON.stringify(change));
    assert.ok(result.reasons.some((r) => r.includes("A/A attempt 1 ran with a different configuration")), JSON.stringify(change));
  }
  // The retry is checked too.
  const retry = retried();
  retry.cases[1].case = { ...retry.cases[1].case, baseline: "metrics" };
  assert.ok(analyseRun(retry).reasons.some((r) => r.includes("A/A attempt 2 ran with a different configuration")));
  assert.deepEqual(analyseRun(retried()).reasons, []);
});

test("a run under any deadline but the registered 1200 s is not counted", () => {
  assert.equal(prereg.deadlineSeconds, 1200);
  for (const deadline of [1800, 600, null, undefined]) {
    const raw = run();
    if (deadline === undefined) delete raw.environment.deadlineSeconds;
    else raw.environment.deadlineSeconds = deadline;
    const result = analyseRun(raw);
    assert.equal(result.verdict, "INCONCLUSIVE", String(deadline));
    assert.ok(result.reasons.some((r) => r.includes("deadline")), String(deadline));
  }
  assert.equal(analyseRun(run()).verdict, "PASS");
});

test("the effective deadline is read as scripts/bench-overhead.sh's timeout reads it", () => {
  assert.equal(effectiveDeadlineSeconds(undefined), 1200);
  assert.equal(effectiveDeadlineSeconds(""), 1200);
  assert.equal(effectiveDeadlineSeconds("1200"), 1200);
  assert.equal(effectiveDeadlineSeconds("1200s"), 1200);
  assert.equal(effectiveDeadlineSeconds("20m"), 1200);
  assert.equal(effectiveDeadlineSeconds("600"), 600);
  assert.equal(effectiveDeadlineSeconds("1h"), 3600);
  assert.equal(effectiveDeadlineSeconds("0"), 0);
  assert.equal(effectiveDeadlineSeconds("abc"), null);
  assert.equal(effectiveDeadlineSeconds(" 1200"), null);
});

test("raw data must carry the committed v5 pre-registration", () => {
  const raw = run();
  assert.equal(analyseRun(raw, { committedPreregistration: prereg }).verdict, "PASS");
  for (const weaken of [
    (p) => (p.budgets.cpuPerOperationUs.metrics = 5),
    (p) => (p.budgets.cpuPerOperationUs.tracing = 6),
    (p) => (p.deadlineSeconds = 1800),
    (p) => (p.budgets.ioLatency.maxAddedMs = 2),
    (p) => (p.budgets.ioLatency.derived["io-10"].legMs = 2),
    (p) => (p.budgets.ioLatency.calibrationRule.marginFactor = 1),
    (p) => (p.budgets.comparator.maxCpuRatio = 1.5),
    (p) => (p.cases.find((c) => c.id === "io-10").plan.segments = 2),
    (p) => (p.budgets.stress.maxAddedPeakRssMiB = 1024),
  ]) {
    const weakened = structuredClone(prereg);
    weaken(weakened);
    const tampered = { ...raw, preregistration: weakened };
    assert.equal(analyseRun(tampered, { committedPreregistration: prereg }).verdict, "INCONCLUSIVE");
  }
  assert.throws(() => analyseRun({ ...raw, preregistration: { ...prereg, version: 4 } }), /v4/);
});

test("a run that is not counted or departs from the plan is INCONCLUSIVE even when a case FAILs", () => {
  const variants = {
    "not counted": (raw) => (raw.counted = false),
    unpinned: (raw) => (raw.environment.pinned = false),
    "harness error": (raw) => (raw.error = "boom"),
    "short case": (raw) => (entryOf(raw, "metrics-down").rounds = entryOf(raw, "metrics-down").rounds.slice(0, 100)),
    "short io case": (raw) => (entryOf(raw, "io-50").rounds = entryOf(raw, "io-50").rounds.slice(0, 5)),
    "missing case": (raw) => raw.cases.pop(),
    "case twice": (raw) => raw.cases.push(raw.cases[1]),
  };
  for (const [name, change] of Object.entries(variants)) {
    const raw = run({ perOpUs: 2.5 });
    assert.equal(analyseRun(raw).verdict, "FAIL", `${name}: control`);
    change(raw);
    assert.equal(analyseRun(raw).verdict, "INCONCLUSIVE", name);
  }
});

test("one failing case fails the run", () => {
  const raw = run();
  entryOf(raw, "pulserill-vs-otel").rounds = rounds({ testCase: comparator, cpuFactor: 1.2 });
  assert.equal(analyseRun(raw).verdict, "FAIL");
});

test("the report renders without NaN for an incomplete run", () => {
  const raw = run({ cases: prereg.cases.slice(0, 1) });
  raw.cases[0].rounds = [];
  delete raw.durationMs;
  const markdown = renderMarkdown(raw, analyseRun(raw));
  assert.doesNotMatch(markdown, /NaN/);
  const stressOnly = run({ cases: [aa, stress] });
  entryOf(stressOnly, "tracing-stress").pairs[0] = {};
  assert.doesNotMatch(renderMarkdown(stressOnly, analyseRun(stressOnly)), /NaN/);
});

// ---- command line ---------------------------------------------------------------
test("no options means a counted run", () => {
  const { notCounted, smoke } = parseRunOptions([], prereg);
  assert.deepEqual(notCounted, []);
  assert.equal(smoke.segments, undefined);
});

test("every smoke option marks the run not counted, whatever its value", () => {
  for (const argv of [
    ["--warmup", "0"],
    ["--warmup", "3"],
    ["--segments", "10"],
    ["--rounds", "12"],
    ["--requests", "1500"],
    ["--cases", "aa"],
    ["--cases", "aa-io-10,io-10,tracing-stress,pulserill-vs-otel"],
    ["--cpu-prof"],
    ["--loop-delay"],
  ])
    assert.equal(parseRunOptions(argv, prereg).notCounted.length, 1, argv.join(" "));
});

test("bad option values are rejected", () => {
  for (const argv of [
    ["--segments", "1"],
    ["--rounds", "0"],
    ["--requests", "0"],
    ["--warmup", "-1"],
    ["--rounds", "2.5"],
    ["--rounds", "abc"],
    ["--cases", "nope"],
    ["--unknown"],
    ["stray"],
  ])
    assert.throws(() => parseRunOptions(argv, prereg), undefined, argv.join(" "));
});
