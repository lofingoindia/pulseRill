import { tracesPacketSchema } from "../src/protocol.js";
import { TraceGateway } from "../src/trace-ingest.js";
import { checkAdmission } from "../src/trace-admission.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import Fastify from "fastify";
import { createGatewayServer, gatewayControl } from "../src/gateway-server.js";
import { registerGatewayControl, type GatewayCounters } from "../src/gateway-control.js";
import { Store } from "../src/store.js";
import { keepTrace, samplingRatio } from "../src/trace-policy.js";
import { gatewaySettings } from "../src/trace-settings.js";
import { fixture, metricBatch } from "./fixture.js";
import { otlpRequest, otlpSpan } from "./otlp-encode.js";

const secret = randomBytes(32).toString("hex");
test("the control endpoint requires TLS and independent credentials", () => {
  for (const url of ["http://console", "https://username:password@console", "https://console?password"]) {
    assert.throws(() => gatewayControl({ HM_GATEWAY_SECRET: secret, HM_CONTROL_URL: url }),
      /^ExpectedError: HM_CONTROL_URL must be an HTTPS origin without credentials$/);
  }
  assert.throws(() => gatewayControl({ HM_GATEWAY_SECRET: "short" }), /HM_GATEWAY_SECRET requires/);
});

test("control snapshots expose only ingest verifiers and counters cannot forge another scope", async t => {
  const f = fixture(), app = Fastify();
  t.after(async () => { await app.close(); f.destroy(); });
  registerGatewayControl(app, f.store, secret);
  const url = "/internal/gateway/settings";
  for (const authorization of ["", "Bearer " + f.ingest.token, "Bearer " + f.read.token, "Bearer " + secret + "0"]) {
    const denied = await app.inject({ url, headers: { authorization } });
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.body.includes(secret), false);
  }
  const headers = { authorization: "Bearer " + secret };
  const settings = await app.inject({ url, headers });
  assert.equal(settings.statusCode, 200);
  assert.match(String(settings.headers["cache-control"]), /no-store/);
  assert.equal(settings.body.includes(f.ingest.token), false);
  assert.equal(settings.body.includes(f.read.id), false);
  assert.equal(settings.json().keys[0].id, f.ingest.id);
  const send = (environment: string) => app.inject({
    method: "POST", url: "/internal/gateway/counters", headers,
    payload: { reports: [{
      app: f.scope.app, credential: f.ingest.id, stored: 0, rejectedSpans: 1,
      drops: [{ ...f.scope, environment, service: "api", reason: "too_old", spans: 1, traces: 0 }],
    }], overflow: [] },
  });
  assert.equal((await send("other")).statusCode, 400);
  assert.equal(f.store.one("SELECT 1 FROM span_rejects"), undefined);
  assert.equal((await send(f.scope.environment)).statusCode, 200);
  assert.deepEqual(f.store.one("SELECT reason,spans FROM span_rejects"), { reason: "too_old", spans: 1 });
});

test("isolated ingest serves both trace formats, expires diagnostic sampling and fails closed after a control outage", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = fixture({ HM_ROLE: "ingest", HM_GATEWAY_SETTINGS_TTL_S: "30" });
  const settings = gatewaySettings(f.store);
  Object.assign(settings.sources[0].sampling, { diagnosticRate: .9, expiresAt: now + 1000 });
  const reports: GatewayCounters[] = [];
  let offline = false;
  const gateway = await createGatewayServer(f.config, async body => {
    if (offline) throw Error("offline");
    if (body) return reports.push(body);
    return settings;
  }, f.store.memoryTraces.gateway);
  t.after(async () => { await gateway.close(); f.destroy(); });
  const { app } = gateway;
  assert.equal((await app.inject("/readyz")).statusCode, 200);
  assert.equal((await app.inject("/v1/settings")).statusCode, 404);
  const headers = { authorization: "Bearer " + f.ingest.token, "content-type": "application/json" };
  const { metrics, ...identity } = metricBatch(now);
  void metrics;
  const payload = {
    ...identity, version: 2, resource: { attributes: {} },
    spans: [{ traceId: "a".repeat(32), spanId: "b".repeat(16), name: "operation", kind: "server",
      start: now - 50, durationMs: 10 }],
  };
  const sdk = () => app.inject({
    method: "POST", url: "/v1/ingest/traces",
    payload: gzipSync(JSON.stringify(payload)),
    headers: { ...headers, "content-encoding": "gzip" },
  });
  assert.equal((await sdk()).json().data.sampling.diagnosticRate, .9);
  offline = true;
  now += 2000;
  await gateway.refresh();
  const repeat = (await sdk()).json().data;
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.sampling.diagnosticRate, null);
  assert.equal(repeat.sampling.expiresAt, null);
  const otlp = await app.inject({
    url: "/v1/traces", method: "POST", headers,
    payload: otlpRequest([{ resource: { "service.name": "api" }, spans: [otlpSpan(now)] }]),
  });
  assert.equal(otlp.statusCode, 200);
  assert.equal(f.store.memoryTraces.rows.length, 2);
  offline = false;
  await gateway.flush();
  assert.equal(reports[0].reports[0].stored, 2);
  assert.equal(JSON.stringify(reports).includes(payload.spans[0].traceId), false);
  f.store.revoke(f.ingest.id);
  Object.assign(settings, gatewaySettings(f.store));
  await gateway.refresh();
  assert.equal((await sdk()).statusCode, 401, "revocation also rejects cached SDK acknowledgements");
  offline = true;
  now += 30000;
  await gateway.refresh();
  const expired = await sdk();
  assert.equal(expired.statusCode, 503);
  assert.equal(expired.headers["retry-after"], "1");
  assert.equal((await app.inject("/readyz")).statusCode, 503);
});

test("an isolated gateway limits the trace requests of one credential before it reads the body", async t => {
  const f = fixture({ HM_ROLE: "ingest", HM_TRACE_REQUESTS_PER_MINUTE: "60" });
  const settings = gatewaySettings(f.store);
  const gateway = await createGatewayServer(f.config, async () => settings, f.store.memoryTraces.gateway);
  t.after(async () => { await gateway.close(); f.destroy(); });
  const post = (url: string, token = f.ingest.token) => gateway.app.inject({ method: "POST", url, payload: "not json",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" } });
  const now = Math.floor(Date.now() / 60000) * 60000 + 15000;
  t.mock.method(Date, "now", () => now);
  settings.at = now;
  await gateway.refresh();
  for (let i = 0; i < 60; i++) assert.equal((await post(i % 2 ? "/v1/traces" : "/v1/ingest/traces")).statusCode, 400);
  for (const url of ["/v1/traces", "/v1/ingest/traces"]) {
    const refused = await post(url);
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.headers["retry-after"], "45");
  }
  assert.equal((await post("/v1/ingest/traces")).json().error, "rate_limit", "the code an SDK waits for");
  assert.equal((await post("/v1/traces", "hm_" + "0".repeat(24) + "." + "A".repeat(43))).statusCode, 401);
});

test("an overloaded sampling interval survives control restart without changing the retry decision", () => {
  const f = fixture({ HM_MAX_SPANS_PER_SECOND: "100" });
  const now = Math.floor(Date.now()/10000)*10000;
  try {
    const report = { app:f.scope.app, stored:1000, rejectedSpans:1000 };
    f.store.demand.observe([report],now);
    const first = gatewaySettings(f.store,now);
    assert.equal(samplingRatio(first.ratios,report.app,now+20000),.5);
    f.store.demand.observe([report],now+5000);
    const second = gatewaySettings(f.store,now+5000);
    assert.equal(samplingRatio(second.ratios,report.app,now+20000),.5);
    f.store.close();
    const restored = new Store(f.config);
    try {
      const latest = gatewaySettings(restored,now+70000);
      assert.equal(samplingRatio(latest.ratios,report.app,now+20000),.5);
      assert.equal(samplingRatio(latest.ratios,report.app,now+70000),1);
    } finally { restored.close(); }
  } finally { f.destroy(); }
});

test("only authenticated gateways can register bounded operation hashes for registered services", async t => {
  const f = fixture(), app = Fastify();
  t.after(async () => { await app.close(); f.destroy(); });
  registerGatewayControl(app, f.store, secret);
  const send = (hashes:string[], service="api", key=secret) => app.inject({
    method:"POST", url:"/internal/gateway/operations", headers:{authorization:"Bearer "+key},
    payload:{...f.scope,service,hashes},
  });
  const hashes = Array.from({length:1000},(_,i)=>i.toString(16).padStart(64,"0"));
  assert.equal((await send(hashes,"api",f.ingest.token)).statusCode,401);
  assert.equal((await send(["raw operation"])).statusCode,400);
  assert.deepEqual((await send(hashes,"unknown")).json().names,[]);
  assert.deepEqual((await send(hashes)).json().names,hashes);
  assert.deepEqual((await send(["f".repeat(64)])).json().names,hashes);
  f.store.close();
  const reopened = new Store(f.config);
  try {
    const row = reopened.one<{ names:string }>("SELECT names FROM gateway_operations");
    assert.deepEqual(JSON.parse(row!.names),hashes);
  } finally { reopened.close(); }
});

test("lost ClickHouse response and gateway restart preserve future and unregistered exclusions", async t => {
  const f = fixture();
  const now = Date.now();
  const multi = f.store.issue({role:"ingest",owner:"tests",scopes:[f.scope],services:"*"});
  const credential = f.store.authenticate("Bearer "+multi.token);
  const good = otlpSpan(now);
  const body = Buffer.from(JSON.stringify(otlpRequest([
    { resource:{"service.name":"api"}, spans:[good,otlpSpan(now+65000)] },
    { resource:{"service.name":"new"}, spans:[otlpSpan(now)] },
  ])));
  const writes: {token:string; spans:string[]}[] = [];
  let store: Store = f.store;
  t.after(() => { if (store.db.open) store.close(); f.destroy(); });
  const gateway = (at:number) => {
    const g = new TraceGateway(f.config, async (rows,token) => {
      writes.push({token,spans:rows.map(row => row.s)});
      await f.store.memoryTraces.insert(rows,token);
      if (writes.length === 1) throw Error("ack lost");
    }, async input => checkAdmission(store,input,at));
    g.refresh(gatewaySettings(store,at));
    return g;
  };
  const input = {credential,body,encoding:"json" as const,now};
  await assert.rejects(gateway(now).send(input),{statusCode:503});
  assert.deepEqual(writes[0].spans,[good.spanId]);
  store.close();
  store = new Store(f.config);
  store.register({...f.scope,service:"new",type:"api",displayName:"New",metricNames:["http.requests"],
    labels:{},dependencies:[],expectedCadenceSeconds:60});
  const result = await gateway(now+10000).send({...input,now:now+10000});
  assert.equal(result.rejectedSpans,2);
  assert.match(result.message,/clock_skew 1/);
  assert.match(result.message,/unknown_source 1/);
  assert.deepEqual(writes[1],writes[0]);
  assert.equal(f.store.memoryTraces.rows.length,1);
  assert.deepEqual(gatewaySettings(store,now+600000).partial,[]);
});

test("a fresh gateway consults a prior clock-skew decision even after the whole batch becomes valid", async t => {
  const f = fixture();
  t.after(f.destroy);
  const now = Date.now();
  const {metrics,...base} = metricBatch(now);
  void metrics;
  const packet = {
    ...base,version:2,resource:{attributes:{}},
    spans:[now,now+65000].map((start,i)=>({
      traceId:"a".repeat(32),spanId:String(i+1).repeat(16),name:"operation",kind:"server",start,durationMs:0,
    })),
  };
  const body = Buffer.from(JSON.stringify(packet));
  const stale = gatewaySettings(f.store,now);
  const writer = f.store.memoryTraces;
  const send = async (at:number,snapshot= gatewaySettings(f.store,at)) => {
    const g = new TraceGateway(f.config,async (rows,token)=>{
      assert.deepEqual(rows.map(r=>r.s),[packet.spans[0].spanId]);
      await writer.insert(rows,token);
      if (at===now) throw Error("response lost");
    },async input=>checkAdmission(f.store,input,at));
    g.refresh(snapshot);
    return g.send({packet:tracesPacketSchema.parse(packet),credential:f.credential,now:at,body});
  };
  await assert.rejects(send(now),{statusCode:503});
  for (const result of [await send(now+10000,stale),await send(now+20000)]) {
    assert.equal(result.stored,1);
    assert.deepEqual(result.rejectReasons,{clock_skew:1});
  }
  assert.equal(writer.rows.length,1);
});

test("a stale gateway verifies both mixed clocks and unannounced sampling before spending quota", async t => {
  const f = fixture({HM_GATEWAY_COUNT:"2",HM_MAX_SPANS_PER_SECOND:"100"});
  t.after(f.destroy);
  const start = Math.floor(Date.now()/10000)*10000;
  const stale = gatewaySettings(f.store,start);
  const at = start + 75000;
  const make = (spans: ReturnType<typeof otlpSpan>[]) => ({
    body:Buffer.from(JSON.stringify(otlpRequest([{resource:{"service.name":"api"},spans}]))),
    encoding:"json" as const,credential:f.credential,
  });
  const traceId = "a".repeat(32);
  const packet = make([
    ...Array.from({length:500},()=>otlpSpan(at,{traceId})),
    otlpSpan(at+65000,{traceId}),
  ]);
  const send = async (data:ReturnType<typeof make>, now:number, online:boolean, snapshot=stale) => {
    const gateway = new TraceGateway(f.config,async (rows,token)=>{
      await f.store.memoryTraces.insert(rows,token);
      if (now===at) throw Error("ack lost");
    },async request=>{
      if (!online) throw Error("offline");
      return checkAdmission(f.store,request,now);
    });
    gateway.refresh(snapshot);
    return gateway.send({...data,now});
  };
  await assert.rejects(send(packet,at,true,gatewaySettings(f.store,at)),{statusCode:503});
  const later = at+10000;
  // Without the control plane ingest goes on. The larger selection has a token
  // of its own: stored twice, but never acknowledged without being stored.
  assert.equal((await send(packet,later,false)).stored,501);
  assert.equal(f.store.memoryTraces.rows.length,500+501);
  const retry = await send(packet,later,true);
  assert.deepEqual(retry.rejectReasons,{clock_skew:1});
  assert.equal(retry.stored,500,"original selection fits before quota is reserved");
  assert.equal(f.store.memoryTraces.rows.length,1001);
  assert.equal((await send(make([otlpSpan(later)]),later,false)).stored,1);
  f.store.run("INSERT INTO gateway_sampling VALUES(?,?)",Math.floor(at/10000),JSON.stringify({restaurant:.5}));
  const ids = Array.from({length:100},(_,i)=>(i+1).toString(16).padStart(32,"0"));
  const pair = make([true,false].map(selected=>otlpSpan(at,{traceId:ids.find(id=>keepTrace(id,.5)===selected)!})));
  await assert.rejects(send(pair,at,true,gatewaySettings(f.store,at)),{statusCode:503});
  assert.equal((await send(pair,later,false)).stored,2);
  const sampled = await send(pair,later,true);
  assert.equal(sampled.stored,1);
  assert.deepEqual(sampled.rejectReasons,{span_quota:1});
  assert.equal(f.store.memoryTraces.rows.length,1001+1+1+2);
});

test("fractions published before the clock was set back are not applied again", t => {
  const f = fixture();
  t.after(() => f.destroy());
  const at = Date.now(), bucket = Math.floor(at/10000);
  for (const ahead of [1,2,3,360])
    f.store.run("INSERT INTO gateway_sampling VALUES(?,?)",bucket+ahead,JSON.stringify({restaurant:.5}));
  assert.deepEqual(Object.keys(gatewaySettings(f.store,at).ratios),[String(bucket+1),String(bucket+2)]);
  assert.equal(f.store.one<{n:number}>("SELECT COUNT(*) AS n FROM gateway_sampling")!.n,2);
});

test("a retry after an unknown outcome inserts the same spans whatever changed meanwhile, without the control plane", async t => {
  const f = fixture({HM_MAX_SPANS_PER_SECOND:"100"});
  t.after(f.destroy);
  const now = Math.floor(Date.now()/10000)*10000;
  const multi = f.store.authenticate("Bearer "+f.store.issue({role:"ingest",owner:"tests",scopes:[f.scope],services:"*"}).token);
  const register = (service:string) => f.store.register({...f.scope,service,type:"api",displayName:service,
    metricNames:["http.requests"],labels:{},dependencies:[],expectedCadenceSeconds:60});
  register("web");
  // More spans than the burst limit, half of the traces sampled, one span too new.
  const ids = Array.from({length:1200},(_,i)=>(i+1).toString(16).padStart(32,"0"));
  const body = Buffer.from(JSON.stringify(otlpRequest([
    {resource:{"service.name":"api"},spans:[otlpSpan(now+65000),...ids.map(traceId=>otlpSpan(now,{traceId}))]},
    {resource:{"service.name":"web"},spans:[otlpSpan(now,{traceId:ids[0]})]},
    {resource:{"service.name":"late"},spans:[otlpSpan(now)]},
  ])));
  const writes:{token:string;rows:object[]}[] = [];
  let lost = 2;
  const gateway = new TraceGateway(f.config,async (rows,token)=>{
    writes.push({token,rows:structuredClone(rows)});
    await f.store.memoryTraces.insert(rows,token);
    if (lost-- > 0) throw Error("ack lost");
  },async()=>{throw Error("offline");});
  const first = gatewaySettings(f.store,now);
  first.ratios = {[Math.floor((now+64990)/10000)]:{[f.scope.app]:.5}};
  gateway.refresh(first);
  const send = (at:number) => gateway.send({credential:multi,body,encoding:"json",now:at});
  await assert.rejects(send(now),{statusCode:503});
  const settings = gatewaySettings(f.store,now+20000);
  const source = (service:string) => settings.sources.find(s=>s.service.service===service)!;
  settings.sources.push({...source("api"),service:{...source("api").service,service:"late"}});
  Object.assign(source("web"),{enabled:false});
  Object.assign(source("api"),{days:source("api").days+7});
  settings.maxSpansPerSecond = 1000;
  settings.ratios = {};
  gateway.refresh(settings);
  await assert.rejects(send(now+20000),{statusCode:503});
  const result = await send(now+30000);
  assert.equal(writes.length,3);
  assert.ok(writes[0].rows.length > 300 && writes[0].rows.length < 700);
  // Strings: a diff of hundreds of spans takes gigabytes.
  const [kept,...retried] = writes.map(write=>JSON.stringify(write));
  assert.ok(retried.every(write=>write === kept),"a retry selected other spans");
  assert.equal(result.stored,writes[0].rows.length);
  assert.equal(f.store.memoryTraces.rows.length,writes[0].rows.length);
  // Ten minutes later the decision is gone, as the receipt is.
  const later = await send(now+700000).catch(error=>error);
  assert.notDeepEqual(later.rejectReasons,result.rejectReasons);
});

test("a slower gateway cannot revive an expired span after an ambiguous write", async t => {
  const f = fixture();
  t.after(f.destroy);
  const start = Date.now();
  const snapshot = gatewaySettings(f.store,start);
  const good = otlpSpan(start);
  const body = Buffer.from(JSON.stringify(otlpRequest([{resource:{"service.name":"api"},
    spans:[good,otlpSpan(start-3598000)]}])));
  const send = async (now:number) => {
    const gateway = new TraceGateway(f.config,async (rows,token)=>{
      assert.deepEqual(rows.map(row=>row.s),[good.spanId]);
      await f.store.memoryTraces.insert(rows,token);
      if (now===start+4000) throw Error("ack lost");
    },async input=>checkAdmission(f.store,input,start));
    gateway.refresh(snapshot);
    return gateway.send({body,now,credential:f.credential,encoding:"json"});
  };
  await assert.rejects(send(start+4000),{statusCode:503});
  const retry = await send(start+1000);
  assert.deepEqual(retry.rejectReasons,{too_old:1});
  assert.equal(f.store.memoryTraces.rows.length,1);
});
