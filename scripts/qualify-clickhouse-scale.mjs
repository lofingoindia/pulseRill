// Linux qualification runner only. Pre-provision an empty disposable scope
// qa-scale/qualification, service api, and a read-only ClickHouse QA account.
// The cluster fault hook is an absolute executable owned by the lab operator.
// It receives one named action and must verify it before exiting successfully.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { clickHouse } from "../dist/src/clickhouse.js";
import { qualificationReport } from "./qualification-directory.mjs";

const reportPath = qualificationReport();
const qa = name => process.env["PULSERILL_QA_" + name] ?? "";
assert(qa("DISPOSABLE") === "1", "Refusing a non-disposable target");
const cluster = qa("SCALE_MODE") === "cluster";
assert(cluster || qa("SCALE_MODE") === "single", "Set PULSERILL_QA_SCALE_MODE");
const scope = { app: "qa-scale", environment: "qualification" };
const service = "api";
const token = qa("INGEST_TOKEN");
const readToken = qa("READ_TOKEN");
assert(token && readToken && token !== readToken, "Separate scoped QA tokens required");
function origin(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Error("Invalid QA origin"); }
  assert(url.origin === raw && (url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))),
  "Use an HTTPS origin, or HTTP loopback, without credentials or trailing slash");
  return url.origin;
}
const gateways = qa("GATEWAYS").split(",").map(origin);
const control = origin(qa("CONTROL"));
assert(!cluster || (new Set(gateways).size >= 3 && isAbsolute(qa("FAULT_HOOK"))),
  "Cluster mode requires three different gateways and an absolute fault-hook executable");
const rate = cluster ? 176000 : 42000000 / 3600;
const count = cluster ? rate * 3600 : 1000000000;
const batch = cluster ? 512 : 4096;
const lanes = cluster ? 8 : 1;
const packets = Math.ceil(count / batch);
const clock = packet => Math.floor(packet * batch * 1000 / rate);
const hex = n => n.toString(16).padStart(16, "0");
const attr = (key, stringValue) => ({ key, value: { stringValue } });
const resource = { attributes: [
  attr("service.namespace", scope.app), attr("deployment.environment.name", scope.environment),
  attr("service.name", service), attr("service.instance.id", "qa-node"),
] };
function bodyOf(run, packet) {
  const first = packet * batch;
  const at = run.epoch + clock(packet);
  const spans = Array.from({ length: Math.min(batch, count - first) }, (_, i) => {
    const n = first + i;
    const group = Math.floor(n / 8) + 1;
    const child = n % 8 !== 0;
    return {
      traceId: run.prefix + hex(group), spanId: hex(n + 1),
      ...(child ? { parentSpanId: hex(n - n % 8 + 1) } : {}),
      name: child ? "query" : "GET /cart", kind: child ? 3 : 2,
      startTimeUnixNano: at + "000000", endTimeUnixNano: (at + 7) + "000000",
      ...(child ? {} : { attributes: [
        attr("user.id", "customer-" + group), attr("http.request.method", "GET"),
        attr("http.route", "/cart"),
      ] }),
    };
  });
  return JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans }] }] });
}

async function send(body, index, strict = false) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const base = gateways[(index + attempt) % gateways.length];
    const response = await fetch(base + "/v1/traces", {
      method: "POST", signal: AbortSignal.timeout(5000), redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body,
    }).catch(() => null);
    if (response?.status === 200) {
      const result = await response.json().catch(() => null);
      if (result) {
        assert.equal(Number(result.partialSuccess?.rejectedSpans ?? 0), 0, "Gateway dropped spans");
        return attempt;
      }
    } else if (response) {
      await response.body?.cancel();
      assert([429, 502, 503, 504].includes(response.status), "Gateway rejected qualification data");
      if (response.status !== 502 && response.status !== 504) assert(Number(response.headers.get("retry-after")) > 0, "Missing Retry-After");
    }
    assert(!strict, "Direct replica replay failed");
    await pause(response?.headers.has("retry-after") ? Math.min(10, Number(response.headers.get("retry-after"))) * 1000 : 50);
  }
  throw Error("Gateway retry budget exhausted");
}

async function writer({ run, lane }) {
  const histogram = new Uint32Array(10002);
  let next = lane, retries = 0, acked = 0, latest = 0;
  async function loop() {
    while (next < packets) {
      const packet = next;
      next += lanes;
      const due = run.epoch + clock(packet) + 20;
      if (due > Date.now()) await pause(due - Date.now());
      const body = bodyOf(run, packet);
      const at = performance.now();
      retries += await send(body, packet, packet === 0);
      const ms = Math.ceil(performance.now() - at);
      histogram[Math.min(ms, histogram.length - 1)]++;
      acked += Math.min(batch, count - packet * batch);
      latest = Math.max(latest, packet);
      if (!packet || acked % (batch * 32) === 0) parentPort.postMessage({ acked, latest, first: packet === 0 });
    }
  }
  await Promise.all(Array.from({ length: cluster ? 40 : 8 }, loop));
  parentPort.postMessage({ done: true, histogram, retries, acked, latest });
}

function percent(histogram, fraction) {
  let remaining = Math.ceil(histogram.reduce((n, value) => n + value, 0) * fraction);
  assert(remaining > 0, "Missing latency samples");
  return histogram.findIndex(n => (remaining -= n) <= 0);
}
function percentile(values, fraction) {
  assert(values.length >= 30, "Too few concurrent reads");
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
}

async function read(path, params) {
  const at = performance.now();
  const response = await fetch(control + path + "?" + new URLSearchParams({ ...scope, ...params }), {
    redirect: "error", signal: AbortSignal.timeout(10000), headers: { authorization: "Bearer " + readToken },
  });
  assert.equal(response.status, 200, "Control plane read failed");
  const { data } = await response.json();
  return { data, ms: performance.now() - at };
}

async function probe(run, packet, attribute) {
  // Latest tie group is sorted by descending trace id.
  const group = Math.min((packet + 1) * batch, count) / 8;
  const id = run.prefix + hex(group);
  const to = run.epoch + clock(packet) + 1;
  const from = to - 3600000;
  const [list, detail] = await Promise.all([
    read("/v1/traces", { from, to, service, limit: 50, ...(attribute ? {
      attributeKey: "user.id", attributeValue: "customer-" + group,
    } : {}) }),
    read("/v1/traces/" + id, {}),
  ]);
  assert(list.data.some(row => row.id === id && row.spans === 8), "Latest trace missing");
  if (attribute) assert.equal(list.data.length, 1, "Attribute filter did not isolate the trace");
  assert.equal(detail.data.spans.length, 8);
  assert.equal(detail.data.partial, false);
  return [list.ms, detail.ms];
}

// The verifier has SELECT rights only. Use the bulk query budget for the final
// full scan. Each exact distinct set covers at most 8,388,608 span ids.
function verifier() {
  const database = qa("CH_DATABASE");
  assert(/^qa_[a-z0-9_]{1,48}$/.test(database) || (database === "pulserill" && qa("DEDICATED_LAB") === "1"), "Use a disposable qa_ database or an explicitly isolated PulseRill lab");
  assert(qa("CH_USER") && qa("CH_PASSWORD"), "Use a dedicated read-only QA verifier");
  const client = clickHouse("migrate", {
    HM_CLICKHOUSE_URL: origin(qa("CH_URL")), HM_CLICKHOUSE_DATABASE: database,
    HM_CLICKHOUSE_MIGRATE_USER: qa("CH_USER"), HM_CLICKHOUSE_MIGRATE_PASSWORD: qa("CH_PASSWORD"),
  });
  const table = name => cluster ? `cluster('pulserill', '${database}', '${name}')` : name;
  const where = "app = {app:String} AND environment = {environment:String}";
  async function query(sql, params = {}) {
    const [row] = await client.query(sql, { ...scope, ...params });
    return row;
  }
  return {
    async empty() {
      for (const name of ["spans", "trace_index", "service_minute"])
        assert(!(await query(`SELECT 1 FROM ${table(name)} WHERE ${where} LIMIT 1`)), "QA scope already populated");
    },
    async search(run) {
      const started = performance.now();
      const [row] = await client.query(`
        SELECT count() AS n, lower(hex(any(trace_id))) AS id FROM ${table("spans")} WHERE ${where}
        AND has(arrayMap((k,v) -> concat(k,'=',v), mapKeys(attributes), mapValues(attributes)), {item:String})
        `,
        { ...scope, item: "user.id=customer-" + count / 8 });
      assert.equal(row.id, run.prefix + hex(count / 8));
      assert.equal(Number(row.n), 1, "Expected exactly one indexed match");
      return performance.now() - started;
    },
    async verify(run, progress) {
      const width = 8388608 / batch;
      for (let start = 0; start < packets; start += width) {
        const stop = Math.min(packets, start + width);
        const first = start * batch + 1, last = Math.min(count, stop * batch);
        const params = { first, last, prefix: run.prefix,
          from: run.epoch + clock(start), to: run.epoch + clock(stop) };
        const bounds = `start >= fromUnixTimestamp64Milli({from:Int64})
          AND start < fromUnixTimestamp64Milli({to:Int64})`;
        const rows = await query(`
          WITH reinterpretAsUInt64(reverse(span_id)) AS n
          SELECT count() AS rows, uniqExact(span_id) AS distinct_ids,
            countIf(n < {first:UInt64} OR n > {last:UInt64} OR lower(hex(trace_id)) !=
              concat({prefix:String}, leftPad(lower(hex(intDiv(n - 1, 8) + 1)), 16, '0'))) AS bad
          FROM ${table("spans")} WHERE ${where} AND ${bounds}`, params);
        const n = last - first + 1;
        assert.equal(Number(rows.rows), n, "Missing or extra acknowledged rows");
        assert.equal(Number(rows.distinct_ids), n, "Duplicate span ids after retries");
        assert.equal(Number(rows.bad), 0, "Span ids differ from the acknowledged set");
        const index = await query(`
          SELECT sum(spans) AS n, uniqExact(trace_id) AS distinct_ids
          FROM ${table("trace_index")} WHERE ${where} AND ${bounds}
            AND day >= toDate(fromUnixTimestamp64Milli({from:Int64}))
            AND day <= toDate(fromUnixTimestamp64Milli({to:Int64}))`,
          { from: params.from, to: params.to });
        assert.equal(Number(index.n), n, "Trace index count mismatch");
        assert.equal(Number(index.distinct_ids), n / 8, "Missing indexed trace");
        progress(last);
      }
      const minutes = await query(`
        SELECT sum(requests) AS n, sumForEachMerge(buckets) AS histogram
        FROM ${table("service_minute")} WHERE ${where}`);
      assert.equal(Number(minutes.n), count / 8, "Duplicate or missing service requests");
      assert.equal(Number(minutes.histogram[1]), count / 8, "Request histogram mismatch");
    },
  };
}

// The lab hook owns platform-specific operations and must positively confirm
// the transition as JSON {"action":"...","verified":true}. Never invoke a shell
// or log hook output. Hook configuration belongs on the disposable lab host.
async function fault(action) {
  const { stdout } = await promisify(execFile)(qa("FAULT_HOOK"), [action], {
    timeout: 120000, maxBuffer: 8192, killSignal: "SIGKILL",
    env: { PATH: process.env.PATH, PULSERILL_QA_TOKEN: process.env.PULSERILL_QA_TOKEN },
  });
  const evidence = JSON.parse(stdout);
  assert(evidence.action === action && evidence.verified === true, "Unverified fault");
}

async function qualify() {
  const db = verifier();
  await db.empty();
  const run = { prefix: randomBytes(8).toString("hex"), epoch: Date.now() + 5000 };
  const report = {
    mode: qa("SCALE_MODE"), batch, run, target: count, completed: false,
    faults: [], verified: 0, acked: 0, samples: 0, retries: 0,
  };
  const save = () => writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  const workers = [];
  const counts = Array(lanes).fill(0);
  const histogram = new Float64Array(10002);
  const list = [], detail = [], attributes = [];
  let stopped = false, latest = -1, firstDone = false;
  const sleep = async ms => {
    const end = Date.now() + ms;
    while (!stopped && Date.now() < end) await pause(Math.min(1000, end - Date.now()));
  };
  async function observe() {
    while (!stopped) {
      await sleep(10000);
      if (latest < 0 || stopped) continue;
      const packet = latest;
      const [a, b] = await probe(run, packet, false);
      list.push(a);
      detail.push(b);
      if (list.length % 3 === 1) attributes.push((await probe(run, packet, true))[0]);
      report.samples = list.length;
      save();
    }
  }
  async function changes() {
    if (!cluster) return;
    const steps = [
      [1, "switch-replica"], [15, "stop-gateway"], [25, "stop-replica"],
      [35, "recover"], [45, "expand-shards"],
    ];
    for (const [minutes, action] of steps) {
      await sleep(run.epoch + minutes * 60000 - Date.now());
      assert(!stopped && firstDone && report.acked > 0 && report.acked < count);
      await fault(action);
      // Bypass gateway-local receipts, targeting another replica with the
      // exact byte sequence initially accepted from gateway 0.
      if (minutes === 1) await send(bodyOf(run, 0), 1, true);
      report.faults.push({ action, acked: report.acked });
      save();
    }
  }
  function start(lane) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { run, lane } });
      workers.push(worker);
      let finished = false;
      worker.on("error", reject);
      worker.on("exit", code => {
        if (!finished || code) reject(Error("Incomplete load worker"));
        else resolve();
      });
      worker.on("message", result => {
        if (result.first) firstDone = true;
        counts[lane] = result.acked;
        latest = Math.max(latest, result.latest);
        report.acked = counts.reduce((a, b) => a + b, 0);
        if (result.done) {
          report.retries += result.retries;
          result.histogram.forEach((value, i) => { histogram[i] += value; });
          finished = true;
        }
      });
    });
  }
  try {
    save();
    await Promise.all([
      Promise.all(Array.from({ length: lanes }, (_, i) => start(i))).then(() => {
        report.elapsedMs = Date.now() - run.epoch;
        stopped = true;
      }),
      observe(), changes(),
    ]);
    assert.equal(report.acked, count);
    report.rate = count * 1000 / report.elapsedMs;
    report.ackP99 = percent(histogram, .99);
    report.listP95 = percentile(list, .95);
    report.detailP95 = percentile(detail, .95);
    report.attributeP95 = percentile(attributes, .95);
    if (cluster) await fault("await-sync");
    // A post-load attribute query runs against the entire retained data set.
    report.finalApiSearchMs = (await probe(run, packets - 1, true))[0];
    report.finalSearchMs = await db.search(run);
    await db.verify(run, n => { report.verified = n; save(); });
    assert(report.rate >= (cluster ? 175000 : 1000000000 / 86400), "Throughput below target");
    if (cluster) assert(report.elapsedMs >= 3600000, "Cluster load ended before one hour");
    assert(report.listP95 < 1000 && report.detailP95 < 1000, "Read p95 above target");
    assert(report.ackP99 < 1000, "Acknowledgement p99 above target");
    report.completed = true;
  } finally {
    stopped = true;
    await Promise.all(workers.map(worker => worker.terminate()));
    save();
  }
}

try {
  if (isMainThread) await qualify();
  else await writer(workerData);
} catch {
  // Fetch URLs, authorization, ClickHouse errors and hook output are private.
  console.error("Scale qualification failed. Inspect the sanitized report and disposable lab state.");
  process.exitCode = 1;
}
