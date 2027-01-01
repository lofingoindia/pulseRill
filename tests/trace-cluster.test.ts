import test from "node:test";
import assert from "node:assert/strict";
import { clickHouse, ClickHouseError } from "../src/clickhouse.js";
import { schema, migrateReplicas } from "../src/clickhouse-schema.js";
import { topology, shardIndex, writeShards } from "../src/trace-cluster.js";
import { traceToken } from "../src/trace-policy.js";

const group = ["https://db1", "https://db2"];
const other = ["https://db3", "https://db4"];
const env = (...shards: string[][]) => ({ HM_CLICKHOUSE_SHARDS: JSON.stringify(shards) });

test("replica order preserves retries, adding or reordering shards versions the token", () => {
  const packet = Buffer.from("batch");
  const token = (...layout: string[][]) => traceToken(packet, {app:"shop",environment:"prod"}, undefined, topology(env(...layout)).version);
  assert.equal(token(group), token([...group].reverse()));
  assert.notEqual(token(group), token(group,other));
  assert.notEqual(token(group,other), token(other,group));
  assert.throws(() => topology(env(group, group)));
  assert.throws(() => topology(env(["http://insecure", "https://b"])));
  assert.throws(() => topology({...env(group), HM_CLICKHOUSE_QUORUM:"3"}));
  const statements = schema(env(group,other)).filter(sql => sql.startsWith("CREATE TABLE"));
  assert.equal(statements.length,3);
  for (const sql of statements) {
    assert.match(sql, /ENGINE = Replicated(Aggregating)?MergeTree/);
    for (const setting of ["replicated_deduplication_window = 100000","replicated_deduplication_window_seconds = 90000",
      "replicated_deduplication_window_for_async_inserts = 100000","fsync_after_insert = 1","fsync_part_directory = 1"])
      assert.ok(sql.includes(setting));
  }
});

test("each shard receives only its own trace IDs, failover uses the same token and subset", async () => {
  const rows = Array.from({length:100},(_,i)=>({t:(i+1).toString(16).padStart(32,"0")}));
  const client = clickHouse("write",{HM_CLICKHOUSE_URL:"http://localhost"});
  const calls: Array<{index:number; rows:object[]; token:string}> = [];
  const replica = (index:number, invalid?:boolean) => ({
    ...client,
    async insert(_table:"spans", rows:object[], token:string) {
      calls.push({index,rows,token});
      if (invalid !== undefined) throw new ClickHouseError(invalid);
    },
  });
  const token = "a".repeat(64);
  await writeShards([[replica(0,false),replica(0)],[replica(1)]],rows,token);
  assert.equal(calls.length,3);
  for(const call of calls) {
    assert.equal(call.token,token);
    assert.deepEqual(call.rows,rows.filter(row=>shardIndex(row.t,2)===call.index));
    assert.ok(call.rows.length);
  }
  assert.equal(calls.filter(call=>call.index===0).length,2);
  assert.ok(rows.some(row=>shardIndex(row.t,1)!==shardIndex(row.t,2)));
  calls.length=0;
  await assert.rejects(writeShards([[replica(0,true),replica(0)]],rows,token),/invalid_row/);
  assert.equal(calls.length,1);
});

test("a replica missing its materialized views prevents gateway startup", async () => {
  const base = clickHouse("migrate", {HM_CLICKHOUSE_URL:"http://localhost"});
  const complete = {...base, async command() {}};
  const partial = {...base, async command(sql:string) {
    if (sql.includes("MATERIALIZED VIEW")) throw new ClickHouseError();
  }};
  await assert.rejects(migrateReplicas([[complete,partial]],env(group)), /clickhouse_unavailable/);
});
