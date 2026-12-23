// Opens a collector's Store on a database whose schema 12 summary backfill is
// pending and kills its own process when the first batch has committed, just
// before that batch's WAL is truncated (#127).
import Database from "better-sqlite3";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
const pragma = Database.prototype.pragma;
Database.prototype.pragma = function (
  this: Database.Database,
  source: string,
  options?: Database.PragmaOptions,
) {
  if (source === "wal_checkpoint(TRUNCATE)") process.kill(process.pid, "SIGKILL");
  return pragma.call(this, source, options);
};
new Store(configuration({ HM_DATA_DIR: process.argv[2], HM_DISK_HEADROOM_MB: "0" }));
process.send?.("migrated");
