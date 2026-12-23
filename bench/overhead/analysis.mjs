// T6v2 analysis: pure functions only. The verdict for a run is computed from
// the saved raw JSON with no randomness, so anyone can recompute it
// (`node bench/overhead/run.mjs --analyze <raw.json>`) and get the same answer.
// These rules are pre-registered: change them only in a commit made before a
// run, never to change the verdict of a run that already happened.

export const VERDICTS = ["PASS", "INCONCLUSIVE", "FAIL"];

/** Deterministic 32-bit PRNG (mulberry32). Returns floats in [0, 1). */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear-interpolation quantile (type 7) of an ascending-sorted array. */
export function quantileSorted(sorted, q) {
  if (!sorted.length) throw new Error("quantile of empty sample");
  if (!(q >= 0 && q <= 1)) throw new Error("quantile out of range");
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return (
    sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
  );
}

export function quantile(values, q) {
  return quantileSorted([...values].sort((a, b) => a - b), q);
}

const mean = (values) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

// ---- Student t quantile (for the pair-level interval) -------------------------
function logGamma(x) {
  // Lanczos approximation (g = 7, n = 9); accurate to ~1e-15 for x > 0.
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  x -= 1;
  let sum = c[0];
  for (let i = 1; i < 9; i++) sum += c[i] / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Regularized incomplete beta I_x(a, b), continued fraction (Lentz). */
function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x > (a + 1) / (a + b + 2)) return 1 - incompleteBeta(1 - x, b, a);
  const front = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  ) / a;
  const tiny = 1e-300;
  let f = 1;
  let c = 1;
  let d = 0;
  for (let i = 0; i <= 400; i++) {
    const m = i >> 1;
    const numerator =
      i === 0
        ? 1
        : i % 2 === 0
          ? (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m))
          : -((a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 + numerator * d;
    if (Math.abs(d) < tiny) d = tiny;
    d = 1 / d;
    c = 1 + numerator / c;
    if (Math.abs(c) < tiny) c = tiny;
    const step = c * d;
    f *= step;
    if (Math.abs(1 - step) < 1e-14) return front * (f - 1);
  }
  throw new Error("incomplete beta did not converge");
}

/** Student t cumulative distribution function. */
export function studentTCdf(t, df) {
  const tail = 0.5 * incompleteBeta(df / (df + t * t), df / 2, 0.5);
  return t >= 0 ? 1 - tail : tail;
}

/** Quantile of Student's t with `df` degrees of freedom (bisection). */
export function tQuantile(p, df) {
  if (!(p > 0 && p < 1)) throw new Error("t quantile needs 0 < p < 1");
  if (!(df >= 1)) throw new Error("t quantile needs df >= 1");
  if (p < 0.5) return -tQuantile(1 - p, df);
  let low = 0;
  let high = 1;
  while (studentTCdf(high, df) < p) high *= 2;
  for (let i = 0; i < 200 && high - low > 1e-12; i++) {
    const middle = (low + high) / 2;
    if (studentTCdf(middle, df) < p) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

/**
 * Confidence interval of the mean over process pairs. `groups` holds one
 * array of per-round values per process pair. Each pair is reduced to its
 * mean, and the interval is the Student t interval over those pair means
 * (g - 1 degrees of freedom). The process pair is the independent unit: rounds
 * inside one pair share its JIT, heap layout and core, so they are not
 * independent draws. `transform` maps the result to the reported scale (exp
 * for log ratios).
 */
export function pairInterval(groups, { confidence, transform = (x) => x }) {
  groups = groups.filter((group) => group.length);
  const all = groups.flat();
  if (all.some((value) => !Number.isFinite(value)))
    throw new Error("interval values must be finite");
  if (groups.length < 2) throw new Error("interval needs at least 2 process pairs");
  const means = groups.map(mean);
  const g = means.length;
  const centre = mean(means);
  const sd = Math.sqrt(
    means.reduce((sum, value) => sum + (value - centre) ** 2, 0) / (g - 1),
  );
  const half = (tQuantile(1 - (1 - confidence) / 2, g - 1) * sd) / Math.sqrt(g);
  return {
    estimate: transform(centre),
    lower: transform(centre - half),
    upper: transform(centre + half),
    n: all.length,
    groups: g,
  };
}

/** Geometric mean of positive ratios with its CI (computed on the log scale). */
export function ratioInterval(groups, options) {
  if (groups.flat().some((ratio) => !(ratio > 0) || !Number.isFinite(ratio)))
    throw new Error("ratios must be positive and finite");
  return pairInterval(
    groups.map((group) => group.map((ratio) => Math.log(ratio))),
    { ...options, transform: Math.exp },
  );
}

export function differenceInterval(groups, options) {
  return pairInterval(groups, options);
}

/**
 * Upper-bound gate: PASS if the CI upper bound <= limit, FAIL if the lower
 * bound > limit, otherwise INCONCLUSIVE. Every CPU gate of v5 is this rule.
 */
export function boundGate(interval, limit) {
  if (interval.upper <= limit) return "PASS";
  if (interval.lower > limit) return "FAIL";
  return "INCONCLUSIVE";
}

/**
 * Latency gate (per route): passes when the added p95 is small either
 * relatively (ratio upper bound <= maxRatio) or absolutely (added-ms upper
 * bound <= maxAddedMs). Fails only when both lower bounds exceed their limits.
 */
export function latencyGate(ratio, added, { maxRatio, maxAddedMs }) {
  if (ratio.upper <= maxRatio || added.upper <= maxAddedMs) return "PASS";
  if (ratio.lower > maxRatio && added.lower > maxAddedMs) return "FAIL";
  return "INCONCLUSIVE";
}

/**
 * Whether an A/A can resolve an absolute latency limit: its added-p95
 * interval (baseline against baseline, so the truth is 0) must lie within
 * [-limit, +limit]. If it does not, the harness cannot show that a real
 * effect is below the limit.
 */
export function latencyResolvable(aaAdded, maxAddedMs) {
  return Boolean(aaAdded) && aaAdded.lower >= -maxAddedMs && aaAdded.upper <= maxAddedMs;
}

/**
 * Whether an A/A shows no bias in added latency: its added-p95 interval
 * (truth 0) must contain 0. An interval that excludes 0 means the two arms
 * differ by more than chance (core, database process, order), and that
 * difference would be read as the SDK's in the treatment case.
 */
export function latencyUnbiased(aaAdded) {
  return Boolean(aaAdded) && aaAdded.lower <= 0 && aaAdded.upper >= 0;
}

/**
 * Real-I/O latency gate: the latency rule, only where the case's A/A both
 * resolves the absolute leg and shows no bias on that route (`usable`);
 * otherwise INCONCLUSIVE, never PASS or FAIL.
 */
export function ioLatencyGate(ratio, added, limits, usable) {
  return usable ? latencyGate(ratio, added, limits) : "INCONCLUSIVE";
}

/** 95 % half-width, (upper - lower) / 2, of an analysed A/A's added p95 per route (NaN when missing). */
export function aaHalfWidths(analysedAa, routes) {
  return Object.fromEntries(
    routes.map((route) => {
      const added = analysedAa?.latency?.[route]?.p95AddedMs;
      return [route, added ? (added.upper - added.lower) / 2 : NaN];
    }),
  );
}

/**
 * Noise-floor rule for the real-I/O absolute leg
 * (budgets.ioLatency.calibrationRule), as a pure function. `halfWidthsByRun`
 * holds, for each of the rule's K A/A calibration runs of one load at its
 * registered plan, the 95 % half-width of added p95 per route. Per route
 * the noise floor is the largest of the K half-widths; the leg is the
 * smallest candidate (ms) with every route's noise floor <= marginFactor x
 * leg (status "leg"). If none qualifies, status is "none" and legMs is null.
 * A missing or non-finite half-width never qualifies (its noise floor is
 * Infinity), so incomplete calibration data can only lead to "none". This
 * leg is informational only: it is shown beside the gate, never a gate
 * (ioLegFor).
 */
export function deriveIoLeg(halfWidthsByRun, rule, routes) {
  if (!Array.isArray(halfWidthsByRun) || halfWidthsByRun.length !== rule.runsPerLoad)
    throw new Error(`the rule needs exactly ${rule.runsPerLoad} A/A calibration runs, got ${halfWidthsByRun?.length}`);
  if (!Array.isArray(routes) || !routes.length) throw new Error("no routes");
  const noiseFloorMs = Object.fromEntries(
    routes.map((route) => {
      const values = halfWidthsByRun.map((run) => run?.[route]);
      return [
        route,
        values.every((value) => Number.isFinite(value) && value >= 0) ? Math.max(...values) : Infinity,
      ];
    }),
  );
  const legMs =
    [...rule.candidatesMs]
      .sort((a, b) => a - b)
      .find((leg) => routes.every((route) => noiseFloorMs[route] <= rule.marginFactor * leg)) ?? null;
  return { noiseFloorMs, legMs, status: legMs === null ? "none" : "leg" };
}

/**
 * The noise-floor leg of a real-I/O case (budgets.ioLatency.calibrationRule,
 * registered in budgets.ioLatency.derived[id]), informational only: it
 * is shown beside the gate and never
 * decides anything. null without the rule. Otherwise status "leg" (legMs),
 * "none" (no candidate up to the largest qualified) or "missing" (no entry,
 * malformed, or not following from its own registered half-widths by
 * deriveIoLeg); a missing leg is shown as such and changes no verdict.
 */
export function noiseFloorLegFor(prereg, testCase) {
  const io = prereg.budgets.ioLatency;
  if (!io.calibrationRule) return null;
  const entry = io.derived?.[testCase.id];
  const missing = (detail) => ({ status: "missing", legMs: null, detail });
  if (!entry) return missing(`no noise-floor leg registered for ${testCase.id} (budgets.ioLatency.derived)`);
  const widths = entry.halfWidthsMs;
  if (widths) {
    const runs = Array.from({ length: io.calibrationRule.runsPerLoad }, (_, k) =>
      Object.fromEntries(prereg.routes.map((route) => [route, widths[route]?.[k]])),
    );
    let check;
    try {
      check = deriveIoLeg(runs, io.calibrationRule, prereg.routes);
    } catch (error) {
      return missing(`noise-floor leg for ${testCase.id}: ${error.message}`);
    }
    if (check.status !== entry.status || check.legMs !== (entry.legMs ?? null))
      return missing(`noise-floor leg for ${testCase.id} does not follow from its registered half-widths`);
  }
  const base = { noiseFloorMs: entry.noiseFloorMs ?? null, aa: entry.aa };
  if (entry.status === "leg" && Number.isFinite(entry.legMs) && entry.legMs > 0)
    return { status: "leg", legMs: entry.legMs, ...base };
  if (entry.status === "none" && (entry.legMs === null || entry.legMs === undefined))
    return { status: "none", legMs: null, ...base };
  return missing(`noise-floor leg for ${testCase.id} is malformed`);
}

/**
 * The absolute leg that gates a case with latency "io" (decision.ioLatency):
 * budgets.ioLatency.maxAddedMs, 0.25 ms, for io-10 and io-50 alike.
 * `noiseFloor` is the informational
 * noise-floor leg (noiseFloorLegFor), shown beside it, never a gate.
 */
export function ioLegFor(prereg, testCase) {
  return {
    legMs: prereg.budgets.ioLatency.maxAddedMs,
    noiseFloor: noiseFloorLegFor(prereg, testCase),
  };
}

/** The case with latency "io" whose A/A is `aaId` (undefined if none). */
const ioCaseOfAa = (prereg, aaId) => prereg.cases.find((c) => c.aa === aaId && c.latency === "io");

export function worst(verdicts) {
  return verdicts.reduce(
    (current, next) =>
      VERDICTS.indexOf(next) > VERDICTS.indexOf(current) ? next : current,
    "PASS",
  );
}

/** A/A calibration: the harness is good enough only if baseline-vs-baseline is tight and unbiased. */
export function calibrationCheck(interval, { maxHalfWidth, maxBias }) {
  if (!interval) return { halfWidth: NaN, bias: NaN, valid: false };
  const halfWidth = (interval.upper - interval.lower) / 2;
  const bias = Math.abs(interval.estimate - 1);
  return {
    halfWidth,
    bias,
    valid: halfWidth <= maxHalfWidth && bias <= maxBias,
  };
}

/**
 * Per-operation CPU budget (µs) for a case, from the pre-registration. The
 * budget belongs to the profile (metrics or tracing at sample rate 0.1),
 * whatever the collector's state.
 */
export function budgetFor(prereg, testCase) {
  const budget = prereg.budgets.cpuPerOperationUs[testCase.profile];
  if (!Number.isFinite(budget))
    throw new Error(`no per-operation CPU budget for profile ${testCase.profile}`);
  return budget;
}

/**
 * Instrumented operations per request, from the pre-registered workload:
 * one request() wrapper, one beginOperation() per query, and on the outbound
 * route one span() around the dependency call (service.mjs makes one). At
 * sampleRate 1.0 each records exactly one span, so `perRoute` is also the
 * number of spans a request generates.
 */
export function operationsPerRequest(prereg) {
  const w = prereg.workload;
  const perRoute = {
    read: 1 + w.readQueries,
    write: 1 + w.writeQueries,
    outbound: 1 + w.outboundQueries + 1,
  };
  const mean = prereg.routes.reduce(
    (sum, route) => sum + prereg.routeMix[route] * perRoute[route],
    0,
  );
  return { perRoute, mean };
}

/** Plan of one case: the pre-registered defaults, overridden by the case's own `plan`. */
export function planFor(prereg, testCase) {
  return {
    segments: prereg.segments,
    warmupRoundsPerSegment: prereg.warmupRoundsPerSegment,
    roundsPerSegment: prereg.roundsPerSegment,
    requestsPerRound: prereg.requestsPerRound,
    scaleOnRetry: true,
    ...(testCase?.plan ?? {}),
  };
}

/** Per-round values grouped by process pair (segment), in segment order. */
function bySegment(rounds, value) {
  const groups = new Map();
  for (const round of rounds) {
    const key = round.segment;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(value(round));
  }
  return [...groups.keys()].sort((a, b) => a - b).map((key) => groups.get(key));
}

/**
 * Pooled percentile of one arm over a process pair's measured rounds: the
 * percentile of every request the arm served on `route` in those rounds
 * (`samplesMs`, recorded for the real-I/O cases), one value per pair. NaN
 * when the rounds carry no per-request latencies, or when the number of
 * per-request latencies differs from the number of requests the rounds
 * report as served on the route (`latency[route].count`): then the pair's
 * latency is incomplete and must not be read as a p95.
 */
export function pooledPercentile(rounds, arm, route, q) {
  let expected = 0;
  for (const round of rounds) {
    const count = round[arm]?.latency?.[route]?.count;
    if (!Number.isInteger(count) || count < 0) return NaN;
    expected += count;
  }
  const values = rounds
    .flatMap((round) => round[arm]?.latency?.[route]?.samplesMs ?? [])
    .filter(Number.isFinite);
  if (!values.length || values.length !== expected) return NaN;
  return quantile(values, q);
}

/** Differences between the saved rounds and the pre-registered plan. */
function planProblems(plan, rounds, expectedSegments) {
  const problems = [];
  const segments = new Map();
  let wrongRequests = 0;
  let firstWrong;
  for (const round of rounds) {
    if (!Number.isInteger(round.segment)) {
      problems.push(`round ${round.index} has no process pair`);
      continue;
    }
    if (!segments.has(round.segment)) segments.set(round.segment, { warmup: 0, measured: 0 });
    segments.get(round.segment)[round.warmup ? "warmup" : "measured"]++;
    for (const arm of ["baseline", "treatment"]) {
      const served = (round[arm]?.requests ?? 0) + (round[arm]?.errors ?? 0);
      if (served === plan.requestsPerRound) continue;
      wrongRequests++;
      firstWrong ??= `round ${round.index} ${arm}: ${served}`;
    }
  }
  if (wrongRequests)
    problems.push(
      `${wrongRequests} arm-rounds did not send the planned ${plan.requestsPerRound} requests (first: ${firstWrong})`,
    );
  if (segments.size !== expectedSegments)
    problems.push(`${segments.size} process pairs measured, ${expectedSegments} planned`);
  for (const [segment, count] of segments)
    if (
      count.warmup !== plan.warmupRoundsPerSegment ||
      count.measured !== plan.roundsPerSegment
    )
      problems.push(
        `pair ${segment + 1}: ${count.warmup} warm-up and ${count.measured} measured rounds, ${plan.warmupRoundsPerSegment} and ${plan.roundsPerSegment} planned`,
      );
  return problems;
}

/**
 * Span accounting of one tracing-stress process pair. At sampleRate 1.0 every
 * request records spansPerRequest spans, so `generated` is exact. The SDK's
 * stats() report spans still buffered and spans dropped for the per-trace
 * budget exactly; spans the collector acknowledged but rejected one by one
 * are counted by the SDK only as a total (`rejected`, stats().rejectedSpans,
 * never in `dropped`), so the harness reads them by reason from the
 * collector (`rejectedByReason`: the pair's increase in the collector's
 * span_rejects counts). A rejected span is accounted for (a term of the
 * identity) unless its reason is `span_conflict`: a span id the
 * collector already stored is either the SDK sending the same span twice
 * (then the stored copy already counts it) or two spans with one id (an SDK
 * bug that loses one), so such spans may not offset a shortfall and are left
 * unaccounted (bias review). `dropped` counts dropped items (a span, a packet
 * of up to 2048 spans, a metric packet) and `pending` counts packets, so a
 * shortfall can be proven silent only when both are 0.
 */
export function spanAccounting({
  generated,
  accepted,
  buffered,
  budgetDropped,
  rejected,
  rejectedByReason,
  dropped,
  pendingPackets,
  rateIsOne,
}) {
  const known = [generated, accepted, buffered, budgetDropped, rejected, dropped, pendingPackets];
  if (!rateIsOne)
    return { verdict: "INCONCLUSIVE", detail: "sample rate was not 1.0, spans generated cannot be derived" };
  if (!known.every(Number.isFinite))
    return { verdict: "INCONCLUSIVE", detail: "span counts missing" };
  let reasons = rejectedByReason;
  if (reasons === undefined || reasons === null) {
    if (rejected !== 0)
      return {
        verdict: "INCONCLUSIVE",
        detail: `the SDK reports ${rejected} spans rejected by the collector but their reasons are missing, so span_conflict cannot be told apart`,
      };
    reasons = {};
  }
  const counts = Object.values(reasons);
  if (typeof reasons !== "object" || !counts.every((n) => Number.isInteger(n) && n >= 0))
    return { verdict: "INCONCLUSIVE", detail: "collector rejections by reason malformed" };
  const rejectedTotal = counts.reduce((sum, n) => sum + n, 0);
  const conflicts = reasons.span_conflict ?? 0;
  const accountedRejected = rejectedTotal - conflicts;
  const unaccounted = generated - accepted - buffered - budgetDropped - accountedRejected;
  const terms = { unaccounted, rejectedTotal, conflicts, accountedRejected };
  const conflictNote = conflicts ? ` (${conflicts} span_conflict rejections counted as unaccounted)` : "";
  if (unaccounted < 0)
    return { verdict: "FAIL", ...terms, detail: `collector stored ${-unaccounted} spans more than were generated` };
  if (unaccounted === 0) {
    if (rejectedTotal !== rejected)
      return {
        verdict: "INCONCLUSIVE",
        ...terms,
        detail: `the SDK reports ${rejected} spans rejected by the collector, the collector ${rejectedTotal}`,
      };
    return { verdict: "PASS", ...terms, detail: "every span accounted for" };
  }
  if (dropped === 0 && pendingPackets === 0)
    return {
      verdict: "FAIL",
      ...terms,
      detail: `${unaccounted} spans lost silently (no drop or pending packet reported)${conflictNote}`,
    };
  return {
    verdict: "INCONCLUSIVE",
    ...terms,
    detail: `${unaccounted} spans missing${conflictNote}; the SDK reports ${dropped} dropped items and ${pendingPackets} pending packets, which stats() does not count in spans`,
  };
}

/** Peak-RSS gate of tracing-stress: worst per-pair treatment - baseline peak. */
export function rssGate(pairs, maxAddedMiB) {
  const added = (pairs ?? []).map((pair) =>
    (pair?.maxRssBytes?.treatment - pair?.maxRssBytes?.baseline) / 2 ** 20,
  );
  if (!added.length || !added.every(Number.isFinite))
    return { verdict: "INCONCLUSIVE", worstMiB: NaN };
  const worstMiB = Math.max(...added);
  return { verdict: worstMiB <= maxAddedMiB ? "PASS" : "FAIL", worstMiB };
}

/** Spans generated by the treatment in one pair: requests served per route x spans per request. */
export function spansGenerated(prereg, rounds) {
  const { perRoute } = operationsPerRequest(prereg);
  let spans = 0;
  for (const round of rounds)
    for (const route of prereg.routes)
      spans += (round.treatment?.latency?.[route]?.count ?? 0) * perRoute[route];
  return spans;
}

/** Correctness gates of the tracing-stress case (decision.stress). */
function stressGates(prereg, rounds, entry) {
  const gates = [];
  const errors = rounds.reduce(
    (sum, round) => sum + (round.baseline?.errors ?? 0) + (round.treatment?.errors ?? 0),
    0,
  );
  gates.push({
    gate: "stress.requests",
    verdict: errors ? "FAIL" : "PASS",
    detail: `${errors} failed requests in both arms`,
  });
  const rss = rssGate(entry?.pairs, prereg.budgets.stress.maxAddedPeakRssMiB);
  gates.push({
    gate: "stress.memory",
    verdict: rss.verdict,
    detail: `worst pair adds ${Number.isFinite(rss.worstMiB) ? rss.worstMiB.toFixed(1) : "?"} MiB peak RSS`,
    worstMiB: rss.worstMiB,
  });
  const pairs = entry?.pairs ?? [];
  const accounting = pairs.map((pair, segment) => {
    const stats = entry?.sdk?.[segment];
    const sampling = pair?.sampling;
    const generated = spansGenerated(prereg, rounds.filter((round) => round.segment === segment));
    return {
      segment,
      generated,
      accepted: pair?.acceptedSpans,
      ...spanAccounting({
        generated,
        accepted: pair?.acceptedSpans,
        buffered: stats?.spans,
        budgetDropped: stats?.traceBudgetDropped,
        rejected: stats?.rejectedSpans,
        rejectedByReason: pair?.rejectReasons,
        dropped: stats?.dropped,
        pendingPackets: stats?.pending,
        rateIsOne:
          entry?.effectiveSampleRate === 1 &&
          sampling?.ordinaryRate === 1 &&
          sampling?.appliedRate === 1,
      }),
      rejected: stats?.rejectedSpans,
      rejectReasons: pair?.rejectReasons ?? null,
      dropped: stats?.dropped,
      pendingPackets: stats?.pending,
      shutdown: stats?.shutdown?.state ?? "unknown",
    };
  });
  const spansVerdict = accounting.length ? worst(accounting.map((a) => a.verdict)) : "INCONCLUSIVE";
  // preregistration.json, decision.stressNote: at the registered size the
  // collector's quotas force SDK drops, so this INCONCLUSIVE is
  // structural, not a near-pass.
  const structural =
    spansVerdict === "INCONCLUSIVE" && accounting.some((a) => a.dropped > 0 || a.pendingPackets > 0);
  gates.push({
    gate: "stress.spans",
    verdict: spansVerdict,
    detail: accounting.length
      ? (accounting.find((a) => a.verdict !== "PASS")?.detail ?? "every span accounted for in every pair") +
        (structural ? "; structural at this size (collector quotas force SDK drops), not a near-pass" : "")
      : "no pair data",
    pairs: accounting,
  });
  return gates;
}

/**
 * Added CPU per second of wall time (treatment - baseline, µs/s), reported
 * beside added CPU per operation and never gated. Both arms' CPU is
 * read over the same window, so each round divides by the longer arm's wall
 * time (equal for open-loop real-I/O rounds, where both arms get the same
 * arrivals). A cost that is fixed per second, such as the runtime-metrics
 * event-loop monitor, shows here as a constant whatever the request rate,
 * while in the per-operation figure it grows as the rate falls. null when a
 * round has no wall time.
 */
export function addedCpuPerSecond(measured, options) {
  const window = (round) => Math.max(round.baseline?.wallMs ?? 0, round.treatment?.wallMs ?? 0);
  if (!measured.length || !measured.every((round) => window(round) > 0)) return null;
  return differenceInterval(
    bySegment(
      measured,
      (round) => ((round.treatment.cpuUs - round.baseline.cpuUs) / window(round)) * 1000,
    ),
    options,
  );
}

/**
 * Analyse one duet case from its saved rounds. Each round holds, per arm,
 * `cpuUs` and `requests` (CPU time spent and requests served in the round),
 * `errors`, and per-route latency summaries `{ count, p95 }` (real-I/O rounds
 * also carry every request's latency in `samplesMs`). Any departure
 * from the pre-registered plan makes the case INCONCLUSIVE; the numbers are
 * still computed when they can be, so diagnostic runs stay readable.
 * `context.entry` is the raw case entry (SDK stats, per-pair data, crash);
 * `context.aaIo` the analysed A/A of a real-I/O case.
 */
export function analyseCase(prereg, testCase, rounds, expectedSegments, context = {}) {
  const { entry, aaIo } = context;
  const measured = rounds.filter((round) => !round.warmup);
  const options = { confidence: prereg.interval.confidence };
  const departures = planProblems(planFor(prereg, testCase), rounds, expectedSegments);
  const problems = [...departures];
  const gated = testCase.role === "gate";
  const gates = [];
  if (entry?.crash) {
    const crashFails = entry.crash.role === "treatment" || testCase.correctness;
    gates.push({
      gate: "crash",
      verdict: crashFails ? "FAIL" : "INCONCLUSIVE",
      detail: `${entry.crash.role} arm exited (code ${entry.crash.code}, signal ${entry.crash.signal}) in pair ${entry.crash.segment + 1}`,
    });
  }
  const baselineErrors = measured.reduce((s, r) => s + r.baseline.errors, 0);
  const treatmentErrors = measured.reduce((s, r) => s + r.treatment.errors, 0);
  const pairs = new Set(measured.map((round) => round.segment)).size;
  const blocking = [];
  if (pairs < 2) blocking.push("fewer than 2 process pairs with measured rounds");
  for (const round of measured)
    for (const arm of ["baseline", "treatment"])
      if (!(round[arm].cpuUs > 0) || !(round[arm].requests > 0))
        blocking.push(`round ${round.index} ${arm}: no CPU or requests`);
  if (testCase.correctness) gates.push(...stressGates(prereg, rounds, entry));
  if (blocking.length)
    return {
      id: testCase.id,
      verdict: worst([...gates.map((g) => g.verdict), "INCONCLUSIVE"]),
      problems: [...blocking, ...problems],
      departures,
      collector: testCase.collector,
      gates,
    };
  const perRequest = (round, arm) => round[arm].cpuUs / round[arm].requests;
  const cpu = ratioInterval(
    bySegment(measured, (round) =>
      perRequest(round, "treatment") / perRequest(round, "baseline"),
    ),
    options,
  );
  const addedCpuUsPerRequest = differenceInterval(
    bySegment(measured, (round) =>
      perRequest(round, "treatment") - perRequest(round, "baseline"),
    ),
    options,
  );
  const operations = operationsPerRequest(prereg).mean;
  const addedCpuUsPerOperation = differenceInterval(
    bySegment(
      measured,
      (round) => (perRequest(round, "treatment") - perRequest(round, "baseline")) / operations,
    ),
    options,
  );
  const addedCpuUsPerSecond = addedCpuPerSecond(measured, options);
  const result = {
    id: testCase.id,
    role: testCase.role,
    profile: testCase.profile,
    baseline: testCase.baseline,
    collector: testCase.collector,
    workload: testCase.workload,
    rounds: measured.length,
    segments: pairs,
    cpu,
    addedCpuUsPerRequest,
    operationsPerRequest: operations,
    addedCpuUsPerOperation,
    addedCpuUsPerSecond,
    latency: {},
    problems,
    departures,
    gates,
  };
  if (gated && testCase.cpu === "per-operation") {
    const budget = budgetFor(prereg, testCase);
    gates.push({
      gate: "cpu.per-operation",
      budget,
      verdict: boundGate(addedCpuUsPerOperation, budget),
    });
  }
  if (gated && testCase.cpu === "comparator") {
    const limit = prereg.budgets.comparator.maxCpuRatio;
    gates.push({ gate: "cpu.comparator", budget: limit, verdict: boundGate(cpu, limit) });
  }
  // Real-I/O latency: gated at maxAddedMs (0.25 ms); the noise-floor
  // leg is evaluated beside it, informational only.
  const ioLeg = testCase.latency === "io" ? ioLegFor(prereg, testCase) : null;
  if (ioLeg) result.ioLeg = ioLeg;
  const aaFor = testCase.role === "aa-io" ? ioCaseOfAa(prereg, testCase.id) : undefined;
  const aaLeg = aaFor ? ioLegFor(prereg, aaFor) : null;
  if (aaLeg) result.ioLeg = { ...aaLeg, forCase: aaFor.id };
  const latencyGated = gated && (testCase.latency === "gated" || testCase.latency === "io");
  // A real-I/O gate case's route without usable latency data: the problem
  // belongs to that route's latency gate (read by goReadingIoLatency).
  if (testCase.latency === "io") result.ioLatencyProblems = [];
  const routeProblem = (text) => {
    problems.push(text);
    result.ioLatencyProblems?.push(text);
  };
  for (const route of prereg.routes) {
    const usable = measured.filter(
      (round) =>
        round.baseline.latency[route]?.count > 0 &&
        round.treatment.latency[route]?.count > 0,
    );
    if (new Set(usable.map((round) => round.segment)).size < 2) {
      routeProblem(`route ${route}: fewer than 2 process pairs with samples`);
      if (latencyGated) gates.push({ gate: `latency.${route}`, verdict: "INCONCLUSIVE" });
      continue;
    }
    let ratio, addedMs;
    if (testCase.workload === "io") {
      // Real I/O: one p95 per arm and pair over all its measured requests
      // (decision.ioLatency), so a short queueing episode in one round weighs
      // as the requests it delayed, not as a whole round's p95.
      const q = prereg.budgets.ioLatency.percentile;
      const pairs = bySegment(usable, (round) => round).map((group) => ({
        baseline: pooledPercentile(group, "baseline", route, q),
        treatment: pooledPercentile(group, "treatment", route, q),
      }));
      if (!pairs.every((p) => p.baseline > 0 && p.treatment > 0)) {
        routeProblem(`route ${route}: per-request latencies missing or not one per request served`);
        if (latencyGated) gates.push({ gate: `latency.${route}`, verdict: "INCONCLUSIVE" });
        continue;
      }
      ratio = ratioInterval(pairs.map((p) => [p.treatment / p.baseline]), options);
      addedMs = differenceInterval(pairs.map((p) => [p.treatment - p.baseline]), options);
    } else {
      const p95 = (round, arm) => round[arm].latency[route].p95;
      ratio = ratioInterval(
        bySegment(usable, (round) => p95(round, "treatment") / p95(round, "baseline")),
        options,
      );
      addedMs = differenceInterval(
        bySegment(usable, (round) => p95(round, "treatment") - p95(round, "baseline")),
        options,
      );
    }
    result.latency[route] = { p95Ratio: ratio, p95AddedMs: addedMs };
    if (testCase.role === "aa-io") {
      const l = result.latency[route];
      l.halfWidthMs = (addedMs.upper - addedMs.lower) / 2;
      // Resolves the gate (maxAddedMs); and, informational, its case's
      // noise-floor leg (null when there is none).
      l.resolvesGate = latencyResolvable(addedMs, prereg.budgets.ioLatency.maxAddedMs);
      l.resolvesNoiseFloorLeg =
        aaLeg?.noiseFloor?.status === "leg" ? latencyResolvable(addedMs, aaLeg.noiseFloor.legMs) : null;
      l.unbiased = latencyUnbiased(addedMs);
    }
    if (ioLeg) {
      // decision.ioLatency: one evaluation per absolute limit, each needing an
      // A/A that resolves that limit and is unbiased on this route.
      const aaRoute = aaIo?.latency?.[route];
      const unbiased = aaRoute?.unbiased === true;
      const evaluate = (limitMs) => {
        const resolved = Boolean(aaRoute) && latencyResolvable(aaRoute.p95AddedMs, limitMs);
        const why = [
          ...(aaRoute ? [] : [`A/A ${testCase.aa} has no result for this route`]),
          ...(resolved || !aaRoute ? [] : [`A/A ${testCase.aa} does not resolve ${limitMs} ms`]),
          ...(unbiased || !aaRoute ? [] : [`A/A ${testCase.aa} added-p95 interval excludes 0 (biased)`]),
        ];
        return {
          limitMs,
          verdict: ioLatencyGate(
            ratio,
            addedMs,
            { maxRatio: prereg.budgets.ioLatency.maxRatio, maxAddedMs: limitMs },
            resolved && unbiased,
          ),
          ...(why.length ? { detail: why.join("; ") } : {}),
        };
      };
      // The gate: maxAddedMs (0.25 ms) for every real-I/O load.
      const gate = evaluate(ioLeg.legMs);
      result.latency[route].gate = gate;
      if (latencyGated)
        gates.push({
          gate: `latency.${route}`,
          limitMs: gate.limitMs,
          verdict: gate.verdict,
          ...(gate.detail ? { detail: gate.detail } : {}),
        });
      // Informational: the noise-floor leg, evaluated the same way; decides nothing.
      const floor = ioLeg.noiseFloor;
      if (floor)
        result.latency[route].noiseFloorLeg =
          floor.status === "leg"
            ? { status: "leg", ...evaluate(floor.legMs) }
            : floor.status === "none"
              ? {
                  status: "none",
                  detail: `no noise-floor leg up to ${Math.max(...prereg.budgets.ioLatency.calibrationRule.candidatesMs)} ms`,
                }
              : { status: "missing", detail: floor.detail };
      continue;
    }
    if (!latencyGated) continue;
    gates.push({
      gate: `latency.${route}`,
      verdict: latencyGate(ratio, addedMs, prereg.budgets.latency),
    });
  }
  if (testCase.correctness) {
    // decision.stress: every request in both arms must succeed (gated above).
  } else if (gated && treatmentErrors > 0 && baselineErrors === 0)
    gates.push({
      gate: "business-errors",
      verdict: "FAIL",
      detail: `${treatmentErrors} failed requests with the SDK on, none without`,
    });
  else if (baselineErrors > 0 || treatmentErrors > 0)
    problems.push(
      `failed requests: baseline ${baselineErrors}, treatment ${treatmentErrors}`,
    );
  result.verdict = worst([
    ...gates.map((gate) => gate.verdict),
    ...(problems.length ? ["INCONCLUSIVE"] : []),
  ]);
  return result;
}

/**
 * A/A attempt: analysis plus calibration check, as the runner and analyseRun
 * use it. The check looks at the numbers only; departures from the plan make
 * the run INCONCLUSIVE separately (analyseRun).
 */
export function calibrate(prereg, testCase, rounds, expectedSegments) {
  const analysed = analyseCase(prereg, testCase, rounds, expectedSegments);
  return { analysed, check: calibrationCheck(analysed.cpu, prereg.calibration) };
}

export const SUPPORTED_PREREGISTRATION = 5;

/** Stable JSON text (sorted keys) for comparing pre-registrations. */
const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
      : v,
  );

/**
 * Whole-run verdict. The plan (which cases, how many process pairs, rounds
 * and requests) is derived from the pre-registration, never taken from the
 * raw data. A run is INCONCLUSIVE when it is not counted (smoke options,
 * unpinned, uncommitted changes), when its A/A calibration is invalid, or
 * when any part departs from the plan; otherwise it is the worst case verdict.
 * `committedPreregistration`, when given, must equal the one in the raw data.
 */
export function analyseRun(raw, { committedPreregistration } = {}) {
  const prereg = raw.preregistration;
  if (prereg?.version !== SUPPORTED_PREREGISTRATION)
    throw new Error(
      `raw data uses pre-registration v${prereg?.version}; this analysis is for v${SUPPORTED_PREREGISTRATION}. Analyse it with analysis.mjs from the commit that recorded it (${raw.environment?.commit ?? "unknown"}).`,
    );
  const reasons = [];
  const inconclusive = (reason) => reasons.push(reason);
  if (
    committedPreregistration &&
    canonical(committedPreregistration) !== canonical(prereg)
  )
    inconclusive("pre-registration in the raw data differs from the committed one");
  if (raw.counted !== true)
    inconclusive(
      `not counted: ${(raw.notCountedBecause ?? []).join(", ") || "run not marked as counted"}`,
    );
  if (raw.environment?.pinned !== true)
    inconclusive("processes were not pinned to cores");
  const commit = String(raw.environment?.commit ?? "unknown");
  if (commit === "unknown" || commit.endsWith("+dirty"))
    inconclusive(`code under test is not a clean commit (${commit})`);
  if (raw.error) inconclusive(`harness error: ${raw.error}`);
  // The time budget is part of the plan: a run under another deadline could
  // finish cases that the registered one would stop (or stop cases it would
  // finish), so it is not counted.
  const deadline = raw.environment?.deadlineSeconds;
  if (deadline !== prereg.deadlineSeconds)
    inconclusive(
      `not counted: deadline ${Number.isFinite(deadline) ? `${deadline} s` : "not recorded"}, ${prereg.deadlineSeconds} s registered (BENCH_DEADLINE_SECONDS)`,
    );

  const multiplier = prereg.calibration.retrySegmentsMultiplier;
  const specFor = (id) => prereg.cases.find((c) => c.id === id);
  const isCpuAa = (entry) => (specFor(entry.case.id) ?? entry.case).role === "aa";
  const aa = raw.cases.filter(isCpuAa);
  const calibrations = aa.map((entry, attempt) => {
    const spec = specFor(entry.case.id) ?? entry.case;
    const expected = planFor(prereg, spec).segments * (attempt === 0 ? 1 : multiplier);
    return {
      attempt: attempt + 1,
      ...calibrate(prereg, spec, entry.rounds, expected),
    };
  });
  aa.forEach((entry, attempt) => {
    const spec = specFor(entry.case.id);
    if (!spec) inconclusive(`A/A attempt ${attempt + 1} (${entry.case.id}) is not pre-registered`);
    else if (canonical(spec) !== canonical(entry.case))
      inconclusive(`A/A attempt ${attempt + 1} ran with a different configuration than registered`);
  });
  for (const c of calibrations)
    if (c.analysed.problems.length)
      inconclusive(`A/A attempt ${c.attempt} departs from the plan: ${c.analysed.problems.join("; ")}`);
  if (aa.length > 2) inconclusive(`${aa.length} A/A attempts, at most 2 planned`);
  if (aa.length === 2 && calibrations[0].check.valid)
    inconclusive("A/A was repeated although the first attempt was valid");
  const calibration = calibrations.at(-1);
  const retried = aa.length >= 2;

  const seen = new Set();
  const cases = [];
  const analysedById = new Map();
  for (const entry of raw.cases) {
    if (isCpuAa(entry)) continue;
    const spec = specFor(entry.case.id);
    if (!spec) {
      inconclusive(`case ${entry.case.id} is not pre-registered`);
      continue;
    }
    if (canonical(spec) !== canonical(entry.case))
      inconclusive(`case ${spec.id} ran with a different configuration than registered`);
    if (seen.has(spec.id)) inconclusive(`case ${spec.id} ran more than once`);
    seen.add(spec.id);
    const plan = planFor(prereg, spec);
    const expected = plan.segments * (retried && plan.scaleOnRetry ? multiplier : 1);
    const analysed = analyseCase(prereg, spec, entry.rounds, expected, {
      entry,
      aaIo: spec.aa ? analysedById.get(spec.aa) : undefined,
    });
    if (spec.aa && !analysedById.has(spec.aa)) {
      analysed.problems.push(`its A/A ${spec.aa} did not run before it`);
      analysed.verdict = worst([analysed.verdict, "INCONCLUSIVE"]);
    }
    analysedById.set(spec.id, analysed);
    // A case cut short by a crash it FAILs on departs from the plan because
    // of that failure; the FAIL stands.
    const crashFailed = analysed.gates.some((g) => g.gate === "crash" && g.verdict === "FAIL");
    if (analysed.departures.length && !crashFailed)
      inconclusive(`case ${spec.id} departs from the plan: ${analysed.departures.join("; ")}`);
    cases.push(analysed);
  }

  let verdict;
  if (!calibration) {
    verdict = "INCONCLUSIVE";
    inconclusive("no A/A calibration in the run");
  } else if (!calibration.check.valid) {
    verdict = "INCONCLUSIVE";
    inconclusive(
      `A/A calibration invalid (half-width ${percentText(calibration.check.halfWidth)}, bias ${percentText(calibration.check.bias)})`,
    );
  } else {
    verdict = worst(cases.map((c) => c.verdict));
    for (const c of prereg.cases.filter((c) => c.role !== "aa"))
      if (!seen.has(c.id)) inconclusive(`pre-registered case ${c.id} missing`);
  }
  // Not counted, harness error or any departure from the plan: the
  // pre-registered rule is INCONCLUSIVE, whatever the cases measured.
  if (reasons.length) verdict = "INCONCLUSIVE";
  const result = { verdict, reasons, calibrations, cases };
  // Read beside the verdict, never changing it (decision.goReadingIoLatency).
  result.goReadingIoLatency = goReadingIoLatency(result, prereg.routes);
  return result;
}

/**
 * The GO reading of an INCONCLUSIVE real-I/O latency gate
 * (decision.goReadingIoLatency). Its parameters are fixed
 * here, as the pre-registration states them.
 */
export const GO_READING_IO_LATENCY = Object.freeze({
  maxUpperMs: 1.0,
  upperBoundCases: Object.freeze(["io-10"]),
  regressionCases: Object.freeze(["io-10", "io-50"]),
});

/**
 * How the GO decision reads the run (decision.goReadingIoLatency): a pure
 * function of an analysed run (`{ verdict, reasons, cases }`). It never
 * changes the run verdict, a case verdict or the 0.25 ms gate, and its words
 * are "GO-accept", "GO-fail" or "none", never PASS / FAIL.
 * - Run PASS: GO-accept (trivially). Any FAIL gate anywhere: GO-fail.
 * - Run INCONCLUSIVE and every non-PASS gate a real-I/O latency gate
 *   (latency.<route> of io-10 or io-50) that is INCONCLUSIVE, with no other
 *   source of INCONCLUSIVE (a run-level reason, a case problem other than a
 *   real-I/O gate case's missing route latency): GO-accept if (1) every io-10
 *   route's added-p95 95 % upper bound is < 1.0 ms and (2) no io-10 or io-50
 *   route's added-p95 95 % interval lies entirely above 0 (lower > 0);
 *   otherwise GO-fail. A route without a usable interval cannot satisfy (1);
 *   on io-50 it counts as showing no regression, and the reading says so.
 * - Any other INCONCLUSIVE: none.
 */
export function goReadingIoLatency(result, routes = ["read", "write", "outbound"]) {
  const { maxUpperMs, upperBoundCases, regressionCases } = GO_READING_IO_LATENCY;
  const ioIds = new Set([...upperBoundCases, ...regressionCases]);
  const cases = result.cases ?? [];
  const isIoLatencyGate = (c, g) => ioIds.has(c.id) && g.gate.startsWith("latency.");
  const bounds = [...ioIds].flatMap((id) => {
    const c = cases.find((x) => x.id === id);
    return routes.map((route) => {
      const i = c?.latency?.[route]?.p95AddedMs;
      const usable = Boolean(i) && Number.isFinite(i.lower) && Number.isFinite(i.upper);
      return {
        case: id,
        route,
        usable,
        lowerMs: usable ? i.lower : null,
        upperMs: usable ? i.upper : null,
        gate: c?.gates?.find((g) => g.gate === `latency.${route}`)?.verdict ?? null,
      };
    });
  });
  const reading = (value, why, extra = {}) => ({
    reading: value,
    runVerdict: result.verdict,
    maxUpperMs,
    why,
    bounds,
    notes: [],
    ...extra,
  });
  if (result.verdict === "PASS") return reading("GO-accept", ["run verdict PASS (trivially)"]);
  const failed = cases.flatMap((c) =>
    (c.gates ?? []).filter((g) => g.verdict === "FAIL").map((g) => `${c.id} ${g.gate} FAIL`),
  );
  if (result.verdict === "FAIL" || failed.length)
    return reading("GO-fail", failed.length ? failed : ["run verdict FAIL"]);
  const other = [...(result.reasons ?? [])];
  for (const c of cases) {
    for (const g of c.gates ?? [])
      if (g.verdict !== "PASS" && !(isIoLatencyGate(c, g) && g.verdict === "INCONCLUSIVE"))
        other.push(`${c.id} ${g.gate} ${g.verdict}`);
    const own = new Set(ioIds.has(c.id) ? (c.ioLatencyProblems ?? []) : []);
    for (const p of c.problems ?? []) if (!own.has(p)) other.push(`${c.id}: ${p}`);
  }
  const ioInconclusive = cases.some((c) =>
    (c.gates ?? []).some((g) => isIoLatencyGate(c, g) && g.verdict === "INCONCLUSIVE"),
  );
  if (!ioInconclusive) other.push("no real-I/O latency gate is INCONCLUSIVE");
  if (other.length)
    return reading("none", other.map((o) => `other INCONCLUSIVE: ${o}`));
  const why = [];
  const notes = [];
  for (const b of bounds) {
    if (upperBoundCases.includes(b.case)) {
      if (!b.usable) why.push(`${b.case} ${b.route}: no usable added-p95 interval, so (1) cannot hold`);
      else if (!(b.upperMs < maxUpperMs))
        why.push(`${b.case} ${b.route}: added-p95 upper bound ${b.upperMs.toFixed(3)} ms is not below ${maxUpperMs.toFixed(1)} ms`);
    }
    if (regressionCases.includes(b.case)) {
      if (b.usable && b.lowerMs > 0)
        why.push(`${b.case} ${b.route}: significant regression (added-p95 lower bound ${b.lowerMs.toFixed(3)} ms > 0)`);
      else if (!b.usable && !upperBoundCases.includes(b.case))
        notes.push(`${b.case} ${b.route}: no usable added-p95 interval; treated as not showing a regression`);
    }
  }
  return why.length
    ? reading("GO-fail", why, { notes })
    : reading(
        "GO-accept",
        [`every ${upperBoundCases.join(", ")} route's upper bound < ${maxUpperMs.toFixed(1)} ms and no ${regressionCases.join(" / ")} route shows a significant regression`],
        { notes },
      );
}

const percentText = (fraction) =>
  Number.isFinite(fraction) ? `${(fraction * 100).toFixed(2)} %` : "n/a";

const pct = (ratio) => `${((ratio - 1) * 100).toFixed(2)} %`;
const interval = (i, format) =>
  `${format(i.estimate)} [${format(i.lower)}, ${format(i.upper)}]`;
const ms = (value) => `${value.toFixed(3)} ms`;
const us = (value) => `${value.toFixed(2)} µs`;
const usPerSecond = (value) => `${value.toFixed(0)} µs/s`;
const num = (value, digits = 0) => (Number.isFinite(value) ? value.toFixed(digits) : "?");
const reasonsText = (reasons) =>
  reasons && typeof reasons === "object"
    ? Object.entries(reasons)
        .map(([reason, count]) => `${reason} ${count}`)
        .join(", ") || "none"
    : "?";

/** The noise-floor leg of a real-I/O case, in words (informational, not a gate). */
function noiseFloorLegText(prereg, floor) {
  if (!floor) return "none registered";
  const io = prereg.budgets.ioLatency;
  const floors = floor.noiseFloorMs
    ? ` (noise floors ${prereg.routes.map((r) => `${r} ${num(floor.noiseFloorMs[r], 3)}`).join(", ")} ms over ${io.calibrationRule.runsPerLoad} A/A calibration runs)`
    : "";
  if (floor.status === "leg") return `${floor.legMs} ms${floors}`;
  if (floor.status === "none") return `none up to ${Math.max(...io.calibrationRule.candidatesMs)} ms qualifies${floors}`;
  return `no usable noise-floor leg (${floor.detail})`;
}

/** An A/A route's resolvability, in words: the gate, then the noise-floor leg (informational). */
function aaResolveText(c, l, prereg) {
  if (l.resolvesGate === undefined) return "";
  const yes = (v) => (v ? "resolves" : "does NOT resolve");
  const gate = `${yes(l.resolvesGate)} ${prereg.budgets.ioLatency.maxAddedMs} ms (gate)`;
  if (c.ioLeg?.noiseFloor?.status === "leg")
    return `, ±${l.halfWidthMs.toFixed(3)}, ${gate}, ${yes(l.resolvesNoiseFloorLeg)} ${c.ioLeg.noiseFloor.legMs} ms (noise-floor leg, informational)`;
  return `, ±${l.halfWidthMs.toFixed(3)}, ${gate}`;
}

/**
 * The informational noise-floor leg's result for a route, in words that are not
 * a verdict (so they cannot be quoted as PASS / FAIL / INCONCLUSIVE): within,
 * outside, or undecided at the leg. The gate's verdict is printed apart.
 */
function noiseFloorLegReading(e, withDetail = false) {
  const words =
    e.verdict === "PASS"
      ? "within noise-floor leg"
      : e.verdict === "FAIL"
        ? "outside noise-floor leg"
        : "undecided at noise-floor leg";
  return withDetail && e.detail ? `${words} (${e.detail})` : words;
}

/** A real-I/O route's verdicts, in words: the gate and the noise-floor leg (informational). */
function ioRouteText(l) {
  if (!l.gate) return "";
  const floor = l.noiseFloorLeg;
  const informational = !floor
    ? ""
    : `; noise-floor leg (informational, not a gate) ${floor.status === "leg" ? `${floor.limitMs} ms: ${noiseFloorLegReading(floor)}` : floor.status === "none" ? "none" : "no usable leg"}`;
  return `, ${l.gate.limitMs} ms (gate): ${l.gate.verdict}${informational}`;
}

/** What a case is gated on, in words, for the report. */
function gateText(prereg, testCase) {
  const io = prereg.budgets.ioLatency;
  if (testCase.role === "aa") return "A/A (in-memory calibration)";
  if (testCase.role === "aa-io") {
    const forCase = ioCaseOfAa(prereg, testCase.id);
    const floor = forCase ? noiseFloorLegFor(prereg, forCase) : null;
    return `A/A: resolves ${io.maxAddedMs} ms (the gate) and unbiased?${floor?.status === "leg" ? ` (noise-floor leg ${floor.legMs} ms shown, informational)` : ""}`;
  }
  const parts = [];
  if (testCase.cpu === "per-operation")
    parts.push(`CPU ≤ ${budgetFor(prereg, testCase)} µs/op`);
  if (testCase.cpu === "comparator")
    parts.push(`CPU ratio vs OTel ≤ ${prereg.budgets.comparator.maxCpuRatio.toFixed(2)}`);
  if (testCase.latency === "gated") parts.push("latency");
  if (testCase.latency === "io") {
    const floor = noiseFloorLegFor(prereg, testCase);
    parts.push(
      `p95 ×${io.maxRatio} or +${io.maxAddedMs} ms${floor ? " (noise-floor leg shown, informational, not a gate)" : ""}`,
    );
  }
  if (testCase.correctness) parts.push("correctness");
  return parts.join(", ") || "reported only";
}

export function renderMarkdown(raw, analysis) {
  const lines = [];
  const env = raw.environment;
  const prereg = raw.preregistration;
  const ops = operationsPerRequest(prereg);
  lines.push(`# T6v2 overhead benchmark: ${analysis.verdict}`, "");
  lines.push(
    `PulseRill \`${env.commit}\`, Node ${env.node}, ${env.cpuModel}, ${env.logicalCpus} logical CPUs, pinned: ${env.pinned ? "yes" : "no"}, perf counters: ${env.perf}, deadline: ${Number.isFinite(env.deadlineSeconds) ? `${env.deadlineSeconds} s` : "not recorded"}.`,
    `Pre-registration v${prereg.version} (${prereg.registeredAt}). Started ${raw.startedAt}, ${Number.isFinite(raw.durationMs) ? `${(raw.durationMs / 60000).toFixed(1)} min` : "duration unknown"}. Intervals: ${(prereg.interval.confidence * 100).toFixed(0)} % Student t over process-pair means (CPU and in-memory latency: the mean of a pair's measured rounds; real-I/O latency: each pair's pooled p95 over all its measured requests, one value per pair).`,
    `Instrumented operations per request: ${ops.mean.toFixed(1)} (${prereg.routes.map((r) => `${r} ${ops.perRoute[r]} × ${prereg.routeMix[r]}`).join(", ")}: request wrapper + queries + outbound span).`,
    "",
  );
  for (const reason of analysis.reasons) lines.push(`- ${reason}`);
  if (analysis.reasons.length) lines.push("");
  lines.push("## A/A calibration (baseline against baseline)", "");
  for (const c of analysis.calibrations)
    lines.push(
      `- attempt ${c.attempt}: CPU ratio ${c.analysed.cpu ? interval(c.analysed.cpu, pct) : "n/a"}, half-width ${percentText(c.check.halfWidth)}, bias ${percentText(c.check.bias)}, ${c.check.valid ? "valid" : "INVALID"}${c.analysed.problems.length ? ` (${c.analysed.problems.join("; ")})` : ""}`,
    );
  lines.push("", "## Cases", "");
  lines.push(
    "Relative CPU is reported for every case and gated in none; the gate column says what decides each case.",
    "",
    "Added CPU µs / s is treatment minus baseline CPU per second of wall time: a cost fixed per second (the runtime-metrics event-loop monitor: an idle process used 3.2-3.8 ms of CPU per second with it, 0.06-0.07 ms without the SDK) stays constant there, while per operation it is divided by the request rate, so it weighs far more at the real-I/O rates (~50 req/s) than in the in-memory cases. In the closed-loop in-memory cases each arm runs as fast as it can, so there the column is mostly the difference in how busy the two cores were, not a fixed cost.",
    "",
    "| Case | Verdict | Gated on | CPU / request (95 % CI) | Added CPU µs / request | Added CPU µs / operation | Added CPU µs / s | p95 added, per route (ms, 95 % CI upper) | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const c of analysis.cases) {
    const spec = prereg.cases.find((s) => s.id === c.id) ?? c;
    const routes = Object.entries(c.latency ?? {})
      .map(
        ([route, l]) =>
          `${route} ${l.p95AddedMs.estimate.toFixed(3)} (≤${l.p95AddedMs.upper.toFixed(3)}), ×${l.p95Ratio.estimate.toFixed(3)}${aaResolveText(c, l, prereg)}${l.unbiased === false ? ", BIASED (interval excludes 0)" : ""}${ioRouteText(l)}`,
      )
      .join("; ");
    const failing = c.gates
      .filter((gate) => gate.verdict !== "PASS")
      .map((gate) => `${gate.gate} ${gate.verdict}${gate.detail ? ` (${gate.detail})` : ""}`);
    const entry = raw.cases.find((e) => e.case.id === c.id);
    const rejected = (entry?.sdk ?? []).filter((sdk) => sdk?.flushFailures > 0).length;
    if (c.collector === "healthy" && rejected)
      failing.push(`collector rejected exports in ${rejected} of ${entry.sdk.length} pairs (informational)`);
    if (entry?.rate)
      failing.push(
        `${entry.rate.ratePerSecond} req/s for ${(spec.utilisation * 100).toFixed(0)} % of a core (calibrated in ${entry.rate.calibratedIn})`,
      );
    lines.push(
      `| ${c.id} | ${c.verdict} | ${gateText(prereg, spec)} | ${c.cpu ? interval(c.cpu, pct) : "n/a"} | ${c.addedCpuUsPerRequest ? interval(c.addedCpuUsPerRequest, us) : "n/a"} | ${c.addedCpuUsPerOperation ? interval(c.addedCpuUsPerOperation, us) : "n/a"} | ${c.addedCpuUsPerSecond ? interval(c.addedCpuUsPerSecond, usPerSecond) : "n/a"} | ${routes} | ${[...failing, ...c.problems].join("; ")} |`,
    );
  }
  const stress = analysis.cases.filter((c) => c.gates.some((g) => g.gate === "stress.spans"));
  for (const c of stress) {
    const spans = c.gates.find((g) => g.gate === "stress.spans");
    const entry = raw.cases.find((e) => e.case.id === c.id);
    lines.push(
      "",
      `## ${c.id}: correctness at sample rate ${entry?.effectiveSampleRate ?? "?"}`,
      "",
      "| Pair | Spans generated | Stored by collector | Rejected, SDK total | Rejected by reason (collector) | Unaccounted | SDK dropped (items) | Pending (packets) | Peak RSS added | Shutdown | Accounting |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const a of spans.pairs) {
      const pair = entry?.pairs?.[a.segment];
      const rss = (pair?.maxRssBytes?.treatment - pair?.maxRssBytes?.baseline) / 2 ** 20;
      lines.push(
        `| ${a.segment + 1} | ${num(a.generated)} | ${num(a.accepted)} | ${num(a.rejected)} | ${reasonsText(a.rejectReasons)} | ${num(a.unaccounted)} | ${num(a.dropped)} | ${num(a.pendingPackets)} | ${num(rss, 1)} MiB | ${a.shutdown} | ${a.verdict} |`,
      );
    }
    lines.push(
      "",
      "Spans the collector rejected one by one: the SDK's `stats().rejectedSpans` gives only their total; the reasons are the collector's own per-reason counts for the pair. They count as accounted for except `span_conflict` (a span id already stored: a double send or two spans with one id), which stays unaccounted so it cannot offset silent loss. At the registered size the collector's quotas force SDK drops, so an INCONCLUSIVE accounting there is structural and not a near-pass. Gap: `stats().dropped` counts dropped items (one span, a packet of up to 2048 spans, or a metric packet) and `stats().pending` counts packets, so missing spans can be proven silent only when both are 0; otherwise the accounting is INCONCLUSIVE.",
    );
  }
  const ioCases = analysis.cases.filter((c) => c.role === "gate" && c.ioLeg);
  if (ioCases.length) {
    const io = prereg.budgets.ioLatency;
    lines.push(
      "",
      `## Real-I/O latency: the ${io.maxAddedMs} ms gate and the noise-floor leg (informational)`,
      "",
      `Every real-I/O load (${ioCases.map((c) => c.id).join(", ")}) is gated per route on p95 ratio ≤ ${io.maxRatio} or added p95 ≤ ${io.maxAddedMs} ms, only where this run's A/A resolves ${io.maxAddedMs} ms (its added-p95 interval within ±${io.maxAddedMs} ms) and is unbiased (its interval contains 0); otherwise that route is INCONCLUSIVE, and so is the run.${io.calibrationRule ? ` The noise-floor leg (budgets.ioLatency.calibrationRule: the smallest of ${io.calibrationRule.candidatesMs.join(" / ")} ms with every route's largest A/A half-width ≤ ${io.calibrationRule.marginFactor} × leg) is evaluated the same way beside it, informational, not a gate: it decides nothing.` : ""}`,
      "",
    );
    for (const c of ioCases)
      lines.push(
        `- ${c.id}: gated at ${c.ioLeg.legMs} ms.${c.ioLeg.noiseFloor ? ` Noise-floor leg (informational, not a gate): ${noiseFloorLegText(prereg, c.ioLeg.noiseFloor)}.` : ""}`,
      );
    lines.push(
      "",
      `| Case | Route | Added p95 ms (95 % CI) | p95 ratio (95 % CI) | Its A/A added p95 ms (95 % CI), half-width | Gate ${io.maxAddedMs} ms: verdict | Noise-floor leg (informational, not a gate): reading |`,
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    const three = (value) => value.toFixed(3);
    for (const c of ioCases) {
      const spec = prereg.cases.find((s) => s.id === c.id);
      const aaCase = analysis.cases.find((a) => a.id === spec?.aa);
      for (const route of prereg.routes) {
        const l = c.latency?.[route];
        if (!l) {
          lines.push(`| ${c.id} | ${route} | n/a | n/a | n/a | ${c.gates.find((g) => g.gate === `latency.${route}`)?.verdict ?? "n/a"} | n/a |`);
          continue;
        }
        const aaRoute = aaCase?.latency?.[route];
        const verdictText = (e) => (e ? `${e.verdict}${e.detail ? ` (${e.detail})` : ""}` : "n/a");
        const floor = l.noiseFloorLeg;
        const informational = !floor
          ? "n/a"
          : floor.status === "leg"
            ? `${floor.limitMs} ms: ${noiseFloorLegReading(floor, true)}`
            : floor.status === "none"
              ? `none (${floor.detail})`
              : `no usable leg (${floor.detail})`;
        lines.push(
          `| ${c.id} | ${route} | ${interval(l.p95AddedMs, three)} | ${interval(l.p95Ratio, (v) => v.toFixed(3))} | ${aaRoute ? `${interval(aaRoute.p95AddedMs, three)}, ±${three(aaRoute.halfWidthMs)}` : "n/a"} | ${verdictText(l.gate)} | ${informational} |`,
        );
      }
    }
  }
  const go = analysis.goReadingIoLatency;
  if (go) {
    lines.push(
      "",
      "## GO reading of real-I/O latency (pre-registered)",
      "",
      `Run verdict: **${analysis.verdict}**. This reading does not change it, any case verdict or the ${prereg.budgets.ioLatency.maxAddedMs} ms gate, which stays the verdict-deciding gate${analysis.verdict === "INCONCLUSIVE" ? "; the run is INCONCLUSIVE" : ""}. Rule (decision.goReadingIoLatency): when the run is INCONCLUSIVE only because real-I/O latency gates are INCONCLUSIVE, GO accepts it only if the 95 % upper bound of every ${GO_READING_IO_LATENCY.upperBoundCases.join(", ")} route's added p95 is below ${go.maxUpperMs.toFixed(1)} ms and no ${GO_READING_IO_LATENCY.regressionCases.join(" / ")} route shows a significant regression (its added-p95 95 % interval lies entirely above 0, at any size); otherwise GO-fail. A run that FAILs reads GO-fail, a PASS reads GO-accept, any other INCONCLUSIVE reads none. Real-application numbers are supporting evidence only and never enter this rule.`,
      "",
      "| Case | Route | Added p95 95 % lower bound (ms) | Added p95 95 % upper bound (ms) | Gate verdict |",
      "| --- | --- | --- | --- | --- |",
    );
    const bound = (v) => (v === null ? "n/a (no usable interval)" : v.toFixed(3));
    for (const b of go.bounds)
      lines.push(`| ${b.case} | ${b.route} | ${bound(b.lowerMs)} | ${bound(b.upperMs)} | ${b.gate ?? "n/a"} |`);
    lines.push("", `GO reading: **${go.reading}** (${go.why.join("; ")}).`);
    for (const note of go.notes) lines.push(`- Note: ${note}.`);
  }
  lines.push("", "## SDK state at the end of each case", "");
  for (const entry of raw.cases)
    for (const [segment, sdk] of (entry.sdk ?? []).entries())
      if (sdk)
        lines.push(
          `- ${entry.case.id} pair ${segment + 1}: sample rate ${entry.effectiveSampleRate ?? "n/a"}, dropped ${sdk.dropped ?? "?"}, flush failures ${sdk.flushFailures ?? "?"}, shutdown ${sdk.shutdown?.state ?? "?"}`,
        );
  const b = prereg.budgets;
  const ioGated = prereg.cases.filter((c) => c.latency === "io").map((c) => c.id).join(", ") || "none";
  lines.push(
    "",
    `Budgets: added CPU per operation ≤ ${b.cpuPerOperationUs.metrics} µs (metrics profile), ≤ ${b.cpuPerOperationUs.tracing} µs (tracing at sample rate 0.1), whatever the collector's state; CPU ratio against OpenTelemetry ≤ ${b.comparator.maxCpuRatio.toFixed(2)}; in-memory latency per route p95 ratio ≤ ${b.latency.maxRatio} or added p95 ≤ ${ms(b.latency.maxAddedMs)}; real-I/O latency (${ioGated}; pooled p95 per pair) ratio ≤ ${b.ioLatency.maxRatio} or added p95 ≤ ${ms(b.ioLatency.maxAddedMs)}, only where its A/A resolves it and its A/A added-p95 interval contains 0 (the noise-floor leg is shown beside it, informational, not a gate); stress peak RSS added ≤ ${b.stress.maxAddedPeakRssMiB} MiB (all upper CI bounds where an interval applies).`,
    "",
  );
  return lines.join("\n");
}
