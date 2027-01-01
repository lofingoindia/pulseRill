// Digest of every table in a stopped installation's database, for proving an
// upgrade kept the data: per table its columns, row count and a SHA-256 per row.
//   node data-digest.mjs OUT.json              write the digest
//   node data-digest.mjs OUT.json BEFORE.json  digest the same columns as BEFORE
//     and check every row of BEFORE is still present unchanged (exit 1 if not)
// Metrics and events move to ClickHouse once it holds them, so their rows are
// those of both databases; SQLite has the newer version of a metric row.
// Runs inside the PulseRill image with the collector stopped; opens read-only.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const Database = createRequire(import.meta.url)("/app/node_modules/better-sqlite3");

const [out, beforeFile] = process.argv.slice(2);
const db = new Database("/data/monitor.sqlite", { readonly: true, fileMustExist: true });
db.defaultSafeIntegers(true); // exact 64-bit integers in the hash
const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const value = (v) => (Buffer.isBuffer(v) ? `x${v.toString("hex")}` : typeof v === "bigint" ? `i${v}` : v);
// The collector's own live counters change whenever it runs (availability
// buckets of the current minute, tick and storage-cleanup bookkeeping, metadata
// counters). For these every key must survive and its counters must never go
// down; every other table must keep each row exactly.
const live = {
  metadata: { keys: ["key"], counters: ["value"] },
  availability: { keys: ["app", "environment", "service", "resolution", "bucket"], counters: ["healthy", "degraded", "down", "unknown", "idle", "samples"] },
  availability_ticks: { keys: ["app", "environment", "service"], counters: ["tick"] },
  metric_storage_status: { keys: ["app", "environment"], counters: ["evicted_rows", "last_evicted", "last_cleanup"] },
};
// Per-minute ingest and trace rate-limit windows, deleted two minutes after
// their minute, and packet receipts, deleted after ten (src/store.ts maintenance).
const expiring = new Set(["receipts", "ingest_quota", "source_ingest_quota", "trace_quota"]);
// As text, which both databases write alike for these columns.
const history = {
  rollups: { table: "metric_rollups", keys: ["app", "environment", "service", "instance", "metric", "labels", "resolution", "bucket"], columns: ["value", "count", "sum", "buckets", "measured", "received"] },
  events: { table: "events", keys: ["app", "environment", "service", "id"], columns: ["code", "severity", "duration", "measured", "received"] },
};
const clickhouse = process.env.HM_CLICKHOUSE_URL ? (await import("/app/dist/src/clickhouse.js")).clickHouse("read") : undefined;
async function historyRows(name) {
  const { table, keys, columns } = history[name], all = [...keys, ...columns], rows = new Map();
  const add = (row) => rows.set(JSON.stringify(row.slice(0, keys.length)), row);
  const text = (column) => column === "buckets" ? "toJSONString(buckets)" : `ifNull(toString(${column}), 'null')`;
  for (const { row } of (await clickhouse?.query(`SELECT [${all.map(text)}] AS row FROM ${table} FINAL`)) ?? []) add(row);
  for (const row of db.prepare(`SELECT ${all} FROM ${name}`).raw().all()) add(row.map(String));
  return [...rows.values()];
}
const before = beforeFile ? JSON.parse(readFileSync(beforeFile, "utf8")) : null;

const tables = {};
const names = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .pluck()
  .all();
for (const name of names) {
  // After an upgrade, compare only the columns the old release had. An expiring
  // table is not compared, and an upgrade may drop its columns.
  const columns = (expiring.has(name) ? undefined : before?.tables[name]?.columns) ??
    db.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(name);
  const spec = live[name];
  const compared = spec ? [...spec.keys, ...spec.counters] : columns;
  const rows = history[name] ? await historyRows(name)
    : db.prepare(`SELECT ${compared.map(quote).join(", ")} FROM ${quote(name)}`).raw().all();
  const hashes = rows
    .map((row) => createHash("sha256").update(JSON.stringify(row.slice(0, spec?.keys.length).map(value))).digest("hex"))
    .sort();
  tables[name] = { columns, count: rows.length, sha256: createHash("sha256").update(hashes.join("")).digest("hex"), rows: hashes };
  // Counters by key, as decimal strings (null where unset).
  if (spec) tables[name].counters = Object.fromEntries(rows.map((row) => [
    JSON.stringify(row.slice(0, spec.keys.length).map(value)),
    row.slice(spec.keys.length).map((v) => (v === null ? null : String(v))),
  ]));
}
db.close();
writeFileSync(out, JSON.stringify({ tables }));

if (!before) {
  console.log(JSON.stringify(Object.fromEntries(Object.entries(tables).map(([n, t]) => [n, t.count]))));
  process.exit(0);
}
// Every row present before must still be present, unchanged (as a multiset).
const problems = [], changed = [];
for (const [name, old] of Object.entries(before.tables)) {
  if (expiring.has(name)) continue;
  const now = tables[name];
  if (!now) { problems.push(`${name}: table missing`); continue; }
  const remaining = new Map();
  for (const h of now.rows) remaining.set(h, (remaining.get(h) ?? 0) + 1);
  let lost = 0;
  for (const h of old.rows) {
    const n = remaining.get(h) ?? 0;
    if (n) remaining.set(h, n - 1); else lost++;
  }
  if (lost) problems.push(`${name}: ${lost} of ${old.count} rows missing or changed`);
  for (const [key, was] of Object.entries(old.counters ?? {})) {
    const is = now.counters?.[key];
    if (!is) continue; // the missing key is already counted above
    was.forEach((v, i) => {
      if (v !== null && (is[i] === null || BigInt(is[i]) < BigInt(v)))
        problems.push(`${name} ${key} ${live[name].counters[i]}: ${v} -> ${is[i]} (went down)`);
    });
  }
  if (now.sha256 !== old.sha256) changed.push(`${name} ${old.count}->${now.count}`);
}
const compared = Object.keys(before.tables).filter((n) => !expiring.has(n)).length;
console.log(JSON.stringify({ tables: compared, identical: compared - changed.length, grew: changed, skipped: [...expiring], problems }));
process.exit(problems.length ? 1 : 0);
