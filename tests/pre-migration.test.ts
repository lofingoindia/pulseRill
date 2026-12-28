// Before a start migrates an older database, it keeps a copy of it: schema
// migrations cannot be undone, and not every upgrade is preceded by a backup.
import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { fixture, metricBatch } from "./fixture.js";
import {
  revertSchema12,
  revertSchema13,
  revertSchema14,
  revertSchema15,
  revertSchema16,
  revertSchema17,
  revertSchema18,
  revertSchema19,
  revertSchema20,
} from "./schema-history.js";
import { migrations } from "../src/migrations.js";
import { Store, type StartupWork } from "../src/store.js";

const latest = migrations.at(-1)!.version;
const to12 =
  revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13;

/** A stopped installation with one stored batch, turned back by `undo`. */
function installation(undo: string, env: NodeJS.ProcessEnv = {}) {
  const f = fixture({ NODE_ENV: "test", ...env });
  f.store.ingestMetrics(metricBatch(), f.credential);
  f.store.close();
  const db = new Database(f.store.filename);
  db.exec(undo);
  db.close();
  return { ...f, copies: join(f.directory, "pre-migration") };
}
function read(filename: string) {
  const db = new Database(filename, { readonly: true });
  try {
    return {
      version: db.pragma("user_version", { simple: true }) as number,
      journal: db.pragma("journal_mode", { simple: true }),
      rows: db.prepare("SELECT rowid,* FROM rollups ORDER BY rowid").all(),
      receipts: db.prepare("SELECT * FROM receipts").all(),
      apps: (db.prepare("SELECT COUNT(*) AS n FROM apps").get() as { n: number }).n,
    };
  } finally {
    db.close();
  }
}

test("an upgrade keeps a complete copy of the old database for a week, outside the storage budget", () => {
  const f = installation(revertSchema20);
  try {
    // An unclean stop: the last commit is only in the WAL.
    const db = new Database(f.store.filename);
    db.pragma("wal_autocheckpoint = 0");
    db.exec("INSERT INTO collector_owner VALUES(1,1,'killed')");
    db.exec("INSERT INTO apps(id,created_at,display_name,changed) VALUES('late',1,'late',1)");
    // Gaps in the row ids, which the metric backfill resumes from.
    db.exec("UPDATE rollups SET rowid=rowid*10");
    for (const suffix of ["", "-wal"])
      copyFileSync(f.store.filename + suffix, join(f.directory, "x" + suffix));
    db.close();
    rmSync(f.store.filename);
    for (const suffix of ["", "-wal"]) {
      copyFileSync(join(f.directory, "x" + suffix), f.store.filename + suffix);
      rmSync(join(f.directory, "x" + suffix));
    }
    if (process.platform !== "win32") chmodSync(f.store.filename, 0o644);
    const before = read(f.store.filename);
    assert.ok(before.rows.length && before.receipts.length);
    assert.equal(before.apps, 2);

    const work: StartupWork[] = [];
    let store = new Store(f.config, (step) => work.push(step));
    const name = `schema-${latest - 1}-to-${latest}.sqlite`;
    try {
      // The copy was checked, so the database is not checked again.
      assert.deepEqual(work, [
        { phase: "copying", from: latest - 1, to: latest },
        { phase: "migrating", from: latest - 1, to: latest },
        { phase: "done" },
      ]);
      assert.deepEqual(readdirSync(f.copies), [name]);
      const copy = join(f.copies, name);
      assert.deepEqual(read(copy), { ...before, journal: "delete" });
      if (process.platform !== "win32") {
        assert.equal(statSync(f.copies).mode & 0o777, 0o700);
        assert.equal(statSync(copy).mode & 0o777, 0o600);
      }
      const bytes = store.storage().bytes;
      writeFileSync(join(f.copies, "ballast"), Buffer.alloc(1048576));
      assert.ok(store.storage().bytes < bytes + 1048576, "the copy does not count as stored data");
      rmSync(join(f.copies, "ballast"));
    } finally {
      store.close();
    }

    // The copy is a database the older schema's release opens: starting from
    // it upgrades again.
    const copy = readFileSync(join(f.copies, name));
    const other = fixture();
    try {
      other.store.close();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(other.store.filename + suffix, { force: true });
      writeFileSync(other.store.filename, copy, { mode: 0o600 });
      const restored = new Store(other.config);
      assert.equal(restored.db.pragma("user_version", { simple: true }), latest);
      assert.equal(restored.one<{ n: number }>("SELECT COUNT(*) AS n FROM apps")!.n, 2);
      restored.close();
    } finally {
      other.destroy();
    }

    // Later starts leave it alone; maintenance deletes it after seven days.
    store = new Store(f.config);
    try {
      const now = Date.now();
      store.cleanup(now + 6 * 86400000);
      assert.deepEqual(readFileSync(join(f.copies, name)), copy);
      store.cleanup(now + 8 * 86400000);
      assert.ok(!existsSync(f.copies));
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

test("an upgrade that continues at schema 12 never replaces the copy of the original", () => {
  const f = installation(to12 + revertSchema12);
  const start = () => new Store(f.config).close();
  const turnBack = (sql: string) => {
    const db = new Database(f.store.filename);
    db.exec(sql);
    db.close();
  };
  try {
    start();
    const original = `schema-11-to-${latest}.sqlite`;
    assert.deepEqual(readdirSync(f.copies), [original]);
    // Stopped while the summaries are filled, and right after them.
    for (const pending of ["INSERT INTO metadata VALUES('trace_summary_backfill',1);", ""]) {
      turnBack(to12 + pending);
      start();
      assert.deepEqual(readdirSync(f.copies), [original]);
      assert.equal(read(join(f.copies, original)).version, 11);
    }
    // Half migrated and no copy (it was switched off): there is no original left.
    rmSync(f.copies, { recursive: true });
    turnBack(to12 + "INSERT INTO metadata VALUES('trace_summary_backfill',1);");
    start();
    assert.ok(!existsSync(f.copies));
    // An installation of a schema 12 release is an original, and the copy of
    // an earlier upgrade, or of a start that was killed, makes way for it.
    turnBack(to12);
    mkdirSync(f.copies);
    writeFileSync(join(f.copies, "schema-9-to-12.sqlite"), "old");
    writeFileSync(join(f.copies, "partial.sqlite"), "killed");
    start();
    assert.deepEqual(readdirSync(f.copies), [`schema-12-to-${latest}.sqlite`]);
  } finally {
    f.destroy();
  }
});

test("without disk for the copy the upgrade is refused with the database unchanged, unless the copy is switched off", () => {
  const f = installation(revertSchema20);
  const statfs = fs.statfsSync;
  try {
    const before = readFileSync(f.store.filename);
    fs.statfsSync = ((path: string) => ({ ...statfs(path), bavail: 10, bsize: 4096 })) as typeof fs.statfsSync;
    syncBuiltinESMExports();
    assert.throws(() => new Store(f.config), {
      name: "ExpectedError",
      message: /from schema \d+ to \d+, .* free at least \d+ MiB and start again, or set HM_PRE_MIGRATION_SNAPSHOT=0 .*not changed/,
    });
    assert.deepEqual(readFileSync(f.store.filename), before);
    assert.ok(!existsSync(f.copies));
    const store = new Store({ ...f.config, preMigrationSnapshot: false });
    assert.equal(store.db.pragma("user_version", { simple: true }), latest);
    store.close();
    assert.ok(!existsSync(f.copies));
  } finally {
    fs.statfsSync = statfs;
    syncBuiltinESMExports();
    f.destroy();
  }
});

test("an older copy outlives a refused upgrade, and goes only when the new copy or the database is known to be good", () => {
  const f = installation(revertSchema20);
  const { statfsSync, copyFileSync: copyFile } = fs;
  const older = join(f.copies, "schema-9-to-12.sqlite");
  const free = (bytes?: number) => {
    fs.statfsSync = (
      bytes === undefined ? statfsSync : (path: string) => ({ ...statfsSync(path), bavail: bytes / 4096, bsize: 4096 })
    ) as typeof fs.statfsSync;
    syncBuiltinESMExports();
  };
  try {
    const intact = readFileSync(f.store.filename);
    const damaged = Buffer.from(intact).fill(0xa5, 4096 * 3 + 200, 4096 * 12);
    // Room for the new copy only in place of the older one.
    const tight = intact.length + 1048576 - 4096;
    mkdirSync(f.copies);
    writeFileSync(older, Buffer.alloc(8192, 1));
    for (const room of [undefined, tight]) {
      free(room);
      writeFileSync(f.store.filename, damaged);
      assert.throws(() => new Store(f.config), /integrity check failed|malformed/);
      assert.deepEqual(readFileSync(f.store.filename), damaged);
      assert.deepEqual(readdirSync(f.copies), ["schema-9-to-12.sqlite"]);
    }
    // The disk fills while the copy is written.
    writeFileSync(f.store.filename, intact);
    free();
    fs.copyFileSync = (from, to) => {
      writeFileSync(to, readFileSync(from).subarray(0, 8192));
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC", syscall: "copyfile" });
    };
    syncBuiltinESMExports();
    assert.throws(() => new Store(f.config), /ENOSPC/);
    assert.deepEqual(readdirSync(f.copies), ["schema-9-to-12.sqlite"]);
    rmSync(older);
    assert.throws(() => new Store(f.config), /ENOSPC/);
    assert.ok(!existsSync(f.copies), "nothing is left without an older copy");
    fs.copyFileSync = copyFile;
    // With the database intact, the upgrade takes the older copy's place.
    mkdirSync(f.copies);
    writeFileSync(older, Buffer.alloc(8192, 1));
    free(tight);
    new Store(f.config).close();
    const copies = readdirSync(f.copies);
    assert.deepEqual(copies, [`schema-${latest - 1}-to-${latest}.sqlite`]);
    assert.equal(read(join(f.copies, copies[0])).version, latest - 1);
  } finally {
    Object.assign(fs, { statfsSync, copyFileSync: copyFile });
    syncBuiltinESMExports();
    f.destroy();
  }
});

test("operator check reads an older database without migrating or copying it", () => {
  const f = installation(revertSchema20);
  const check = (directory: string) =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../src/operator.js", import.meta.url)), "check"],
      { env: { PATH: process.env.PATH, HM_DATA_DIR: directory, HM_DISK_HEADROOM_MB: "0" }, encoding: "utf8", stdio: "pipe" },
    );
  try {
    const before = readFileSync(f.store.filename);
    const result = JSON.parse(check(f.directory));
    assert.equal(result.schema, latest - 1);
    assert.deepEqual(result.integrity, [{ quick_check: "ok" }]);
    assert.equal(result.storage.pressure, "normal");
    assert.deepEqual(readFileSync(f.store.filename), before);
    assert.ok(!existsSync(f.copies));
    // A newer release's database: this one cannot open it.
    const db = new Database(f.store.filename);
    db.pragma(`user_version = ${latest + 1}`);
    db.close();
    assert.throws(() => check(f.directory), (error: { status: number; stderr: string }) => {
      assert.equal(error.status, 1);
      assert.match(error.stderr, /^ERROR: Database schema is newer than this collector: [^\n]+\n$/);
      return true;
    });
    // A mistyped directory is an error, not a new empty installation.
    const missing = join(f.directory, "missing");
    assert.throws(() => check(missing), /No PulseRill database in/);
    assert.ok(!existsSync(missing));
  } finally {
    f.destroy();
  }
});
