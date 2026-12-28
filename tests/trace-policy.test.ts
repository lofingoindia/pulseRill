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
  const demand = new TraceDemand();
  demand.observe([{app:"a",stored:400,rejectedSpans:600}],10100);
  demand.observe([{app:"a",stored:500,rejectedSpans:500}],10300);
  demand.observe([{app:"a",stored:0,rejectedSpans:500,duplicate:true}],10400);
  assert.equal(demand.ratios(100,20000).a,0.5);
  assert.equal(demand.ratios(100,30000).a,undefined);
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
