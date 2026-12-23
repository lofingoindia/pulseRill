// Command-line options of run.mjs. Any smoke or diagnostic option marks the
// run "not counted", whatever its value; numeric values must be whole numbers.
import { parseArgs } from "node:util";

const minimum = { segments: 2, rounds: 1, warmup: 0, requests: 1 };

export function parseRunOptions(argv, prereg) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      analyze: { type: "string" },
      segments: { type: "string" },
      rounds: { type: "string" },
      warmup: { type: "string" },
      requests: { type: "string" },
      cases: { type: "string" },
      "cpu-prof": { type: "boolean" },
      "loop-delay": { type: "boolean" },
    },
  });
  const notCounted = [];
  const smoke = {};
  for (const [name, min] of Object.entries(minimum)) {
    const text = values[name];
    if (text === undefined) continue;
    if (!/^\d+$/.test(text) || Number(text) < min)
      throw new Error(`--${name} must be a whole number >= ${min}`);
    smoke[name] = Number(text);
    notCounted.push(`--${name} ${text}`);
  }
  if (values.cases !== undefined) {
    const ids = values.cases.split(",").filter(Boolean);
    const known = new Set(prereg.cases.map((c) => c.id));
    const unknown = ids.filter((id) => !known.has(id));
    if (!ids.length || unknown.length)
      throw new Error(`--cases: unknown or empty (${unknown.join(", ")}); known: ${[...known].join(", ")}`);
    smoke.cases = ids;
    notCounted.push(`--cases ${values.cases}`);
  }
  smoke.cpuProfile = values["cpu-prof"] === true;
  smoke.loopDelay = values["loop-delay"] === true;
  if (smoke.cpuProfile) notCounted.push("--cpu-prof");
  if (smoke.loopDelay) notCounted.push("--loop-delay");
  return { analyze: values.analyze, smoke, notCounted };
}

/**
 * The deadline in seconds that scripts/bench-overhead.sh enforces with
 * `timeout`, from BENCH_DEADLINE_SECONDS as the script reads it
 * (`${BENCH_DEADLINE_SECONDS:-1200}`: 1200 when unset or empty; timeout's
 * s / m / h / d suffixes). null when timeout would not read it as a duration.
 * Recorded in raw.json; a run whose deadline is not the registered one is not
 * counted.
 */
export function effectiveDeadlineSeconds(text) {
  if (text === undefined || text === null || text === "") return 1200;
  const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(String(text));
  if (!match) return null;
  return Number(match[1]) * { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2]];
}
