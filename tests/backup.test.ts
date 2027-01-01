import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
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
import { basename, delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixtureDirectory } from "./owned-directory.js";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
import { migrations } from "../src/migrations.js";
import { completeBackup, copyForBackup, createBackup, restoreBackup, verifyBackup } from "../src/backup.js";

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

/** Breaks an index, which only a check of the whole database finds. */
function damage(file: string) {
  const db = new Database(file);
  const { rootpage } = db
    .prepare("SELECT rootpage FROM sqlite_schema WHERE name='rollups_query'")
    .get() as { rootpage: number };
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  db.close();
  const bytes = readFileSync(file);
  bytes.fill(0xff, (rootpage - 1) * pageSize, (rootpage - 1) * pageSize + 8);
  writeFileSync(file, bytes);
}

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
    damage(file);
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

test("a copy is completed while the collector runs again, and is no backup before", async () => {
  const f = installation();
  try {
    const copy = await copyForBackup(f.data, f.backups);
    const target = join(f.allocation.directory, "restored");
    const live = new Store(f.config);
    try {
      assert.match(basename(copy), /^unverified-pulserill-backup-\d{8}T\d{6}Z$/);
      assert.throws(() => restoreBackup(target, copy), /not a complete PulseRill backup/);
      assert.equal(existsSync(target), false);
      // Received after the copy, so not part of the backup.
      live.revoke(live.issue({ role: "read", owner: "later", scopes: [f.scope] }).id);
      const copiedAt = statSync(join(copy, "monitor.sqlite")).mtime.toISOString();
      const { path, manifest } = completeBackup(copy);
      assert.equal(manifest.createdAt, copiedAt);
      assert.deepEqual(readdirSync(f.backups), [basename(path)]);
      assert.equal("unverified-" + basename(path), basename(copy));
      assert.deepEqual(verifyBackup(path), manifest);
      assert.deepEqual(Object.keys(manifest.files), ["monitor.sqlite", ".console-private/secrets.json"]);
      assert.throws(() => completeBackup(path), /not a copy made by backup --copy-only/);
      restoreBackup(target, path);
    } finally {
      live.close();
    }
    const restored = new Database(join(target, "monitor.sqlite"), { readonly: true });
    try {
      assert.equal(restored.prepare("SELECT count(*) FROM credentials").pluck().get(), 1);
    } finally {
      restored.close();
    }
  } finally {
    f.allocation.cleanup();
  }
});

test("a copy that fails its check stays marked and is refused by restore", async () => {
  const f = installation();
  try {
    damage(join(f.data, "monitor.sqlite"));
    const copy = await copyForBackup(f.data, f.backups);
    assert.throws(() => completeBackup(copy), /Backup database (failed integrity_check|cannot be read)/);
    assert.deepEqual(readdirSync(f.backups), [basename(copy)]);
    assert.throws(() => verifyBackup(copy), /not a complete PulseRill backup/);
    // In one step nothing is left, as nothing else has run meanwhile.
    rmSync(copy, { recursive: true });
    await assert.rejects(createBackup(f.data, f.backups), /Backup database/);
    assert.deepEqual(readdirSync(f.backups), []);
  } finally {
    f.allocation.cleanup();
  }
});

// Stands in for Docker under deploy/pulserill.sh: records what the script asks
// for, runs the real operator command for `compose run`, and answers the rest
// as a healthy container would.
const fakeDocker = `#!/usr/bin/env bash
set -o pipefail
event() { echo "$*" >> "$FAKE/events"; }
case " $* " in
  *" config --images "*) cat > /dev/null; exec cat "$5" ;;
  *" operator.js "* | *"/operator.js "*)
    while [[ "$1" != */operator.js ]]; do shift; done
    shift
    event "$*"
    [ ! -e "$FAKE/hang" ] || exec sleep 60
    [ ! -e "$FAKE/old-release" ] || set -- "$1" "$2"
    HM_DATA_DIR="$FAKE/data" "$NODE" "$OPERATOR" "$1" "$FAKE/deploy$2" "\${@:3}" | sed "s|$FAKE/deploy||" ;;
  " rm -f pulserill-copy-"*) event "remove the copying container" ;;
  *" compose stop "*)
    # Interrupting the command does not end the stop in the container.
    if [ -e "$FAKE/slow-stop" ]; then rm "$FAKE/slow-stop"; event stopping; exec sleep 60; fi
    event stop ;;
  # The oneoff labels of the collector and of a verification that still runs.
  *" compose ps -a"*) printf 'False\\nTrue\\n' ;;
  *" compose rm "*) rm -f "$FAKE/half-replaced"; event "remove the collector" ;;
  *" clickhouse-client "*) event "\${*: -1}"; echo 1 ;;
  *" clickhouse df "*) exec df -Pk "\${*: -1}" ;;
  *" clickhouse mv "*)
    event "mv \${*: -2}"
    [ -e "$FAKE/other-disk" ] || { mkdir -p "$FAKE/deploy/clickhouse-backups" && touch "$FAKE/deploy/clickhouse-backups/$(basename "\${*: -1}")"; } ;;
  # It waits for a healthy ClickHouse, unless told to start the collector alone.
  *" compose up "*)
    if [ -e "$FAKE/clickhouse-down" ] && [[ " $* " != *" --no-deps "* ]]; then event "up waits"; exit 1; fi
    [ ! -e "$FAKE/slow-up" ] || "$NODE" -e "$SLOW_UP" || exit
    # Interrupted while it replaces the container, it makes the next one fail.
    if [ -e "$FAKE/replace" ]; then mv "$FAKE/replace" "$FAKE/half-replaced"; event replacing; exec sleep 60; fi
    if [ -e "$FAKE/half-replaced" ]; then event "up fails"; exit 1; fi
    event up ;;
esac
`;

// Compose handles SIGINT itself, also when its caller ignores it.
const slowUp = `
  const fs = require("node:fs");
  process.on("SIGINT", () => process.exit(130));
  fs.appendFileSync(process.env.FAKE + "/events", "starting\\n");
  setInterval(() => fs.existsSync(process.env.FAKE + "/slow-up") || process.exit(0), 100);
`;

function deployment() {
  const f = installation();
  const root = f.allocation.directory;
  const deploy = join(root, "deploy");
  mkdirSync(join(deploy, "backups"), { recursive: true });
  for (const file of ["pulserill.sh", "clickhouse.yaml", "clickhouse-config.xml", "clickhouse-users.xml"])
    cpSync(join("deploy", file), join(deploy, file));
  writeFileSync(join(deploy, ".env"), "PULSERILL_IMAGE=pulserill:old\n");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "docker"), fakeDocker, { mode: 0o700 });
  const events = () =>
    existsSync(join(root, "events")) ? readFileSync(join(root, "events"), "utf8").trimEnd().split("\n") : [];
  const start = (...args: string[]) => {
    const child = spawn(join(deploy, "pulserill.sh"), args, {
      env: {
        ...process.env,
        PATH: join(root, "bin") + delimiter + process.env.PATH,
        FAKE: root,
        NODE: process.execPath,
        OPERATOR: resolve("dist/src/operator.js"),
        SLOW_UP: slowUp,
      },
      stdio: ["ignore", "ignore", "pipe"],
      detached: true, // A process group of its own, to interrupt as a terminal does.
      timeout: 30000,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    return { child, done: once(child, "close").then(([code]) => ({ code, stderr })) };
  };
  // Waits for the script to get somewhere, or to end without.
  const reached = async (child: ChildProcess, there: () => boolean) => {
    while (child.exitCode === null && child.signalCode === null && !there()) await delay(20);
  };
  const backups = () => readdirSync(join(deploy, "backups"));
  return { ...f, root, deploy, events, start, reached, run: (...args: string[]) => start(...args).done, backups };
}

const linux = { skip: process.platform !== "linux" && "pulserill.sh needs a Linux host" };

test("pulserill.sh backup starts the collector again before it verifies the copy", linux, async () => {
  const f = deployment();
  try {
    const { code, stderr } = await f.run("backup");
    const [name] = f.backups();
    assert.deepEqual(f.events(), [
      "stop",
      "backup /backups --copy-only",
      "up",
      `complete /backups/unverified-${name}`,
    ]);
    assert.equal(code, 0, stderr);
    assert.ok(stderr.endsWith(`done: ${join(f.deploy, "backups", name)}\n`), stderr);
    assert.deepEqual(f.backups(), [name]);
    verifyBackup(join(f.deploy, "backups", name));
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh backup starts the collector again while ClickHouse is down", linux, async () => {
  const f = deployment();
  try {
    writeFileSync(join(f.root, "clickhouse-down"), "");
    writeFileSync(join(f.deploy, ".env"), "PULSERILL_IMAGE=pulserill:old\nCOMPOSE_FILE=compose.yaml:clickhouse.yaml\n");
    const { code, stderr } = await f.run("backup");
    assert.equal(code, 0, stderr);
    assert.deepEqual(f.events().slice(0, 3), ["stop", "backup /backups --copy-only", "up"]);
    assert.match(stderr, /NOTE: this backup has .* It does not have the traces, metrics and events in ClickHouse/);
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh backup --clickhouse writes an archive named like the backup", linux, async () => {
  const f = deployment();
  try {
    writeFileSync(join(f.deploy, ".env"), "PULSERILL_IMAGE=pulserill:old\nCOMPOSE_FILE=compose.yaml:clickhouse.yaml\n");
    const disk = (available: number) => writeFileSync(join(f.root, "bin", "df"),
      `#!/bin/sh\necho Filesystem\necho disk 1000 0 ${available} 0% /\n`, { mode: 0o700 });
    disk(250);
    const full = await f.run("backup", "--clickhouse");
    assert.equal(full.code, 1);
    assert.match(full.stderr, /a quarter of the disk must stay free[^]*is complete without it/);
    rmSync(join(f.deploy, "backups", f.backups()[0]), { recursive: true });
    disk(251);
    // A disk mounted there while ClickHouse runs is not where it writes.
    writeFileSync(join(f.root, "other-disk"), "");
    const hidden = await f.run("backup", "--clickhouse");
    assert.equal(hidden.code, 1);
    assert.match(hidden.stderr, /ClickHouse does not see the disk at/);
    assert.equal((await f.run("restore", join("backups", f.backups()[0]), "--clickhouse")).code, 1);
    rmSync(join(f.deploy, "backups", f.backups()[0]), { recursive: true });
    rmSync(join(f.root, "other-disk"));
    const { code, stderr } = await f.run("backup", "--clickhouse");
    assert.equal(code, 0, stderr);
    const [name] = f.backups();
    assert.deepEqual(f.events().slice(-2), [
      `BACKUP DATABASE pulserill TO File('/backups/partial-${name}.tar')`,
      `mv /backups/partial-${name}.tar /backups/${name}.tar`,
    ]);
    assert.ok(!/NOTE/.test(stderr), stderr);
  } finally {
    f.allocation.cleanup();
  }
});

test("the ClickHouse configuration files have no comment that stops the server", () => {
  for (const file of ["clickhouse-config.xml", "clickhouse-users.xml"])
    for (const [, comment] of readFileSync(join("deploy", file), "utf8").matchAll(/<!--([^]*?)-->/g))
      assert.doesNotMatch(comment, /--|-$/, file);
});

test("pulserill.sh backup accepts the complete backup of a release without --copy-only", linux, async () => {
  const f = deployment();
  try {
    writeFileSync(join(f.root, "old-release"), "");
    const { code, stderr } = await f.run("backup");
    assert.deepEqual(f.events(), ["stop", "backup /backups --copy-only", "up"]);
    assert.equal(code, 0, stderr);
    const [name] = f.backups();
    assert.ok(stderr.endsWith(`done: ${join(f.deploy, "backups", name)}\n`), stderr);
    verifyBackup(join(f.deploy, "backups", name));
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh backup reports a copy that fails its check and leaves the collector running", linux, async () => {
  const f = deployment();
  try {
    damage(join(f.data, "monitor.sqlite"));
    const { code, stderr } = await f.run("backup");
    assert.equal(code, 1);
    const [name] = f.backups();
    assert.match(name, /^unverified-pulserill-backup-/);
    assert.deepEqual(f.events(), ["stop", "backup /backups --copy-only", "up", `complete /backups/${name}`]);
    assert.match(stderr, /ERROR: Backup database/);
    assert.ok(stderr.includes(`NOT a backup: ${join(f.deploy, "backups", name)}`), stderr);
    assert.doesNotMatch(stderr, /done:/);
    assert.throws(() => verifyBackup(join(f.deploy, "backups", name)), /not a complete PulseRill backup/);
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh backup starts the collector again when the copy fails", linux, async () => {
  const f = deployment();
  try {
    mkdirSync(join(f.data, ".console-private", "unexpected"));
    const { code, stderr } = await f.run("backup");
    assert.equal(code, 1);
    assert.match(stderr, /Unexpected entry in \.console-private[^]*backup failed/);
    assert.deepEqual(f.events(), ["stop", "backup /backups --copy-only", "remove the copying container", "up"]);
    assert.deepEqual(f.backups(), []);
  } finally {
    f.allocation.cleanup();
  }
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  test(`pulserill.sh backup interrupted by ${signal} while it copies starts the collector again`, linux, async () => {
    const f = deployment();
    try {
      writeFileSync(join(f.root, "hang"), "");
      const { child, done } = f.start("backup");
      await f.reached(child, () => f.events().length >= 2);
      child.stderr.destroy(); // The terminal is gone too: nothing can be printed.
      process.kill(-child.pid!, signal);
      const { code } = await done;
      assert.deepEqual(f.events(), ["stop", "backup /backups --copy-only", "remove the copying container", "up"]);
      assert.equal(code, 1);
      assert.deepEqual(f.backups(), []);
    } finally {
      f.allocation.cleanup();
    }
  });

test("pulserill.sh backup interrupted while the collector stops waits for that before it starts it again", linux, async () => {
  const f = deployment();
  try {
    writeFileSync(join(f.root, "slow-stop"), "");
    const { child, done } = f.start("backup");
    await f.reached(child, () => f.events().length >= 1);
    process.kill(-child.pid!, "SIGINT");
    const { code, stderr } = await done;
    assert.deepEqual(f.events(), ["stopping", "remove the copying container", "stop", "up"]);
    assert.equal(code, 1);
    assert.doesNotMatch(stderr, /ERROR/);
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh backup interrupted again while it starts the collector still starts it", linux, async () => {
  const f = deployment();
  try {
    for (const name of ["hang", "slow-up"]) writeFileSync(join(f.root, name), "");
    const { child, done } = f.start("backup");
    await f.reached(child, () => f.events().length >= 2);
    process.kill(-child.pid!, "SIGINT");
    await f.reached(child, () => f.events().at(-1) === "starting");
    process.kill(-child.pid!, "SIGINT");
    rmSync(join(f.root, "slow-up"));
    const { code, stderr } = await done;
    assert.deepEqual(f.events(), [
      "stop",
      "backup /backups --copy-only",
      "remove the copying container",
      "starting",
      "up",
    ]);
    assert.equal(code, 1);
    assert.doesNotMatch(stderr, /ERROR/);
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh backup interrupted while the container is replaced says so and starts the collector afresh", linux, async () => {
  const f = deployment();
  try {
    writeFileSync(join(f.root, "replace"), "");
    const { child, done } = f.start("backup");
    await f.reached(child, () => f.events().at(-1) === "replacing");
    process.kill(-child.pid!, "SIGINT");
    const { code, stderr } = await done;
    assert.deepEqual(f.events(), [
      "stop",
      "backup /backups --copy-only",
      "replacing",
      "remove the copying container",
      "up fails",
      "remove the collector",
      "up",
    ]);
    assert.equal(code, 1);
    assert.match(stderr, /starting PulseRill again/);
    assert.doesNotMatch(stderr, /ERROR/);
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh install leaves the collector alone while a backup is still being verified", linux, async () => {
  const f = deployment();
  try {
    const { code, stderr } = await f.run("install");
    assert.equal(code, 0, stderr);
    assert.deepEqual(f.events(), ["up"]);
  } finally {
    f.allocation.cleanup();
  }
});

test("pulserill.sh update keeps the collector stopped until its backup is verified", linux, async () => {
  const f = deployment();
  try {
    damage(join(f.data, "monitor.sqlite"));
    const failed = await f.run("update", "pulserill:new");
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /ERROR: Backup database[^]*pre-update backup failed; nothing was changed/);
    assert.deepEqual(f.events(), ["stop", "backup /backups", "up"]);
    assert.match(readFileSync(join(f.deploy, ".env"), "utf8"), /^PULSERILL_IMAGE=pulserill:old$/m);
    assert.deepEqual(f.backups(), []);
  } finally {
    f.allocation.cleanup();
  }
  const g = deployment();
  try {
    const { code, stderr } = await g.run("update", "pulserill:new");
    assert.equal(code, 0, stderr);
    const [name] = g.backups();
    assert.deepEqual(g.events(), ["stop", "backup /backups", `verify /backups/${name}`, "up"]);
    assert.match(readFileSync(join(g.deploy, ".env"), "utf8"), /^PULSERILL_IMAGE=pulserill:new$/m);
  } finally {
    g.allocation.cleanup();
  }
});
