import { test } from "node:test";
import assert from "node:assert/strict";
import { guardDisk } from "../src/trace-disk.js";

test("guard warns at 25%, drops all retention classes of one old day at 15% and rechecks", async () => {
  const now = Date.UTC(2026, 11, 28);
  const calls: string[] = [];
  const ratios = [.26, .25, .15, .22, .14, .14];
  const parts = ["spans", "spans", "trace_index", "service_minute", "spans", "events"].map((name,i) =>
    ({ name, day: i === 4 ? "2026-12-28" : "2026-12-27", part: "id-" + i }));
  const db = {
    async query<T>(sql: string) {
      return (sql.includes("system.disks") ? [{ ratio: ratios.shift() }] : parts) as T[];
    },
    async command(sql: string, params?: Record<string, string | number>) {
      assert.match(sql, /DROP PARTITION ID \{part:String\}/);
      calls.push(String(params?.part));
    },
  };
  assert.equal(await guardDisk(db, now), "normal");
  assert.equal(await guardDisk(db, now), "low_disk");
  assert.deepEqual(calls, []);
  assert.equal(await guardDisk(db, now), "low_disk");
  // service_minute, events and today stay.
  assert.deepEqual(calls, ["id-0", "id-1", "id-2"]);
  assert.equal(await guardDisk(db, now), "disk_full");
});

test("a failed cleanup remains blocked and an unavailable probe cannot invent free space", async () => {
  const db = {
    async query<T>(sql: string) {
      return (sql.includes("system.disks") ? [{ratio: .10}] :
        [{ name: "spans", day: "2025-01-01", part: "p" }]) as T[];
    },
    async command() { throw Error("failed"); },
  };
  assert.equal(await guardDisk(db, Date.UTC(2026,1,1)), "disk_full");
  await assert.rejects(guardDisk({...db, async query() { return []; }}), /disk_measurement_failed/);
});

test("the small request history is never dropped for space; a day of spans is, whatever its size", async () => {
  const removed: string[] = [];
  const db = {
    async query<T>(sql: string) {
      return (sql.includes("system.disks") ? [{ ratio: .12 }] : [
        {name: "service_minute", day: "2026-12-10", part: "old"},
        {name: "spans", day: "2026-12-23", part: "new"},
      ]) as T[];
    },
    async command(_sql: string, params?: Record<string, string | number>, settings?: Record<string, string | number>) {
      assert.deepEqual(settings, { max_partition_size_to_drop: 0 });
      removed.push(String(params?.part));
    },
  };
  assert.equal(await guardDisk(db, Date.UTC(2026,11,28)), "disk_full");
  assert.deepEqual(removed, ["new"]);
});
