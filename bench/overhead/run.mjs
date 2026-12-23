// T6v2 duet overhead benchmark runner and load generator.
//
//   node bench/overhead/run.mjs                 full pre-registered run
//   node bench/overhead/run.mjs --analyze FILE  recompute the verdict from saved raw data
//
// Smoke and diagnostic options (a run that uses any of them, whatever the
// value, is "not counted" and INCONCLUSIVE): --segments N, --rounds N (per
// pair), --warmup N, --requests N, --cases a,b, --cpu-prof, --loop-delay.
// A run is also not counted when the arms are not pinned, the working tree
// has uncommitted changes or the deadline (BENCH_DEADLINE_SECONDS) is not the
// registered one.
//
// Exit code: 0 PASS, 1 FAIL, 3 INCONCLUSIVE (every not-counted run included),
// 2 harness error (raw.json is still written, with an "error" field).
//
// Use scripts/bench-overhead.sh: it builds, then pins this process to the
// load-generator cores. The two service arms are pinned to one core each.
import { spawn, execFileSync } from "node:child_process";
import { createServer, Agent, request as httpRequest } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyseRun,
  calibrate,
  mulberry32,
  planFor,
  quantile,
  renderMarkdown,
} from "./analysis.mjs";
import { effectiveDeadlineSeconds, parseRunOptions } from "./options.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "../..");
const HARNESS_ERROR = 2;
const CALL_TIMEOUT_MS = 30000;

function verdictExitCode(verdict) {
  return verdict === "PASS" ? 0 : verdict === "FAIL" ? 1 : 3;
}

const prereg = JSON.parse(
  readFileSync(join(here, "preregistration.json"), "utf8"),
);
let parsed;
try {
  parsed = parseRunOptions(process.argv.slice(2), prereg);
} catch (error) {
  process.stderr.write(`[t6v2] ${error.message}\n`);
  process.exit(HARNESS_ERROR);
}
const { smoke } = parsed;

// ---- --analyze: recompute from saved data -------------------------------------
if (parsed.analyze) {
  try {
    const raw = JSON.parse(readFileSync(parsed.analyze, "utf8"));
    const analysis = analyseRun(raw, { committedPreregistration: prereg });
    process.stdout.write(renderMarkdown(raw, analysis) + "\n");
    process.exit(verdictExitCode(analysis.verdict));
  } catch (error) {
    process.stderr.write(`[t6v2] cannot analyse: ${error.message}\n`);
    process.exit(HARNESS_ERROR);
  }
}

/** "0-2,5" -> [0, 1, 2, 5]; anything malformed -> []. */
function expandCpuList(text) {
  const cpus = [];
  for (const part of String(text ?? "").trim().split(",").filter(Boolean)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) return [];
    for (let cpu = Number(match[1]); cpu <= Number(match[2] ?? match[1]); cpu++) cpus.push(cpu);
  }
  return cpus;
}
/** CPUs a process may run on, as the kernel reports them (Linux). */
function affinity(pid = "self") {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return expandCpuList(/^Cpus_allowed_list:\s*(.*)$/m.exec(status)?.[1]);
  } catch {
    return [];
  }
}
const sameSet = (a, b) =>
  a.length === b.length && [...a].sort((x, y) => x - y).every((v, i) => v === [...b].sort((x, y) => x - y)[i]);

// CPU numbers are compared as numbers ("0" and "00" are the same CPU).
const serviceCores = (process.env.BENCH_SERVICE_CORES ?? "")
  .split(",")
  .filter(Boolean)
  .map((cpu) => (/^\d+$/.test(cpu) ? String(Number(cpu)) : cpu));
const loadCores = process.env.BENCH_LOAD_CORES ?? "";
// Pinned means: two different service CPUs, a load-generator set that holds
// neither of them, and this process (the load generator) really confined to
// that set. Each arm's own affinity is checked when it starts.
const pinned =
  serviceCores.length === 2 &&
  serviceCores.every((cpu) => /^\d+$/.test(cpu)) &&
  serviceCores[0] !== serviceCores[1] &&
  expandCpuList(loadCores).length > 0 &&
  !expandCpuList(loadCores).some((cpu) => serviceCores.includes(String(cpu))) &&
  sameSet(affinity(), expandCpuList(loadCores));
const identity = {
  app: "bench",
  environment: "t6v2",
  service: "api",
};

function fullCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function commit() {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    return dirty ? `${sha}+dirty` : sha;
  } catch {
    return "unknown";
  }
}

function perfStatus() {
  try {
    execFileSync("perf", ["stat", "-e", "instructions", "-x,", "true"], {
      stdio: "pipe",
    });
    return "available (not used: CPU time is the pre-registered metric)";
  } catch {
    return "unavailable";
  }
}

// ---- child processes ------------------------------------------------------------
const children = new Set();
function startChild(script, env, core, extraNodeArgs = []) {
  const nodeArgs = [...extraNodeArgs, join(here, script)];
  const [command, commandArgs] =
    core !== undefined && core !== ""
      ? ["taskset", ["-c", String(core), process.execPath, ...nodeArgs]]
      : [process.execPath, nodeArgs];
  const child = spawn(command, commandArgs, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.add(child);
  child.on("exit", (code, signal) => {
    child.exitInfo = { code, signal };
    children.delete(child);
  });
  const ready = new Promise((resolveReady, rejectReady) => {
    const lines = createInterface({ input: child.stdout });
    lines.once("line", (line) => {
      try {
        resolveReady(JSON.parse(line));
      } catch (error) {
        rejectReady(error);
      }
    });
    child.once("exit", (code) =>
      rejectReady(new Error(`${script} exited early with ${code}`)),
    );
  });
  return { child, ready };
}
const killChildren = () => {
  for (const child of children) child.kill("SIGKILL");
};
process.on("exit", killChildren);
// Set once the run has started; a signal (Ctrl-C, the script's deadline)
// records why the run ended and lets the collector clean up.
let onStop = () => {};
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, async () => {
    try {
      await onStop(signal);
    } finally {
      killChildren();
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
  });

// ---- HTTP client helpers ------------------------------------------------------------
function call(agent, port, method, path, body) {
  return new Promise((resolveCall, rejectCall) => {
    const started = performance.now();
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent,
        headers: body
          ? {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            }
          : undefined,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolveCall({
            status: response.statusCode,
            ms: performance.now() - started,
            body: Buffer.concat(chunks),
          }),
        );
        response.on("error", rejectCall);
      },
    );
    outgoing.setTimeout(CALL_TIMEOUT_MS, () =>
      outgoing.destroy(
        new Error(`${method} ${path} on port ${port}: no answer in ${CALL_TIMEOUT_MS} ms`),
      ),
    );
    outgoing.on("error", rejectCall);
    outgoing.end(body);
  });
}

// ---- workload plan (identical for both arms) -------------------------------------------
function writeBody(index) {
  const items = Array.from({ length: 20 }, (_, line) => ({
    product: ((index * 37 + line * 101) % (prereg.workload.seedRows - 1)) + 1,
    quantity: 1 + ((index + line) % 3),
    price: 100 + ((index * 13 + line) % 900),
  }));
  return JSON.stringify({ customer: (index % 5000) + 1, items });
}

function roundPlan(roundIndex, requests) {
  const random = mulberry32(prereg.seed ^ (roundIndex * 2654435761));
  const plan = [];
  const counts = prereg.routes.map((route) =>
    Math.round(requests * prereg.routeMix[route]),
  );
  counts[0] += requests - counts.reduce((s, c) => s + c, 0);
  prereg.routes.forEach((route, r) => {
    for (let i = 0; i < counts[r]; i++) plan.push(route);
  });
  for (let i = plan.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [plan[i], plan[j]] = [plan[j], plan[i]];
  }
  return plan.map((route, i) => {
    const index = roundIndex * requests + i + 1;
    return route === "write"
      ? { route, method: "POST", path: "/write", body: writeBody(index) }
      : { route, method: "GET", path: `/${route}?id=${index}` };
  });
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/**
 * Open loop (real-I/O cases): Poisson arrivals at `rate` per second, the same
 * arrival times and requests for every arm in `targets`, independent of
 * completions. Arrivals are quantised by the timer (about 1 ms): an arrival
 * that is due is sent at once. Latency is measured from the actual send; the
 * lag behind the schedule is recorded.
 */
async function driveOpen(targets, plan, rate, seed) {
  const random = mulberry32(seed);
  const results = targets.map(() => ({
    latencies: Object.fromEntries(prereg.routes.map((r) => [r, []])),
    // Per request in plan order (null when it failed), so the analysis can
    // pool a pair's rounds and both arms' values stay request by request.
    byRequest: new Array(plan.length).fill(null),
    errors: 0,
  }));
  const lags = [];
  const pending = [];
  const started = performance.now();
  let arrival = started;
  for (const [i, step] of plan.entries()) {
    arrival += (-Math.log(1 - random()) / rate) * 1000;
    const wait = arrival - performance.now();
    if (wait > 1) await sleep(wait);
    lags.push(performance.now() - arrival);
    targets.forEach((arm, a) => {
      const sent = performance.now();
      pending.push(
        call(arm.agent, arm.port, step.method, step.path, step.body).then((result) => {
          if (result.status < 200 || result.status >= 300) results[a].errors++;
          else {
            const ms = performance.now() - sent;
            results[a].latencies[step.route].push(ms);
            results[a].byRequest[i] = ms;
          }
        }),
      );
    });
  }
  await Promise.all(pending);
  const wallMs = performance.now() - started;
  return results.map((result) => ({
    ...result,
    wallMs,
    sendLagP95Ms: lags.length ? quantile(lags, 0.95) : 0,
  }));
}

async function driveArm(arm, plan) {
  const latencies = Object.fromEntries(prereg.routes.map((r) => [r, []]));
  const started = performance.now();
  let next = 0;
  let errors = 0;
  await Promise.all(
    Array.from({ length: prereg.concurrencyPerArm }, async () => {
      while (next < plan.length) {
        const step = plan[next++];
        const result = await call(
          arm.agent,
          arm.port,
          step.method,
          step.path,
          step.body,
        );
        if (result.status < 200 || result.status >= 300) errors++;
        else latencies[step.route].push(result.ms);
      }
    }),
  );
  return { latencies, errors, wallMs: performance.now() - started };
}

const usage = async (arm) =>
  JSON.parse((await call(arm.agent, arm.port, "GET", "/__bench/usage")).body);

function summarise(values) {
  if (!values.length) return { count: 0 };
  return {
    count: values.length,
    p50: quantile(values, 0.5),
    p95: quantile(values, prereg.budgets.latency.percentile),
    p99: quantile(values, 0.99),
    max: Math.max(...values),
  };
}

// ---- one duet case -------------------------------------------------------------
function endpointFor(testCase, context) {
  switch (testCase.collector) {
    case "healthy":
      return `http://127.0.0.1:${context.collector.port}`;
    case "unresponsive":
      return `http://127.0.0.1:${context.unresponsivePort}`;
    case "down":
      return `http://127.0.0.1:${context.downPort}`;
    default:
      return `http://127.0.0.1:${context.downPort}`;
  }
}

async function startArms(testCase, context, cores, label, dbPorts = []) {
  const armConfig = (role) => ({
    profile: role === "baseline" ? testCase.baseline : testCase.profile,
    endpoint: endpointFor(testCase, context),
    token: context.collector?.token ?? `hm_${"0".repeat(24)}.${"A".repeat(43)}`,
    ...identity,
    instance: role,
    runtimeMetrics: prereg.sdk.runtimeMetrics,
    // The SDK's periodic export interval (60 s, its maximum): longer than any
    // pair, so /__bench/flush stays the pair's one export.
    flushMs: prereg.sdk.flushMs,
    tracingSampleRate: testCase.sampleRate ?? prereg.sdk.tracingSampleRate,
    otelExportIntervalMillis: prereg.otel.exportIntervalMillis,
    workload: prereg.workload,
    dependencyUrl: `http://127.0.0.1:${context.dependencyPort}`,
    ...(testCase.workload === "io"
      ? {
          dbPort: dbPorts[role === "baseline" ? 0 : 1],
          dbConnections: prereg.io.databaseConnections,
        }
      : {}),
  });
  const start = (role, core) =>
    startChild(
      "service.mjs",
      {
        BENCH_ARM: JSON.stringify(armConfig(role)),
        BENCH_LOOP_DELAY: smoke.loopDelay ? "1" : "0",
      },
      core,
      smoke.cpuProfile
        ? [
            "--cpu-prof",
            `--cpu-prof-dir=${join(context.outDir, "profiles")}`,
            `--cpu-prof-name=${label}-${role}.cpuprofile`,
          ]
        : [],
    );
  const baseline = start("baseline", cores[0]);
  const treatment = start("treatment", cores[1]);
  let b, t;
  try {
    [b, t] = await Promise.all([baseline.ready, treatment.ready]);
  } catch (error) {
    error.children = { baseline: baseline.child, treatment: treatment.child };
    throw error;
  }
  if (pinned) {
    const sets = [affinity(baseline.child.pid), affinity(treatment.child.pid)];
    if (sets[0].some((cpu) => sets[1].includes(cpu)))
      markNotCounted(`arms share CPUs (baseline [${sets[0]}], treatment [${sets[1]}])`);
  }
  if (pinned)
    for (const [role, child, core] of [
      ["baseline", baseline.child, cores[0]],
      ["treatment", treatment.child, cores[1]],
    ]) {
      const actual = affinity(child.pid);
      if (!sameSet(actual, [Number(core)]))
        markNotCounted(`${role} arm ran on CPUs [${actual}] instead of ${core}`);
    }
  // Open-loop arrivals can have many requests in flight; the client must not queue them.
  const maxSockets = testCase.workload === "io" ? 64 : 8;
  return {
    baseline: {
      port: b.port,
      agent: new Agent({ keepAlive: true, maxSockets }),
      child: baseline.child,
    },
    treatment: {
      port: t.port,
      agent: new Agent({ keepAlive: true, maxSockets }),
      child: treatment.child,
    },
  };
}

/** The arm that exited without being asked to, if any (waits up to 1 s for exits to land). */
async function crashOf(children) {
  for (let waited = 0; waited <= 1000; waited += 50) {
    for (const [role, child] of Object.entries(children))
      if (child.exitInfo && !child.expectExit) return { role, ...child.exitInfo };
    await sleep(50);
  }
  return null;
}

/** Spans the collector has stored for the treatment instance, once ingestion has settled. */
async function storedSpans(context) {
  const count = async () => {
    const response = await fetch(
      `http://127.0.0.1:${context.collector.benchPort}/spans?instance=treatment`,
    );
    return (await response.json()).count;
  };
  let last = await count();
  for (let i = 0; i < 15; i++) {
    await sleep(200);
    const next = await count();
    if (next === last) return next;
    last = next;
  }
  return last;
}

/** Spans the collector has rejected one by one for the benchmark service, by reason (cumulative). */
async function rejectCounts(context) {
  const response = await fetch(`http://127.0.0.1:${context.collector.benchPort}/rejects`);
  return (await response.json()).reasons;
}

/** Per-reason increase between two rejectCounts() readings (reasons with 0 left out). */
function rejectIncrease(before, after) {
  const increase = {};
  for (const [reason, count] of Object.entries(after)) {
    const added = count - (before[reason] ?? 0);
    if (added) increase[reason] = added;
  }
  return increase;
}

/**
 * Pre-registered rate calibration of a real-I/O case (prereg.io.calibration):
 * the same open-loop arrivals go to both arms of the pair, so neither arm
 * starts its first round warmer than the other; the rate comes from the
 * baseline arm's CPU per request only (the SDK is off there): rate = target
 * utilisation / measured CPU per request, repeated; never a measured round.
 */
async function calibrateRate(arms, target) {
  const rule = prereg.io.calibration;
  let rate = target / (rule.initialCpuUsPerRequest * 1e-6);
  const steps = [];
  for (let i = 0; i < rule.iterations; i++) {
    const plan = roundPlan(1000000 + i, Math.max(20, Math.round(rate * rule.seconds)));
    const [before, treatmentBefore] = await Promise.all([usage(arms.baseline), usage(arms.treatment)]);
    const [result, treatmentResult] = await driveOpen(
      [arms.baseline, arms.treatment],
      plan,
      rate,
      prereg.seed + 1000000 + i,
    );
    const [after, treatmentAfter] = await Promise.all([usage(arms.baseline), usage(arms.treatment)]);
    const cpuUsPerRequest = (after.cpuUs - before.cpuUs) / plan.length;
    steps.push({
      rate,
      requests: plan.length,
      errors: result.errors,
      cpuUsPerRequest,
      utilisation: (after.cpuUs - before.cpuUs) / (result.wallMs * 1000),
      // Informational: the treatment arm got the same traffic; its CPU does not set the rate.
      treatmentErrors: treatmentResult.errors,
      treatmentCpuUsPerRequest: (treatmentAfter.cpuUs - treatmentBefore.cpuUs) / plan.length,
    });
    rate = target / (cpuUsPerRequest * 1e-6);
  }
  return { ratePerSecond: Math.round(rate), steps };
}

async function stopArms(arms) {
  return Promise.all(
    ["baseline", "treatment"].map(async (role) => {
      arms[role].child.expectExit = true;
      const exited = once(arms[role].child, "exit");
      const response = await call(
        arms[role].agent,
        arms[role].port,
        "GET",
        "/__bench/shutdown",
      );
      const deadline = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${role} arm did not exit within 15 s`)), 15000).unref(),
      );
      await Promise.race([exited, deadline]);
      arms[role].agent.destroy();
      return JSON.parse(response.body);
    }),
  );
}

async function measureRound(arms, plan, random, flush = false, open = null) {
  const [b0, t0] = await Promise.all([
    usage(arms.baseline),
    usage(arms.treatment),
  ]);
  // Once per process pair the SDK exports inside a measured round, so the
  // transport (and its failure handling) is costed. Both arms get the call.
  if (flush)
    await Promise.all(
      ["baseline", "treatment"].map((role) =>
        call(arms[role].agent, arms[role].port, "GET", "/__bench/flush"),
      ),
    );
  const order =
    random() < 0.5 ? ["baseline", "treatment"] : ["treatment", "baseline"];
  const results = {};
  if (open) {
    const driven = await driveOpen(order.map((role) => arms[role]), plan, open.rate, open.seed);
    order.forEach((role, i) => (results[role] = driven[i]));
  } else
    await Promise.all(
      order.map((role) =>
        driveArm(arms[role], plan).then((r) => (results[role] = r)),
      ),
    );
  const [b1, t1] = await Promise.all([
    usage(arms.baseline),
    usage(arms.treatment),
  ]);
  const arm = (start, end, result) => ({
    cpuUs: end.cpuUs - start.cpuUs,
    requests: plan.length - result.errors,
    errors: result.errors,
    wallMs: result.wallMs,
    rssBytes: end.rssBytes,
    maxRssBytes: end.maxRssBytes,
    ...(result.sendLagP95Ms !== undefined ? { sendLagP95Ms: result.sendLagP95Ms } : {}),
    ...(end.loopDelayP99Ms !== undefined
      ? { loopDelayP99Ms: end.loopDelayP99Ms, loopDelayMaxMs: end.loopDelayMaxMs }
      : {}),
    latency: Object.fromEntries(
      Object.entries(result.latencies).map(([route, values]) => [
        route,
        {
          ...summarise(values),
          // Open loop: every request's latency (µs resolution, plan order).
          ...(result.byRequest
            ? {
                samplesMs: plan.flatMap((step, i) =>
                  step.route === route
                    ? [result.byRequest[i] === null ? null : Math.round(result.byRequest[i] * 1000) / 1000]
                    : [],
                ),
              }
            : {}),
        },
      ]),
    ),
  });
  return {
    startedFirst: order[0],
    baseline: arm(b0, b1, results.baseline),
    treatment: arm(t0, t1, results.treatment),
  };
}

async function runCase(testCase, context, caseIndex, multiplier) {
  const random = mulberry32(prereg.seed + caseIndex * 7 + multiplier);
  const plan = planFor(prereg, testCase);
  const segments = (smoke.segments || plan.segments) * (plan.scaleOnRetry ? multiplier : 1);
  const warmup = smoke.warmup ?? plan.warmupRoundsPerSegment;
  const rounds = smoke.rounds || plan.roundsPerSegment;
  const requests = smoke.requests || plan.requestsPerRound;
  // Alternate which core runs the SDK from one process pair to the next.
  const firstSwap = random() < 0.5;
  const saved = [];
  const sdk = [];
  const pairs = [];
  const cores = [];
  const result = {
    case: testCase,
    plannedSegments: segments,
    cores,
    rounds: saved,
    effectiveSampleRate: null,
    sdk,
    pairs,
  };
  let index = 0;
  for (let segment = 0; segment < segments; segment++) {
    const swap = (segment % 2 === 1) !== firstSwap;
    const pair = pinned
      ? swap
        ? [serviceCores[1], serviceCores[0]]
        : [serviceCores[0], serviceCores[1]]
      : [undefined, undefined];
    cores.push({ baseline: pair[0] ?? null, treatment: pair[1] ?? null });
    // Each database process stays with its core (real-I/O cases).
    const dbPorts = context.dbPorts
      ? swap
        ? [context.dbPorts[1], context.dbPorts[0]]
        : [context.dbPorts[0], context.dbPorts[1]]
      : [];
    let children = null;
    try {
      const before = testCase.correctness ? await storedSpans(context) : null;
      const rejectsBefore = testCase.correctness ? await rejectCounts(context) : null;
      const arms = await startArms(
        testCase,
        context,
        pair,
        `${testCase.id}-m${multiplier}-s${segment}`,
        dbPorts,
      );
      children = { baseline: arms.baseline.child, treatment: arms.treatment.child };
      let open = null;
      if (testCase.workload === "io") {
        if (!context.ioRates.has(testCase.utilisation)) {
          process.stderr.write(`[t6v2] calibrating the arrival rate for ${testCase.utilisation * 100} % ...\n`);
          const calibration = await calibrateRate(arms, testCase.utilisation);
          context.ioRates.set(testCase.utilisation, { ...calibration, calibratedIn: testCase.id });
        }
        result.rate = context.ioRates.get(testCase.utilisation);
        open = { rate: result.rate.ratePerSecond };
      }
      for (let round = 0; round < warmup + rounds; round++, index++) {
        const measured = await measureRound(
          arms,
          roundPlan(index, requests),
          random,
          round === warmup + Math.floor(rounds / 2),
          // Real-I/O warm-up rounds run closed loop (as fast as the arm serves,
          // like the in-memory cases): JIT and heap sizing settle per request,
          // so open-loop warm-up at 10 % would cost minutes.
          open && round >= warmup
            ? { ...open, seed: (prereg.seed + 7919 * (caseIndex + 1) + index) >>> 0 }
            : null,
        );
        saved.push({ index, segment, warmup: round < warmup, ...measured });
      }
      const finals = await stopArms(arms);
      sdk.push(finals[1].sdk);
      pairs.push({
        maxRssBytes: { baseline: finals[0].maxRssBytes, treatment: finals[1].maxRssBytes },
        sampling: finals[1].sampling,
        ...(before !== null ? { acceptedSpans: (await storedSpans(context)) - before } : {}),
        // Read after the stored count has settled: rejections are written in
        // the same collector transaction as the spans stored beside them.
        ...(rejectsBefore !== null
          ? { rejectReasons: rejectIncrease(rejectsBefore, await rejectCounts(context)) }
          : {}),
      });
      result.effectiveSampleRate = finals[1].effectiveSampleRate;
    } catch (error) {
      // A signal ends the run; anything but an arm that exited on its own is a harness error.
      if (stoppedBy) throw error;
      children ??= error.children;
      const crash = children ? await crashOf(children) : null;
      if (!crash) throw error;
      for (const child of Object.values(children)) child.kill("SIGKILL");
      result.crash = { ...crash, segment, error: String(error?.message ?? error) };
      process.stderr.write(`[t6v2] ${testCase.id}: ${crash.role} arm exited in pair ${segment + 1}; case stopped\n`);
      break;
    }
  }
  return result;
}

// ---- main -------------------------------------------------------------------------
const outDir = resolve(
  process.env.PULSERILL_BENCH_OUT ??
    join(
      root,
      ".local/bench",
      `overhead-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    ),
);
mkdirSync(outDir, { recursive: true });
const started = Date.now();
const environment = {
  commit: commit(),
  // The deadline scripts/bench-overhead.sh enforced on this run (options.mjs).
  deadlineSeconds: effectiveDeadlineSeconds(process.env.BENCH_DEADLINE_SECONDS),
  deadlineSetting: process.env.BENCH_DEADLINE_SECONDS ?? null,
  node: process.version,
  cpuModel: cpus()[0]?.model ?? "unknown",
  logicalCpus: cpus().length,
  pinned,
  serviceCores,
  loadCores,
  perf: perfStatus(),
};
const notCounted = [...parsed.notCounted];
if (!pinned)
  notCounted.push("not pinned (two distinct service CPUs, load generator confined to the others)");
if (environment.commit === "unknown" || environment.commit.endsWith("+dirty"))
  notCounted.push(`code is not a clean commit (${environment.commit})`);
if (environment.deadlineSeconds !== prereg.deadlineSeconds)
  notCounted.push(
    `deadline ${environment.deadlineSeconds ?? `unreadable (${environment.deadlineSetting})`} s, ${prereg.deadlineSeconds} s registered (BENCH_DEADLINE_SECONDS)`,
  );
// dist/ and sdk/dist/ are not tracked by git: only a build made by
// scripts/bench-overhead.sh from this commit is known to match the code. The
// script removes this stamp before building and writes HEAD and a fresh token
// into it after, passing the same token to this run only.
const buildStamp = (() => {
  try {
    return readFileSync(join(root, "dist", ".bench-build-commit"), "utf8").trim();
  } catch {
    return "";
  }
})();
if (
  !buildStamp ||
  !process.env.BENCH_BUILD_TOKEN ||
  buildStamp !== `${fullCommit()} ${process.env.BENCH_BUILD_TOKEN}`
)
  notCounted.push("build not made from this commit by scripts/bench-overhead.sh");
const raw = {
  kind: "pulserill-t6v2-overhead",
  preregistration: prereg,
  counted: notCounted.length === 0,
  notCountedBecause: notCounted,
  startedAt: new Date(started).toISOString(),
  environment,
  cases: [],
};
const writeRaw = () =>
  writeFileSync(join(outDir, "raw.json"), JSON.stringify(raw, null, 1));
function markNotCounted(reason) {
  if (raw.notCountedBecause.includes(reason)) return;
  raw.notCountedBecause.push(reason);
  raw.counted = false;
}
writeRaw();
const cases = prereg.cases.filter(
  (c) => !smoke.cases || smoke.cases.includes(c.id),
);
const context = { outDir, ioRates: new Map() };
const dependency = createServer((incoming, outgoing) => {
  const sku = new URL(incoming.url, "http://x").searchParams.get("sku");
  setImmediate(() => {
    outgoing.writeHead(200, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ sku, priceCents: 1999, currency: "EUR" }));
  });
});
dependency.keepAliveTimeout = 60000;
dependency.listen(0, "127.0.0.1");
await once(dependency, "listening");
context.dependencyPort = dependency.address().port;
// Accepts connections and never answers.
const held = new Set();
const unresponsive = createTcpServer((socket) => {
  held.add(socket);
  socket.on("close", () => held.delete(socket));
  socket.on("error", () => {});
});
unresponsive.listen(0, "127.0.0.1");
await once(unresponsive, "listening");
context.unresponsivePort = unresponsive.address().port;
// A port that refuses connections: bind, note it, close.
const refused = createTcpServer();
refused.listen(0, "127.0.0.1");
await once(refused, "listening");
context.downPort = refused.address().port;
await new Promise((r) => refused.close(r));
async function stopCollector() {
  const child = context.collectorChild;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  // SIGTERM lets the collector close its store and remove its data directory.
  const exited = once(context.collectorChild, "exit");
  context.collectorChild.kill("SIGTERM");
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
}
let stoppedBy;
onStop = async (signal) => {
  stoppedBy = signal;
  raw.error = `stopped by ${signal}`;
  raw.durationMs = Date.now() - started;
  try {
    writeRaw();
  } catch {}
  process.stderr.write(`[t6v2] stopped by ${signal}; partial raw data in ${join(outDir, "raw.json")}\n`);
  await stopCollector();
};

let exitCode = HARNESS_ERROR;
try {
  if (cases.some((c) => c.collector === "healthy")) {
    const collector = startChild(
      "collector.mjs",
      {
        BENCH_COLLECTOR: JSON.stringify(identity),
        BENCH_COLLECTOR_DIR: join(outDir, "collector-data"),
      },
      loadCores || undefined,
    );
    context.collectorChild = collector.child;
    context.collector = await collector.ready;
  }
  if (cases.some((c) => c.workload === "io")) {
    // One database process per service core (diagnose-io.mjs's db role), on
    // the load-generator CPUs.
    const databases = [0, 1].map(() =>
      startChild("diagnose-io.mjs", { DIAG_ROLE: "db" }, loadCores || undefined),
    );
    context.dbPorts = (await Promise.all(databases.map((db) => db.ready))).map((r) => r.port);
  }
  let multiplier = 1;
  for (const [index, testCase] of cases.entries()) {
    process.stderr.write(`[t6v2] ${testCase.id} ...\n`);
    const result = await runCase(testCase, context, index, multiplier);
    raw.cases.push(result);
    writeRaw();
    if (testCase.role !== "aa") continue;
    const attempt = multiplier === 1 ? 1 : 2;
    const { check } = calibrate(
      prereg,
      testCase,
      result.rounds,
      (smoke.segments || planFor(prereg, testCase).segments) * multiplier,
    );
    process.stderr.write(
      `[t6v2] A/A attempt ${attempt}: half-width ${(check.halfWidth * 100).toFixed(2)} % bias ${(check.bias * 100).toFixed(2)} % ${check.valid ? "valid" : "INVALID"}\n`,
    );
    if (check.valid) continue;
    if (attempt === 2) {
      process.stderr.write("[t6v2] A/A retry invalid: stopping, the run is INCONCLUSIVE\n");
      break;
    }
    multiplier = prereg.calibration.retrySegmentsMultiplier;
    process.stderr.write(`[t6v2] re-running A/A with ${multiplier}x process pairs\n`);
    const retry = await runCase(testCase, context, index, multiplier);
    raw.cases.push(retry);
    writeRaw();
    const second = calibrate(
      prereg,
      testCase,
      retry.rounds,
      (smoke.segments || planFor(prereg, testCase).segments) * multiplier,
    ).check;
    process.stderr.write(
      `[t6v2] A/A attempt 2: half-width ${(second.halfWidth * 100).toFixed(2)} % bias ${(second.bias * 100).toFixed(2)} % ${second.valid ? "valid" : "INVALID"}\n`,
    );
    if (!second.valid) {
      process.stderr.write("[t6v2] A/A retry invalid: stopping, the run is INCONCLUSIVE\n");
      break;
    }
  }
  raw.durationMs = Date.now() - started;
  if (commit() !== environment.commit)
    markNotCounted(`code changed during the run (now ${commit()})`);
  writeRaw();
  const analysis = analyseRun(raw, { committedPreregistration: prereg });
  let markdown = renderMarkdown(raw, analysis);
  if (!raw.counted)
    markdown = `> NOT COUNTED: ${raw.notCountedBecause.join(", ")}.\n\n` + markdown;
  writeFileSync(join(outDir, "report.md"), markdown);
  process.stdout.write(markdown + `\nRaw data and report: ${outDir}\n`);
  exitCode = verdictExitCode(analysis.verdict);
} catch (error) {
  // A signal also stops the arms, which surfaces here as an arm failure:
  // keep the signal as the reason and let the signal handler exit.
  if (stoppedBy) await new Promise(() => {});
  raw.error = String(error?.stack ?? error);
  raw.durationMs = Date.now() - started;
  try {
    writeRaw();
  } catch {}
  process.stderr.write(
    `[t6v2] harness error, partial raw data in ${join(outDir, "raw.json")}:\n${raw.error}\n`,
  );
  exitCode = HARNESS_ERROR;
} finally {
  await stopCollector();
  killChildren();
  for (const socket of held) socket.destroy();
  unresponsive.close();
  dependency.close();
  dependency.closeAllConnections();
}
process.exit(exitCode);
