// Linux only. The qualification runner owns this entire process tree and
// fixture. No PID, URL, credentials or data directory supplied by an operator
// are used as a crash target. Use a local ClickHouse 26.8 multicall binary.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { hash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { clickHouse } from "../dist/src/clickhouse.js";
import { migrate } from "../dist/src/clickhouse-schema.js";
import { configuration } from "../dist/src/config.js";
import { refreshTraceHealth } from "../dist/src/trace-health.js";
import { evaluateHealth, serviceEvidence } from "../dist/src/health.js";
import { Store } from "../dist/src/store.js";
import { otlpRequest, nanos } from "../dist/tests/otlp-encode.js";
import { qualificationDirectory, qualificationReport } from "./qualification-directory.mjs";

const binary = process.env.PULSERILL_QA_CLICKHOUSE_BIN ?? "";
assert(process.env.PULSERILL_QA_DISPOSABLE === "1" && isAbsolute(binary),
  "Set PULSERILL_QA_DISPOSABLE=1 and PULSERILL_QA_CLICKHOUSE_BIN to a local absolute executable path");
const directory = qualificationDirectory("clickhouse-crash");
const dataDir = qualificationDirectory("gateway-crash");
const host = "127.0.0.1";
const scope = { app: "qa-" + randomBytes(8).toString("hex"), environment: "qualification" };
const service = "api";
const boot = randomUUID();
const batch = 512;
const report = { completed: false, startedAt: new Date().toISOString(), batch, checks: [] };
const save = () => writeFileSync(qualificationReport(), JSON.stringify(report, null, 2) + "\n");

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function port() {
  const server = createServer();
  const n = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return n;
}

const password = randomBytes(32).toString("hex");
const dbPort = await port();
const dbEnv = {
  HM_CLICKHOUSE_URL: `http://${host}:${dbPort}`,
  HM_CLICKHOUSE_DATABASE: "default",
  HM_CLICKHOUSE_MIGRATE_PASSWORD: password,
  HM_CLICKHOUSE_READ_PASSWORD: password,
  HM_CLICKHOUSE_WRITE_PASSWORD: password,
};
// Store startup can also consult the process environment. Fence that path,
// too, so even an inherited production URL cannot take part in this test.
for (const name of Object.keys(process.env))
  if (name.startsWith("HM_")) delete process.env[name];
Object.assign(process.env, dbEnv);
const client = clickHouse("migrate", dbEnv);
const home = directory.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
writeFileSync(join(directory, "config.xml"), `<clickhouse>
  <path>${home}/db/</path><tmp_path>${home}/tmp/</tmp_path>
  <user_files_path>${home}/user_files/</user_files_path>
  <format_schema_path>${home}/schemas/</format_schema_path>
  <logger><level>error</level><console>true</console></logger>
  <listen_host>${host}</listen_host><http_port>${dbPort}</http_port>
  <timezone>UTC</timezone><users_config>users.xml</users_config>
</clickhouse>`, { mode: 0o600 });
writeFileSync(join(directory, "users.xml"), `<clickhouse>
  <profiles><default/></profiles><quotas><default/></quotas>
  <users><default>
    <profile>default</profile><quota>default</quota>
    <networks><ip>${host}</ip></networks>
    <password_sha256_hex>${hash("sha256", password)}</password_sha256_hex>
  </default></users>
</clickhouse>`, { mode: 0o600 });

// Keep the ownership marker used by run-qualification.sh. Deliberately do
// not inherit application, proxy or cloud settings from the operator.
const owned = {
  PATH: process.env.PATH, HOME: directory, TMPDIR: process.env.TMPDIR,
  PULSERILL_QA_TOKEN: process.env.PULSERILL_QA_TOKEN,
};
async function start(executable, args, env, ready) {
  const proc = spawn(executable, args, { cwd: directory, env: { ...owned, ...env }, stdio: "ignore" });
  await once(proc, "spawn");
  for (let i = 0; i < 300; i++) {
    assert(proc.exitCode === null && proc.signalCode === null, "child exited before becoming ready");
    if (await ready().catch(() => false)) return proc;
    await wait(100);
  }
  await kill(proc);
  throw Error("child startup timed out");
}

async function kill(proc) {
  const exited = once(proc, "exit");
  assert(proc.kill("SIGKILL"), "child signal failed");
  const [, signal] = await exited;
  assert.equal(signal, "SIGKILL");
}

const startDb = () => start(binary, ["server", "--config-file=config.xml"],
  { CLICKHOUSE_WATCHDOG_ENABLE: "0" }, async () => {
    const [row] = await client.query("SELECT version() AS v");
    report.clickHouse = row.v;
    return true;
  });

// A loopback fault barrier controls exactly when the writer can receive
// ClickHouse's answer. The server processes real INSERTs and both views.
let barrier;
const relay = createServer((incoming, outgoing) => {
  const query = new URL(incoming.url, dbEnv.HM_CLICKHOUSE_URL).searchParams.get("query");
  const fault = /^INSERT INTO spans\b/.test(query ?? "") ? barrier : undefined;
  const upstream = request({
    host, port: dbPort, path: incoming.url, method: incoming.method,
    headers: incoming.headers,
  }, (response) => {
    response.on("error", () => outgoing.destroy());
    if (fault && response.statusCode === 200 && !response.headers["x-clickhouse-exception-code"]) {
      let hasError = false;
      response.on("data", (chunk) => { if (String(chunk).trim()) hasError = true; });
      response.on("end", () => hasError ? outgoing.destroy() : fault.committed.resolve());
      response.resume();
      // Do not relay this response. Killing the gateway will close its socket.
      return;
    }
    outgoing.writeHead(response.statusCode, response.headers);
    response.pipe(outgoing);
  });
  upstream.on("finish", () => fault?.sent.resolve());
  upstream.on("error", () => outgoing.destroy());
  incoming.on("error", () => upstream.destroy());
  incoming.pipe(upstream);
});

const hex = (n, width) => n.toString(16).padStart(width, "0");
function packet(sequence, sdk = false) {
  const now = Date.now() - 50;
  const traceId = hex(sequence, 32);
  const spans = Array.from({ length: batch }, (_, i) => {
    const id = { traceId, spanId: hex(i + 1, 16), name: "GET /orders" };
    return sdk ? {
      ...id, ...(i ? { parentId: hex(1, 16) } : {}),
      kind: "server", start: now, durationMs: 10,
    } : {
      ...id, ...(i ? { parentSpanId: hex(1, 16) } : {}),
      kind: 2, startTimeUnixNano: nanos(now), endTimeUnixNano: nanos(now + 10),
      attributes: [{ key: "http.request.method", value: { stringValue: "GET" } }],
    };
  });
  const resource = {
    "service.namespace": scope.app, "deployment.environment.name": scope.environment,
    "service.name": service, "service.instance.id": "node-1",
  };
  const body = JSON.stringify(sdk ? {
    ...scope, service, boot, version: 2, sequence, instance: "node-1",
    start: now, end: now, spans, resource: { attributes: resource },
  } : otlpRequest([{ resource, spans }]));
  return { sequence, sdk, body };
}

const acked = new Map();
async function post(endpoint, token, input) {
  const started = performance.now();
  const response = await fetch(endpoint + (input.sdk ? "/v1/ingest/traces" : "/v1/traces"), {
    method: "POST", signal: AbortSignal.timeout(10000), redirect: "error",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: input.body,
  }).catch(() => null);
  if (!response) return { status: 0 };
  if (response.status === 503) {
    assert(Number(response.headers.get("retry-after")) > 0, "missing Retry-After");
    await response.body?.cancel();
    return { status: 503 };
  }
  assert.equal(response.status, 200);
  const answer = await response.json();
  assert.equal(Number(input.sdk ? answer.data.rejectedSpans : answer.partialSuccess?.rejectedSpans ?? 0), 0);
  acked.set(input.sequence, input.sdk);
  return { status: 200, ms: performance.now() - started };
}

// The span IDs must be exactly 1..512 for every acknowledged trace. Check
// identities as well as totals, so a duplicate cannot hide a missing write.
async function verify(label) {
  const filter = "app = {app:String} AND environment = {environment:String}";
  const raw = await client.query(`
    SELECT lower(hex(trace_id)) AS id, count() AS n, uniqExact(span_id) AS distinct_ids,
      lower(hex(min(span_id))) AS first_id, lower(hex(max(span_id))) AS last_id
    FROM spans WHERE ${filter} GROUP BY trace_id`, scope);
  const index = await client.query(`
    SELECT lower(hex(trace_id)) AS id, sum(spans) AS n FROM trace_index
    WHERE ${filter} GROUP BY trace_id`, scope);
  const [minutes] = await client.query(`
    SELECT sum(requests) AS n, sumForEachMerge(buckets) AS histogram
    FROM service_minute WHERE ${filter}`, scope);
  assert.equal(raw.length, acked.size);
  assert.equal(index.length, acked.size);
  const expected = new Set([...acked.keys()].map((n) => hex(n, 32)));
  for (const row of [...raw, ...index]) {
    assert(expected.has(row.id), "unexpected trace ID");
    assert.equal(Number(row.n), batch);
  }
  for (const row of raw) {
    assert.equal(Number(row.distinct_ids), batch);
    assert.equal(row.first_id, hex(1, 16));
    assert.equal(row.last_id, hex(batch, 16));
  }
  const requests = [...acked.values()].filter((sdk) => !sdk).length * batch;
  assert.equal(Number(minutes.n), requests);
  assert.equal(Number(minutes.histogram[1]), requests);
  report.checks.push({ label, spans: raw.length * batch, requests });
  save();
}

// An independent SQLite control fixture uses the same real database process.
// Walk the evaluation clock without waiting for minute boundaries.
async function checkHealthOutage(env) {
  const control = new Store(configuration({...env, HM_DATA_DIR:qualificationDirectory("health-outage")}));
  const app = scope.app + "-health";
  const base = Math.floor(Date.now()/60000)*60000 - 300000;
  try {
    const rows = [];
    for (const service of ["healthy","failing"]) {
      control.register({app,environment:scope.environment,service,type:"api",displayName:service,
        metricNames:["http.requests","http.duration"],labels:{},dependencies:[],expectedCadenceSeconds:60});
      for (let minute=0;minute<5;minute++) {
        const start = String((base + minute*60000)/1000) + ".000";
        for (let n=0;n<20;n++) rows.push({
          app,environment:scope.environment,service,instance:"probe",t:randomBytes(16).toString("hex"),
          s:randomBytes(8).toString("hex"),p:"0000000000000000",kind:"server",name:"probe",
          status:service==="healthy" ? "ok" : "error",start,duration_us:7000,received:start,
          request_outcome:service==="healthy" ? "success" : "server_error",
          request_method:"GET",operation:"probe",retention_days:7,
        });
      }
    }
    await clickHouse("write",dbEnv).insert("spans",rows,randomBytes(32).toString("hex"));
    const events = () => control.all("SELECT code FROM incident_events ORDER BY id").map(row=>row.code);
    for (let tick=0;tick<20;tick++) {
      const now = base + tick*15000;
      await refreshTraceHealth(control,now);
      assert.equal(control.clickhouseUnavailable,false);
      evaluateHealth(control,now);
    }
    assert.deepEqual(events(),["opened"]);
    assert.equal(control.one("SELECT service FROM incidents WHERE resolved IS NULL").service,"failing");
    await kill(database);
    // A single failed query is served from the last snapshot.
    await refreshTraceHealth(control,base + 20*15000);
    for (let tick=20;tick<44;tick++) {
      const now = base + tick*15000;
      await refreshTraceHealth(control,now);
      assert.equal(control.clickhouseUnavailable,true);
      evaluateHealth(control,now);
      for (const service of control.services()) {
        const evidence = serviceEvidence(control,service,now);
        assert.equal(evidence.candidate,"Unknown");
        assert.equal(evidence.reason,"clickhouse_unavailable");
      }
    }
    assert.deepEqual(events(),["opened"]);
    assert.equal(control.one("SELECT count(*) AS n FROM incidents WHERE resolved IS NULL").n,1);
    report.checks.push({label:"ClickHouse outage neither opens nor resolves incidents"});
  } finally {
    control.close();
  }
}

let database, gateway;
try {
  database = await startDb();
  assert.match(report.clickHouse, /^26\.8\./, "requires ClickHouse 26.8");
  await migrate(client, dbEnv);
  const relayPort = await listen(relay);
  const env = {
    ...dbEnv, HM_CLICKHOUSE_URL: `http://${host}:${relayPort}`, HM_PORT: String(await port()),
    HM_DATA_DIR: dataDir, HM_ACTOR_KEY: randomBytes(32).toString("hex"),
    HM_MAX_SPANS_PER_SECOND: "100000", HM_REQUESTS_PER_MINUTE: "1000",
  };
  const seed = new Store(configuration(env));
  let token;
  try {
    seed.register({ ...scope, service, type: "api", displayName: "QA",
      metricNames: ["http.requests", "http.duration"], labels: {}, dependencies: [], expectedCadenceSeconds: 60 });
    token = seed.issue({ role: "ingest", owner: "qualification", scopes: [scope], service }).token;
  } finally {
    seed.close();
  }
  const endpoint = `http://${host}:${env.HM_PORT}`;
  const startGateway = () => start(process.execPath,
    [fileURLToPath(new URL("../dist/src/main.js", import.meta.url))], env, async () => {
      const response = await fetch(endpoint + "/readyz", { signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      return response.ok;
    });
  gateway = await startGateway();
  const send = (input) => post(endpoint, token, input);
  const accept = async (input) => {
    const answer = await send(input);
    assert.equal(answer.status, 200, "missing HTTP acknowledgment");
    return answer.ms;
  };
  let next = 0;
  const acks = [];
  const began = performance.now();
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < 256) {
      const sequence = ++next;
      acks.push(await accept(packet(sequence, sequence % 5 === 0)));
    }
  }));
  report.spansPerSecond = batch * acks.length * 1000 / (performance.now() - began);
  report.ackP99Ms = acks.sort((a, b) => a - b)[Math.ceil(acks.length * 0.99) - 1];
  await verify("before faults");

  for (const sdk of [false, true]) {
    const input = packet(++next, sdk);
    await Promise.all([accept(input), accept(input)]);
    await accept(input);
  }
  await verify("concurrent and sequential retries");

  async function interrupt(input, stage, target) {
    barrier = { sent: Promise.withResolvers(), committed: Promise.withResolvers() };
    const pending = send(input);
    await Promise.race([barrier[stage].promise, pending.then(() => {
      throw Error("gateway answered before reaching the barrier");
    })]);
    if (stage === "sent") await wait(5);
    await kill(target);
    barrier = undefined;
    return pending;
  }

  const lost = packet(++next);
  const lostAck = await interrupt(lost, "committed", gateway);
  assert.equal(lostAck.status, 0, "gateway acknowledged a held write");
  gateway = await startGateway();
  await accept(lost);
  await verify("gateway SIGKILL after commit before acknowledgment");

  const interrupted = packet(++next);
  const failure = await interrupt(interrupted, "sent", database);
  assert.equal(failure.status, 503);
  const offline = packet(++next, true);
  assert.equal((await send(offline)).status, 503);
  database = await startDb();
  await accept(interrupted);
  await accept(offline);
  await verify("database SIGKILL during insert and recovery");

  await checkHealthOutage(env);
  database = await startDb();
  await verify("acknowledged rows after database SIGKILL without replay");
  assert(report.ackP99Ms < 1000, "HTTP ack p99 exceeds the one-second target");
  report.completed = true;
} finally {
  for (const proc of [gateway, database])
    if (proc?.exitCode === null && proc.signalCode === null) await kill(proc);
  relay.close();
  relay.closeAllConnections();
  save();
}
