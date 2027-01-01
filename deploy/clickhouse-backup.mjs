// Executed on stdin in the selected PulseRill image. S3 authorization
// belongs to ClickHouse (instance role). No S3 secrets enter the query.
import { setTimeout as delay } from "node:timers/promises";

async function snapshot(action, name) {
  const { clickHouse } = await import("/app/dist/src/clickhouse.js");
  const db = clickHouse("migrate");
  const database = process.env.HM_CLICKHOUSE_DATABASE || "pulserill";
  const prefix = process.env.PULSERILL_CLICKHOUSE_BACKUP_S3 || "";
  const base = process.env.PULSERILL_CLICKHOUSE_BACKUP_BASE;
  const backup = action === "backup";
  if (!backup && action !== "restore") throw Error();
  if (!/^https:\/\/[a-zA-Z0-9.-]+(:[0-9]{1,5})?(\/[a-zA-Z0-9_=-][a-zA-Z0-9.=_-]*)*\/?$/.test(prefix)) throw Error();
  const target = (stamp) => {
    if (!/^pulserill-backup-\d{8}T\d{6}Z$/.test(stamp)) throw Error();
    return prefix.replace(/\/$/, "") + "/" + stamp + "/";
  };
  // Restoring even one table into a live database can duplicate rows.
  if (!backup && (await db.query("SELECT name FROM system.tables WHERE database = currentDatabase() LIMIT 1")).length)
    throw Error();
  // These statements take no parameter for the name (clickHouse() checked it).
  const args = { url: target(name) };
  let sql = backup
    ? "BACKUP DATABASE " + database + " TO S3({url:String})"
    : "RESTORE DATABASE " + database + " FROM S3({url:String})";
  if (backup && base) {
    if (name === base) throw Error();
    args.base = target(base);
    sql += " SETTINGS base_backup = S3({base:String})";
  }
  // The instance role signs these requests; ClickHouse 26 refuses that by default.
  const [job] = await db.query(sql + " ASYNC", args, 86400000, {
    s3_allow_server_credentials_in_user_queries: 1,
    // Gives up on an unreachable bucket after about three minutes, not hours.
    backup_restore_s3_retry_attempts: 30,
  });
  if (!job?.id) throw Error();
  const end = Date.now() + 24 * 3600000;
  while (Date.now() < end) {
    const [row] = await db.query("SELECT status FROM system.backups WHERE id = {id:String}", { id: job.id });
    if (row?.status === (backup ? "BACKUP_CREATED" : "RESTORED")) return;
    if (row?.status !== (backup ? "CREATING_BACKUP" : "RESTORING")) throw Error();
    await delay(3000);
  }
  throw Error();
}

snapshot(...process.argv.slice(2)).catch(() => {
  console.error("ClickHouse snapshot failed. Check the private S3 prefix, server role, destination and system.backups.");
  process.exitCode = 1;
});
