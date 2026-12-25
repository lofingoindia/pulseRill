import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { basename, dirname, join, relative, sep } from "node:path";
import { migrations } from "./migrations.js";
import { ownDataDirectory } from "./store.js";
import { version } from "./version.js";
import { ExpectedError } from "./expected-error.js";

// Offline backup and restore of a stopped installation. A backup is a
// directory holding a consistent SQLite copy, the Console's private keys
// (without them the Owner's MFA and the Console credentials cannot be used)
// and a manifest with checksums. Neither command migrates or writes the
// source database, so the release being replaced and the release replacing
// it produce the same backup. Only the copy needs the collector stopped;
// checking it takes most of the time and reads nothing but the copy.

const database = "monitor.sqlite";
const privateDirectory = ".console-private";
const unverified = "unverified-"; // Marks a finished copy that nothing has checked yet.
const allowedFile = /^(monitor\.sqlite|\.console-private\/[A-Za-z0-9._-]{1,64})$/;

type BackupManifest = {
  format: 1;
  product: "pulserill";
  version: string;
  createdAt: string;
  schema: { core: number; console: number | null };
  files: Record<string, { bytes: number; sha256: string }>;
};

// In chunks: one read of the whole file fails past 2 GiB, the size of a
// database at the default storage budgets.
function sha256(path: string) {
  const hash = createHash("sha256"),
    chunk = Buffer.allocUnsafe(1 << 20),
    fd = openSync(path, "r");
  try {
    for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)) > 0; )
      hash.update(chunk.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}
const secure = (path: string, mode: number) => {
  if (process.platform !== "win32") chmodSync(path, mode);
};
function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function schemaOf(db: Pick<Database.Database, "prepare"> | DatabaseSync) {
  const core = (db.prepare("PRAGMA user_version").get() as { user_version: number })
    .user_version;
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='console_schema'")
    .get();
  const console = table
    ? ((db.prepare("SELECT version FROM console_schema WHERE id=1").get() as
        | { version: number }
        | undefined)?.version ?? null)
    : null;
  return { core, console };
}
/**
 * Fully checks the database of a backup and returns its schema versions.
 * `immutable` reads exactly the checksummed file: SQLite takes no lock,
 * creates nothing beside it (backups made before 1.0.0 are in WAL mode, which
 * otherwise needs a writable directory) and ignores a `-wal` found there.
 * better-sqlite3 cannot open a database that way; Node's own module can.
 */
function integrity(path: string) {
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(url, { readOnly: true });
    db.exec("PRAGMA trusted_schema = OFF"); // The file may come from anywhere.
    const rows = db.prepare("PRAGMA integrity_check(1)").all() as { integrity_check: string }[];
    if (rows[0]?.integrity_check !== "ok")
      throw new ExpectedError(`Backup database failed integrity_check: ${rows[0]?.integrity_check}`);
    return schemaOf(db);
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_SQLITE_ERROR") throw error;
    throw new ExpectedError(`Backup database cannot be read: ${(error as Error).message}`, {
      cause: error,
    });
  } finally {
    db?.close();
  }
}
function inside(child: string, parent: string) {
  const path = relative(realpathSync(parent), realpathSync(child));
  return path === "" || (!path.startsWith("..") && !path.startsWith(sep));
}

/** Refused while a collector runs, and nothing can start until the lock is closed. */
function ownForBackup(dataDir: string, parent: string) {
  if (!existsSync(join(dataDir, database)))
    throw new ExpectedError(`No PulseRill database in ${dataDir}`);
  if (!existsSync(parent) || !statSync(parent).isDirectory())
    throw new ExpectedError(`Backup destination ${parent} is not a directory`);
  if (inside(parent, dataDir))
    throw new ExpectedError("Write backups outside the data directory");
  return ownDataDirectory(dataDir);
}

/** Copies the database and the keys; only a complete copy gets the returned name. */
async function copyFiles(dataDir: string, parent: string) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const name = `pulserill-backup-${stamp}`;
  const copied = join(parent, unverified + name);
  const partial = join(parent, `.partial-${name}-${randomUUID().slice(0, 8)}`);
  for (const path of [join(parent, name), copied])
    if (existsSync(path)) throw new ExpectedError(`${path} already exists`);
  try {
    mkdirSync(partial, { mode: 0o700 });
    secure(partial, 0o700);
    // A read-only connection reads committed WAL frames, so the copy is
    // complete even after an unclean stop, and the source is never modified.
    const source = new Database(join(dataDir, database), {
      readonly: true,
      fileMustExist: true,
    });
    source.pragma("trusted_schema = OFF");
    let schema;
    try {
      schema = schemaOf(source);
      await source.backup(join(partial, database));
    } finally {
      source.close();
    }
    // A plain single file: the copy inherits WAL mode, whose readers need
    // -wal and -shm files beside the database.
    const copy = new Database(join(partial, database));
    try {
      copy.pragma("trusted_schema = OFF");
      copy.pragma("journal_mode = DELETE");
      if (schemaOf(copy).core !== schema.core)
        throw new ExpectedError("Backup schema changed while copying");
    } finally {
      copy.close();
    }
    const files: string[] = [database];
    const keys = join(dataDir, privateDirectory);
    if (existsSync(keys)) {
      mkdirSync(join(partial, privateDirectory), { mode: 0o700 });
      for (const entry of readdirSync(keys, { withFileTypes: true })) {
        const file = `${privateDirectory}/${entry.name}`;
        if (!entry.isFile() || !allowedFile.test(file))
          throw new ExpectedError(`Unexpected entry in ${privateDirectory}: ${entry.name}`);
        copyFileSync(join(keys, entry.name), join(partial, file));
        files.push(file);
      }
    }
    for (const file of files) {
      secure(join(partial, file), 0o600);
      sync(join(partial, file));
    }
    if (files.length > 1) sync(join(partial, privateDirectory));
    sync(partial);
    renameSync(partial, copied);
    sync(parent);
    return copied;
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

/** Backs up a stopped installation into a new directory under `parent`. */
export async function createBackup(dataDir: string, parent: string) {
  const lock = ownForBackup(dataDir, parent);
  try {
    const copy = await copyFiles(dataDir, parent);
    try {
      return completeBackup(copy);
    } catch (error) {
      rmSync(copy, { recursive: true, force: true });
      throw error;
    }
  } finally {
    lock.close();
  }
}

/**
 * The part of a backup that needs the installation stopped. The copy is not a
 * backup, and is refused by restore, until `completeBackup` has checked it.
 */
export async function copyForBackup(dataDir: string, parent: string) {
  const lock = ownForBackup(dataDir, parent);
  try {
    return await copyFiles(dataDir, parent);
  } finally {
    lock.close();
  }
}

/** Checks a finished copy and makes it a backup; one that fails keeps its name. */
export function completeBackup(copy: string) {
  const name = basename(copy);
  if (!name.startsWith(unverified))
    throw new ExpectedError(`${copy} is not a copy made by backup --copy-only`);
  const schema = integrity(join(copy, database));
  const keys = join(copy, privateDirectory);
  const files = [
    database,
    ...(existsSync(keys) ? readdirSync(keys).map((entry) => `${privateDirectory}/${entry}`) : []),
  ];
  const manifest: BackupManifest = {
    format: 1,
    product: "pulserill",
    version,
    // When the copy was made: the backup holds nothing received after it.
    createdAt: statSync(join(copy, database)).mtime.toISOString(),
    schema,
    files: {},
  };
  for (const file of files) {
    const path = join(copy, file);
    manifest.files[file] = { bytes: statSync(path).size, sha256: sha256(path) };
  }
  writeFileSync(join(copy, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
    mode: 0o600,
  });
  sync(join(copy, "manifest.json"));
  sync(copy);
  // Only a verified backup ever carries the final name.
  const path = join(dirname(copy), name.slice(unverified.length));
  renameSync(copy, path);
  sync(dirname(copy));
  return { path, manifest };
}

/** Checks a backup completely without changing anything. */
export function verifyBackup(dir: string): BackupManifest {
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  } catch {
    throw new ExpectedError(`${dir} is not a complete PulseRill backup (manifest.json missing or unreadable)`);
  }
  if (
    manifest?.format !== 1 ||
    manifest.product !== "pulserill" ||
    typeof manifest.files !== "object" ||
    !Object.values(manifest.files ?? { missing: null }).every((file) => typeof file === "object" && file)
  )
    throw new ExpectedError("Unsupported backup manifest");
  const supported = migrations.at(-1)!.version;
  if (!Number.isInteger(manifest.schema?.core) || manifest.schema.core > supported)
    throw new ExpectedError(
      `Backup schema ${manifest.schema?.core} is newer than this release supports (${supported}); restore it with release ${manifest.version} or later`,
    );
  const names = Object.keys(manifest.files);
  if (!names.includes(database)) throw new ExpectedError("Backup has no database");
  // Only regular files: a symbolic link could make restore copy any readable file.
  if (existsSync(join(dir, privateDirectory)) && !lstatSync(join(dir, privateDirectory)).isDirectory())
    throw new ExpectedError(`Backup ${privateDirectory} is not a directory`);
  for (const name of names) {
    if (!allowedFile.test(name)) throw new ExpectedError(`Backup lists an unexpected file: ${name}`);
    const path = join(dir, name);
    if (!existsSync(path)) throw new ExpectedError(`Backup file missing: ${name}`);
    if (!lstatSync(path).isFile()) throw new ExpectedError(`Backup entry is not a regular file: ${name}`);
    const expected = manifest.files[name];
    if (statSync(path).size !== expected.bytes || sha256(path) !== expected.sha256)
      throw new ExpectedError(`Backup file does not match its checksum: ${name}`);
  }
  const actual = integrity(join(dir, database));
  if (actual.core !== manifest.schema.core) throw new ExpectedError("Backup database schema differs from its manifest");
  return manifest;
}

/** Restores a verified backup into an empty data directory. */
export function restoreBackup(dataDir: string, dir: string) {
  const manifest = verifyBackup(dir);
  const lock = ownDataDirectory(dataDir);
  try {
    const present = readdirSync(dataDir).filter(
      (entry) => !["monitor.lock", "monitor.lock-journal", "lost+found"].includes(entry),
    );
    if (present.length)
      throw new ExpectedError(
        `Restore only into an empty data directory; ${dataDir} contains ${present.slice(0, 5).join(", ")}`,
      );
    const names = Object.keys(manifest.files);
    if (names.some((name) => name.startsWith(privateDirectory + "/"))) {
      mkdirSync(join(dataDir, privateDirectory), { mode: 0o700 });
      secure(join(dataDir, privateDirectory), 0o700);
    }
    // Copy and check everything under temporary names first, then rename with
    // the database last, so an interrupted restore leaves no database that
    // looks complete (and a non-empty directory that a new restore refuses).
    const order = [...names.filter((n) => n !== database), database];
    for (const name of order) {
      const staged = join(dataDir, name) + ".restoring";
      copyFileSync(join(dir, name), staged);
      secure(staged, 0o600);
      sync(staged);
      if (sha256(staged) !== manifest.files[name].sha256)
        throw new ExpectedError(`Restored copy of ${name} does not match its checksum`);
    }
    for (const name of order) renameSync(join(dataDir, name) + ".restoring", join(dataDir, name));
    if (existsSync(join(dataDir, privateDirectory))) sync(join(dataDir, privateDirectory));
    sync(dataDir);
    return manifest;
  } finally {
    lock.close();
  }
}
