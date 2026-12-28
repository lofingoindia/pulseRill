import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { GatewayKeys, traceToken, TraceQuota, type GatewayKey } from "../src/trace-policy.js";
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
  const first = new TraceQuota().admit("a",1,1000,new Map(traces),0.35);
  const second = new TraceQuota().admit("a",5,1000,new Map(traces.reverse()),0.35);
  assert(first.size > 0 && first.size < traces.length);
  assert.deepEqual(first,second);
});
