// Run only via scripts/with-test-clickhouse.sh and scripts/run-qualification.sh.
// The root tests read metrics and events from SQLite. This gate holds the
// production path, copy to ClickHouse, trimmed SQLite and ClickHouse reads,
// to the same answers, and breaks the copy on purpose.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { clickHouse } from "../dist/src/clickhouse.js";
import { historySchema, migrate } from "../dist/src/clickhouse-schema.js";
import { configuration } from "../dist/src/config.js";
import { copyHistory, historyEvents, historyRuntime, raiseVersion } from "../dist/src/history.js";
import { MetricHistory } from "../dist/src/metric-history.js";
import { Store } from "../dist/src/store.js";
import { qualificationDirectory, qualificationReport } from "./qualification-directory.mjs";

assert(process.env.PULSERILL_TEST_DB_CONTAINER && /^qa_/.test(process.env.HM_CLICKHOUSE_DATABASE ?? ""),
  "Run this through scripts/with-test-clickhouse.sh");
const minute = 60000, hour = 60 * minute, day = 24 * hour;
const report = { completed: false, checks: {} };
const save = () => writeFileSync(qualificationReport(), JSON.stringify(report, null, 2) + "\n");
const config = (dir, more = {}) => configuration({
  NODE_ENV: "test", HM_DATA_DIR: dir, HM_DISK_HEADROOM_MB: "0", HM_ACTOR_KEY: "a".repeat(64),
  HM_MAX_APP_BATCHES_PER_MINUTE: "60000", HM_MAX_INGEST_BATCHES_PER_MINUTE: "60000", HM_MAX_APPS: "2",
  HM_STORAGE_SOFT_MB: "2048", HM_STORAGE_HARD_MB: "4096", ...more,
});
// `reference` keeps everything in SQLite, as the release before ClickHouse did.
function open(dir, reference, more) {
  if (reference) process.env.NODE_TEST_CONTEXT = "1";
  else delete process.env.NODE_TEST_CONTEXT;
  try { return new Store(config(dir, more)); } finally { delete process.env.NODE_TEST_CONTEXT; }
}
const admin = clickHouse("migrate");
await migrate(admin);
for (const sql of historySchema()) await admin.command(sql);

// A seeded generator: a failure names the query that shows it.
let seed = 20260101;
const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
const pick = list => list[random(list.length)];

const scopes = [{ app: "shop", environment: "production" }, { app: "shop", environment: "it's \\ test".replace(/[^a-z]/g, "") }];
const services = ["api", "web"];
const routes = ["/orders/:id", "/it's/\\:b", "/health"];
function register(store) {
  const tokens = new Map();
  for (const scope of scopes) for (const service of services) {
    store.register({ ...scope, service, type: "api", displayName: service, dependencies: [], expectedCadenceSeconds: 60,
      metricNames: ["http.requests", "http.errors", "http.duration", "http.active"], labels: { route: routes } });
    tokens.set(JSON.stringify([scope, service]), store.issue({ role: "ingest", owner: "qa", scopes: [scope], service }).token);
  }
  return tokens;
}
const boots = new Map();
function packet(scope, service, instance, end, sequence) {
  const key = JSON.stringify([scope, service, instance]);
  if (!boots.has(key)) boots.set(key, randomUUID());
  const histogram = Array.from({ length: 13 }, () => random(50));
  return {
    version: 1, ...scope, service, instance, boot: boots.get(key), sequence,
    start: Math.floor(end / minute) * minute, end,
    metrics: [
      { name: "http.requests", value: 1 + random(100), labels: { route: pick(routes) } },
      { name: "http.errors", value: random(3), labels: { route: routes[0] } },
      { name: "http.active", value: random(1000) / 7, labels: {} },
      { name: "http.duration", count: histogram.reduce((a, b) => a + b, 0), sum: random(1e6) / 3, buckets: histogram, labels: { route: pick(routes) } },
    ],
  };
}
function ingest(stores, tokens, from, to, step, sequence = 1, each) {
  for (let at = from; at < to; at += step, sequence++) {
    for (const scope of scopes) for (const service of services) for (const instance of ["pod-1", "pod-2"]) {
      const batch = packet(scope, service, instance, at - 100, sequence);
      const events = { version: 1, ...scope, service, instance, boot: batch.boot, sequence, start: batch.start, end: batch.end,
        events: [{ code: "recovered", severity: "info", durationMs: random(1000) / 3 }, { code: "timeout", severity: "error" }] };
      for (const store of stores) {
        const credential = store.authenticate("Bearer " + tokens.get(JSON.stringify([scope, service])));
        store.ingestMetrics(batch, credential, at);
        if (random(10) === 0 || stores.length > 1) store.ingestEvents(events, credential, at);
      }
    }
    each?.(at);
  }
  return sequence;
}
const errorCode = error => { if (error?.code && error.statusCode) return { error: error.code }; throw error; };
async function compare(reference, history, count, from, to, name) {
  let points = 0, errors = 0;
  for (let i = 0; i < count; i++) {
    const metric = pick(["http.requests", "http.errors", "http.duration", "http.active"]);
    const width = pick([10 * minute, hour, 6 * hour, day, 3 * day, to - from]);
    const start = from + random(Math.max(1, Math.floor((to - from - width) / 1000) + 1)) * 1000;
    const q = { ...pick(scopes), from: start, to: start + width, limit: pick([50, 500, 5000]),
      resolution: pick([minute, 5 * minute, hour, 6 * hour, day]), metric,
      ...(random(2) ? { service: pick(services) } : {}), ...(random(3) ? { downsample: "1" } : {}),
      ...(random(4) ? {} : { instance: "pod-1" }), ...(random(4) ? {} : { route: pick(routes) }),
      ...(random(2) ? { aggregate: pick(["1", "all"]) } : {}) };
    const routed = { ...q, aggregate: "route", limit: pick([1, 100]) };
    for (const [method, query] of [["metrics", q], ["metricTotal", q], ["metricComparison", q], ["routeTotals", routed]]) {
      const expected = await (async () => reference[method](query))().catch(errorCode);
      const actual = await history[method](query).catch(errorCode);
      // Floating sums depend on the order of addition in the last digits.
      const plain = value => JSON.parse(JSON.stringify(value ?? null, (_, v) =>
        typeof v === "number" && !Number.isInteger(v) ? Number(v.toPrecision(12)) : v));
      assert.deepEqual(plain(actual), plain(expected), `${name} ${method} ${JSON.stringify(query)}`);
      if (expected?.error) errors++;
      else points += Array.isArray(expected) ? expected.length : Number(!!expected);
    }
  }
  assert(points > count, "the comparison read nothing");
  report.checks[name] = { queries: count * 4, points, sameErrors: errors };
  save();
}

try {
  const now = Math.floor(Date.now() / hour) * hour, began = now - 6 * day;
  const old = qualificationDirectory("old"), seeded = open(old, true);
  const tokens = register(seeded);
  const sequence = ingest([seeded], tokens, began, now, 10 * minute);
  // Requests the previous release counted from OpenTelemetry spans.
  seeded.run("INSERT INTO rollups SELECT app,environment,service,'',metric,labels,resolution,bucket,value,count,sum,buckets,measured,received,estimated_bytes FROM rollups WHERE service='web' AND instance='pod-1' AND metric='http.requests' AND bucket<?", now - 2 * day);
  seeded.run("UPDATE rollups SET value=? WHERE metric='http.active' AND bucket=?", -0.1 - 0.2, began);
  seeded.close();
  const kept = qualificationDirectory("reference"), lossy = qualificationDirectory("lossy"), evicting = qualificationDirectory("evicting");
  for (const copy of [kept, lossy, evicting]) cpSync(old, copy, { recursive: true });

  // 1. Inserts that are acknowledged although a row is missing or altered.
  const reference = open(kept, true);
  const broken = open(lossy, false);
  const write = clickHouse("write");
  raiseVersion(broken);
  await assert.rejects(copyHistory(broken, "rollups", (target, rows, token) =>
    write.insert(target, rows.length > 1 ? rows.slice(1) : [{ ...rows[0], value: -1 }], token)), /invalid_row/);
  assert.equal(broken.one("SELECT value FROM metadata WHERE key='history_rollups_cursor'").value, 0);
  let inserts = 0;
  await copyHistory(broken, "rollups", (target, rows, token) => write.insert(target,
    inserts++ % 3 ? rows : rows.slice(7).map((row, i) => i === 3 ? { ...row, value: row.value + 1 } : row), token));
  assert.equal(broken.one("SELECT value FROM metadata WHERE key='history_rollups_cursor'").value, -1);
  await compare(reference, new MetricHistory(broken), 60, began, now, "afterRepairedCopy");
  broken.close();
  // ClickHouse keeps its rows when an upgrade is rolled back, and the earlier
  // release goes on with its own. The next upgrade must replace them.
  await admin.command("ALTER TABLE metric_rollups UPDATE value = value + 7, count = count + 7 WHERE 1", {}, { mutations_sync: 1 });

  // 2. The upgrade itself, and the same answers as before it.
  const store = open(old, false);
  const before = store.one("SELECT (SELECT COUNT(*) FROM rollups) AS rollups,(SELECT COUNT(*) FROM events) AS events");
  const started = performance.now();
  let runtime = await historyRuntime(store);
  report.copied = { ...before, seconds: (performance.now() - started) / 1000 };
  assert(runtime.ready() && store.historyCopied);
  const [stored] = await admin.query("SELECT (SELECT count() FROM metric_rollups FINAL) AS rollups,(SELECT count() FROM events FINAL) AS events");
  assert.deepEqual({ ...stored }, { ...before });
  await compare(reference, new MetricHistory(store), 150, began, now, "afterCopy");

  // 3. SQLite lets go of what ClickHouse has, and of nothing else.
  for (let i = 0; store.cleanup(now + i).pending || i < 30; i++) if (i % 50 === 0) await new Promise(setImmediate);
  const left = store.one("SELECT COUNT(*) AS rows,MIN(bucket) AS oldest FROM rollups");
  assert.equal(store.one("SELECT COUNT(*) AS n FROM events").n, 0);
  assert(left.rows > 0 && left.oldest >= now - 3 * hour - minute, "old rows stayed");
  report.trimmed = { before: before.rollups, after: left.rows };
  await compare(reference, new MetricHistory(store), 150, began, now, "afterTrim");

  // 4. New packets go on adding to the trimmed rows, across deliveries that fail.
  const through = now + 6 * hour;
  const real = Date.now;
  let simulated = now;
  Date.now = () => simulated;
  try {
    ingest([store, reference], tokens, now, through, 5 * minute, sequence, at => { simulated = at; store.cleanup(at); });
    simulated = through;
  } finally { Date.now = real; }
  for (let i = 0; store.one("SELECT 1 FROM history_pending"); i++) {
    assert(i < 300, "the outbox did not drain");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(store.one("SELECT value FROM metadata WHERE key='history_pending_bytes'").value, 0);
  Date.now = () => through;
  try {
    await compare(reference, new MetricHistory(store), 150, began, through, "afterMoreTraffic");
    for (const scope of scopes) {
      const q = { ...scope, from: began, to: through };
      const events = await historyEvents(store, q, 100000);
      const expected = reference.all("SELECT id,app,environment,service,measured,received,code,severity,duration FROM events WHERE app=? AND environment=? AND measured>=? ORDER BY measured DESC,id DESC", scope.app, scope.environment, began);
      const plain = rows => rows.map(({ id, ...row }) => JSON.stringify(row)).sort();
      assert.equal(events.length, expected.length);
      assert.deepEqual(plain(events), plain(expected));
      assert.equal(new Set(events.map(row => row.id)).size, events.length);
    }
  } finally { Date.now = real; }
  report.checks.events = true;

  // 5. A restart copies nothing again.
  await runtime.close();
  store.historyCopied = false;
  runtime = await historyRuntime(store);
  assert(runtime.ready());
  await runtime.close();
  store.close();
  reference.close();
  report.completed = true;
} finally { save(); }
