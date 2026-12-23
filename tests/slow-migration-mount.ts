import Database from "better-sqlite3";

// Only the startup test loads this module, in the storage worker before its
// Store opens: it makes schema migration 13 (the span parent index) take
// 1.5 s longer, as on a large database. No production code path uses it.
const exec = Database.prototype.exec;
Database.prototype.exec = function (this: Database.Database, sql: string) {
  if (sql.includes("CREATE INDEX spans_parent"))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  return exec.call(this, sql);
};

export async function mountConsole() {}
