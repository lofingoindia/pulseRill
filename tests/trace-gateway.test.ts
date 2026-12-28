import test from "node:test";
import assert from "node:assert/strict";
import { fixture,metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import { ClickHouseError } from "../src/clickhouse.js";

function latch() {
  let resolve!: ()=>void;
  const promise = new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}

test("the HTTP acknowledgement follows the insert and a retry uses the original token",async t=>{
  const f = fixture({HM_MAX_SPANS_PER_SECOND:"100",HM_GATEWAY_COUNT:"500"});
  const monitor = await createMonitor({config:f.config,store:f.store,timers:false,logger:false});
  t.after(async()=>{await monitor.close(); f.destroy();});
  const {metrics,...identity} = metricBatch();
  const payload = {...identity,version:2,resource:{attributes:{}},spans:[{
    name:"request",traceId:"1".repeat(32),spanId:"2".repeat(16),kind:"server",
    start:identity.end-10,durationMs:5,status:{code:"ok"},attributes:{},events:[],links:[],
  }]};
  const send = ()=>monitor.app.inject({method:"POST",url:"/v1/ingest/traces",payload,
    headers:{authorization:"Bearer "+f.ingest.token}});
  const memory = f.store.memoryTraces!;
  const insert = memory.insert.bind(memory);
  const started = latch(), release = latch();
  memory.insert = async (rows,token)=>{
    started.resolve();
    await release.promise;
    await insert(rows,token);
  };
  let done = false;
  const first = send().then(r=>{done=true;return r;});
  await Promise.race([started.promise,first.then(r=>assert.fail(String(r.statusCode)))]);
  assert.equal(done,false);
  release.resolve();
  assert.equal((await first).statusCode,200);
  assert.equal((await send()).statusCode,200);
  assert.equal(memory.rows.length,1);
  payload.spans[0].name = "changed";
  assert.equal((await send()).statusCode,409);
  payload.sequence++;
  memory.insert = async ()=>{throw new ClickHouseError();};
  const failed = await send();
  assert.equal(failed.statusCode,503);
  assert.equal(failed.headers["retry-after"],"1");
  memory.insert = async ()=>{throw new ClickHouseError(true);};
  assert.equal((await send()).statusCode,400);
  memory.insert = insert;
  assert.equal((await send()).statusCode,200);
  assert.equal(memory.rows.length,2);
});
