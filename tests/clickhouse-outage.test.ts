import { evaluateHealth } from "../src/health.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { clickHouse, ClickHouseError, type ClickHouse } from "../src/clickhouse.js";
import { migrateReplicas } from "../src/clickhouse-schema.js";
import { copyHistory, enqueueHistory, historyRuntime } from "../src/history.js";
import { onReplica } from "../src/trace-cluster.js";
import { readMetrics } from "../src/trace-metrics.js";
import { selectionToken } from "../src/trace-policy.js";
import { Store } from "../src/store.js";
import { fixture, metricBatch } from "./fixture.js";

const base = clickHouse("write", { HM_CLICKHOUSE_URL: "http://localhost" });

test("a replica that just failed is tried last, and a query limit is not retried elsewhere", async () => {
  const calls: string[] = [];
  const a = { ...base, host: "a" }, b = { ...base, host: "b" };
  const run = (fails: ClickHouse | undefined, limit = false) => async (db: ClickHouse) => {
    calls.push(db === a ? "a" : "b");
    if (db === fails) throw new ClickHouseError(false, limit, "ECONNREFUSED");
    return "ok";
  };
  assert.equal(await onReplica([a, b], run(a)), "ok");
  assert.equal(await onReplica([a, b], run(a)), "ok");
  assert.deepEqual(calls, ["a", "b", "b"]);
  calls.length = 0;
  await assert.rejects(onReplica([b, a], run(b, true)), ClickHouseError);
  assert.deepEqual(calls, ["b"]);
  // The log needs the reason of the server that failed.
  await assert.rejects(onReplica([a], run(a)), { reason: "ECONNREFUSED" });
});

test("an unreachable replica waits for provisioning; a shard without any stops it", async () => {
  const applied: ClickHouse[] = [];
  const up: ClickHouse = { ...base, query: async () => [], async command() { applied.push(up); } };
  const down: ClickHouse = { ...base, query: async () => { throw new ClickHouseError(false, false, "ECONNREFUSED"); } };
  assert.deepEqual(await migrateReplicas([[up, down]], {}), [[down]]);
  assert.ok(applied.length);
  await assert.rejects(migrateReplicas([[up], [down]], {}), { reason: "ECONNREFUSED" });
  // Later passes hold only the waiting replicas; one never holds up another.
  applied.length = 0;
  assert.deepEqual(await migrateReplicas([[down], [up]], {}, true), [[down], []]);
  assert.ok(applied.length);
});

test("each partial selection of an export has its own deduplication token", () => {
  const token = "a".repeat(64);
  assert.match(selectionToken(token, [0, 2]), /^[a-f0-9]{64}$/);
  assert.equal(selectionToken(token, [0, 2]), selectionToken(token, [0, 2]));
  const all = [token, ...[[0], [1], [0, 2], [2], [0, 1, 2]].map((kept) => selectionToken(token, kept))];
  assert.equal(new Set(all).size, all.length);
});

test("metrics and events stay accepted while ClickHouse is down and are delivered once it is back", async () => {
  let up = false;
  const stored: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (!up) return response.writeHead(503).end();
      if (body.includes('"code"')) stored.push(body);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = process.env.HM_CLICKHOUSE_URL;
  process.env.HM_CLICKHOUSE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const f = fixture();
  let history: Awaited<ReturnType<typeof historyRuntime>> | undefined;
  try {
    Object.assign(f.store, { memoryTraces: undefined });
    history = await historyRuntime(f.store);
    const batch = { version: 1 as const, ...f.scope, service: "api", instance: "pod", boot: "boot", sequence: 1, start: 0, end: 1 };
    enqueueHistory(f.store, "events", batch, [{ ...f.scope, code: "started" } as never], Date.now());
    await history.confirm("events", batch);
    assert.equal(f.store.one<{ n: number }>("SELECT count(*) AS n FROM history_pending")!.n, 1);
    up = true;
    for (const until = Date.now() + 8000; !stored.length && Date.now() < until; )
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(stored.length, 1);
    for (let i = 0; i < 40 && f.store.one("SELECT 1 FROM history_pending"); i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(f.store.one("SELECT 1 FROM history_pending"), undefined);
  } finally {
    await history?.close();
    if (previous === undefined) delete process.env.HM_CLICKHOUSE_URL;
    else process.env.HM_CLICKHOUSE_URL = previous;
    f.destroy();
    server.closeAllConnections();
    server.close();
  }
});

test("SQLite drops metrics and events only once ClickHouse is known to hold them", async () => {
  // A share of 117,440 bytes, which these rows exceed.
  const f = fixture({ HM_STORAGE_SOFT_MB: "16", HM_STORAGE_HARD_MB: "32", HM_MAX_APPS: "100" });
  try {
    Object.assign(f.store, { memoryTraces: undefined });
    const now = Date.now(), hour = 3600000;
    for (let i = 0; i < 400; i++) {
      const at = now - (400 - i) * 240000;
      f.store.ingestMetrics(metricBatch(at), f.credential, at);
    }
    f.store.run(`INSERT INTO events(app,environment,service,code,severity,measured,received)
      VALUES('restaurant','test','api','started','info',?,?)`, now - hour, now - hour);
    const count = (sql: string) => f.store.one<{ n: number }>("SELECT count(*) AS n FROM " + sql)!.n;
    const rows = count("rollups");
    const cleanup = (at: number) => { for (let i = 0; i < 100 && f.store.cleanup(at + i * 100).pending; i++); };
    cleanup(now);
    assert.deepEqual([count("rollups"), count("events")], [rows, 1]);

    // A copy that ClickHouse acknowledges but does not hold is not a copy.
    const sent: number[] = [];
    await assert.rejects(copyHistory(f.store, "rollups", async (_, page) => { sent.push(page.length); },
      { async query() { return []; } }), { invalid: true });
    assert.deepEqual(sent, [rows, rows, rows]);
    assert.equal(f.store.one<{ value: number }>("SELECT value FROM metadata WHERE key='history_rollups_cursor'")!.value, 0);

    f.store.historyCopied = true;
    cleanup(now + 20000);
    assert.equal(count("events"), 0);
    assert.ok(count("rollups") > 0 && count("rollups") < rows);
    // Rows that packets can still add to stay, whatever the share.
    assert.equal(count(`rollups WHERE resolution=60000 AND bucket<${now - 2 * hour}`), 0);
    assert.ok(count(`rollups WHERE bucket>=${now - 600000}`) > 0);
  } finally { f.destroy(); }
});

test("rows that still take packets are not evicted, however full the share", () => {
  const f = fixture({ HM_STORAGE_SOFT_MB: "16", HM_STORAGE_HARD_MB: "32", HM_MAX_APPS: "100", HM_MAX_INSTANCES: "100" });
  try {
    Object.assign(f.store, { memoryTraces: undefined, historyCopied: true });
    const now = Math.floor(Date.now() / 3600000) * 3600000 + 1800000;
    for (let i = 0; i < 100; i++)
      f.store.ingestMetrics({ ...metricBatch(now), instance: "node-" + i, metrics: ["/orders/:id", "/health"].map((route) =>
        ({ name: "http.requests", value: 10, labels: { route } })) }, f.credential, now);
    const rows = () => f.store.one<{ n: number; bytes: number }>("SELECT count(*) AS n,sum(estimated_bytes) AS bytes FROM rollups")!;
    assert.ok(rows().bytes > 117440);
    const before = rows().n;
    f.store.cleanup(now + 300000);
    assert.equal(rows().n, before);
    f.store.cleanup(now + 720000);
    assert.ok(rows().n < before);
  } finally { f.destroy(); }
});

test("waiting packets have a limit, past which senders keep theirs", () => {
  const f = fixture();
  try {
    Object.assign(f.store, { memoryTraces: undefined });
    const now = Date.now(), count = () => f.store.one("SELECT (SELECT count(*) FROM rollups) AS rows,(SELECT count(*) FROM history_pending) AS waiting");
    f.store.ingestMetrics(metricBatch(now), f.credential, now);
    const before = count();
    f.store.run("UPDATE metadata SET value=? WHERE key='history_pending_bytes'", f.config.softBytes / 4);
    assert.throws(() => f.store.ingestMetrics(metricBatch(now), f.credential, now), { statusCode: 503, message: "clickhouse_unavailable" });
    assert.deepEqual(count(), before);
  } finally { f.destroy(); }
});

test("a refused packet is kept for a week, then reported as lost", async () => {
  const server = createServer((request, response) => {
    request.resume().on("end", () => response.writeHead(400, { "X-ClickHouse-Exception-Code": "27" }).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = process.env.HM_CLICKHOUSE_URL;
  process.env.HM_CLICKHOUSE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const f = fixture();
  let history: Awaited<ReturnType<typeof historyRuntime>> | undefined;
  try {
    const warnings: string[] = [];
    Object.assign(f.store, { memoryTraces: undefined, warn: (_: object, code: string) => { warnings.push(code); } });
    const day = 86400000, now = Date.now();
    for (const [sequence, days] of [6, 8].entries())
      enqueueHistory(f.store, "events", { version: 1, ...f.scope, service: "api", instance: "pod", boot: "boot", sequence, start: 0, end: 1 },
        [{ ...f.scope, code: "started" } as never], now - days * day);
    history = await historyRuntime(f.store);
    for (const until = now + 8000; !warnings.includes("history_rows_lost") && Date.now() < until; )
      await new Promise((resolve) => setTimeout(resolve, 50));
    const left = f.store.all<{ created: number; retry_at: number; payload: string }>("SELECT * FROM history_pending");
    assert.deepEqual(left.map((row) => row.created), [now - 6 * day]);
    assert.ok(left[0].retry_at > now + 500000);
    assert.equal(f.store.one<{ value: number }>("SELECT value FROM metadata WHERE key='history_pending_bytes'")!.value,
      Buffer.byteLength(left[0].payload) + 256);
  } finally {
    await history?.close();
    if (previous === undefined) delete process.env.HM_CLICKHOUSE_URL;
    else process.env.HM_CLICKHOUSE_URL = previous;
    f.destroy();
    server.closeAllConnections();
    server.close();
  }
});

test("where an app's request spans start is read once for many charts, and again later", async (t) => {
  const minute = 60000;
  let now = Math.floor(Date.now() / minute) * minute, reads = 0;
  let first: number | undefined;
  const server = createServer((request, response) => {
    let sql = "";
    request.on("data", (chunk) => { sql += chunk; }).on("end", () => {
      if (sql.includes("minOrNull(minute)")) {
        reads++;
        if (first === undefined) return response.writeHead(500, { "X-ClickHouse-Exception-Code": "241" }).end();
        return response.end(JSON.stringify({ first }));
      }
      response.end(!sql.includes("FROM service_minute") ? "" : [5, 70].map((minutes) => JSON.stringify({
        service: "api", outcome: "success", stamp: now - minutes * minute, n: 9, micros: 9000, histogram: Array(13).fill(0),
      })).join("\n"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = process.env.HM_CLICKHOUSE_URL;
  process.env.HM_CLICKHOUSE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const f = fixture();
  try {
    Object.assign(f.store, { memoryTraces: undefined });
    t.mock.method(Date, "now", () => now + 30000);
    const chart = () => readMetrics(f.store, { ...f.scope, metric: "http.requests", compare: "previous",
      from: now - 60 * minute, to: now, resolution: minute, limit: 1000 }, () => false);
    // The query was too much for the server: the range counts as covered.
    const charts = await Promise.all([chart(), chart(), chart()]);
    assert.deepEqual(charts.map(({ total }) => total?.from), Array(3).fill(now - 60 * minute));
    assert.equal(charts[0].comparison?.previous.value, 9);
    assert.equal(reads, 1);
    first = now - 10 * minute;
    await chart();
    assert.equal(reads, 1);
    now += 11 * minute;
    await chart();
    let later = await chart();
    for (let i = 0; i < 100 && later.total?.from !== first; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      later = await chart();
    }
    assert.equal(later.total?.from, first);
    // The app is younger than the two periods.
    assert.equal(later.comparison, undefined);
    assert.equal(reads, 2);
  } finally {
    if (previous === undefined) delete process.env.HM_CLICKHOUSE_URL;
    else process.env.HM_CLICKHOUSE_URL = previous;
    f.destroy();
    server.closeAllConnections();
    server.close();
  }
});

test("legacy SQLite traces go a week after they were received, and their summaries with the last one", () => {
  const f = fixture();
  try {
    const now = Date.now(), day = 86400000;
    const insert = f.store.db.prepare(`INSERT INTO spans
      (app,environment,service,instance,trace,id,name,kind,start,duration,attributes,received)
      VALUES('restaurant','test','api','pod',?,?,'read','internal',?,1,'{}',?)`);
    for (const [index, days] of [1, 6, 8, 400].entries())
      insert.run(String(index).repeat(32), String(index).repeat(16), now - days * day, now - days * day);
    f.store.run("INSERT INTO span_resources VALUES(1,'restaurant','test','d','{}',0,0)");
    const left = (table: string, at: number) => {
      for (let i = 0; i < 100 && f.store.cleanup(at + i * 100).pending; i++);
      return f.store.one<{ n: number }>("SELECT count(*) AS n FROM " + table)!.n;
    };
    assert.equal(left("spans", now), 2);
    assert.equal(left("span_resources", now + 20000), 1);
    assert.equal(left("spans", now + 7 * day), 0);
    assert.equal(left("span_resources", now + 7 * day + 20000), 0);
  } finally {
    f.destroy();
  }
});

test("the Console server build, which the container image runs, contains every worker entry point", () => {
  // Workers are loaded by URL, so the compiler does not find them by itself.
  const root = new URL("../../", import.meta.url);
  const { include } = JSON.parse(readFileSync(new URL("console/tsconfig.server.json", root), "utf8"));
  assert.ok(include.includes("../src/*-worker.ts"));
  for (const file of readdirSync(new URL("src/", root))) {
    const source = readFileSync(new URL("src/" + file, root), "utf8");
    for (const [, entry] of source.matchAll(/"\.\/([a-z-]+)\.ts" : /g))
      assert.match(entry, /-worker$/, file);
  }
});

test("health of one service reads only its own rows, however many services an app has", () => {
  const f = fixture();
  try {
    const plans: string[] = [];
    const all = f.store.all.bind(f.store);
    f.store.all = ((sql: string, ...values: unknown[]) => {
      if (sql.includes("FROM rollups")) plans.push(JSON.stringify(all("EXPLAIN QUERY PLAN " + sql, ...values as [])));
      return all(sql, ...values as []);
    }) as typeof f.store.all;
    evaluateHealth(f.store);
    assert.ok(plans.length >= 2);
    for (const plan of plans)
      assert.match(plan, /USING INDEX rollups_query \(app=\? AND environment=\? AND resolution=\? AND bucket=\? AND service=\?/);
  } finally { f.destroy(); }
});
