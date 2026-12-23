import Database from "better-sqlite3";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { ExpectedError } from "./expected-error.js";

/**
 * The directory in the data directory that holds a copy of the database as it
 * was before its last schema upgrade. Migrations are forward-only, so this is
 * the way back when no backup was taken.
 */
export const preMigrationDirectory = "pre-migration";
const keepMs = 7 * 86400000;
const copyPattern = /^schema-(\d+)-to-(\d+)\.sqlite$/;
const mib = (bytes: number) => Math.ceil(bytes / 1048576);

function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Runs `read` on the database without changing it. */
function reading<T>(filename: string, read: (db: Database.Database) => T): T {
  const db = new Database(filename, { readonly: true });
  try {
    db.pragma("trusted_schema = OFF");
    return read(db);
  } finally {
    db.close();
  }
}
function requireIntact(db: Database.Database) {
  if (db.pragma("quick_check", { simple: true }) !== "ok")
    throw new ExpectedError(
      "SQLite integrity check failed; preserve files and restore a verified backup",
    );
}

/**
 * Copies the database before a start that will migrate it from an older
 * schema, and keeps only that copy. An older copy goes once this one is
 * complete, or, when the disk has no room for both, once the database itself
 * is known to be intact. The caller owns the data directory and
 * has not opened the database yet: with no writer, the file and its WAL are a
 * consistent pair, and a plain copy keeps every row id (the metric backfill
 * resumes from one) and can share blocks on file systems that support it.
 * Opening and closing the file here would drop the locks of an open SQLite
 * connection of this process, so this must stay before the Store's own open.
 *
 * Returns whether it made a copy; the copy, and so the database, was checked.
 */
export function copyBeforeMigration(
  filename: string,
  dataDir: string,
  latest: number,
  headroomBytes: number,
  begin: (from: number) => void,
): boolean {
  if (!existsSync(filename) || !statSync(filename).size) return false;
  const { version, backfilling } = reading(filename, (db) => {
    const version = db.pragma("user_version", { simple: true }) as number;
    return {
      version,
      // Schema 12 is committed, its summaries are not finished.
      backfilling:
        version === 12 &&
        db.prepare("SELECT 1 FROM metadata WHERE key='trace_summary_backfill'").get() !== undefined,
    };
  });
  if (!version || version >= latest) return false;
  const directory = join(dataDir, preMigrationDirectory);
  const present = (existsSync(directory) ? readdirSync(directory) : []).flatMap((name) => {
    const [, from, to] = copyPattern.exec(name) ?? [];
    return from ? [{ path: join(directory, name), from: Number(from), to: Number(to) }] : [];
  });
  // An upgrade stopped after it committed schema 12 continues here. The copy
  // it took is the original; the database no longer is.
  if (version === 12 && (backfilling || present.some(({ from, to }) => from < 12 && to === latest)))
    return false;
  begin(version);
  const partial = join(directory, "partial.sqlite");
  const discard = () => {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(partial + suffix, { force: true });
  };
  discard(); // What a start that was killed left behind.
  const wal = filename + "-wal",
    walBytes = existsSync(wal) ? statSync(wal).size : 0,
    needed = statSync(filename).size + 2 * walBytes + 1048576,
    fs = statfsSync(dataDir),
    missing = needed + headroomBytes - fs.bavail * fs.bsize,
    older = present.reduce((sum, { path }) => sum + statSync(path).size, 0);
  if (missing > older)
    throw new ExpectedError(
      `Before upgrading the database from schema ${version} to ${latest}, PulseRill keeps a copy of it in ${directory}. That needs ${mib(needed)} MiB of free disk, keeping HM_DISK_HEADROOM_MB (${mib(headroomBytes)} MiB) free; free at least ${mib(missing - older)} MiB and start again, or set HM_PRE_MIGRATION_SNAPSHOT=0 if you have a verified backup (the database was not changed)`,
    );
  if (missing > 0) {
    reading(filename, requireIntact);
    for (const { path } of present) rmSync(path);
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const final = join(directory, `schema-${version}-to-${latest}.sqlite`);
  try {
    copyFileSync(filename, partial, constants.COPYFILE_FICLONE);
    if (walBytes) copyFileSync(wal, partial + "-wal", constants.COPYFILE_FICLONE);
    if (process.platform !== "win32") chmodSync(partial, 0o600);
    const copy = new Database(partial);
    try {
      copy.pragma("trusted_schema = OFF");
      // One plain file: folds the WAL in, and readers need no other file.
      copy.pragma("journal_mode = DELETE");
      requireIntact(copy);
    } finally {
      copy.close();
    }
    sync(partial);
    renameSync(partial, final);
    sync(directory);
    sync(dataDir);
  } catch (error) {
    discard();
    if (!readdirSync(directory).length) rmdirSync(directory);
    throw error;
  }
  for (const { path } of present) if (path !== final) rmSync(path, { force: true });
  return true;
}

/** Deletes the copy once the upgrade has run for a week. */
export function expirePreMigrationCopy(dataDir: string, now: number) {
  const directory = join(dataDir, preMigrationDirectory);
  if (!existsSync(directory)) return;
  const files = readdirSync(directory).map((name) => join(directory, name)),
    newest = Math.max(...(files.length ? files : [directory]).map((path) => statSync(path).mtimeMs));
  if (now - newest > keepMs) rmSync(directory, { recursive: true, force: true });
}
