// Dedicated empty QA database only. Force TTL evaluation without waiting for
// scheduled merges. Inject disk readings to exercise real DROP statements
// without filling a host's filesystem.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { clickHouse } from "../dist/src/clickhouse.js";
import { migrate } from "../dist/src/clickhouse-schema.js";
import { diskSpace, guardDisk } from "../dist/src/trace-disk.js";
import { qualificationReport } from "./qualification-directory.mjs";

const output = qualificationReport();
assert(process.env.PULSERILL_QA_DISPOSABLE === "1");
assert(/^qa_[A-Za-z0-9_]+$/.test(process.env.HM_CLICKHOUSE_DATABASE || ""));
assert(!process.env.HM_CLICKHOUSE_SHARDS && !process.env.HM_CLICKHOUSE_COLD_AFTER_DAYS);
const admin = clickHouse("migrate");
const [meta] = await admin.query(
  "SELECT count() AS n, version() AS release, timezone() AS zone FROM system.tables WHERE database=currentDatabase()",
);
assert.equal(meta.n, 0, "Use an empty QA database");
assert.match(meta.release, /^26\.8\./);
assert(["UTC", "Etc/UTC"].includes(meta.zone));
const tables = ["spans", "trace_index", "service_minute"];
const report = { completed: false, release: meta.release };
async function counts() {
  const [record] = await admin.query(`SELECT
    (SELECT count() FROM spans) AS raw,
    (SELECT sum(spans) FROM trace_index) AS indexed,
    (SELECT sum(requests) FROM service_minute) AS requests`);
  return [record.raw, record.indexed, record.requests];
}
try {
  await migrate(admin);
  const now = Math.floor(Date.now() / 1000);
  function span(age, days) {
    const start = String(now - age * 86400) + ".000000";
    return {
      t: randomBytes(16).toString("hex"), s: randomBytes(8).toString("hex"), p: "0000000000000000",
      app: "qa-retention", environment: "qa", service: "api", instance: "one",
      name: "GET", kind: "server", status: "ok", request_outcome: "success",
      operation: "GET", request_method: "GET", duration_us: 1000, start,
      received: String(now) + ".000", retention_days: days,
    };
  }
  const input = [span(183, 1), span(4, 1), span(1, 7), span(1, 14), span(0, 1)];
  const token = randomBytes(32).toString("hex");
  const writer = clickHouse("write");
  await Promise.all([writer.insert("spans", input, token), writer.insert("spans", input, token)]);
  for (const name of tables)
    await admin.command("ALTER TABLE " + name + " MATERIALIZE TTL SETTINGS mutations_sync = 2");
  report.afterTTL = await counts();
  assert.deepEqual(report.afterTTL, [3, 3, 4]);
  assert(Number.isFinite(await diskSpace(admin)));
  const pressure = {
    command: admin.command,
    query: (sql, params) => sql.includes("system.disks") ? Promise.resolve([{ ratio: .14 }]) : admin.query(sql, params),
  };
  assert.equal(await guardDisk(pressure, now * 1000), "disk_full");
  report.firstDrop = await counts();
  // The oldest day is already empty. Health statistics are never dropped.
  assert.deepEqual(report.firstDrop, [3, 3, 4]);
  assert.equal(await guardDisk(pressure, now * 1000), "disk_full");
  report.secondDrop = await counts();
  assert.deepEqual(report.secondDrop, [1, 1, 4]);
  assert.equal(await guardDisk(pressure, now * 1000), "disk_full");
  assert.deepEqual(await counts(), [1, 1, 4], "today must survive");
  report.completed = true;
} finally {
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
}
