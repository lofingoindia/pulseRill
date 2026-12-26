// A quick regression check of what the SDK's hot path costs, for developers.
//
//   npm run build:sdk && npm run bench:abba                        # added CPU over no SDK
//   npm run bench:abba -- --against <other checkout>/sdk/dist      # this build against another
//
// Both arms run in one process, in rounds ordered A B B A, so a drift over
// time (JIT, heap, host speed) hits both alike. Each case is repeated in fresh
// processes, and the interval is over their means. It is not the release gate:
// README.md ("Quick check") says what it leaves out.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { pairInterval } from "./analysis.mjs";

const self = fileURLToPath(import.meta.url);
const current = fileURLToPath(new URL("../../sdk/dist", import.meta.url));

/** `operations` includes the request itself; every case gets a similar round length. */
const cases = {
  // Unlabelled operations, no tracing.
  metrics: { sampleRate: 0, operations: 26, requests: 270 },
  labels: { sampleRate: 0, operations: 26, requests: 270, labelled: true },
  tracing: { sampleRate: 0.1, operations: 26, requests: 270 },
  // Every request is a new trace, in a process that has already seen the
  // 10,000 trace ids the SDK keeps track of. At most 2048 spans are buffered.
  "trace-ids": { sampleRate: 1, operations: 2, requests: 500, earlierTraces: 10_500 },
};
const warmupBlocks = 25;

/** What a comparison of two builds shows, beyond what the A/A case shows of itself. */
export function compare({ lower, upper }, aa) {
  const noise = Math.max(Math.abs(aa.lower), Math.abs(aa.upper));
  if (lower > noise) return "slower";
  if (upper < -noise) return "faster";
  return "no difference seen";
}

async function arm(sdk, name, { sampleRate, operations, labelled, earlierTraces = 0 }) {
  let client;
  if (sdk) {
    // The query gives each arm its own copy of the module and its state.
    const { MonitorClient } = await import(`${pathToFileURL(resolve(sdk, "index.js"))}?arm=${name}`);
    const options = {
      endpoint: "http://127.0.0.1:9",
      token: "hm_" + "0".repeat(24) + "." + "A".repeat(43),
      app: "bench",
      environment: "bench",
      service: "api",
      instance: name,
      timers: false,
      maxTracesPerSecond: Infinity,
      transport: async () => Response.json({}),
    };
    if (earlierTraces) {
      const earlier = new MonitorClient({ ...options, sampleRate: 1 });
      for (let i = 0; i < earlierTraces; i++)
        await earlier.span("earlier", "server", () => {}, { root: true });
      await earlier.shutdown();
    }
    client = new MonitorClient({ ...options, sampleRate });
  }
  const work = (value) => Promise.resolve(value + 1);
  // The documented leaf-adapter pattern, as in service.mjs.
  const query = !client
    ? work
    : (value) => {
        const complete = labelled
          ? client.beginOperation("db.query", "db", { engine: "postgresql", operation: "query" })
          : client.beginOperation("db.query", "db");
        const pending = work(value);
        void pending.then(
          () => complete("success"),
          (failure) => complete("failed", failure),
        );
        return pending;
      };
  const handler = async () => {
    let value = 0;
    for (let i = 1; i < operations; i++) value = await query(value);
    return new Response(String(value));
  };
  return {
    serve: client ? client.request("/orders/:id", handler) : handler,
    flush: async () => client?.flush(),
  };
}

/** One process: mean CPU µs per operation that B costs over A. */
async function measure({ a, b, test, blocks }) {
  const spec = cases[test];
  const armA = await arm(a, "a", spec);
  const armB = await arm(b, "b", spec);
  const request = new Request("http://bench.local/orders/1");
  const round = async ({ serve, flush }) => {
    let left = spec.requests;
    const worker = async () => {
      while (left-- > 0) await serve(request);
    };
    const before = process.cpuUsage();
    await Promise.all([worker(), worker()]);
    const { user, system } = process.cpuUsage(before);
    await flush(); // not measured, and keeps the span buffer from filling
    return (user + system) / (spec.requests * spec.operations);
  };
  let sum = 0;
  for (let block = -warmupBlocks; block < blocks; block++) {
    const order = block % 2 ? [armA, armB, armB, armA] : [armB, armA, armA, armB];
    let added = 0;
    for (const next of order) added += (next === armB ? 1 : -1) * (await round(next));
    if (block >= 0) sum += added / 2;
  }
  return sum / blocks;
}

function main() {
  const { values } = parseArgs({
    options: {
      against: { type: "string" },
      case: { type: "string", multiple: true, default: Object.keys(cases) },
      runs: { type: "string", default: "5" },
      blocks: { type: "string", default: "60" },
    },
  });
  const unknown = values.case.filter((name) => !Object.hasOwn(cases, name));
  if (unknown.length) throw new Error(`--case ${unknown[0]}: known are ${Object.keys(cases).join(", ")}`);
  const whole = (name, min) => {
    if (!/^\d+$/.test(values[name]) || Number(values[name]) < min)
      throw new Error(`--${name} must be a whole number >= ${min}`);
    return Number(values[name]);
  };
  const runs = whole("runs", 2);
  const blocks = whole("blocks", 1);
  const other = values.against && resolve(values.against);
  const run = (test, a, b) =>
    pairInterval(
      Array.from({ length: runs }, (_, i) => {
        // Every other process swaps the arms: the one loaded first may be favoured.
        const swap = i % 2 === 1;
        const job = { test, blocks, a: swap ? b : a, b: swap ? a : b };
        const child = spawnSync(process.execPath, [self, "--measure", JSON.stringify(job)], { encoding: "utf8" });
        if (child.status !== 0) throw new Error(child.stderr || `measuring ${test} failed`);
        return [(swap ? -1 : 1) * Number(child.stdout)];
      }),
      { confidence: 0.95 },
    );
  const show = (name, { estimate, lower, upper }, verdict = "") =>
    console.log(
      `${name.padEnd(10)} ${estimate.toFixed(3).padStart(7)} [${lower.toFixed(3)}, ${upper.toFixed(3)}]  ${verdict}`.trimEnd(),
    );
  console.log(
    `CPU µs per operation that this build adds over ${other ? other : "no SDK"} (95 % CI, ${runs} processes)`,
  );
  let slower = false;
  for (const test of values.case) {
    // The same build twice: what the check reads when nothing changed.
    const aa = run(test, current, current);
    show(`${test} A/A`, aa);
    const interval = run(test, other, current);
    const verdict = other ? compare(interval, aa) : "";
    slower ||= verdict === "slower";
    show(test, interval, verdict);
  }
  process.exitCode = slower ? 1 : 0;
}

if (process.argv[2] === "--measure") {
  console.log(await measure(JSON.parse(process.argv[3])));
  process.exit(0);
} else if (resolve(process.argv[1] ?? "") === self) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2; // as in run.mjs: 1 is a verdict
  }
}
