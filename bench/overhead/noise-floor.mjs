// Applies the real-I/O noise-floor rule (preregistration.json
// budgets.ioLatency.calibrationRule) to the K A/A calibration runs of one load.
//
//   node bench/overhead/noise-floor.mjs io-10 <raw.json> <raw.json> <raw.json>
//
// Each raw.json must hold the load's A/A case (aa-io-10 for io-10, aa-io-50
// for io-50) exactly as committed, run at its registered plan: a run that
// departs from the plan is refused, never used. Prints, per route, every
// run's 95 % half-width of added p95, the noise floor (the largest), and the
// noise-floor leg the rule gives (or none), as Markdown and JSON. The leg is
// informational only, never a gate: both real-I/O loads are gated at
// budgets.ioLatency.maxAddedMs, 0.25 ms.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { aaHalfWidths, analyseCase, deriveIoLeg, planFor } from "./analysis.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const prereg = JSON.parse(readFileSync(join(here, "preregistration.json"), "utf8"));
const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
      : v,
  );

const [load, ...files] = process.argv.slice(2);
const rule = prereg.budgets.ioLatency.calibrationRule;
const aaId = rule?.aaCases?.[load];
if (!aaId) {
  process.stderr.write(`usage: noise-floor.mjs <${Object.keys(rule?.aaCases ?? {}).join("|")}> <raw.json> x ${rule?.runsPerLoad}\n`);
  process.exit(2);
}
const spec = prereg.cases.find((c) => c.id === aaId);
const plan = planFor(prereg, spec);
const runs = files.map((file) => {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const entries = (raw.cases ?? []).filter((e) => e.case?.id === aaId);
  if (entries.length !== 1) throw new Error(`${file}: ${entries.length} entries of ${aaId}, 1 expected`);
  const [entry] = entries;
  if (raw.error) throw new Error(`${file}: harness error: ${raw.error}`);
  if (canonical(entry.case) !== canonical(spec))
    throw new Error(`${file}: ${aaId} ran with a configuration other than the committed one`);
  for (const key of ["percentile"])
    if (raw.preregistration?.budgets?.ioLatency?.[key] !== prereg.budgets.ioLatency[key])
      throw new Error(`${file}: budgets.ioLatency.${key} differs from the committed one`);
  if (canonical(raw.preregistration?.io) !== canonical(prereg.io))
    throw new Error(`${file}: the real-I/O workload (io) differs from the committed one`);
  const analysed = analyseCase(prereg, spec, entry.rounds, plan.segments, { entry });
  if (analysed.departures?.length)
    throw new Error(`${file}: departs from the registered plan: ${analysed.departures.join("; ")}`);
  return {
    file,
    commit: raw.environment?.commit,
    startedAt: raw.startedAt,
    pinned: raw.environment?.pinned,
    ratePerSecond: entry.rate?.ratePerSecond,
    problems: analysed.problems,
    added: Object.fromEntries(prereg.routes.map((route) => [route, analysed.latency?.[route]?.p95AddedMs ?? null])),
    halfWidthMs: aaHalfWidths(analysed, prereg.routes),
  };
});
const derived = deriveIoLeg(
  runs.map((run) => run.halfWidthMs),
  rule,
  prereg.routes,
);

const f = (value) => (Number.isFinite(value) ? value.toFixed(3) : "n/a");
const lines = [
  `## ${load}: ${rule.runsPerLoad} runs of ${aaId} (${plan.segments} pairs of ${plan.warmupRoundsPerSegment} + ${plan.roundsPerSegment} rounds of ${plan.requestsPerRound})`,
  "",
  ...runs.map(
    (run, k) =>
      `- run ${k + 1}: ${run.file}, commit ${run.commit}, started ${run.startedAt}, pinned ${run.pinned}, ${run.ratePerSecond} req/s${run.problems.length ? `, problems: ${run.problems.join("; ")}` : ""}`,
  ),
  "",
  `| Route | ${runs.map((_, k) => `run ${k + 1} added p95 [95 % CI], half-width`).join(" | ")} | Noise floor | ≤ ${rule.marginFactor} × 0.25 / 0.5 / 1.0 / 2.0 ms |`,
  `| --- | ${runs.map(() => "---").join(" | ")} | --- | --- |`,
  ...prereg.routes.map((route) => {
    const floor = derived.noiseFloorMs[route];
    return `| ${route} | ${runs
      .map((run) => {
        const a = run.added[route];
        return a ? `${f(a.estimate)} [${f(a.lower)}, ${f(a.upper)}], ±${f(run.halfWidthMs[route])}` : "n/a";
      })
      .join(" | ")} | ${f(floor)} | ${rule.candidatesMs.map((leg) => (floor <= rule.marginFactor * leg ? "yes" : "no")).join(" / ")} |`;
  }),
  "",
  (derived.status === "leg"
    ? `Noise-floor leg for ${load}: ${derived.legMs} ms`
    : `No candidate up to ${Math.max(...rule.candidatesMs)} ms qualifies: ${load} has no noise-floor leg`) +
    ` (informational, not a gate; ${load} is gated at ${prereg.budgets.ioLatency.maxAddedMs} ms).`,
  "",
];
process.stdout.write(lines.join("\n") + "\n");
process.stdout.write(
  JSON.stringify(
    {
      load,
      aa: aaId,
      runs: runs.map(({ file, commit, startedAt, ratePerSecond, halfWidthMs }) => ({
        file,
        commit,
        startedAt,
        ratePerSecond,
        halfWidthMs,
      })),
      noiseFloorMs: derived.noiseFloorMs,
      legMs: derived.legMs,
      status: derived.status,
    },
    null,
    1,
  ) + "\n",
);
