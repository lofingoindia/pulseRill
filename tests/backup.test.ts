import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fixtureDirectory } from "./owned-directory.js";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
import { migrations } from "../src/migrations.js";
import { createBackup, restoreBackup, verifyBackup } from "../src/backup.js";

const digest = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

// A stopped installation with telemetry authority and Console private keys.
function installation() {
  const allocation = fixtureDirectory("monitor-backup-");
  const data = join(allocation.directory, "data");
  const backups = join(allocation.directory, "backups");
  mkdirSync(backups);
  const config = configuration({ HM_DATA_DIR: data, HM_DISK_HEADROOM_MB: "0" });
  const store = new Store(config);
  const scope = { app: "shop", environment: "production" };
  store.register({
    ...scope,
    service: "api",
    type: "api",
    displayName: "Shop",
    metricNames: ["http.requests"],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const token = store.issue({ role: "read", owner: "ops", scopes: [scope] }).token;
  store.close();
  mkdirSync(join(data, ".console-private"), { mode: 0o700 });
  writeFileSync(join(data, ".console-private", "secrets.json"), '{"version":1,"key":"k"}', { mode: 0o600 });
  return { allocation, data, backups, config, token, scope };
}

test("a backup restores into an empty directory with the same authority, telemetry and private keys", async () => {
  const f = installation();
  try {
    const { path, manifest } = await createBackup(f.data, f.backups);
    assert.equal(manifest.schema.core, migrations.at(-1)!.version);
    assert.equal(manifest.version, JSON.parse(readFileSync("package.json", "utf8")).version);
    assert.deepEqual(Object.keys(manifest.files).sort(), [".console-private/secrets.json", "monitor.sqlite"]);
    assert.deepEqual(readdirSync(f.backups), [path.split("/").pop()]);
    verifyBackup(path);
    const target = join(f.allocation.directory, "restored");
    restoreBackup(target, path);
    assert.equal(
      digest(join(target, ".console-private", "secrets.json")),
      digest(join(f.data, ".console-private", "secrets.json")),
    );
    const restored = new Store(configuration({ HM_DATA_DIR: target, HM_DISK_HEADROOM_MB: "0" }));
    try {
      const credential = restored.authenticate("Bearer " + f.token);
      restored.authorized(credential, f.scope);
      assert.equal(restored.services(f.scope).length, 1);
      assert.equal(restored.db.pragma("quick_check", { simple: true }), "ok");
    } finally {
      restored.close();
    }
  } finally {
    f.allocation.cleanup();
  }
});

test("backup is refused while a collector owns the data, and never writes inside the data directory", async () => {
  const f = installation();
  try {
    const live = new Store(f.config);
    try {
      await assert.rejects(createBackup(f.data, f.backups), /Another collector owns/);
    } finally {
      live.close();
    }
    await assert.rejects(createBackup(f.data, f.data), /outside the data directory/);
    await assert.rejects(createBackup(f.data, join(f.allocation.directory, "missing")), /not a directory/);
    assert.deepEqual(readdirSync(f.backups), []);
  } finally {
    f.allocation.cleanup();
  }
});

test("backup copies an older schema as it is, without migrating or modifying it", async () => {
  const allocation = fixtureDirectory("monitor-backup-");
  try {
    const data = join(allocation.directory, "data");
    mkdirSync(data);
    const backups = join(allocation.directory, "backups");
    mkdirSync(backups);
    const db = new Database(join(data, "monitor.sqlite"));
    for (const migration of migrations.filter((item) => item.version <= 2)) db.exec(migration.sql);
    db.pragma("user_version = 2");
    db.pragma("journal_mode = WAL");
    db.prepare("INSERT INTO apps VALUES(?,?)").run("legacy", 1);
    db.close();
    const before = digest(join(data, "monitor.sqlite"));
    const { path, manifest } = await createBackup(data, backups);
    assert.equal(manifest.schema.core, 2);
    assert.equal(digest(join(data, "monitor.sqlite")), before);
    const copy = new Database(join(path, "monitor.sqlite"), { readonly: true });
    try {
      assert.equal(copy.pragma("user_version", { simple: true }), 2);
      assert.equal(copy.prepare("SELECT * FROM apps").pluck().get(), "legacy");
    } finally {
      copy.close();
    }
  } finally {
    allocation.cleanup();
  }
});

test("tampered, incomplete and newer-schema backups are refused before anything is written", async () => {
  const f = installation();
  try {
    const { path } = await createBackup(f.data, f.backups);
    const target = join(f.allocation.directory, "target");
    // A changed key file.
    const secrets = join(path, ".console-private", "secrets.json");
    const original = readFileSync(secrets);
    writeFileSync(secrets, '{"version":1,"key":"x"}');
    assert.throws(() => restoreBackup(target, path), /checksum/);
    assert.equal(existsSync(target), false);
    writeFileSync(secrets, original);
    verifyBackup(path);
    // A symbolic link, even to identical bytes, could make restore copy any readable file.
    if (process.platform !== "win32") {
      const elsewhere = join(f.allocation.directory, "elsewhere.json");
      writeFileSync(elsewhere, original);
      rmSync(secrets);
      symlinkSync(elsewhere, secrets);
      assert.throws(() => restoreBackup(target, path), /not a regular file/);
      assert.equal(existsSync(target), false);
      rmSync(secrets);
      writeFileSync(secrets, original);
      verifyBackup(path);
    }
    // A manifest naming a file outside the backup layout.
    const manifestPath = join(path, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, files: { ...manifest.files, "../escape": manifest.files["monitor.sqlite"] } }));
    assert.throws(() => verifyBackup(path), /unexpected file/);
    // A newer schema than this release supports.
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, schema: { core: migrations.at(-1)!.version + 1, console: 1 } }));
    assert.throws(() => verifyBackup(path), /newer than this release supports/);
    for (const files of [null, { "monitor.sqlite": null }, "monitor.sqlite"]) {
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, files }));
      assert.throws(() => verifyBackup(path), { name: "ExpectedError", message: "Unsupported backup manifest" });
    }
    // An interrupted backup has no manifest.
    writeFileSync(manifestPath, "");
    assert.throws(() => restoreBackup(target, path), /not a complete PulseRill backup/);
    assert.equal(existsSync(target), false);
  } finally {
    f.allocation.cleanup();
  }
});

test("restore refuses a directory that already holds an installation and leaves it unchanged", async () => {
  const f = installation();
  try {
    const { path } = await createBackup(f.data, f.backups);
    const before = digest(join(f.data, "monitor.sqlite"));
    assert.throws(() => restoreBackup(f.data, path), /empty data directory/);
    assert.equal(digest(join(f.data, "monitor.sqlite")), before);
  } finally {
    f.allocation.cleanup();
  }
});

/** Every entry of a backup with its mode and bytes. */
function contents(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [
        path.slice(dir.length),
        (statSync(path).mode & 0o777).toString(8),
        entry.isFile() ? digest(path) : "directory",
      ];
    })
    .sort();
}

/** The backup's database as builds before 1.0.0 left it: in WAL mode. */
function toWalMode(path: string) {
  const file = join(path, "monitor.sqlite");
  const db = new Database(file);
  assert.equal(db.pragma("journal_mode = WAL", { simple: true }), "wal");
  db.close();
  const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
  manifest.files["monitor.sqlite"] = { bytes: statSync(file).size, sha256: digest(file) };
  writeFileSync(join(path, "manifest.json"), JSON.stringify(manifest));
}

for (const mode of ["current", "WAL-mode"] as const)
  test(`verify and restore never write to a ${mode} backup, so it works from read-only storage`, async () => {
    const f = installation();
    const locked: string[] = [];
    try {
      const { path } = await createBackup(f.data, f.backups);
      if (mode === "WAL-mode") toWalMode(path);
      const before = contents(path);
      if (process.platform !== "win32")
        assert.deepEqual(
          before.map(([name, bits]) => [name, bits]),
          [
            ["/.console-private", "700"],
            ["/.console-private/secrets.json", "600"],
            ["/manifest.json", "600"],
            ["/monitor.sqlite", "600"],
          ],
        );
      // Bytes 18 and 19 of the header: 1 for a plain file, 2 for WAL mode.
      assert.deepEqual(
        [...readFileSync(join(path, "monitor.sqlite")).subarray(18, 20)],
        mode === "current" ? [1, 1] : [2, 2],
      );
      verifyBackup(path);
      assert.deepEqual(contents(path), before);
      // Refused by the file system too, unless the tests run as root.
      for (const dir of [path, join(path, ".console-private")]) {
        chmodSync(dir, 0o500);
        locked.push(dir);
      }
      const target = join(f.allocation.directory, "restored");
      verifyBackup(path);
      restoreBackup(target, path);
      const restored = new Store(configuration({ HM_DATA_DIR: target, HM_DISK_HEADROOM_MB: "0" }));
      try {
        restored.authenticate("Bearer " + f.token);
        assert.equal(restored.db.pragma("journal_mode", { simple: true }), "wal");
      } finally {
        restored.close();
      }
    } finally {
      for (const dir of locked) chmodSync(dir, 0o700);
      f.allocation.cleanup();
    }
  });

test("a damaged database is refused even when its checksum matches, and a file beside it changes nothing", async () => {
  const f = installation();
  try {
    const { path } = await createBackup(f.data, f.backups);
    const file = join(path, "monitor.sqlite");
    // A write-ahead log is not part of the backup: neither read nor restored.
    toWalMode(path);
    writeFileSync(file + "-wal", "not a write-ahead log");
    verifyBackup(path);
    rmSync(file + "-wal");
    const db = new Database(file);
    const { rootpage } = db
      .prepare("SELECT rootpage FROM sqlite_schema WHERE name='rollups_query'")
      .get() as { rootpage: number };
    const pageSize = db.pragma("page_size", { simple: true }) as number;
    db.close();
    const bytes = readFileSync(file);
    bytes.fill(0xff, (rootpage - 1) * pageSize, (rootpage - 1) * pageSize + 8);
    writeFileSync(file, bytes);
    const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
    manifest.files["monitor.sqlite"].sha256 = digest(file);
    writeFileSync(join(path, "manifest.json"), JSON.stringify(manifest));
    assert.throws(() => verifyBackup(path), /Backup database (failed integrity_check|cannot be read)/);
    const target = join(f.allocation.directory, "target");
    assert.throws(() => restoreBackup(target, path), /Backup database/);
    assert.equal(existsSync(target), false);
  } finally {
    f.allocation.cleanup();
  }
});

test("no function is called on behalf of a database file: its schema is not trusted", async () => {
  const f = installation();
  try {
    const { path } = await createBackup(f.data, f.backups);
    // The version a verify reads is a column that calls a function with a
    // side effect, which SQLite allows only in a trusted schema.
    const file = join(path, "monitor.sqlite");
    const db = new Database(file);
    db.exec(
      "CREATE TABLE console_schema(id INTEGER PRIMARY KEY, version AS (coalesce(sqlite_log(1,'called'),3)));INSERT INTO console_schema(id) VALUES(1)",
    );
    db.close();
    const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
    manifest.files["monitor.sqlite"] = { bytes: statSync(file).size, sha256: digest(file) };
    writeFileSync(join(path, "manifest.json"), JSON.stringify(manifest));
    assert.throws(() => verifyBackup(path), /Backup database cannot be read: .*unsafe use of sqlite_log/);
    const store = new Store(configuration({ HM_DATA_DIR: f.data, HM_DISK_HEADROOM_MB: "0" }));
    try {
      assert.equal(store.db.pragma("trusted_schema", { simple: true }), 0);
    } finally {
      store.close();
    }
  } finally {
    f.allocation.cleanup();
  }
});

test("a database file over 2 GiB is checksummed (no whole-file read)", () => {
  const allocation = fixtureDirectory("backup-large-");
  try {
    // A sparse 2.25 GiB file: no disk used, and its bytes are all zero.
    const bytes = 2.25 * 1024 ** 3;
    const dir = join(allocation.directory, "pulserill-backup-large");
    mkdirSync(dir);
    writeFileSync(join(dir, "monitor.sqlite"), "");
    truncateSync(join(dir, "monitor.sqlite"), bytes);
    const hash = createHash("sha256"),
      zeros = Buffer.alloc(1 << 24);
    for (let left = bytes; left > 0; left -= zeros.length)
      hash.update(left >= zeros.length ? zeros : zeros.subarray(0, left));
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        format: 1,
        product: "pulserill",
        version: "test",
        createdAt: new Date().toISOString(),
        schema: { core: migrations.at(-1)!.version, console: null },
        files: { "monitor.sqlite": { bytes, sha256: hash.digest("hex") } },
      }),
    );
    // The checksum matches, so verification reaches SQLite, which refuses
    // zeros. Before, reading the file whole threw ERR_FS_FILE_TOO_LARGE.
    assert.throws(() => verifyBackup(dir), /not a database/);
  } finally {
    allocation.cleanup();
  }
});
