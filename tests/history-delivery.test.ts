import test from "node:test";
import assert from "node:assert/strict";
import { ClickHouseError } from "../src/clickhouse.js";
import { historySchema } from "../src/clickhouse-schema.js";
import { HistoryDelivery, type Delivery } from "../src/history-delivery.js";

const item: Delivery = {
  packet:"test",version:123,target:"metric_rollups",invalid:0,payload:'[{"value":10}]',
};

test("durable snapshots wait for acknowledgement, retry identically and coalesce concurrent replay", async () => {
  const sent: string[] = [], completed: number[] = [];
  let resolve!: () => void;
  const gate = new Promise<void>(done => { resolve=done; });
  const delivery = new HistoryDelivery(async (table,rows,token) => {
    sent.push(JSON.stringify([table,rows,token]));
    assert.deepEqual(rows,[{value:10,version:123}]);
    if (sent.length === 1) throw new ClickHouseError();
    await gate;
  }, row => { completed.push(row.version); });
  await assert.rejects(delivery.send(item), /clickhouse_unavailable/);
  const a = delivery.send(item), b = delivery.send({...item});
  assert.equal(a,b);
  assert.equal(sent.length,2);
  assert.equal(sent[0],sent[1]);
  assert.deepEqual(completed,[]);
  resolve();
  await Promise.all([a,b]);
  assert.deepEqual(completed,[123]);
  await delivery.close();
});

test("a permanent event error is terminal even on a receipt replay", async () => {
  let sent=0;
  const row: Delivery = {...item,target:"events"};
  const queue = new HistoryDelivery(async () => { sent++; throw new ClickHouseError(true); },
    (_,invalid) => { row.invalid = Number(invalid); });
  await assert.rejects(queue.send(row),/invalid_row/);
  await assert.rejects(queue.send(row),/invalid_row/);
  assert.equal(sent,1);
});

test("metric and event snapshots use replacement versions and durable replicated storage", () => {
  for (const sql of historySchema({HM_CLICKHOUSE_SHARDS:'[["https://a","https://b"]]'})) {
    assert.match(sql,/ReplicatedReplacingMergeTree\(.*version\)/);
    assert.match(sql,/fsync_after_insert = 1, fsync_part_directory = 1/);
    assert.match(sql,/TTL .*retention_days/);
  }
});
