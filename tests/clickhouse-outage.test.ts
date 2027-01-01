import { evaluateHealth } from "../src/health.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { clickHouse, ClickHouseError, type ClickHouse } from "../src/clickhouse.js";
import { migrateReplicas } from "../src/clickhouse-schema.js";
import { enqueueHistory, historyRuntime } from "../src/history.js";
import { onReplica } from "../src/trace-cluster.js";
import { selectionToken } from "../src/trace-policy.js";
import { Store } from "../src/store.js";
import { fixture } from "./fixture.js";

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
