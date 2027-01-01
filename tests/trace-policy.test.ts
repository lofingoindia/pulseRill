import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { samplingRatio, keepTrace, TraceDemand, GatewayKeys, traceToken, TraceQuota, type GatewayKey } from "../src/trace-policy.js";
import type { TracesPacket } from "../src/protocol.js";

test("the token binds content, scope, every SDK identity field and layout", () => {
  const body = Buffer.from("packet");
  const sdk = {app:"a",environment:"e",service:"s",instance:"i",boot:"b",sequence:1} as TracesPacket;
  const token = traceToken(body,sdk,sdk);
  assert.equal(token,traceToken(Buffer.from(body),sdk,sdk));
  for (const key of Object.keys(sdk)) {
    const changed = {...sdk,[key]:"different"};
    assert.notEqual(token,traceToken(body,changed,changed));
  }
  assert.notEqual(token,traceToken(Buffer.from("other"),sdk,sdk));
  assert.notEqual(token,traceToken(body,sdk));
  assert.notEqual(traceToken(body,sdk,undefined,"1","worker"),traceToken(body,sdk,undefined,"1","api"));
  assert.notEqual(token,traceToken(body,sdk,sdk,"2"));
  assert.notEqual(traceToken(body,sdk,undefined,"1","api","protobuf"),
    traceToken(body,sdk,undefined,"1","api","json"));
});

test("gateway expires settings and immediately applies revocations on refresh", () => {
  const keys = new GatewayKeys(), id = "a".repeat(24), token = "hm_" + id + "." + "x".repeat(43);
  const key = {id,spec:{role:"ingest"},revoked_at:null,expires:200,verifier:createHash("sha256").update(token).digest("hex")} as GatewayKey;
  const header = "Bearer " + token;
  assert.equal(keys.lookup(header,0),"expired");
  keys.refresh([key],10,100);
  assert.equal(keys.lookup(header,109),key);
  assert.equal(keys.lookup(header,110),"expired");
  keys.refresh([key],120,100);
  assert.equal(keys.lookup(header,200),undefined);
  keys.refresh([],150,100);
  assert.equal(keys.lookup(header,151),undefined);
});

test("gateways sample the same trace ids regardless of arrival order", () => {
  const traces = Array.from({length:100},(_,i)=>[i.toString(16).padStart(32,"0"),3] as const);
  const first = new TraceQuota().admit("a",1,60,new Map(traces),0.35);
  const second = new TraceQuota().admit("a",5,60,new Map(traces.reverse()),0.35);
  assert.equal(first.size,20);
  assert.deepEqual(first,second);
});

test("all gateway counters feed one bounded sampling ratio",()=>{
  const demand = new TraceDemand(100);
  demand.observe([{app:"a",stored:400,rejectedSpans:600}],10100);
  demand.observe([{app:"a",stored:500,rejectedSpans:500}],10300);
  demand.observe([{app:"a",stored:0,rejectedSpans:500,duplicate:true}],10400);
  assert.equal(demand.ratios(20000).a,0.5);
  assert.equal(demand.ratios(30000).a,undefined);
});

test("an app may store later what it left unused during an outage, and is sampled once that is gone", () => {
  const quota = new TraceQuota(360), demand = new TraceDemand(100,360);
  const one = new Map([["a".repeat(32),1000]]);
  // Twice the rate. Nothing is dropped while an hour's allowance lasts.
  let at = 0, stored = 0;
  const take = () => quota.admit("app",at,1000,one,1).size;
  for (; take() && take(); at += 10000) {
    stored += 2000;
    demand.observe([{app:"app",stored:2000,rejectedSpans:0}],at);
    if (stored === 300000) assert.deepEqual({...demand.ratios(at)},{});
  }
  assert.ok(stored > 715000 && stored < 725000,String(stored));
  // The fraction was published before that, and the average holds from here on.
  assert.equal(demand.ratios(at).app,.5);
  // Ten silent minutes give ten minutes of spans back, and a failed write its own.
  at += 600000;
  assert.ok(Math.abs(quota.left("app",at,1000)-60000) < 1000);
  const left = quota.left("app",at,1000);
  assert.ok(quota.reserve("app",at,1000,5000));
  quota.release("app",5000);
  assert.equal(quota.left("app",at,1000),left);
  assert.equal(quota.left("app",at+10*3600000,1000),360000);
});

test("setting the clock back neither stops an app's allowance nor its spans", () => {
  const quota = new TraceQuota(360), one = new Map([["a".repeat(32),900]]);
  let at = 6*3600000;
  for (let i = 0; i < 60; i++, at += 10000) assert.ok(quota.admit("app",at,1000,one,1).size);
  at -= 6*3600000;
  for (let i = 0; i < 2000; i++, at += 10000) assert.ok(quota.admit("app",at,1000,one,1).size,String(i));
});

test("demand seen before the clock was set back is not published again", () => {
  const demand = new TraceDemand(100), hour = 3600000;
  demand.observe([{app:"app",stored:4000,rejectedSpans:0}],hour);
  assert.equal(demand.ratios(hour+10000).app,.25);
  demand.observe([{app:"app",stored:4000,rejectedSpans:0}],hour);
  assert.deepEqual({...demand.ratios(0)},{});
});

test("requests that arrive out of order do not refill the same time again", () => {
  const quota = new TraceQuota(), from = 1000000;
  assert.ok(quota.reserve("app",from,1000,1000));
  let stored = 0;
  // Four times the limit for ten seconds, half of it 200 ms late.
  for (let at = from+100; at <= from+10000; at += 100) for (const late of [0,200,0,200,0,200,0,200])
    if (quota.reserve("app",at-late,1000,5)) stored += 5;
  assert.ok(stored <= 1000,String(stored));
});

test("sampling starts when a gateway has used up its share, whatever is left in all", () => {
  const demand = new TraceDemand(100,360), drop = (reason:string) => ({app:"app",stored:1500,rejectedSpans:500,drops:[{reason}]});
  demand.observe([drop("too_old")],0);
  assert.equal(demand.ratios(0).app,undefined);
  demand.observe([drop("span_quota")],10000);
  assert.equal(demand.ratios(10000).app,.5);
  // A gateway that answered 429 reports the spans without a reason.
  demand.observe([{app:"app",stored:1500,rejectedSpans:0,drops:[]},{app:"app",stored:0,rejectedSpans:1000}],20000);
  assert.equal(demand.ratios(20000).app,.4);
});

test("local saturation requests a retry without changing shared sampling",()=>{
  const a = new TraceQuota(), b = new TraceQuota();
  assert(a.reserve("app",1000,60,60));
  const id = "1".repeat(32);
  assert(keepTrace(id,1));
  assert(!a.reserve("app",1001,60,1));
  assert(b.reserve("app",1001,60,1));
  assert(a.reserve("app",10001,60,1));
  assert(keepTrace(id,1));
});

test("an ambiguous write keeps the same sampled set across windows and gateway restarts", () => {
  const schedule = { "1": { a: .4 }, "2": { a: .9 } };
  const traces = new Map(Array.from({length:100},(_,i)=>[String(i), 1] as const));
  const first = new TraceQuota();
  const sent = 15000;
  const selected = first.admit("a", 16000, 100, traces, samplingRatio(schedule,"a",sent));
  assert(selected.size > 0 && selected.size < traces.size);
  const restarted = new TraceQuota();
  const restored = JSON.parse(JSON.stringify(schedule));
  assert.deepEqual(restarted.admit("a", 24000, 100, traces, samplingRatio(restored,"a",sent)), selected);
  assert.equal(samplingRatio(restored,"a",24000), .9);
  assert.equal(samplingRatio(restored,"a",34000), 1);
  assert.equal(samplingRatio(restored,"constructor",sent), 1);
  assert.equal(first.admit("a", 16000, 100, traces, 1).size, 0, "a burst cannot change a written subset");
});
