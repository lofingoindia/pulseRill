// Run only via scripts/run-qualification.sh, against a fresh disposable database.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { MonitorClient } from "../dist/sdk/index.js";
import { clickHouse } from "../dist/src/clickhouse.js";
import { configuration } from "../dist/src/config.js";
import { Store } from "../dist/src/store.js";
import { createStorageRuntime } from "../dist/src/storage-runtime.js";
import { qualificationDirectory, qualificationReport } from "./qualification-directory.mjs";

const data = qualificationDirectory("control");
assert(process.env.PULSERILL_QA_DISPOSABLE === "1", "A disposable database is required");
assert(/^qa_[a-zA-Z0-9_]+$/.test(process.env.HM_CLICKHOUSE_DATABASE ?? ""), "Use a new qa_ database");
assert(process.env.HM_CLICKHOUSE_URL && !process.env.HM_CLICKHOUSE_SHARDS,
  "Use one dedicated ClickHouse HTTP endpoint for this gate");
// Bind only to loopback, run the real storage worker, and never inherit
// alert destinations, production probes, role, control URL or data directory.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("HM_") && !/^HM_CLICKHOUSE_(?:URL|DATABASE|(?:READ|WRITE|MIGRATE)_(?:USER|PASSWORD))$/.test(name))
    delete process.env[name];
}
Object.assign(process.env, {
  HM_ROLE: "all", HM_DATA_DIR: data, HM_ACTOR_KEY: randomBytes(32).toString("hex"),
  HM_MAX_APPS: "1", HM_MAX_SERVICES: "1000", HM_MAX_APP_SERIES: "100000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "60000", HM_MAX_INGEST_BATCHES_PER_MINUTE: "60000",
  HM_MAX_APP_POINTS_PER_MINUTE: "500000", HM_MAX_INGEST_POINTS_PER_MINUTE: "500000",
  HM_REQUESTS_PER_MINUTE: "1000", HM_MAX_QUERY_POINTS: "2000",
  HM_STORAGE_SOFT_MB: "4096", HM_STORAGE_HARD_MB: "6144",
});
const admin = clickHouse("migrate");
const [empty] = await admin.query(
  "SELECT version() AS release, count() AS tables FROM system.tables WHERE database = currentDatabase()",
);
assert.match(empty.release, /^26\.8\./);
assert.equal(Number(empty.tables), 0, "Refusing a non-empty database");

const config = configuration();
const scope = { app: "qa-services", environment: "qualification" };
const services = 1000, instances = 5000, rounds = 3;
const names = Array.from({ length: services }, (_, i) => "api-" + i);
const report = { completed: false, services, instances, rounds, sendersCompleted: 0, roundsMs: [] };
const save = () => writeFileSync(qualificationReport(), JSON.stringify(report, null, 2) + "\n");
const seed = new Store(config);
let tokens, reader;
try {
  seed.transaction(() => {
    tokens = names.map(service => {
      seed.register({ ...scope, service, type: "api", displayName: service, expectedCadenceSeconds: 60,
        metricNames: ["http.requests", "http.active"], labels: {}, dependencies: [] });
      return seed.issue({ scopes: [scope], service, role: "ingest", owner: "qa" }).token;
    });
    reader = seed.issue({ scopes: [scope], role: "read", owner: "qa" }).token;
  });
} finally { seed.close(); }

const delays = [];
let runtime;
async function start() {
  runtime = await createStorageRuntime({ config, logger: false });
  return runtime.app.listen({ host: "127.0.0.1", port: 0 });
}
try {
  let endpoint = await start();
  const began = Date.now();
  const from = Math.floor(began / 60000) * 60000;
  // Each instance reports once per minute. Run the sender loop for three
  // minutes across calendar-minute boundaries with 64 clients at most.
  for (let round = 0; round < rounds; round++) {
    const epoch = began + round * 60000;
    let next = 0;
    const lanes = Array.from({ length: 64 }, async () => {
      while (next < instances) {
        const i = next++;
        const scheduled = epoch + Math.floor(i * 60000 / instances);
        if (scheduled > Date.now()) await wait(scheduled - Date.now());
        const index = i % services;
        const client = new MonitorClient({
          ...scope, endpoint, token: tokens[index], service: names[index], instance: "node-" + i,
          sampleRate: 0, timers: false, runtimeMetrics: false, timeoutMs: 5000,
        });
        const started = performance.now();
        client.heartbeat("Healthy", "connected");
        client.record("http.requests", 1);
        client.record("http.active", 1);
        client.event("recovered", "info", round + 1);
        await client.flush();
        await client.shutdown();
        const result = client.stats();
        assert.equal(result.dropped, 0, "lost packet");
        assert.equal(result.pending, 0, "unconfirmed packet");
        assert.equal(result.shutdown?.state, "drained");
        report.sendersCompleted++;
        delays.push(performance.now() - started);
      }
    });
    const outcomes = await Promise.allSettled(lanes);
    if (outcomes.some(row => row.status === "rejected")) throw Error("SDK delivery failed");
    report.roundsMs.push(Date.now() - epoch);
    save();
  }
  assert.equal(report.sendersCompleted, rounds * instances);
  assert(Math.max(...report.roundsMs) <= 65000, "sender backlog exceeded one interval plus 5s");
  delays.sort((a,b) => a - b);
  report.deliveryP99Ms = delays[Math.ceil(delays.length * .99) - 1];
  const to = Date.now() + 1;
  await runtime.close();
  runtime = undefined;
  const stored = new Store(config);
  try {
    const counts = stored.one("SELECT COUNT(DISTINCT service) AS sources, COUNT(DISTINCT instance) AS senders FROM observations WHERE app=? AND environment=?", scope.app, scope.environment);
    assert.equal(counts.sources, services);
    assert.equal(counts.senders, instances);
  } finally { stored.close(); }

  // Restart before reading. Verify user-facing pagination as well as the
  // physical ClickHouse history, so a local projection cannot mask lost rows.
  endpoint = await start();
  const read = async (path, fields) => {
    const search = new URLSearchParams({ ...scope, from: String(from), to: String(to), ...fields });
    const response = await fetch(endpoint + "/v1/" + path + "?" + search, {
      headers: { authorization: "Bearer " + reader }, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const total = await read("metrics", { metric: "http.requests", aggregate: "all" });
  assert.equal(total.data.points.reduce((n, point) => n + point.value, 0), instances * rounds);
  const seen = new Set();
  const byService = new Map();
  let cursor;
  do {
    const page = await read("events", { limit: "100", ...(cursor ? { cursor } : {}) });
    for (const row of page.data) {
      assert.equal(row.code, "recovered");
      assert(!seen.has(row.id), "duplicate event");
      seen.add(row.id);
      byService.set(row.service, (byService.get(row.service) ?? 0) + 1);
    }
    cursor = page.nextCursor;
    if (cursor) assert(page.data.length > 0);
  } while (cursor);
  assert.equal(seen.size, instances * rounds);
  for (const service of names) assert.equal(byService.get(service), rounds * instances / services);
  const db = clickHouse("read");
  const raw = await db.query(`SELECT service, resolution, uniqExact(instance) AS senders, sum(value) AS requests
    FROM metric_rollups FINAL WHERE app = {app:String} AND environment = {environment:String}
    AND metric = 'http.requests' GROUP BY service, resolution`, scope);
  assert.equal(raw.length, services * 3);
  assert.deepEqual(new Set(raw.map(row => Number(row.resolution))), new Set([60000, 300000, 3600000]));
  for (const row of raw) {
    assert.equal(Number(row.senders), instances / services);
    assert.equal(Number(row.requests), rounds * instances / services);
  }
  const [events] = await db.query(`SELECT count() AS n, uniqExact(id) AS ids FROM events FINAL
    WHERE app = {app:String} AND environment = {environment:String}`, scope);
  assert.equal(Number(events.n), seen.size);
  assert.equal(Number(events.ids), seen.size);
  report.completed = true;
} finally {
  save();
  await runtime?.close();
}
