import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { configuration } from "../src/config.js";
import { createMonitor } from "../src/server.js";
import type { Store } from "../src/store.js";
import { traceList, listSQL } from "../src/trace-read.js";
import { memoryDetail, traceDetail } from "../src/trace-detail.js";
import { traceRow } from "../src/trace-row.js";
import { fixture } from "./fixture.js";

const scope = { app: "restaurant", environment: "test" };
const source = { ...scope, service: "api", instance: "pod-1" };
const id = "a".repeat(32);
const sid = (n: number) => n.toString(16).padStart(16, "0");
const now = Date.UTC(2026, 11, 28);

function row(n: number, parent?: number, start = now) {
  return traceRow(source, {
    traceId: id, spanId: sid(n), parentId: parent === undefined ? undefined : sid(parent),
    name: "orders", kind: "server", start, durationMs: 1, attributes: { number: n },
  }, { attributes: { "service.name": "api" } }, now + 1, 7, true);
}

test("detail deduplicates before the display cap and marks truncation over HTTP", async t => {
  const f = fixture({ HM_MAX_SPANS: "2" });
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  t.after(async () => { await monitor.close(); f.destroy(); });
  const rows = f.store.memoryTraces!.rows;
  rows.push(row(2, 1), row(1, undefined, now - 0.125), { ...row(1), name: "later copy" });
  const read = async () => {
    const response = await monitor.app.inject({
      method: "GET",
      url: "/v1/traces/" + id + "?app=restaurant&environment=test",
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, 200);
    return response.json().data as ReturnType<typeof memoryDetail>;
  };
  const first = await read();
  assert.equal(first.partial, false);
  assert.deepEqual(first.spans.map(span => span.id), [sid(1), sid(2)]);
  assert.equal(first.spans[0].name, "orders");
  assert.equal(first.spans[0].start, now - 0.125);
  assert.equal(first.resources.length, 1);
  rows.push(row(3, 1));
  assert.deepEqual(await read(), { ...first, partial: true });
  assert.equal(rows.length, 4, "a read never prunes the stored spans");
});

test("detail checks cycles and depth regardless of arrival order and preserves missing parents", t => {
  const f = fixture({ HM_MAX_TRACE_DEPTH: "2" });
  t.after(() => f.destroy());
  const rows = f.store.memoryTraces!.rows;
  rows.push(
    row(3, 2), row(2, 1), row(1), // depth 3
    row(4, 5), row(5, 4), row(6, 5), // cycle and its descendant
    row(7, 7), row(8, 9), { ...row(9), environment: "other" },
  );
  const result = memoryDetail(f.store, scope, id);
  assert.equal(result.partial, true);
  assert.deepEqual(result.spans.map(s => [s.id, s.missingParent]), [
    [sid(1), false], [sid(2), false], [sid(8), true],
  ]);
  rows.push(row(9));
  const complete = memoryDetail(f.store, scope, id);
  assert.equal(complete.spans.find(s => s.id === sid(8))?.missingParent, false);
  assert.equal(complete.partial, true);
  assert.deepEqual(complete.spans.map(s => s.id), [sid(1), sid(2), sid(8), sid(9)]);
});

const producer = { traceId: "b".repeat(32), spanId: sid(1), service: "producer" };
const consumer = traceRow(source, {
  traceId: id, spanId: sid(1), name: "job", kind: "worker", attributes: {},
  producer, link: producer.traceId, start: now, durationMs: 5, job: { attempt: 3 },
}, undefined, now, 7, false);

test("producer retention requires app, environment, service, trace and span id together", t => {
  const f = fixture();
  t.after(() => f.destroy());
  const rows = f.store.memoryTraces!.rows;
  const other = { ...row(1), t: producer.traceId, service: producer.service };
  rows.push(consumer, { ...other, environment: "other" }, { ...other, app: "other" },
    { ...other, service: "other" }, { ...other, s: sid(2) });
  const link = () => memoryDetail(f.store, scope, id).spans[0].producerLink;
  assert.deepEqual(link(), { ...producer, evidence: "source_reported", retained: false });
  rows.push(other);
  assert.deepEqual(link(), { ...producer, evidence: "source_reported", retained: true });
});

test("detail bounds the span query with trace_index and resolves all producers in one query", async t => {
  const requests: { sql: string; params: URLSearchParams }[] = [];
  const server = createServer(async (request, response) => {
    let sql = "";
    for await (const chunk of request) sql += chunk;
    const params = new URL(request.url!, "http://localhost").searchParams;
    requests.push({ sql, params });
    const rows = requests.length === 1 ? [{ lo: now * 1000, hi: (now + 5) * 1000 }]
      : requests.length === 2 ? [consumer, { ...consumer, s: sid(2) }] : [producer];
    response.end(rows.map(record => JSON.stringify(record)).join("\n") + "\n");
  });
  const original = process.env.HM_CLICKHOUSE_URL;
  t.after(() => {
    server.close();
    server.closeAllConnections();
    if (original === undefined) delete process.env.HM_CLICKHOUSE_URL;
    else process.env.HM_CLICKHOUSE_URL = original;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.HM_CLICKHOUSE_URL = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const store = { config: configuration({ HM_MAX_SPANS: "10" }) } as Store;
  const result = await traceDetail(store, scope, id);
  assert.equal(requests.length, 3);
  assert.match(requests[0].sql, /trace_index/);
  assert.match(requests[1].sql, /LIMIT 1 BY x.span_id LIMIT \{rows:UInt32\}/);
  assert.match(requests[2].sql, /GLOBAL IN/);
  for (const { sql, params } of requests) {
    assert.equal(params.get("param_trace"), id);
    assert.equal(params.get("param_app"), scope.app);
    assert.equal(params.get("param_env"), scope.environment);
    assert.ok(!sql.includes(id) && !sql.includes(scope.app));
  }
  assert.equal(requests[1].params.get("param_lo"), String(now * 1000));
  assert.equal(requests[1].params.get("param_hi"), String((now + 5) * 1000));
  assert.equal(requests[1].params.get("param_rows"), "11");
  assert.deepEqual(result.spans.map(span => span.producerLink?.retained), [true, true]);
});

test("a match across midnight is bounded by trace start independently of page size",async t=>{
  const f = fixture();
  t.after(()=>f.destroy());
  const rows = f.store.memoryTraces!.rows;
  for(const [n,minutes] of [59,61,59].entries()) {
    const t = sid(n+1).repeat(2);
    const at = now-(n+1)*60000;
    rows.push({...row(1,undefined,at),t},{...row(2,1,at+minutes*60000),t,service:"consumer"});
  }
  const q = {...scope,from:now-3600000,to:now+300000,service:"consumer",limit:5};
  const all = await traceList(f.store,q);
  assert.deepEqual(all.data.map(x=>x.id),[sid(1).repeat(2),sid(3).repeat(2)]);
  const first = await traceList(f.store,{...q,limit:1});
  const [time,cursorId] = first.nextCursor!.split(":");
  const rest = await traceList(f.store,{...q,cursor:Number(time),cursorId});
  assert.deepEqual([...first.data,...rest.data],all.data);
  assert.deepEqual((await traceList(f.store,{...q,route:""})).data,[]);
  assert.match(listSQL({...q,route:""}).sql,/mapContains/);
  assert.match(listSQL(q).sql,/INTERVAL 1 HOUR AND service = /);
});

test("attribute pairs are exact, bound and scoped on list and service map routes", async t => {
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  t.after(async () => { await monitor.close(); f.destroy(); });
  const at = Date.now() - 1000;
  const key = "user=id", value = "42' OR 1=1";
  f.store.memoryTraces!.rows.push(row(1, undefined, at),
    { ...row(2, 1, at), service: "db", attributes: { [key]: value } },
    { ...row(3, 1, at), service: "private", app: "other" },
    { ...row(4, undefined, at), t: "b".repeat(32), attributes: { user: "id=" + value } });
  const request = (path: string, params: Record<string, string>) => monitor.app.inject({
    method: "GET", url: "/v1/" + path + "?" + new URLSearchParams({ ...scope, ...params }),
    headers: { authorization: "Bearer " + f.read.token },
  });
  const pair = { attributeKey: key, attributeValue: value };
  assert.equal((await request("traces", { attributeKey: key })).statusCode, 422);
  assert.equal((await request("service-map", { attributeValue: value })).statusCode, 422);
  assert.equal((await request("service-map", { ...pair, app: "other" })).statusCode, 403);
  const list = await request("traces", pair);
  assert.deepEqual(list.json().data.map((trace: { id: string }) => trace.id), [id]);
  assert.deepEqual((await request("service-map", pair)).json().data, {
    edges: [{ source: "api", target: "db", calls: 1, errors: 0, durationMs: 1 }],
    traces: 1, partial: false,
  });
  const { sql, params } = listSQL({ ...scope, ...pair, from: at, to: at + 1, limit: 1 });
  assert.ok(!sql.includes(key) && !sql.includes(value));
  assert.ok(sql.includes("has(arrayMap((k, v) -> concat(k, '=', v), mapKeys(attributes), mapValues(attributes)), {item:String})"));
  assert.equal(params.item, key + "=" + value);
  assert.equal(params.attrKey, key);
  assert.equal(params.attrValue, value);
});
