// Single-node storage benchmark. Requires a disposable UTC ClickHouse server,
// a benchmark account with database creation privileges and an existing default
// database. The read account must see the new bench_* database too. Optional HM_BENCH_ROWS is a sanitized JSONEachRow span sample.
// Replay its payload under synthetic identities and timestamps, so TTL does
// not discard old captures and repeating a sample never reuses a trace ID.
import assert from "node:assert/strict";
import { hash, randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { clickHouse, ClickHouseError, type ClickHouse } from "../src/clickhouse.js";
import { migrate } from "../src/clickhouse-schema.js";
import type { Store } from "../src/store.js";
import { traceDetail } from "../src/trace-detail.js";
import { traceList } from "../src/trace-read.js";
import type { TraceListQuery } from "../src/traces.js";
import { qualificationReport } from "./qualification-directory.mjs";

const output = qualificationReport();
const size = Number(process.env.HM_BENCH_SPANS ?? 8_000_000);
const concurrency = Number(process.env.HM_BENCH_CONCURRENCY ?? 120);
assert(Number.isSafeInteger(size) && size >= 1024 && size <= 1_000_000_000);
assert(Number.isSafeInteger(concurrency) && concurrency >= 1 && concurrency <= 512);
const batch = 512;
const day = 86_400_000;
const end = Math.floor(Date.now() / day) * day;
const start = end - day;
const db = "bench_" + randomBytes(16).toString("hex");
const hex = (n: number) => n.toString(16).padStart(16, "0");
const trace = (n: number) => hash("sha256", String(n)).slice(0, 32);
const report: Record<string, unknown> = {
  db, size, concurrency, batch, node: process.version,
  measuredAt: new Date().toISOString(),
};

function samples(file?: string): Record<string, unknown>[] {
  if (!file) return [];
  try {
    assert(statSync(file).size <= 32 * 1024 ** 2);
    const rows = readFileSync(file, "utf8").trim().split(/\r?\n/).map((line) => {
      const row = JSON.parse(line);
      assert(row && typeof row === "object" && !Array.isArray(row));
      return row;
    });
    return rows;
  } catch {
    throw Error("Invalid HM_BENCH_ROWS, expected sanitized JSONEachRow up to 32 MiB");
  }
}
const sample = samples(process.env.HM_BENCH_ROWS);
report.sampleRows = sample.length;
function span(index: number, stamp: number, probe = false) {
  const group = Math.floor(index / 8);
  const root = index % 8 === 0 || probe;
  const failed = root && group % 97 === 0;
  const route = group % 101 ? "/cart" : "/orders";
  const base = {
    name: root ? "GET " + route : "query",
    operation: root ? "GET " + route : "query",
    status: failed ? "error" : "ok",
    status_message: "", trace_state: "", error: failed ? "server_error" : "",
    kind: root ? "server" : "client",
    v1_kind: root ? "request" : "database",
    duration_us: group % 37 === 0 ? 500000 : 7000,
    http_method: root ? "GET" : "", http_route: root ? route : "",
    http_status: root ? failed ? 500 : 200 : 0, db_system: root ? "" : "postgresql",
    request_method: root ? "GET" : "",
    request_outcome: root ? failed ? "server_error" : "success" : "",
    labels: {}, resource: { "host.name": "bench" },
    attributes: { "user.id": String(group % 100_000), "cache.hit": "true" },
    attribute_types: { "cache.hit": "boolean" }, resource_types: {},
    events: "[]", links: "[]", boundary: "legacy", capture_reason: "legacy",
    link: "", producer: "", job: "", wire_version: 2,
    dropped_attributes: 0, dropped_events: 0, dropped_links: 0,
    dropped_resource_attributes: 0,
  };
  if (sample.length && !probe) {
    const row = sample[index % sample.length];
    for (const key of Object.keys(base)) {
      if (Object.hasOwn(row, key)) Object.assign(base, { [key]: row[key] });
    }
  }
  return {
    ...base, t: trace(group), s: hex(index + 1), p: hex(root ? 0 : group * 8 + 1),
    app: probe ? "retry" : "bench", environment: "test",
    service: "service-" + (group % 40), instance: "node-" + (group % 4),
    start: (stamp / 1000).toFixed(6), received: (end / 1000).toFixed(3),
    retention_days: 7,
  };
}

async function verify(client: ClickHouse, spans: number, requests: number) {
  const [row] = await client.query<{ raw: string; indexed: string; served: string }>(
    `SELECT (SELECT count() FROM spans) AS raw,
       (SELECT sum(spans) FROM trace_index) AS indexed,
       (SELECT sum(requests) FROM service_minute) AS served`,
  );
  assert.deepEqual([Number(row.raw), Number(row.indexed), Number(row.served)],
    [spans, spans, requests], "duplicate or missing rows");
}

function percentiles(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (p: number) => values[Math.ceil(values.length * p) - 1];
  return { samples: values.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

async function write(client: ClickHouse) {
  // Force the same token across a midnight boundary and two minute buckets.
  const rows = [span(0, start - 60_000, true), span(1, start + 60_000, true)];
  const token = hash("sha256", JSON.stringify(rows));
  const retry = () => client.insert("spans", rows, token);
  await retry();
  await retry();
  await Promise.all(Array.from({ length: 60 }, retry));
  await verify(client, 2, 2);
  report.retryVerified = true;

  let next = 0, requests = 0, failed = false;
  const acks: number[] = [];
  const began = performance.now();
  async function worker() {
    try {
      while (!failed && next < size) {
        const offset = next;
        next += batch;
        const rows = Array.from({ length: Math.min(size - offset, batch) }, (_, i) => {
          const index = offset + i;
          const row = span(index, start + Math.floor((index / size) * day));
          if (row.request_outcome) requests++;
          return row;
        });
        const before = performance.now();
        await client.insert("spans", rows, hash("sha256", db + offset));
        acks.push(performance.now() - before);
      }
    } catch {
      failed = true;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  assert(!failed, "benchmark insert failed");
  report.spansPerSecond = size * 1000 / (performance.now() - began);
  report.ackMs = percentiles(acks);
  await verify(client, size + 2, requests + 2);
  report.requests = requests;
  const [parts] = await client.query<{ bytes: string }>(
    `SELECT sum(bytes_on_disk) AS bytes FROM system.parts WHERE active
      AND database = currentDatabase() AND table IN ('spans', 'trace_index', 'service_minute')`,
  );
  report.activeBytesPerSpan = Number(parts.bytes) / (size + 2);
}

async function read(client: ClickHouse) {
  const scope = { app: "bench", environment: "test" };
  // What the server itself runs, with its limits. Only the span limits are
  // read from the store.
  const store = { config: { maxSpans: 2000, maxTraceDepth: 128 } } as Store;
  // The server answers with a short page and a cursor when its time runs out.
  let short = 0;
  const list = (filter: Partial<TraceListQuery>) => async () => {
    const page = await traceList(store, { ...scope, from: start, to: end, limit: 50, ...filter });
    short += Number(page.data.length < 50 && page.nextCursor !== null);
    return page.data.length;
  };
  const range = `app = 'bench' AND environment = 'test'
    AND start >= fromUnixTimestamp64Micro({from:Int64})
    AND start < fromUnixTimestamp64Micro({to:Int64})`;
  const search = (settings = "") => async () => Number((await client.query<{ matches: string }>(
    `SELECT count() AS matches FROM spans WHERE ${range}
    AND has(arrayMap((k, v) -> concat(k, '=', v),
      mapKeys(attributes), mapValues(attributes)), {item:String})` + settings,
    { from: start * 1000, to: end * 1000, item: "user.id=0" }))[0].matches);
  const chart = (seconds: number) => async () => (await client.query(
    `SELECT service, minute, sum(requests),
      sumIf(requests, outcome IN ('server_error', 'timeout')), sumForEachMerge(buckets)
    FROM service_minute WHERE app = 'bench' AND environment = 'test'
    AND minute >= fromUnixTimestamp64Micro({from:Int64})
    AND minute < fromUnixTimestamp64Micro({to:Int64}) GROUP BY service, minute`,
    { from: (end - seconds * 1000) * 1000, to: end * 1000 })).length;
  const queries: [string, () => Promise<number>][] = [
    ["latest50", list({})],
    ["service", list({ service: "service-0" })],
    ["failedService", list({ service: "service-0", status: "error" })],
    ["slowRoute", list({ rootName: "GET /orders", minDurationMs: 250 })],
    ["attribute", list({ attributeKey: "user.id", attributeValue: "0" })],
    ["detail", async () => (await traceDetail(store, scope, trace(0))).spans.length],
    ["chart", chart(86400)],
    ["health", chart(120)],
    ["attributeIndex", search()],
    ["attributeScan", search(" SETTINGS ignore_data_skipping_indices = 'attribute_items'")],
  ];
  const timings: Record<string, unknown> = {};
  report.queryMs = timings;
  const failed: string[] = [];
  let matches = 0;
  for (const [name, run] of queries) {
    const times: number[] = [];
    let rows = 0;
    short = 0;
    try {
      for (let i = 0; i < 11; i++) {
        const began = performance.now();
        rows = await run();
        if (i) times.push(performance.now() - began);
        if (!sample.length && (name !== "health" || size >= 86_400)) assert(rows, "empty");
        if (name === "attributeIndex") matches = rows;
        if (name === "attributeScan") assert.equal(rows, matches);
      }
      timings[name] = { rows, shortPages: short, ...percentiles(times) };
    } catch (error) {
      failed.push(name + " " + (error instanceof ClickHouseError ? error.reason : error));
    }
  }
  assert(!failed.length, failed.join(", "));
}

const admin = clickHouse("migrate");
await admin.command("CREATE DATABASE {db:Identifier}", { db });
try {
  process.env.HM_CLICKHOUSE_DATABASE = db;
  const client = clickHouse("migrate");
  const [check] = await client.query<{ name: string; zone: string; version: string }>(
    "SELECT currentDatabase() AS name, timezone() AS zone, version() AS version",
  );
  assert.equal(check.name, db);
  assert(["UTC", "Etc/UTC"].includes(check.zone), "expected a UTC server");
  report.clickHouse = check.version;
  await migrate(client);
  await clickHouse("read").query("SELECT count() FROM spans");
  await write(client);
  await read(client);
  const before = performance.now();
  const date = new Date(start).toISOString().slice(0, 10);
  for (const table of ["spans", "trace_index"])
    await client.command(`ALTER TABLE ${table} DROP PARTITION (toDate({date:String}), 7)`, { date });
  report.dropDayMs = performance.now() - before;
  const [left] = await client.query<{ n: string }>("SELECT count() AS n FROM spans");
  assert.equal(Number(left.n), 1, "wrong partition dropped");
  report.completed = true;
} finally {
  try {
    await admin.command("DROP DATABASE {db:Identifier} SYNC", { db });
  } finally {
    writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  }
}
