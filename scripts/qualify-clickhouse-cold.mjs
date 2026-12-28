// Dedicated S3 test on an empty qualification database.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { clickHouse } from "../dist/src/clickhouse.js";
import { migrate } from "../dist/src/clickhouse-schema.js";
import { qualificationReport } from "./qualification-directory.mjs";

const output = qualificationReport();
assert(process.env.PULSERILL_QA_DISPOSABLE === "1");
assert(/^qa_[A-Za-z0-9_]+$/.test(process.env.HM_CLICKHOUSE_DATABASE || ""));
assert(!process.env.HM_CLICKHOUSE_SHARDS, "Use one node with an isolated S3 prefix");
const db = clickHouse("migrate");
const [metadata] = await db.query("SELECT version() AS release, count() AS n FROM system.tables WHERE database=currentDatabase()");
assert.match(metadata.release, /^26\.8\./);
assert.equal(Number(metadata.n), 0, "Use an empty QA database");
const report = { completed: false, release: metadata.release };
try {
  const env = { ...process.env, HM_CLICKHOUSE_COLD_AFTER_DAYS: "" };
  await migrate(db, env);
  const scope = { app: "qa-cold", environment: "qualification" };
  const now = Math.floor(Date.now()/1000);
  const rows = [0, 2].map(days => ({
    ...scope, service: "api", instance: "one", t: randomBytes(16).toString("hex"),
    s: randomBytes(8).toString("hex"), p: "0000000000000000",
    name: "test", start: String(now - days * 86400) + ".000000", duration_us: 1000,
    received: String(now) + ".000", retention_days: 7,
  }));
  await clickHouse("write").insert("spans", rows, randomBytes(32).toString("hex"));
  const cold = { ...env, HM_CLICKHOUSE_COLD_AFTER_DAYS: "1" };
  await migrate(db, cold);
  await migrate(db, cold);
  const deadline = Date.now() + 1200000;
  do {
    const parts = await db.query("SELECT disk_name AS disk, sum(rows) AS n FROM system.parts WHERE database=currentDatabase() AND table='spans' AND active GROUP BY disk_name");
    report.parts = parts;
    if (parts.some(p => p.disk === "pulserill_s3" && Number(p.n) === 1)) break;
    await delay(5000);
  } while (Date.now() < deadline);
  assert(report.parts.some(p => p.disk === "pulserill_s3" && Number(p.n) === 1), "cold move did not finish");
  assert(report.parts.some(p => p.disk === "default" && Number(p.n) === 1), "hot data moved early");
  await migrate(db, { ...env, HM_CLICKHOUSE_COLD_AFTER_DAYS: "0" });
  const read = await clickHouse("read").query("SELECT lower(hex(trace_id)) AS id FROM spans WHERE app={app:String} AND environment={environment:String} ORDER BY start DESC", scope);
  assert.deepEqual(read.map(r => r.id), rows.map(row => row.t));
  report.completed = true;
} finally {
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
}
