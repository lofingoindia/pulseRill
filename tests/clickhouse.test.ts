import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { clickHouse, ClickHouseError } from "../src/clickhouse.js";
import { schema, migrate } from "../src/clickhouse-schema.js";

test("ClickHouse waits for the complete response, binds parameters and masks failures", async (t) => {
  const tokens: string[] = [];
  let mode = "ok";
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.ok(req.headers.authorization);
    assert.ok(!req.url!.includes("private"));
    if (url.searchParams.has("param_id")) {
      assert.equal(url.searchParams.get("param_id"), "a\\t'b");
      assert.match(body, /\{id:String\}/);
      return res.end('{"n":1}\n');
    }
    for (const setting of ["async_insert", "wait_for_async_insert", "async_insert_deduplicate"])
      assert.equal(url.searchParams.get(setting), "1");
    tokens.push(url.searchParams.get("insert_deduplication_token")!);
    assert.deepEqual(JSON.parse(body), { app: "example" });
    if (mode === "drop") return req.socket.destroy();
    if (mode === "stall") return res.flushHeaders();
    if (mode === "bad") res.writeHead(400, { "X-ClickHouse-Exception-Code": "41" });
    if (mode === "badOther") res.writeHead(400, { "X-ClickHouse-Exception-Code": "1234" });
    if (mode === "busy") res.writeHead(503, { "X-ClickHouse-Exception-Code": "241" });
    res.end(mode === "ok" ? "" : "private");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as {port:number};
  const env = { HM_CLICKHOUSE_URL: "http://test:private@127.0.0.1:" + port };
  const client = clickHouse("write", env);
  const token = "a".repeat(64);
  const send = (c = client) => c.insert("spans", [{ app: "example" }], token);
  await send();
  for (mode of ["bad","badOther","busy","drop","late","stall"]) {
    await assert.rejects(send(mode === "stall" ? clickHouse("write", env, 100) : client),
      (e) => e instanceof ClickHouseError && e.invalid === mode.startsWith("bad") && !e.message.includes("private"));
    mode = "ok";
    await send();
  }
  assert.equal(tokens.length, 13);
  assert.deepEqual([...new Set(tokens)], [token]);
  assert.deepEqual(await clickHouse("read",env).query("SELECT {id:String}", { id:"a\t'b" }), [{ n:1 }]);
});

test("a lone surrogate does not make ClickHouse refuse the batch", async t => {
  let body = "";
  const server = createServer(async (req, res) => {
    body = "";
    for await (const chunk of req) body += chunk;
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as {port:number};
  const row = { name:"x\ud800y", other:"\udfff", pair:"\u{1f600}", text:"\\ud800", both:"\\\ud800", attributes:{ "k\udc00":"\n\ud83d" } };
  await clickHouse("write", { HM_CLICKHOUSE_URL:"http://127.0.0.1:" + port }).insert("spans", [row, { ...row, name:"plain" }], "a".repeat(64));
  const [first] = body.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(first, { name:"x\ufffdy", other:"\ufffd", pair:"\u{1f600}", text:"\\ud800", both:"\\\ufffd",
    attributes:{ "k\ufffd":"\n\ufffd" } });
  assert.ok(Buffer.from(body).toString() === body && !/(?<!\\)(?:\\\\)*\\ud[89a-f]/.test(body));
});

test("all three tables and upgrades use identical dedup and durability settings", async () => {
  const env = { HM_CLICKHOUSE_DEDUP_WINDOW:"410000" };
  const statements: string[] = [];
  await migrate({ ...clickHouse("migrate", { HM_CLICKHOUSE_URL:"http://localhost" }),
    async command(sql) { statements.push(sql); } }, env);
  assert.equal(schema(env).filter(sql => sql.startsWith("CREATE MATERIALIZED VIEW")).length, 2);
  for (const setting of ["non_replicated_deduplication_window = 410000", "fsync_after_insert = 1", "fsync_part_directory = 1",
    "min_free_disk_bytes_to_perform_insert = 1073741824"])
    assert.equal(statements.filter(sql => sql.includes(setting)).length, 6);
  assert.throws(() => schema({ HM_CLICKHOUSE_DEDUP_WINDOW:"1" }));
});
