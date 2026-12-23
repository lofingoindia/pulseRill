import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrations } from "../src/migrations.js";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";

test("an owner row from before the directory lock never blocks the upgrade, even when its PID is alive", () => {
  const prefix = resolve(tmpdir(), "monitor-old-owner-");
  const directory = mkdtempSync(prefix);
  try {
    const db = new Database(join(directory, "monitor.sqlite"));
    for (const migration of migrations.filter((item) => item.version <= 2))
      db.exec(migration.sql);
    db.pragma("user_version = 2");
    db.pragma("journal_mode = WAL");
    // A container that was killed as PID 1 restarts as PID 1.
    db.prepare("INSERT INTO collector_owner VALUES(1,?,?)").run(
      process.pid,
      "unclean-v1-collector",
    );
    db.close();
    const store = new Store(configuration({ HM_DATA_DIR: directory }));
    try {
      assert.equal(
        store.db.pragma("user_version", { simple: true }),
        migrations.at(-1)!.version,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("V1 WAL schema upgrades additively and keeps historical spans and metric math", () => {
  const prefix = resolve(tmpdir(), "monitor-migration-");
  const directory = mkdtempSync(prefix);
  const db = new Database(join(directory, "monitor.sqlite"));
  const trace = "a".repeat(32);
  let store: Store | undefined;
  try {
    for (const migration of migrations.filter(
      (migration) => migration.version <= 2,
    ))
      db.exec(migration.sql);
    db.pragma("user_version = 2");
    const at = Math.floor(Date.now() / 60000) * 60000;
    const legacyBuckets = [0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const insert = db.prepare(
      "INSERT INTO rollups VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    insert.run(
      "restaurant",
      "test",
      "api",
      "old-instance",
      "http.requests",
      "{}",
      60000,
      at,
      7,
      0,
      0,
      "[]",
      at,
      at,
    );
    insert.run(
      "restaurant",
      "test",
      "api",
      "old-instance",
      "http.duration",
      "{}",
      60000,
      at,
      0,
      3,
      60,
      JSON.stringify(legacyBuckets),
      at,
      at,
    );
    db.prepare("INSERT INTO spans VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      "restaurant",
      "test",
      "api",
      "old-instance",
      trace,
      "b".repeat(16),
      null,
      null,
      "http.request",
      "server",
      Date.now(),
      25,
      null,
      "{}",
      Date.now(),
    );
    db.close();
    store = new Store(
      configuration({ HM_DATA_DIR: directory, HM_DISK_HEADROOM_MB: "0" }),
    );
    assert.equal(
      store.db.pragma("user_version", { simple: true }),
      migrations.at(-1)!.version,
    );
    const history = store.traces(
      { app: "restaurant", environment: "test" },
      trace,
    );
    assert.equal(history.spans.length, 1);
    assert.equal(history.spans[0].boundary, "legacy");
    assert.equal(history.spans[0].captureReason, "legacy");
    assert.equal(history.spans[0].producerLink, null);
    assert.equal(history.spans[0].job, null);
    assert.equal(history.coverage, "retained_only");
    assert.equal(history.spans[0].duration, 25);
    const points = store.metrics({
      app: "restaurant",
      environment: "test",
      service: "api",
      from: at,
      to: at + 60000,
      resolution: 60000,
      limit: 10,
    });
    assert.equal(
      points.find((point) => point.metric === "http.requests")!.value,
      7,
    );
    const latency = points.find((point) => point.metric === "http.duration")!;
    assert.equal(latency.count, 3);
    assert.equal(latency.sum, 60);
    assert.deepEqual(latency.buckets, legacyBuckets);
    assert.equal(store.db.pragma("quick_check", { simple: true }), "ok");
  } finally {
    store?.close();
    if (db.open) db.close();
    if (!resolve(directory).startsWith(prefix))
      throw Error("Unsafe migration fixture cleanup");
    rmSync(directory, { recursive: true, force: true });
  }
});
