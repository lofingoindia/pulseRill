// A day on one server: PulseRill and ClickHouse with the settings of deploy/,
// traces over OTLP and metrics and events over the HTTP protocol, a fault every
// few hours, and a comparison of every acknowledged item with what is stored.
//   PULSERILL_QA_DAY_SPANS   100000000
//   PULSERILL_QA_DAY_HOURS   24
//   PULSERILL_QA_DAY_CPUS    2           how many CPUs everything together may use
// GET / on port 8080 answers with the report. So does the log, every ten
// minutes. The run goes on from /qa/state.json after the container restarts,
// and starts nothing any more once /qa/report.json says how it ended.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setPriority } from "node:os";
import { setTimeout as pause } from "node:timers/promises";

const root = "/qa", base = "http://127.0.0.1:4187";
const number = (name, fallback) => {
  const value = Number(process.env["PULSERILL_QA_DAY_" + name] || fallback);
  assert(value > 0, "Invalid PULSERILL_QA_DAY_" + name);
  return value;
};
const batch = 512, perTrace = 8, gib = 1024 ** 3;
const packets = Math.ceil(number("SPANS", 1e8) / batch), spans = packets * batch;
const duration = number("HOURS", 24) * 3600000;
const scope = { app: "qa-day", environment: "qualification" };
const traced = ["api", "cart", "orders", "payments", "search"];
const measured = ["jobs", "mailer", "billing", "media", "reports"], instances = 4, every = 15000;
const rounds = Math.floor(duration / every);
const log = value => console.log(JSON.stringify({ at: new Date().toISOString(), ...value }));
const save = (name, value) => {
  writeFileSync(root + "/" + name + ".next", JSON.stringify(value), { mode: 0o600 });
  renameSync(root + "/" + name + ".next", root + "/" + name);
};
const load = name => existsSync(root + "/" + name) ? JSON.parse(readFileSync(root + "/" + name, "utf8")) : undefined;

// 24 cycles, an hour each in a full day: 50 minutes at 0.9 of the average rate
// and ten at 1.5 of it, 1,736 spans a second with 100 million a day.
const cycle = duration / 24;
function clock(packet) {
  const at = packet * batch / (spans / 24), whole = Math.floor(at), part = at - whole;
  return Math.floor((whole + (part < 0.75 ? part / 0.9 : 5 / 6 + (part - 0.75) / 1.5)) * cycle);
}
// Spans of a packet start inside it, so that ranges of packets are ranges of time.
const width = Math.floor(batch / (spans / duration * 1.5) * 1000 * 0.9);

// Ids look random and can be computed again in SQL: n * K modulo 2^64.
const K = { span: 0x9e3779b97f4a7c15n, trace: 0xd6e8feb86659fd93n };
const hex = (n, k) => BigInt.asUintN(64, BigInt(n) * k).toString(16).padStart(16, "0");
const sql = (n, k) => `bitAnd(toUInt64(${n}) * toUInt64(${k}), 18446744073709551615)`;
const scatter = n => Math.imul(n, 0x9e3779b1) >>> 0;
const attr = (key, value) => ({ key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value } });
function tracePacket(run, packet) {
  const at = run.epoch + clock(packet);
  const list = Array.from({ length: batch }, (_, i) => {
    const n = packet * batch + i, trace = Math.floor(n / perTrace), child = n % perTrace, random = scatter(n + 1);
    const micros = Math.floor(i * width / batch), took = child ? 200 + random % 40000 : 60000 + random % 200000;
    const nano = us => String(at + Math.floor(us / 1000)) + String(us % 1000).padStart(3, "0") + "000";
    const route = "/v1/shops/:shop/items/" + random % 20;
    return {
      traceId: hex(trace + 1, K.trace) + run.prefix, spanId: hex(n + 1, K.span),
      ...(child ? { parentSpanId: hex(trace * perTrace + 1, K.span) } : {}),
      name: child ? "SELECT items" : "GET " + route, kind: child ? 3 : 2,
      startTimeUnixNano: nano(micros), endTimeUnixNano: nano(micros + took),
      status: !child && trace % 100 === 0 ? { code: 2 } : {},
      attributes: child
        ? [attr("db.system.name", "postgresql"), attr("db.namespace", "shop"), attr("server.address", "db-" + random % 3),
          attr("server.port", 5432), attr("db.query.text", "SELECT id, name, price FROM items WHERE shop = $1 AND shelf = " + random % 500)]
        : [attr("http.request.method", "GET"), attr("http.route", route), attr("url.path", "/v1/shops/" + random % 9000 + "/items/" + random % 20),
          attr("http.response.status_code", trace % 100 === 0 ? 500 : 200), attr("user.id", "customer-" + trace),
          attr("user_agent.original", "Mozilla/5.0 (X11; Linux x86_64) Firefox/" + (120 + random % 20))],
    };
  });
  const service = traced[packet % traced.length];
  return { service, path: "/v1/traces", body: JSON.stringify({ resourceSpans: [{
    resource: { attributes: [attr("service.name", service), attr("service.instance.id", service + "-" + packet % 3)] },
    scopeSpans: [{ scope: { name: "qa" }, spans: list }] }] }) };
}
// What instance i adds in round k. Events carry a number of their own.
const counted = (i, k) => 1 + scatter(i * 7919 + k) % 50;
function ingestPackets(run, i, k) {
  const service = measured[i % measured.length], end = run.epoch + (k + 1) * every;
  const boot = createHash("sha256").update(run.prefix + i).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*/, "$1-$2-4$3-8$4-$5");
  const head = { version: 1, ...scope, service, instance: service + "-" + i, boot, sequence: k + 1, start: Math.max(end - every, Math.floor(end / 60000) * 60000), end };
  const histogram = Array.from({ length: 13 }, (_, b) => scatter(i + k * 31 + b) % 9);
  return [
    { service, path: "/v1/ingest/metrics", body: JSON.stringify({ ...head, metrics: [
      { name: "http.requests", value: counted(i, k), labels: { route: "/job/" + k % 4 } },
      { name: "http.active", value: k % 10, labels: {} },
      { name: "http.duration", count: histogram.reduce((a, b) => a + b, 0), sum: 1000, buckets: histogram, labels: { route: "/job/" + k % 4 } },
    ] }) },
    { service, path: "/v1/ingest/events", body: JSON.stringify({ ...head, events: [{ code: "recovered", severity: "info", durationMs: i * 1000 + k % 1000 }] }) },
  ];
}

// --- the two servers -------------------------------------------------------
class Service {
  constructor(name, command, args, options) { Object.assign(this, { name, command, args, options, wanted: false, starts: 0 }); }
  start() {
    this.wanted = true;
    if (this.child) return;
    const child = this.child = spawn(this.command, this.args, { ...this.options, stdio: ["ignore", "ignore", "pipe"] });
    this.starts++;
    let last = "";
    child.stderr.on("data", data => { last = (last + data).slice(-600); });
    child.on("error", () => {});
    child.on("close", (code, signal) => {
      this.child = undefined;
      if (!this.wanted) return;
      if (!this.expected) { report.unexpectedExits.push({ name: this.name, code, signal, last, at: Date.now() }); log({ exit: this.name, code, signal, last }); }
      this.expected = false;
      setTimeout(() => this.wanted && this.start(), 1000); // as `restart: unless-stopped` does
    });
  }
  /** Ends the process; done when its successor runs. */
  async signal(name) {
    while (!this.child) await pause(100); // it ended by itself just now, which is recorded
    const { starts } = this;
    this.expected = true;
    assert(this.child.kill(name), this.name + " does not run");
    while (this.starts === starts) await pause(100);
  }
  async stop(name = "SIGTERM") {
    this.wanted = false;
    this.child?.kill(name);
    for (let i = 0; i < 700 && this.child; i++) await pause(100);
    this.child?.kill("SIGKILL");
  }
  memory() {
    try { return 1024 * Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${this.child.pid}/status`, "utf8"))[1]); }
    catch { return 0; }
  }
}
const sha = value => createHash("sha256").update(value).digest("hex");

// --- the report ------------------------------------------------------------
const finished = load("report.json");
const report = finished ?? {
  completed: false, target: { spans, hours: duration / 3600000, packetsPerRound: measured.length * instances * 2 },
  acked: { spans: 0, metricPackets: 0, eventPackets: 0 }, repeatedOnPurpose: 0, retries: {}, refused: [],
  faults: [], unexpectedExits: [], restarts: 0, peakBytes: {}, readFailures: [], incidents: [], hours: [],
};
const histogram = () => new Array(10001).fill(0);
const quantiles = h => {
  const n = h.reduce((a, b) => a + b, 0);
  const at = q => { let left = Math.ceil(n * q); return h.findIndex(v => (left -= v) <= 0); };
  return n ? { n, p50: at(.5), p95: at(.95), p99: at(.99) } : { n };
};
const times = { ack: histogram(), ingest: histogram(), list: histogram(), detail: histogram(), attribute: histogram(), chart: histogram() };
const recent = { ack: histogram(), list: histogram(), detail: histogram() };
function took(kind, started) {
  const ms = Math.min(10000, Math.ceil(performance.now() - started));
  times[kind][ms]++;
  if (recent[kind]) recent[kind][ms]++;
}
const summary = () => ({ ...report, latencyMs: Object.fromEntries(Object.entries(times).map(([name, h]) => [name, quantiles(h)])) });
let shown = () => finished ?? summary();
createServer((request, response) => {
  response.writeHead(request.url === "/" ? 200 : 404, { "content-type": "application/json" });
  response.end(request.url === "/" ? JSON.stringify(shown(), null, 2) + "\n" : "{}");
}).listen(8080);

let end = () => process.exit();
process.on("SIGTERM", () => end());

async function qualify() {
  // As on the smallest documented host: 4 GB of memory, and few CPUs.
  setPriority(10);
  const allowed = /Cpus_allowed_list:\s*(\S+)/.exec(readFileSync("/proc/self/status", "utf8"))[1]
    .split(",").flatMap(part => { const [a, b = a] = part.split("-").map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });
  const cpus = allowed.slice(-number("CPUS", 2)).join(",");
  execFileSync("taskset", ["-acp", cpus, String(process.pid)], { stdio: "ignore" });
  const run = load("state.json") ?? { epoch: 0, prefix: randomBytes(8).toString("hex"), passwords: Object.fromEntries(["READ", "WRITE", "MIGRATE"].map(k => [k, randomBytes(24).toString("hex")])), traces: 0, rounds: 0, tokens: {} };
  // What was seen before a restart of the container counts as well.
  Object.assign(report, run.report);
  run.report = report;
  report.cpus = cpus.split(",").length;
  const memory = 4 * gib;
  mkdirSync(root + "/clickhouse", { recursive: true });
  const settings = { path: root + "/clickhouse/", tmp_path: root + "/clickhouse/tmp/", user_files_path: root + "/clickhouse/user_files/", listen_host: "127.0.0.1",
    max_server_memory_usage: Math.floor(memory * 0.6), ...Object.fromEntries(["mark_cache_size", "uncompressed_cache_size", "index_mark_cache_size", "index_uncompressed_cache_size"].map(k => [k, Math.floor(memory * 0.1)])) };
  const clickhouse = new Service("clickhouse", "clickhouse-server", ["--config-file=/etc/clickhouse-server/config.xml", "--", ...Object.entries(settings).map(([k, v]) => `--${k}=${v}`)], {
    cwd: root + "/clickhouse", env: { PATH: process.env.PATH,
    CLICKHOUSE_WATCHDOG_ENABLE: "0", // as the image sets it: the process started here is the server
    ...Object.fromEntries(Object.entries(run.passwords).map(([k, v]) => [`HM_CLICKHOUSE_${k}_SHA256`, sha(v)])) } });
  const data = root + "/pulserill";
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const environment = {
    PATH: process.env.PATH, NODE_ENV: "production", NODE_OPTIONS: "--max-old-space-size=2048", HM_DATA_DIR: data, HM_HOST: "127.0.0.1", HM_PORT: "4187", HM_CONSOLE_ORIGIN: base,
    HM_STORAGE_SOFT_MB: "4096", HM_STORAGE_HARD_MB: "6144", HM_MAX_APPS: "5", HM_MAX_RETENTION_DAYS: "30",
    HM_CLICKHOUSE_URL: "http://127.0.0.1:8123", HM_CLICKHOUSE_DATABASE: "pulserill",
    ...Object.fromEntries(Object.entries(run.passwords).flatMap(([k, v]) => [[`HM_CLICKHOUSE_${k}_USER`, "pulserill_" + k.toLowerCase()], [`HM_CLICKHOUSE_${k}_PASSWORD`, v]])),
  };
  const pulserill = new Service("pulserill", "node", ["dist-server/console/server/main.js"], { cwd: "/app/console", env: environment });
  const query = async (text, params = {}) => {
    const response = await fetch("http://127.0.0.1:8123/?" + new URLSearchParams({ default_format: "JSONEachRow", ...Object.fromEntries(Object.entries(params).map(([k, v]) => ["param_" + k, v])) }), { method: "POST", body: text, signal: AbortSignal.timeout(600000) });
    const body = await response.text();
    assert(response.ok, body.slice(0, 300));
    return body.split("\n").filter(Boolean).map(line => JSON.parse(line));
  };
  const until = async (what, seconds, check) => {
    for (const end = Date.now() + seconds * 1000; ; await pause(500)) {
      if (await Promise.resolve().then(check).catch(() => false)) return;
      assert(Date.now() < end, what + " did not happen in " + seconds + " s");
    }
  };
  const ready = async () => (await fetch(base + "/readyz", { signal: AbortSignal.timeout(3000) })).ok;
  clickhouse.start();
  await until("ClickHouse start", 120, () => query("SELECT 1"));
  if (!run.epoch) {
    await query("CREATE DATABASE IF NOT EXISTS pulserill");
    Object.assign(process.env, environment);
    const at = path => import("/app/console/dist-server/" + path);
    const { Store } = await at("src/store.js"), { configuration } = await at("src/config.js"), { bootstrapOwner } = await at("console/server/bootstrap/service.js");
    const store = new Store(configuration());
    try {
      await bootstrapOwner(store, "owner", randomUUID());
      for (const service of [...traced, ...measured]) {
        store.register({ ...scope, service, type: "api", displayName: service, metricNames: ["http.requests", "http.errors", "http.active", "http.duration"],
          labels: measured.includes(service) ? { route: [0, 1, 2, 3].map(n => "/job/" + n) } : {}, dependencies: [], expectedCadenceSeconds: 60 });
        run.tokens[service] = store.issue({ role: "ingest", owner: "qa", scopes: [scope], service }).token;
      }
      run.tokens.read = store.issue({ role: "read", owner: "qa", scopes: [scope] }).token;
    } finally { store.close(); }
  }
  pulserill.start();
  await until("PulseRill start", 300, ready);
  if (run.epoch) { report.restarts++; log({ resumed: run.traces }); }
  run.epoch ||= Math.ceil((Date.now() + 2000) / every) * every;
  report.started = new Date(run.epoch).toISOString();
  save("state.json", run);
  log({ started: report.started, target: report.target, cpus });

  // --- load: every packet is sent until it is answered ---------------------
  let stopped = false, quietUntil = 0;
  // `docker stop`, or the host goes down: the next start goes on from here.
  end = async () => {
    save("state.json", run);
    quietUntil = Infinity;
    await Promise.all([pulserill.stop(), clickhouse.stop()]);
    process.exit();
  };
  async function deliver({ service, path, body }, kind) {
    for (;;) {
      const started = performance.now();
      const response = await fetch(base + path, { method: "POST", body, signal: AbortSignal.timeout(10000),
        headers: { authorization: "Bearer " + run.tokens[service], "content-type": "application/json" } }).catch(() => undefined);
      const text = await response?.text().catch(() => undefined);
      if (response?.status === 200 && text !== undefined) {
        took(kind, started);
        const answer = text ? JSON.parse(text) : {};
        if (Number(answer.partialSuccess?.rejectedSpans ?? 0)) report.refused.push({ path, partial: answer.partialSuccess });
        return;
      }
      const reason = response ? response.status + " " + (/"(?:error|code|message)":"([^"]{1,60})/.exec(text ?? "")?.[1] ?? "") : "no answer";
      report.retries[path + " " + reason] = (report.retries[path + " " + reason] ?? 0) + 1;
      if (response && ![429, 500, 502, 503, 504].includes(response.status)) { report.refused.push({ path, reason }); return; }
      await pause(Math.min(30, Number(response?.headers.get("retry-after")) || 1) * 1000);
    }
  }
  // The lowest packet that is not yet answered: a restart goes on from there.
  const progress = key => { const done = new Set(); return n => { done.add(n); while (done.delete(run[key])) run[key]++; }; };
  const tracesDone = progress("traces"), roundsDone = progress("rounds");
  Object.assign(report.acked, { spans: run.traces * batch, metricPackets: run.rounds * measured.length * instances, eventPackets: run.rounds * measured.length * instances });
  let next = run.traces, latest = -1;
  async function sendTraces() {
    while (next < packets) {
      const packet = next++, due = run.epoch + clock(packet) + width / 1000;
      if (due > Date.now()) await pause(due - Date.now());
      const item = tracePacket(run, packet);
      await deliver(item, "ack");
      report.acked.spans += batch;
      tracesDone(packet);
      latest = Math.max(latest, packet);
      // The answer got lost: the sender repeats the same bytes.
      if (packet % 100 === 50) { await pause(1000); await deliver(item, "ack"); report.repeatedOnPurpose++; }
    }
  }
  async function sendRounds() {
    for (let k = run.rounds; k < rounds; k++) {
      const due = run.epoch + (k + 1) * every + 50;
      if (due > Date.now()) await pause(due - Date.now());
      await Promise.all(Array.from({ length: measured.length * instances }, async (_, i) => {
        const [metrics, events] = ingestPackets(run, i, k);
        await deliver(metrics, "ingest"); report.acked.metricPackets++;
        await deliver(events, "ingest"); report.acked.eventPackets++;
        if (k % 100 === 50) { await deliver(metrics, "ingest"); await deliver(events, "ingest"); report.repeatedOnPurpose += 2; }
      }));
      roundsDone(k);
    }
  }

  // --- a person at the Console ---------------------------------------------
  async function read(kind, path, params = {}) {
    const started = performance.now();
    const response = await fetch(base + path + "?" + new URLSearchParams({ ...scope, ...params }), { headers: { authorization: "Bearer " + run.tokens.read }, signal: AbortSignal.timeout(20000) });
    const body = await response.json();
    assert.equal(response.status, 200, path + " " + response.status);
    if (kind) took(kind, started);
    return body.data;
  }
  async function look(round) {
    const packet = latest, n = packet * batch / perTrace + 1, id = hex(n, K.trace) + run.prefix, to = Date.now();
    const service = traced[packet % traced.length];
    const list = await read("list", "/v1/traces", { service, from: to - 3600000, to, limit: 50 });
    assert(list.length === 50, "short trace list: " + list.length);
    const detail = await read("detail", "/v1/traces/" + id);
    assert.equal(detail.spans.length, perTrace, "trace detail");
    if (round % 10 === 0) {
      const found = await read("attribute", "/v1/traces", { service, from: to - 3600000, to, limit: 50, attributeKey: "user.id", attributeValue: "customer-" + (n - 1) });
      assert(found.length === 1 && found[0].id === id, "attribute search");
      for (const metric of ["http.requests", "http.duration"]) await read("chart", "/v1/metrics", { metric, from: to - 86400000, to, downsample: "1", limit: 300 });
    }
    const { incidents } = await read("", "/v1/overview");
    for (const { id: incident, service, reason, opened } of incidents)
      if (!report.incidents.some(known => known.id === incident)) { report.incidents.push({ id: incident, service, reason, opened }); log({ incident: reason, service }); }
  }
  async function console_() {
    for (let round = 1; !stopped; round++) {
      await pause(30000);
      if (stopped || latest < 0) continue;
      await look(round).catch(error => {
        if (Date.now() > quietUntil) { report.readFailures.push({ at: Date.now(), reason: String(error.message).slice(0, 200) }); log({ read: String(error.message).slice(0, 200) }); }
      });
    }
  }

  // --- faults --------------------------------------------------------------
  const outage = Math.min(600000, cycle / 6);
  const faults = [
    [2.5, "PulseRill killed", 0, () => pulserill.signal("SIGKILL")],
    [5.2, "ClickHouse killed", 0, () => clickhouse.signal("SIGKILL")],
    [8.9, "ClickHouse hangs for a minute", Math.min(60000, cycle / 10), async ms => {
      clickhouse.child.kill("SIGSTOP");
      const [answered] = await Promise.all([fetch("http://127.0.0.1:8123/?query=SELECT%201", { signal: AbortSignal.timeout(ms) }).then(() => true, () => false), pause(ms)]);
      clickhouse.child.kill("SIGCONT");
      assert(!answered, "ClickHouse did not hang");
    }],
    [11.5, "ClickHouse stopped for ten minutes", outage, async ms => { await clickhouse.stop(); await pause(ms); clickhouse.start(); }],
    [14.5, "PulseRill restarted", 0, () => pulserill.signal("SIGTERM")],
    [17.9, "both killed", 0, () => Promise.all([clickhouse.signal("SIGKILL"), pulserill.signal("SIGKILL")])],
    [20.5, "ClickHouse killed five times", 100000, async () => { for (let i = 0; i < 5; i++) { await clickhouse.signal("SIGKILL"); await pause(18000); } }],
  ];
  async function breakThings() {
    for (const [at, name, ms, act] of faults) {
      if (report.faults.some(fault => fault.name === name)) continue;
      const due = run.epoch + at * cycle;
      if (due > Date.now()) await pause(due - Date.now());
      if (stopped) return;
      const started = Date.now();
      quietUntil = started + ms + 300000;
      log({ fault: name });
      await act(ms);
      await until("recovery after: " + name, 600, async () => await query("SELECT 1") && await ready());
      quietUntil = Date.now() + 30000;
      report.faults.push({ name, at: started, readyAfterS: Math.max(0, Math.round((Date.now() - started - ms) / 1000)) });
      log({ recovered: name, readyAfterS: report.faults.at(-1).readyAfterS });
    }
  }

  async function watch() {
    for (let round = 1; !stopped; round++) {
      await pause(10000);
      save("state.json", run);
      for (const service of [pulserill, clickhouse]) report.peakBytes[service.name] = Math.max(report.peakBytes[service.name] ?? 0, service.memory());
      if (round % 60 && Date.now() < run.epoch + duration) continue;
      const line = { hours: +((Date.now() - run.epoch) / 3600000).toFixed(2), ackedSpans: report.acked.spans, late: Math.max(0, Math.round((Date.now() - run.epoch - clock(run.traces)) / 1000)),
        ackMs: quantiles(recent.ack), listMs: quantiles(recent.list), detailMs: quantiles(recent.detail),
        rssMB: [pulserill, clickhouse].map(s => Math.round(s.memory() / 1e6)), sqliteMB: Math.round(statSync(data + "/monitor.sqlite").size / 1e6),
        ...await query("SELECT round(sum(bytes_on_disk) / 1e6) AS clickhouseMB, count() AS parts FROM system.parts WHERE active AND database = 'pulserill'").then(rows => rows[0], () => ({})),
        refused: report.refused.length, readFailures: report.readFailures.length, incidents: report.incidents.length };
      Object.values(recent).forEach(h => h.fill(0));
      report.hours.push(line);
      log(line);
      if (Date.now() >= run.epoch + duration) await pause(50000);
    }
  }

  const sending = Promise.all([...Array.from({ length: 8 }, sendTraces), sendRounds()]);
  await Promise.all([sending.finally(() => { stopped = true; }), console_(), breakThings(), watch()]);
  report.sentUntil = new Date().toISOString();

  // --- what was acknowledged is stored, once -------------------------------
  log({ verifying: report.acked });
  await until("ready at the end", 300, ready);
  await until("delivery of waiting packets", 600, async () => (await read("", "/v1/capacity")).delivery.pendingPackets === 0);
  const differences = report.differences = [];
  const same = (what, actual, expected) => { if (Math.abs(Number(actual) - Number(expected)) > Math.abs(Number(expected)) * 1e-9 || (typeof expected === "string" && actual !== expected)) differences.push({ what, actual, expected }); };
  const step = Math.ceil(4e6 / batch);
  for (let from = 0; from < packets; from += step) {
    const to = Math.min(packets, from + step), count = (to - from) * batch;
    const params = { first: from * batch + 1, count, low: run.epoch + clock(from), high: run.epoch + (to === packets ? duration + 60000 : clock(to)), prefix: run.prefix };
    const within = "app = 'qa-day' AND start >= fromUnixTimestamp64Milli({low:Int64}) AND start < fromUnixTimestamp64Milli({high:Int64})";
    const [stored] = await query(`SELECT count() AS n, uniqExact(span_id) AS ids, toString(sum(cityHash64(span_id))) AS hash, countIf(lower(hex(substring(trace_id, 9))) != {prefix:String}) AS foreign, countIf(status = 'error') AS errors FROM pulserill.spans WHERE ${within}`, params);
    const [sent] = await query(`SELECT toString(sum(cityHash64(toFixedString(reverse(reinterpretAsFixedString(${sql("number + {first:UInt64}", K.span)})), 8)))) AS hash FROM numbers({count:UInt64})`, params);
    const name = `spans ${params.first}-${params.first + count - 1}: `;
    same(name + "rows", stored.n, count); same(name + "different ids", stored.ids, count); same(name + "ids", stored.hash, sent.hash); same(name + "of other traces", stored.foreign, 0);
    same(name + "with an error", stored.errors, Math.ceil(to * batch / perTrace / 100) - Math.ceil(from * batch / perTrace / 100));
    const [index] = await query(`SELECT sum(spans) AS n, uniqExact(trace_id) AS traces FROM pulserill.trace_index WHERE ${within}`, params);
    same(name + "in the trace index", index.n, count); same(name + "traces", index.traces, count / perTrace);
  }
  const [requests] = await query("SELECT sum(requests) AS n FROM pulserill.service_minute WHERE app = 'qa-day'");
  same("requests counted from traces", requests.n, spans / perTrace);
  let total = 0, events = 0;
  for (let k = 0; k < rounds; k++) for (let i = 0; i < measured.length * instances; i++) { total += counted(i, k); events += i * 1000 + k % 1000; }
  const packetsSent = rounds * measured.length * instances;
  for (const resolution of [60000, 300000, 3600000]) {
    const [metric] = await query("SELECT sumIf(value, metric = 'http.requests') AS value, sumIf(sum, metric = 'http.duration') AS duration FROM pulserill.metric_rollups FINAL WHERE app = 'qa-day' AND resolution = {resolution:UInt32} AND service IN ('jobs','mailer','billing','media','reports')", { resolution });
    same("http.requests at " + resolution, metric.value, total); same("http.duration at " + resolution, metric.duration, packetsSent * 1000);
  }
  const [stored] = await query("SELECT count() AS n, sum(duration) AS duration FROM pulserill.events FINAL WHERE app = 'qa-day'");
  same("events", stored.n, packetsSent); same("event contents", stored.duration, events);
  report.disk = (await query("SELECT table, sum(rows) AS rows, sum(bytes_on_disk) AS bytes FROM system.parts WHERE active AND database = 'pulserill' GROUP BY table ORDER BY table"));
  report.sqliteBytes = statSync(data + "/monitor.sqlite").size;
  await pulserill.stop();
  await clickhouse.stop();
  report.starts = { pulserill: pulserill.starts, clickhouse: clickhouse.starts };
  report.failures = [
    ...(differences.length ? ["stored data differs from acknowledged data"] : []), ...(report.refused.length ? ["packets refused"] : []),
    ...(report.unexpectedExits.length ? ["a server exited by itself"] : []), ...(report.readFailures.length ? ["reads failed outside a fault"] : []),
    ...(report.incidents.length ? ["an incident without a failing service"] : []), ...(report.faults.length < faults.length ? ["a fault did not run"] : []),
  ];
}

if (finished) log({ finished: finished.completed, failures: finished.failures });
else {
  await qualify().catch(error => { report.failures = [String(error.stack).slice(0, 1500)]; });
  report.completed = report.failures.length === 0;
  report.finished = new Date().toISOString();
  const final = summary();
  shown = () => final;
  save("report.json", final);
}
// The servers are gone; only the answer stays, for whoever reads the log later.
for (;;) { const { hours, ...rest } = shown(); log(rest); await pause(600000); }
