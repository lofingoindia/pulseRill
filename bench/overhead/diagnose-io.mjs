// Diagnostic (not a gate): how per-query synchronous work turns into request
// latency in an I/O-bound service. A write-like request runs N sequential
// queries, each a real loopback TCP round trip to a "database" process through
// a 4-connection pool, like a pooled SQL driver. Variants add, per query:
//   none     nothing (baseline)
//   sdk      the documented leaf-adapter pattern: beginOperation() + completion
//   spin-N   N µs of plain CPU work (a positive control with a known cost)
// Each variant runs in its own process pinned to the service core; the database
// and the driver have their own cores. Variants are interleaved in rounds so
// host drift hits all of them. Two load modes:
//   closed   `concurrency` requests kept in flight (at 4 this saturates the core)
//   open     Poisson arrivals at a fixed rate, calibrated on the baseline to a
//            target utilisation of the service core; same arrivals per round
// Needs Linux, `npm run build:sdk` first, and taskset with CPUs 0-3 unless the
// --service-core, --db-core and --driver-core options say otherwise.
// Reports per-request CPU, utilisation and latency, and per-query differences
// against the same round's baseline as min/median/max over rounds.
//
//   node bench/overhead/diagnose-io.mjs [--mode closed] [--concurrency 1,4] [--rounds 8]
//   node bench/overhead/diagnose-io.mjs --mode open [--utilisation 0.5,0.1] [--seconds 4]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer, connect } from "node:net";
import { createServer as createHttpServer, request as httpRequest, Agent } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const self = fileURLToPath(import.meta.url);
const role = process.env.DIAG_ROLE ?? "driver";

// ---- database: answers each 8-byte query frame immediately ----------------------
if (role === "db") {
  const server = createServer((socket) => {
    socket.setNoDelay(true);
    socket.on("data", (chunk) => {
      // One reply frame per query frame; frames are 8 bytes.
      for (let i = 0; i + 8 <= chunk.length; i += 8) socket.write(chunk.subarray(i, i + 8));
    });
  });
  server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: server.address().port })));
}

// ---- service: N sequential pooled queries per request -------------------------
if (role === "service") {
  const { variant, dbPort, queries, collectorless } = JSON.parse(process.env.DIAG_SERVICE);
  let monitor = null;
  if (variant === "sdk") {
    const { MonitorClient } = await import("../../sdk/dist/index.js");
    monitor = new MonitorClient({
      endpoint: "http://127.0.0.1:9", // refused: measures in-process work only
      token: `hm_${"0".repeat(24)}.${"A".repeat(43)}`,
      app: "bench",
      environment: "diag",
      service: "api",
      instance: "diag",
      sampleRate: 0,
      runtimeMetrics: false,
      timers: false,
    });
    void collectorless;
  }
  const spinUs = variant.startsWith("spin-") ? Number(variant.slice(5)) : 0;
  const spin = (us) => {
    const end = process.hrtime.bigint() + BigInt(Math.round(us * 1000));
    while (process.hrtime.bigint() < end);
  };
  // A 4-connection pool, FIFO waiters, one outstanding query per connection.
  const idle = [];
  const waiters = [];
  for (let i = 0; i < 4; i++) {
    const socket = connect(dbPort, "127.0.0.1");
    socket.setNoDelay(true);
    const conn = { socket, pending: null };
    socket.on("data", () => {
      const done = conn.pending;
      conn.pending = null;
      release(conn);
      done();
    });
    await new Promise((r) => socket.once("connect", r));
    idle.push(conn);
  }
  const release = (conn) => {
    const next = waiters.shift();
    if (next) next(conn);
    else idle.push(conn);
  };
  const acquire = () =>
    idle.length ? Promise.resolve(idle.pop()) : new Promise((r) => waiters.push(r));
  const frame = Buffer.alloc(8);
  const rawQuery = async () => {
    const conn = await acquire();
    await new Promise((resolve) => {
      conn.pending = resolve;
      conn.socket.write(frame);
    });
  };
  const query = monitor
    ? async () => {
        const complete = monitor.beginOperation("db.query", "db");
        try {
          await rawQuery();
          complete("ok");
        } catch (error) {
          complete("failed", error);
          throw error;
        }
      }
    : spinUs
      ? async () => {
          spin(spinUs / 2);
          await rawQuery();
          spin(spinUs / 2);
        }
      : rawQuery;
  const server = createHttpServer(async (incoming, outgoing) => {
    if (incoming.url === "/__usage") {
      const u = process.cpuUsage();
      outgoing.end(JSON.stringify({ cpuUs: u.user + u.system }));
      return;
    }
    for (let i = 0; i < queries; i++) await query();
    outgoing.end("{}");
  });
  server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: server.address().port })));
}

// ---- driver -------------------------------------------------------------------
if (role === "driver") {
  const { values } = parseArgs({
    options: {
      mode: { type: "string", default: "closed" },
      queries: { type: "string", default: "50" },
      concurrency: { type: "string", default: "1,4" }, // closed loop: requests kept in flight
      utilisation: { type: "string", default: "0.5,0.1" }, // open loop: target service-core utilisation
      seconds: { type: "string", default: "4" }, // open loop: seconds per variant per round
      rounds: { type: "string", default: "8" },
      requests: { type: "string", default: "400" }, // closed loop: requests per variant per round
      variants: { type: "string", default: "none,sdk,spin-2,spin-12" },
      "service-core": { type: "string", default: "0" },
      "db-core": { type: "string", default: "1" },
      "driver-core": { type: "string", default: "2,3" },
    },
  });
  const mode = values.mode;
  if (mode !== "closed" && mode !== "open") throw new Error("--mode must be closed or open");
  // An empty core option leaves that process unpinned.
  for (const name of ["service-core", "db-core", "driver-core"]) {
    if (!values[name]) continue;
    const { error, status } = spawnSync("taskset", ["-c", values[name], "true"], { stdio: "ignore" });
    if (error || status !== 0) {
      console.error(
        error
          ? "taskset (util-linux) is needed to pin the processes; pass --service-core= --db-core= --driver-core= to run unpinned"
          : `--${name} ${values[name]}: not a list of CPUs this process may use (see: taskset -cp $$)`,
      );
      process.exit(2);
    }
  }
  // Keep the driver (all its threads) off the service and database cores.
  if (values["driver-core"]) execFileSync("taskset", ["-a", "-cp", values["driver-core"], String(process.pid)], { stdio: "ignore" });
  const queries = Number(values.queries);
  const rounds = Number(values.rounds);
  const start = (env, core) => {
    const [command, args] = core ? ["taskset", ["-c", core, process.execPath, self]] : [process.execPath, [self]];
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const ready = new Promise((resolve, reject) => {
      createInterface({ input: child.stdout }).once("line", (l) => resolve(JSON.parse(l)));
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`the ${env.DIAG_ROLE} process stopped with code ${code} before it was ready`)));
    });
    return { child, ready };
  };
  const db = start({ DIAG_ROLE: "db" }, values["db-core"]);
  const { port: dbPort } = await db.ready;
  const agent = new Agent({ keepAlive: true, maxSockets: 64 });
  const get = (port, path) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ port, path, agent, host: "127.0.0.1" }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(body));
      });
      req.on("error", reject);
      req.end();
    });
  const usage = async (port) => JSON.parse(await get(port, "/__usage")).cpuUs;
  const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const spread = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return { min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1] };
  };
  // Deterministic PRNG (mulberry32): every variant in a round sees the same arrivals.
  const prng = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Closed loop: `concurrency` workers, each sends its next request when the last completes.
  const runClosed = async (port, concurrency) => {
    const latencies = [];
    let next = 0;
    const total = Number(values.requests);
    const t0 = performance.now();
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next++ < total) {
          const t = performance.now();
          await get(port, "/");
          latencies.push(performance.now() - t);
        }
      }),
    );
    return { latencies, wallMs: performance.now() - t0 };
  };
  // Open loop: Poisson arrivals at `rate` per second, independent of completions.
  // Latency is measured from when the request was actually sent; how late the
  // driver sent it relative to the schedule is reported separately (send lag).
  const runOpen = async (port, rate, seconds, seed) => {
    const random = prng(seed);
    const latencies = [];
    const lags = [];
    const pending = [];
    const t0 = performance.now();
    let arrival = t0;
    const end = t0 + seconds * 1000;
    while (true) {
      arrival += (-Math.log(1 - random()) / rate) * 1000;
      if (arrival >= end) break;
      let wait = arrival - performance.now();
      while (wait > 0) {
        // Coarse timer, then yield to I/O until the arrival time.
        await new Promise((r) => (wait > 2 ? setTimeout(r, wait - 1) : setImmediate(r)));
        wait = arrival - performance.now();
      }
      const sent = performance.now();
      lags.push(sent - arrival);
      pending.push(get(port, "/").then(() => latencies.push(performance.now() - sent)));
    }
    await Promise.all(pending);
    return { latencies, lags, wallMs: performance.now() - t0 };
  };

  // Measure one variant once: CPU per request, utilisation of the service core, latency.
  const measure = async (s, run) => {
    const before = await usage(s.port);
    const { latencies, lags, wallMs } = await run(s.port);
    const after = await usage(s.port);
    latencies.sort((a, b) => a - b);
    return {
      n: latencies.length,
      cpuUsPerRequest: (after - before) / latencies.length,
      utilisation: (after - before) / (wallMs * 1000),
      p50Ms: quantile(latencies, 0.5),
      p95Ms: quantile(latencies, 0.95),
      // Open loop: how late the driver sent requests relative to the schedule.
      ...(lags && { sendLagP95Ms: quantile(lags.sort((a, b) => a - b), 0.95) }),
    };
  };

  const startServices = async () => {
    const services = {};
    for (const variant of values.variants.split(",")) {
      // Variants share the service core but never run at the same time.
      const s = start(
        { DIAG_ROLE: "service", DIAG_SERVICE: JSON.stringify({ variant, dbPort, queries }) },
        values["service-core"],
      );
      services[variant] = { ...s, port: (await s.ready).port, rounds: [] };
    }
    return services;
  };

  // Interleaved rounds (rotated order, first round is warm-up), then per-round
  // differences against the baseline of the same round, summarised as min/median/max.
  const campaign = async (services, run, label) => {
    const variants = Object.keys(services);
    for (let round = 0; round < rounds + 1; round++) {
      const order = variants.map((_, i) => variants[(i + round) % variants.length]);
      for (const variant of order) {
        const m = await measure(services[variant], (port) => run(port, round));
        if (round > 0) services[variant].rounds.push(m);
      }
    }
    const base = services.none.rounds;
    const rows = variants.map((variant) => {
      const r = services[variant].rounds;
      const diff = (key, scale) => spread(r.map((m, i) => ((m[key] - base[i][key]) * scale) / queries));
      return {
        ...label,
        variant,
        requestsPerRound: median(r.map((m) => m.n)),
        cpuUsPerRequest: median(r.map((m) => m.cpuUsPerRequest)),
        utilisation: spread(r.map((m) => m.utilisation)),
        p50Ms: median(r.map((m) => m.p50Ms)),
        p95Ms: median(r.map((m) => m.p95Ms)),
        ...(r[0].sendLagP95Ms !== undefined && { sendLagP95Ms: median(r.map((m) => m.sendLagP95Ms)) }),
        addedCpuUsPerQuery: diff("cpuUsPerRequest", 1),
        addedP50UsPerQuery: diff("p50Ms", 1000),
        addedP95UsPerQuery: diff("p95Ms", 1000),
      };
    });
    for (const s of Object.values(services)) s.child.kill();
    return rows;
  };

  const results = [];
  if (mode === "closed") {
    for (const concurrency of values.concurrency.split(",").map(Number)) {
      const services = await startServices();
      results.push(...(await campaign(services, (port) => runClosed(port, concurrency), { concurrency })));
    }
  } else {
    for (const target of values.utilisation.split(",").map(Number)) {
      const services = await startServices();
      // Calibrate the arrival rate on the baseline at the operating point, since
      // CPU per request depends on load (batching under saturation).
      let rate = target / 1100e-6;
      for (let i = 0; i < 4; i++) {
        const m = await measure(services.none, (port) => runOpen(port, rate, 2, 1000 + i));
        rate = target / (m.cpuUsPerRequest * 1e-6);
      }
      rate = Math.round(rate);
      results.push(
        ...(await campaign(services, (port, round) => runOpen(port, rate, Number(values.seconds), round + 1), {
          targetUtilisation: target,
          ratePerSecond: rate,
        })),
      );
    }
  }
  db.child.kill();
  agent.destroy();
  console.log(
    JSON.stringify(
      {
        node: process.version,
        mode,
        queries,
        rounds,
        ...(mode === "closed" ? { requests: Number(values.requests) } : { seconds: Number(values.seconds) }),
        cores: { service: values["service-core"], db: values["db-core"], driver: values["driver-core"] },
        note: "added* are per-round differences against the baseline of the same round, per query: min/median/max over rounds",
        results,
      },
      null,
      1,
    ),
  );
}
