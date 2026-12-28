import type { ClickHouse } from "./clickhouse.js";

type DiskClient = Pick<ClickHouse, "query" | "command">;
const tables = ["spans", "trace_index", "service_minute"] as const;
type Partition = { name: string; part: string; day: string };

export async function diskSpace(db: DiskClient) {
  const [row] = await db.query<{ ratio: number }>(
    "SELECT minOrNull(free_space / total_space) AS ratio FROM system.disks WHERE type = 'Local' AND total_space > 0",
  );
  if (!Number.isFinite(row?.ratio)) throw Error("disk_measurement_failed");
  return row.ratio;
}

// At most one UTC day per poll. A failed DROP is retried on the next poll.
// system.parts.partition is a date or a (date, retention class) tuple.
export async function guardDisk(db: DiskClient, now = Date.now()) {
  let free = await diskSpace(db);
  if (free <= .15) {
    const today = new Date(now).toISOString().slice(0, 10);
    try {
      const parts = await db.query<Partition>(`SELECT DISTINCT table AS name, partition_id AS part,
          extract(partition, '[0-9]{4}-[0-9]{2}-[0-9]{2}') AS day
        FROM system.parts WHERE database = currentDatabase() AND active
          AND table IN ('spans','trace_index','service_minute')
          AND day != '' AND day < {today:String}
        ORDER BY day, name, part`, { today });
      const oldest = parts.find(part => part.name === "spans" || part.name === "trace_index")?.day ?? parts[0]?.day;
      for (const table of tables) {
        for (const row of parts) {
          if (row.name !== table || !/^\d{4}-\d{2}-\d{2}$/.test(row.day) || row.day >= today ||
              row.day !== oldest) continue;
          await db.command(`ALTER TABLE ${table} DROP PARTITION ID {part:String}`, { part: row.part });
        }
      }
      free = await diskSpace(db);
    } catch { return "disk_full"; }
  }
  return free <= .15 ? "disk_full" : free <= .25 ? "low_disk" : "normal";
}
