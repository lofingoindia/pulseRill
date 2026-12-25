// The schema 12 trace summary backfill on a large old database (#127): it
// commits in batches with its WAL truncated after each, gives exactly what the
// former single-transaction backfill gave, resumes after a crash or a full
// disk without losing or repeating work, and checks before schema 12 commits
// that the disk holds what it writes.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { fork } from "node:child_process";
import fs, { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { fixture } from "./fixture.js";
import {
  revertSchema12,
  revertSchema13,
  revertSchema14,
  revertSchema15,
  revertSchema16,
  revertSchema17,
  revertSchema18,
  revertSchema19,
} from "./schema-history.js";
import { Store } from "../src/store.js";
import { migrations } from "../src/migrations.js";
import {
  gapHeights,
  summarize,
  summaryBackfillBatch,
  traceSpans,
  writeSummary,
} from "../src/traces.js";

// Two full batches and part of a third, across apps and environments.
const traceCount = 2 * summaryBackfillBatch + 1000;
const scopes = [
  ["restaurant", "test"],
  ["restaurant", "prod"],
  ["shop", "test"],
] as const;
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

/**
 * A schema-11 database (what the release before schema 12 wrote) with
 * traceCount traces of one to four spans, some with missing parents.
 */
function oldDatabase() {
  // These tests set the free disk of the backfill alone.
  const f = fixture({ NODE_ENV: "test", HM_PRE_MIGRATION_SNAPSHOT: "0" });
  f.store.close();
  const db = new Database(f.store.filename);
  db.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13 + revertSchema12);
  const insert = db.prepare(
    "INSERT INTO spans(app,environment,service,instance,trace,id,parent,link,name,kind,start,duration,error,attributes,received,boundary,capture_reason,producer,job) VALUES(?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,'public','sampled',NULL,NULL)",
  );
  const now = Date.now();
  db.transaction(() => {
    for (let t = 0; t < traceCount; t++) {
      const [app, environment] = scopes[t % scopes.length];
      // Trace ids in an order unrelated to their start times.
      const trace = hex((t * 2654435761) >>> 0, 8) + hex(t, 24);
      const start = now - 3600000 + ((t * 7919) % 3600000);
      const spans = 1 + (t % 4);
      for (let s = 0; s < spans; s++) {
        // Every fifth trace lost its root: its top span waits for a parent.
        const parent = s ? hex(s, 16) : t % 5 === 0 ? hex(99, 16) : null;
        insert.run(
          app,
          environment,
          s % 2 ? "worker" : "api",
          "node-1",
          trace,
          hex(s + 1, 16),
          parent,
          s ? "db.query" : "GET /orders/:id",
          s ? "database" : "server",
          start + s,
          10 + (t % 90) - s,
          t % 13 === 0 && s === 0 ? "server_error" : null,
          JSON.stringify({ route: "/orders/:id", outcome: "success" }),
          start + 100,
        );
      }
    }
  })();
  db.close();
  return f;
}

/** The pre-#127 backfill: schema 12 and every summary in one transaction. */
function singleTransactionBackfill(filename: string) {
  const db = new Database(filename);
  const store = {
    one: (sql: string, ...params: unknown[]) => db.prepare(sql).get(...params),
    all: (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params),
    run: (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params),
  } as unknown as Store;
  db.transaction(() => {
    db.exec(migrations.find((m) => m.version === 12)!.sql);
    const keys = db
      .prepare("SELECT DISTINCT app,environment,trace FROM spans ORDER BY app,environment,trace")
      .all() as { app: string; environment: string; trace: string }[];
    for (const key of keys) {
      const spans = traceSpans(store, key, key.trace);
      writeSummary(store, key, key.trace, summarize(spans));
      for (const [parent, height] of gapHeights(new Map(spans.map((s) => [s.id, s.parent]))))
        db.prepare("INSERT INTO trace_gaps VALUES(?,?,?,?,?)").run(
          key.app,
          key.environment,
          key.trace,
          parent,
          height,
        );
    }
    db.pragma("user_version = 12");
  })();
  return db;
}

/** The summaries and missing-parent heights, as schema 12 defines them. */
function backfilled(db: Database.Database) {
  return {
    summaries: db
      .prepare(
        "SELECT app,environment,trace,start,finish,spans,errors,received,root,root_start,root_name,root_service,services,flags,facets FROM trace_summaries ORDER BY app,environment,trace",
      )
      .all(),
    gaps: db.prepare("SELECT * FROM trace_gaps ORDER BY app,environment,trace,parent").all(),
  };
}

/** The summary tables and their indexes, as created. */
function summarySchema(db: Database.Database) {
  return db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name IN ('trace_summaries','trace_gaps') ORDER BY type,name",
    )
    .all();
}

/** What the old release's backfill gives for the same database. */
function reference(filename: string) {
  const dir = mkdtempSync(join(tmpdir(), "summary-reference-"));
  try {
    copyFileSync(filename, join(dir, "monitor.sqlite"));
    const db = singleTransactionBackfill(join(dir, "monitor.sqlite"));
    try {
      return backfilled(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Built once: the old database and its reference result. Each test starts a
// fixture on a copy of it.
const template = oldDatabase();
const expected = reference(template.store.filename);
test.after(() => template.destroy());
function upgradeFixture() {
  const f = fixture({ NODE_ENV: "test", HM_PRE_MIGRATION_SNAPSHOT: "0" });
  f.store.close();
  copyFileSync(template.store.filename, f.store.filename);
  return { f, expected };
}

/** Records the summary count at every TRUNCATE checkpoint while installed. */
function watchCheckpoints() {
  const pragma = Database.prototype.pragma;
  const counts: number[] = [];
  Database.prototype.pragma = function (
    this: Database.Database,
    source: string,
    options?: Database.PragmaOptions,
  ) {
    if (source === "wal_checkpoint(TRUNCATE)")
      counts.push(
        (this.prepare("SELECT COUNT(*) AS n FROM trace_summaries").get() as { n: number }).n,
      );
    return pragma.call(this, source, options);
  };
  return { counts, restore: () => void (Database.prototype.pragma = pragma) };
}

function state(filename: string) {
  const db = new Database(filename, { readonly: true });
  try {
    return {
      version: db.pragma("user_version", { simple: true }),
      pending: db.prepare("SELECT value FROM metadata WHERE key='trace_summary_backfill'").get() !== undefined,
      summaries: (db.prepare("SELECT COUNT(*) AS n FROM trace_summaries").get() as { n: number }).n,
      spans: (db.prepare("SELECT COUNT(*) AS n FROM spans").get() as { n: number }).n,
      check: db.pragma("quick_check", { simple: true }),
    };
  } finally {
    db.close();
  }
}

/** The finished upgrade: latest schema, a fresh install's summary schema, the reference rows. */
function assertUpgraded(f: ReturnType<typeof fixture>, expected: ReturnType<typeof backfilled>) {
  const store = new Store(f.config);
  try {
    assert.equal(store.db.pragma("user_version", { simple: true }), migrations.at(-1)!.version);
    assert.equal(store.one("SELECT 1 FROM metadata WHERE key='trace_summary_backfill'"), undefined);
    assert.equal(store.db.pragma("quick_check", { simple: true }), "ok");
    assert.deepEqual(backfilled(store.db), expected);
    const fresh = fixture({ NODE_ENV: "test" });
    try {
      assert.deepEqual(summarySchema(store.db), summarySchema(fresh.store.db));
    } finally {
      fresh.destroy();
    }
  } finally {
    store.close();
  }
}

test("schema 12 backfills summaries in committed batches, each WAL truncated, with the single-transaction result", () => {
  const { f, expected } = upgradeFixture();
  const watch = watchCheckpoints();
  try {
    assert.equal(expected.summaries.length, traceCount);
    assert.ok(expected.gaps.length > traceCount / 10);
    const store = new Store(f.config);
    store.close();
    // Each batch and each summary index build committed on its own and
    // truncated the WAL before the next one started.
    assert.deepEqual(watch.counts, [
      summaryBackfillBatch,
      2 * summaryBackfillBatch,
      traceCount,
      traceCount,
      traceCount,
    ]);
    watch.restore();
    assertUpgraded(f, expected);
  } finally {
    watch.restore();
    f.destroy();
  }
});

test("a collector killed during the backfill resumes after the committed batch on restart", async () => {
  const { f, expected } = upgradeFixture();
  try {
    const messages: unknown[] = [];
    const child = fork(new URL("./backfill-crash-fixture.js", import.meta.url), [f.directory], {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    child.on("message", (message) => {
      messages.push(message);
      child.kill("SIGKILL");
    });
    const [, signal] = await once(child, "exit");
    assert.equal(signal, "SIGKILL");
    assert.deepEqual(messages, [], "killed before the migration finished");
    // The schema change and the first batch are committed (the batch still
    // in the WAL), the rest is marked pending.
    const killed = state(f.store.filename);
    assert.deepEqual(killed, {
      version: 12,
      pending: true,
      summaries: summaryBackfillBatch,
      spans: killed.spans,
      check: "ok",
    });
    assertUpgraded(f, expected);
  } finally {
    f.destroy();
  }
});

test("a full disk during a batch rolls that batch back, keeps the finished ones and resumes when space is back", () => {
  const { f, expected } = upgradeFixture();
  const pragma = Database.prototype.pragma;
  try {
    // After the first batch, the file may not grow: SQLite reports a full
    // disk (SQLITE_FULL) as soon as the second batch needs a new page.
    let checkpoints = 0;
    Database.prototype.pragma = function (
      this: Database.Database,
      source: string,
      options?: Database.PragmaOptions,
    ) {
      const result = pragma.call(this, source, options);
      if (source === "wal_checkpoint(TRUNCATE)" && ++checkpoints === 1) {
        pragma.call(this, "incremental_vacuum");
        pragma.call(this, `max_page_count = ${pragma.call(this, "page_count", { simple: true })}`);
      }
      return result;
    };
    let failure: Error | undefined;
    try {
      new Store(f.config).close();
    } catch (error) {
      failure = error as Error;
    } finally {
      Database.prototype.pragma = pragma;
    }
    assert.ok(failure, "the backfill stopped");
    assert.equal((failure.cause as { code?: string }).code, "SQLITE_FULL");
    assert.match(
      failure.message,
      new RegExp(
        `^Schema migration 12 needs about \\d+ MiB of free disk to finish the trace summaries \\(${summaryBackfillBatch} of ${traceCount} traces done\\), keeping HM_DISK_HEADROOM_MB \\(0 MiB\\) free; free at least \\d+ MiB and start again\\. The finished work is kept and the upgrade continues where it stopped$`,
      ),
    );
    assert.doesNotMatch(failure.message, /lower HM_DISK_HEADROOM_MB/);
    // The failed batch left nothing behind, not even WAL.
    assert.equal(
      existsSync(f.store.filename + "-wal") ? statSync(f.store.filename + "-wal").size : 0,
      0,
    );
    const stopped = state(f.store.filename);
    assert.deepEqual(stopped, {
      version: 12,
      pending: true,
      summaries: summaryBackfillBatch,
      spans: stopped.spans,
      check: "ok",
    });
    assertUpgraded(f, expected);
  } finally {
    Database.prototype.pragma = pragma;
    f.destroy();
  }
});

test("a disk that fills during a batch the projection allowed asks for at least the disk that was free before it (#127)", () => {
  const { f } = upgradeFixture();
  const pragma = Database.prototype.pragma;
  const statfs = fs.statfsSync;
  try {
    // The volume reports 64 MiB free, plenty by the projection; the second
    // batch then fills the disk anyway (a batch heavier than measured, or
    // another writer), so the projection alone says the space is there.
    fs.statfsSync = ((path: string) => ({
      ...statfs(path),
      bavail: (64 * 1048576) / 4096,
      bsize: 4096,
    })) as typeof fs.statfsSync;
    syncBuiltinESMExports();
    let checkpoints = 0;
    Database.prototype.pragma = function (
      this: Database.Database,
      source: string,
      options?: Database.PragmaOptions,
    ) {
      const result = pragma.call(this, source, options);
      if (source === "wal_checkpoint(TRUNCATE)" && ++checkpoints === 1) {
        pragma.call(this, "incremental_vacuum");
        pragma.call(this, `max_page_count = ${pragma.call(this, "page_count", { simple: true })}`);
      }
      return result;
    };
    let failure: Error | undefined;
    try {
      new Store(f.config).close();
    } catch (error) {
      failure = error as Error;
    } finally {
      Database.prototype.pragma = pragma;
    }
    assert.equal((failure?.cause as { code?: string } | undefined)?.code, "SQLITE_FULL");
    const asked = Number(/free at least (\d+) MiB/.exec(failure!.message)?.[1]);
    assert.ok(asked >= 64, `asked for ${asked} MiB`);
  } finally {
    Database.prototype.pragma = pragma;
    fs.statfsSync = statfs;
    syncBuiltinESMExports();
    f.destroy();
  }
});

/**
 * A schema-11 database whose traces have many spans: 60 spans of one service
 * with 300-byte attributes, or 20 spans across 20 services with distinct
 * labels and some missing parents (summaries of a few KiB each).
 */
function multiSpanDatabase(shape: "one service" | "many services", traces: number) {
  const f = fixture({ NODE_ENV: "test", HM_PRE_MIGRATION_SNAPSHOT: "0" });
  f.store.close();
  const db = new Database(f.store.filename);
  db.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13 + revertSchema12);
  const insert = db.prepare(
    "INSERT INTO spans(app,environment,service,instance,trace,id,parent,link,name,kind,start,duration,error,attributes,received,boundary,capture_reason,producer,job) VALUES('restaurant','test',?,?,?,?,?,NULL,?,'server',?,5,NULL,?,?,'public','sampled',NULL,NULL)",
  );
  const now = Date.now();
  const wide = (text: string, width: number) => text.padEnd(width, "-");
  db.transaction(() => {
    for (let t = 0; t < traces; t++) {
      const trace = hex((t * 2654435761) >>> 0, 8) + hex(t, 24);
      if (shape === "one service")
        for (let s = 0; s < 60; s++)
          insert.run("api", "node-1", trace, hex(s + 1, 16), s ? hex(s, 16) : null, "q", now - 1000 + s, JSON.stringify({ route: "/x", pad: "y".repeat(300) }), now);
      else
        for (let s = 0; s < 20; s++)
          insert.run(
            wide(`service-${s}`, 24),
            wide(`instance-${s % 5}`, 20),
            trace,
            hex(s + 1, 16),
            s === 0 ? null : s % 7 === 0 ? hex(900 + s, 16) : hex(s, 16),
            wide(`operation ${s}`, 40),
            now - 1000 + s,
            JSON.stringify({
              route: wide(`/api/v1/resource/${s}`, 30),
              method: s % 2 ? "GET" : "POST",
              operation: wide(`op-${s}`, 20),
              dependency: wide(`dep-${s % 4}`, 16),
              outcome: "success",
            }),
            now,
          );
    }
  })();
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  return f;
}

for (const shape of ["one service", "many services"] as const)
  test(`the schema 12 disk check counts what the upgrade writes, not the stored spans: ${shape} (#127)`, () => {
    const f = multiSpanDatabase(shape, 4000);
    try {
      // No volume has this much headroom: the check refuses and names its
      // estimate, before schema 12 commits.
      let message = "";
      assert.throws(
        () => new Store({ ...f.config, diskHeadroomBytes: 2 ** 52 }),
        (error: Error) => ((message = error.message), true),
      );
      const kept = new Database(f.store.filename, { readonly: true });
      assert.equal(kept.pragma("user_version", { simple: true }), 11);
      kept.close();
      const need = Number(/needs about (\d+) MiB/.exec(message)![1]) * 1048576;
      new Store(f.config).close();
      // What the backfill wrote (the summary and missing-parent tables with
      // their indexes) and the schema 13 span parent index after it.
      const db = new Database(f.store.filename, { readonly: true });
      const written = (
        db
          .prepare(
            "SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name IN ('trace_summaries','sqlite_autoindex_trace_summaries_1','trace_summaries_list','trace_summaries_expiry','trace_gaps','spans_parent')",
          )
          .get() as { bytes: number }
      ).bytes;
      const database = statSync(f.store.filename).size;
      db.close();
      // It holds the schema 13 reserve (160 bytes per span), which schema 13
      // checks again: refused only there, the database would be left at
      // schema 12.
      const spans = (shape === "one service" ? 60 : 20) * 4000;
      assert.ok(need >= spans * 160, `needs ${need} bytes for ${spans} spans`);
      // It covers what was written and stays within a small factor of it (it
      // adds the WAL of a step). Counting span bytes, it asked for a multiple
      // of the whole database.
      assert.ok(
        need >= written && need <= 4 * written + 4 * 1048576,
        `needs ${need} bytes for ${written} written (database ${database} bytes)`,
      );
      assert.match(
        message,
        /^Schema migration 12 needs about \d+ MiB of free disk for the trace summaries and the span parent index \(schema 13\), keeping HM_DISK_HEADROOM_MB \(\d+ MiB\) free; free at least \d+ MiB and start again \(this migration wrote nothing\)$/,
      );
    } finally {
      f.destroy();
    }
  });

/**
 * A schema-11 database of `traces` single-span traces, ids in key order,
 * whose `heavy` traces have `heavySpans` spans each, every one below its own
 * missing parent and, with `ownServices`, of its own 250-character service.
 */
function skewedDatabase(
  traces: number,
  heavy: (t: number) => boolean,
  heavySpans: number,
  ownServices = false,
) {
  const f = fixture({ NODE_ENV: "test", HM_PRE_MIGRATION_SNAPSHOT: "0" });
  f.store.close();
  const db = new Database(f.store.filename);
  db.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13 + revertSchema12);
  const insert = db.prepare(
    "INSERT INTO spans(app,environment,service,instance,trace,id,parent,link,name,kind,start,duration,error,attributes,received,boundary,capture_reason,producer,job) VALUES('restaurant','test',?,'node-1',?,?,?,NULL,'q','server',?,5,NULL,'{}',?,'public','sampled',NULL,NULL)",
  );
  const now = Date.now();
  db.transaction(() => {
    for (let t = 0; t < traces; t++)
      for (let s = 0; s < (heavy(t) ? heavySpans : 1); s++)
        insert.run(
          ownServices && heavy(t) ? `service-${hex(s, 8)}`.padEnd(250, "-") : "api",
          hex(t, 32),
          hex(s + 1, 16),
          s ? hex(1e9 + s, 16) : null,
          now - 1000 + s,
          now,
        );
  })();
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  return f;
}

test("heavy traces in the first batch, missed by the estimate's sample, do not stop the backfill when the traces left fit (#127)", () => {
  // 100,000 traces; the first 20 (keys the sample skips) have 10,000 spans
  // and missing parents each, about 20 MiB of summaries and gaps.
  const traces = 100000;
  const f = skewedDatabase(traces, (t) => t < 20, 10000);
  const statfs = fs.statfsSync;
  try {
    // An 80 MiB disk: the check before schema 12 asks for less than 60 MiB.
    // After the first batch, its measured bytes per trace projected onto
    // the 80,000 light traces left ask for about 106 MiB, so the backfill
    // stopped there although a restart (a new sample) finished it.
    fs.statfsSync = ((path: string) => ({
      ...statfs(path),
      bavail: (80 * 1048576) / 4096,
      bsize: 4096,
    })) as typeof fs.statfsSync;
    syncBuiltinESMExports();
    new Store(f.config).close();
    const done = state(f.store.filename);
    assert.deepEqual(done, {
      version: migrations.at(-1)!.version,
      pending: false,
      summaries: traces,
      spans: done.spans,
      check: "ok",
    });
  } finally {
    fs.statfsSync = statfs;
    syncBuiltinESMExports();
    f.destroy();
  }
});

test("a full disk while the backfill gives back the WAL of its new sample stops it with how much to free (#127)", () => {
  const traces = 100000;
  const f = skewedDatabase(traces, (t) => t < 20, 10000);
  const statfs = fs.statfsSync;
  const pragma = Database.prototype.pragma;
  try {
    // The 80 MiB disk of the test above: after the first batch the measured
    // projection does not fit, and the checkpoint after the new sample of the
    // traces left meets a full disk.
    fs.statfsSync = ((path: string) => ({
      ...statfs(path),
      bavail: (80 * 1048576) / 4096,
      bsize: 4096,
    })) as typeof fs.statfsSync;
    syncBuiltinESMExports();
    // The first checkpoint follows the first batch, the second the sample.
    let checkpoints = 0;
    Database.prototype.pragma = function (
      this: Database.Database,
      source: string,
      options?: Database.PragmaOptions,
    ) {
      if (source === "wal_checkpoint(TRUNCATE)" && ++checkpoints === 2)
        throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      return pragma.call(this, source, options);
    };
    let failure: Error | undefined;
    try {
      new Store(f.config).close();
    } catch (error) {
      failure = error as Error;
    } finally {
      Database.prototype.pragma = pragma;
    }
    // It stops before the second batch, at the measured rate.
    assert.match(
      String(failure),
      new RegExp(
        `^ExpectedError: Schema migration 12 needs about \\d+ MiB of free disk to finish the trace summaries \\(${summaryBackfillBatch} of ${traces} traces done\\), keeping HM_DISK_HEADROOM_MB \\(0 MiB\\) free; free at least [1-9]\\d* MiB and start again\\.`,
      ),
    );
  } finally {
    Database.prototype.pragma = pragma;
    fs.statfsSync = statfs;
    syncBuiltinESMExports();
    f.destroy();
  }
});

/** The bytes of the database, its WAL and shared memory file. */
const databaseBytes = (filename: string) =>
  ["", "-wal", "-shm"].reduce(
    (sum, suffix) =>
      sum + (existsSync(filename + suffix) ? statSync(filename + suffix).size : 0),
    0,
  );

test("heavy traces in the next batch, missed by a new sample of the traces left, still count at the measured rate: the backfill stops before that batch instead of filling the disk at its checkpoint (#127)", () => {
  // 80,000 traces; ten in the second batch and ten in the third, between the
  // keys the estimate and the later sample pick, have 10,000 spans of their
  // own services, each below a missing parent.
  const traces = 4 * summaryBackfillBatch;
  const f = skewedDatabase(
    traces,
    (t) =>
      [1, 2].includes(Math.floor(t / summaryBackfillBatch)) &&
      t % summaryBackfillBatch >= 1 &&
      t % summaryBackfillBatch <= 10,
    10000,
    true,
  );
  const statfs = fs.statfsSync;
  const pragma = Database.prototype.pragma;
  try {
    // A disk of `capacity` bytes, which the database files fill.
    let capacity = 2 ** 40,
      peak = 0;
    fs.statfsSync = ((path: string) => ({
      ...statfs(path),
      bavail: Math.max(0, Math.floor((capacity - databaseBytes(f.store.filename)) / 4096)),
      bsize: 4096,
    })) as typeof fs.statfsSync;
    syncBuiltinESMExports();
    // The most the files hold: during a TRUNCATE checkpoint the WAL still
    // holds the step that the database file now also holds.
    Database.prototype.pragma = function (
      this: Database.Database,
      source: string,
      options?: Database.PragmaOptions,
    ) {
      const before = databaseBytes(f.store.filename),
        wal = existsSync(f.store.filename + "-wal") ? statSync(f.store.filename + "-wal").size : 0;
      const result = pragma.call(this, source, options);
      if (source === "wal_checkpoint(TRUNCATE)") {
        peak = Math.max(peak, before, databaseBytes(f.store.filename) + wal);
        // The first start: the disk is full after the first batch.
        if (capacity === 2 ** 40) capacity = databaseBytes(f.store.filename);
      }
      return result;
    };
    const start = () => {
      try {
        new Store(f.config).close();
      } catch (error) {
        return error as Error;
      }
    };
    assert.match(String(start()), /\(20000 of 80000 traces done\)/);
    // The next start has 80 MiB free. The second batch takes about 25 MiB in
    // the database file and as much in the WAL until its checkpoint; the
    // sample of the traces left then sees only light traces, but the third
    // batch takes as much again. Counted at the sample's rate, it filled the
    // disk at its checkpoint.
    capacity = databaseBytes(f.store.filename) + 80 * 1048576;
    peak = 0;
    const failure = start();
    assert.ok(
      peak <= capacity,
      `the files reached ${((peak - capacity) / 1048576).toFixed(1)} MiB past a full disk`,
    );
    assert.match(
      String(failure),
      /\(40000 of 80000 traces done\), keeping HM_DISK_HEADROOM_MB \(0 MiB\) free; free at least [1-9]\d* MiB and start again/,
    );
    assert.equal((failure!.cause as { code?: string } | undefined)?.code, undefined);
    // With the disk freed, the next start finishes.
    capacity = 2 ** 41;
    assert.equal(start(), undefined);
    const done = state(f.store.filename);
    assert.deepEqual(done, {
      version: migrations.at(-1)!.version,
      pending: false,
      summaries: traces,
      spans: done.spans,
      check: "ok",
    });
  } finally {
    Database.prototype.pragma = pragma;
    fs.statfsSync = statfs;
    syncBuiltinESMExports();
    f.destroy();
  }
});

for (const disk of ["full", "reported free"] as const)
  test(`a disk too full for the estimate's sample stops start-up at schema 11, saying the estimate is not known: ${disk} (#127)`, () => {
    const { f, expected } = upgradeFixture();
    const prepare = Database.prototype.prepare;
    const statfs = fs.statfsSync;
    try {
      // When the sample's trace query is prepared, inside the schema 12
      // transaction, the file may no longer grow: writing the sample's
      // summaries meets a full disk (SQLITE_FULL). The volume then reports
      // no free space or, as with a quota, plenty.
      Database.prototype.prepare = function (this: Database.Database, source: string) {
        if (source.includes("row_number() OVER")) {
          this.pragma("incremental_vacuum");
          this.pragma(`max_page_count = ${this.pragma("page_count", { simple: true })}`);
          if (disk === "full") {
            fs.statfsSync = ((path: string) => ({
              ...statfs(path),
              bavail: 0,
              bsize: 4096,
            })) as typeof fs.statfsSync;
            syncBuiltinESMExports();
          }
        }
        return prepare.call(this, source);
      } as typeof prepare;
      let failure: Error | undefined;
      try {
        new Store(f.config).close();
      } catch (error) {
        failure = error as Error;
      } finally {
        Database.prototype.prepare = prepare;
        fs.statfsSync = statfs;
        syncBuiltinESMExports();
      }
      assert.ok(failure, "start-up stopped");
      assert.equal((failure.cause as { code?: string }).code, "SQLITE_FULL");
      const opening =
        "^Schema migration 12 could not estimate the free disk for the trace summaries and the span parent index \\(schema 13\\): the disk filled while it wrote a sample of the summaries, rolled back\\. ";
      const closing = "; the next start estimates again \\(this migration wrote nothing\\)$";
      if (disk === "full") {
        // At least the schema 13 reserve (160 bytes per span), the least the
        // full check asks for, and the headroom; it says it may be more.
        const [, reserve, least] = new RegExp(
          `${opening}They need more than (\\d+) MiB, keeping HM_DISK_HEADROOM_MB \\(0 MiB\\) free; free at least (\\d+) MiB, likely more, and start again${closing}`,
        ).exec(failure.message)!;
        assert.equal(least, reserve);
        const db = new Database(f.store.filename, { readonly: true });
        const { spans } = db.prepare("SELECT COUNT(*) AS spans FROM spans").get() as {
          spans: number;
        };
        db.close();
        assert.ok(Number(reserve) * 1048576 >= 160 * spans);
      } else
        assert.match(
          failure.message,
          new RegExp(
            `${opening}The volume reports \\d+ MiB free; check for a disk quota or another process filling it, free more disk and start again${closing}`,
          ),
        );
      const kept = new Database(f.store.filename, { readonly: true });
      try {
        assert.equal(kept.pragma("user_version", { simple: true }), 11);
        assert.equal(
          kept.prepare("SELECT 1 FROM sqlite_schema WHERE name='trace_summaries'").get(),
          undefined,
        );
        assert.equal(kept.pragma("quick_check", { simple: true }), "ok");
      } finally {
        kept.close();
      }
      assertUpgraded(f, expected);
    } finally {
      Database.prototype.prepare = prepare;
      fs.statfsSync = statfs;
      syncBuiltinESMExports();
      f.destroy();
    }
  });
