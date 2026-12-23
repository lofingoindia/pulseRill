// Sums the V8 CPU profiles that `run.mjs --cpu-prof` writes:
// self time per function for each arm, SDK frames, and the
// largest increases from baseline to treatment.
//
//   node bench/overhead/summarise-profiles.mjs <out>/profiles
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
if (!directory) {
  console.error("usage: summarise-profiles.mjs <profiles directory>");
  process.exit(2);
}

function selfTimes(file) {
  const profile = JSON.parse(readFileSync(file, "utf8"));
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const times = new Map();
  profile.samples.forEach((id, i) => {
    const frame = nodes.get(id).callFrame;
    const key = `${frame.functionName || "(anonymous)"} ${frame.url.split("/").slice(-2).join("/")}:${frame.lineNumber + 1}`;
    times.set(key, (times.get(key) ?? 0) + profile.timeDeltas[i] / 1000);
  });
  return times;
}

const arms = { baseline: new Map(), treatment: new Map() };
for (const name of readdirSync(directory).filter((f) => f.endsWith(".cpuprofile")))
  for (const [arm, total] of Object.entries(arms))
    if (name.includes(`-${arm}.`))
      for (const [key, ms] of selfTimes(join(directory, name)))
        total.set(key, (total.get(key) ?? 0) + ms);

const sum = (map, filter = () => true) =>
  [...map].filter(([key]) => filter(key)).reduce((s, [, ms]) => s + ms, 0);
const idle = (key) => key.startsWith("(idle)") || key.startsWith("(program)");
for (const [arm, total] of Object.entries(arms))
  console.log(`${arm}: total ${sum(total).toFixed(0)} ms, non-idle ${sum(total, (k) => !idle(k)).toFixed(0)} ms`);
const sdk = (key) => / dist\/(index|trace|metrics)\.js:/.test(key);
const sdkFrames = [...arms.treatment].filter(([key]) => sdk(key)).sort((a, b) => b[1] - a[1]);
console.log(`\nSDK self time (treatment): ${sum(arms.treatment, sdk).toFixed(0)} ms`);
for (const [key, ms] of sdkFrames.slice(0, 15)) console.log(`  ${ms.toFixed(1).padStart(7)} ms  ${key}`);
const keys = new Set([...arms.baseline.keys(), ...arms.treatment.keys()]);
const delta = [...keys]
  .map((key) => [key, (arms.treatment.get(key) ?? 0) - (arms.baseline.get(key) ?? 0)])
  .sort((a, b) => b[1] - a[1]);
console.log("\nLargest increases, treatment minus baseline:");
for (const [key, ms] of delta.slice(0, 15)) console.log(`  ${ms.toFixed(1).padStart(7)} ms  ${key}`);
