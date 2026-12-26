// Startup of a large database (#126, #199, #202): schema migration and the
// integrity check are reported phases with their own bound, not part of the
// fixed initialisation budget, and the full check runs only after an unclean
// shutdown.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { fork } from "node:child_process";
import { createServer } from "node:net";
import { openSync, writeSync, closeSync } from "node:fs";
import Database from "better-sqlite3";
import { fixture } from "./fixture.js";
import {
  revertSchema13,
  revertSchema14,
  revertSchema15,
  revertSchema16,
  revertSchema17,
  revertSchema18,
  revertSchema19,
} from "./schema-history.js";
import { Store, type StartupWork } from "../src/store.js";
import { migrations } from "../src/migrations.js";
import {
  awaitStorageStartup,
  createStorageRuntime,
} from "../src/storage-runtime.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function startup(limits: { initMs: number; workMs: number; heartbeatMs: number }) {
  const worker = new EventEmitter();
  const lines: { level: string; fields: Record<string, unknown>; message: string }[] = [];
  const phases: string[] = [];
  const at = Date.now();
  const result = awaitStorageStartup(worker, limits, {
    log: {
      info: (fields, message) =>
        lines.push({ level: "info", fields: fields as Record<string, unknown>, message }),
      error: (fields, message) =>
        lines.push({ level: "error", fields: fields as Record<string, unknown>, message }),
    },
    phase: (phase) => phases.push(phase),
    progress: () => ({ databaseBytes: 100, walBytes: 7 }),
  });
  const settled = result.then(
    (port) => ({ port, ms: Date.now() - at }),
    (error: Error) => ({ error, ms: Date.now() - at }),
  );
  const post = (message: { startup?: StartupWork; ready?: boolean; port?: number }) =>
    worker.emit("message", message);
  return { worker, lines, phases, settled, post };
}

test("a slow migration and integrity check run past the initialisation budget without tripping it, with progress logged", async () => {
  const run = startup({ initMs: 200, workMs: 5000, heartbeatMs: 100 });
  await sleep(50);
  run.post({ startup: { phase: "migrating", from: 12, to: 13 } });
  await sleep(700); // 3.5 x the initialisation budget
  run.post({ startup: { phase: "checking" } });
  await sleep(400);
  run.post({ startup: { phase: "done" } });
  await sleep(50);
  run.post({ ready: true, port: 4321 });
  const outcome = await run.settled;
  assert.deepEqual(outcome, { port: 4321, ms: outcome.ms });
  assert.deepEqual(run.phases, ["migrating", "checking", "initializing"]);
  const messages = run.lines.map((line) => line.message);
  assert.ok(
    messages.includes(
      "migrating schema 12 -> 13; this can take a few minutes on a large database",
    ),
    messages.join("\n"),
  );
  assert.ok(
    messages.includes(
      "checking database integrity after an unclean shutdown; this can take a few minutes on a large database",
    ),
  );
  const progress = run.lines.filter(
    (line) => line.fields.event === "storage_startup_work_progress",
  );
  assert.ok(progress.length >= 7, messages.join("\n"));
  assert.deepEqual(
    [progress[0].fields.databaseBytes, progress[0].fields.walBytes],
    [100, 7],
  );
  assert.match(messages.join("\n"), /schema migration 12 -> 13 still running \(0\.\d s\)/);
  const done = run.lines.filter((line) => line.fields.event === "storage_startup_work_done");
  assert.deepEqual(
    done.map((line) => line.fields.phase),
    ["migrating", "checking"],
  );
  assert.ok((done[0].fields.durationS as number) >= 0.6, JSON.stringify(done));
  assert.match(done[0].message, /^schema migration 12 -> 13 finished in \d+(\.\d)? s$/);
  assert.match(done[1].message, /^integrity check finished in \d+(\.\d)? s$/);
  assert.ok(!run.lines.some((line) => line.level === "error"));
});

test("a hung migration fails at the startup work bound, and initialisation keeps its own budget around it", async () => {
  // Hung: the work bound ends it, with a message naming the setting.
  const hung = startup({ initMs: 200, workMs: 400, heartbeatMs: 1000 });
  hung.post({ startup: { phase: "migrating", from: 12, to: 13 } });
  const failed = await hung.settled;
  assert.ok("error" in failed);
  assert.equal(failed.error.message, "storage_startup_timeout");
  assert.ok(failed.ms >= 390 && failed.ms < 1000, String(failed.ms));
  const error = hung.lines.find((line) => line.level === "error")!;
  assert.equal(error.fields.event, "storage_startup_work_timeout");
  // A migration commits in steps (#127): only the step in progress is undone.
  assert.match(
    error.message,
    /^schema migration 12 -> 13 did not finish within HM_STORAGE_STARTUP_TIMEOUT_S \(0\.4 s\); it was stopped and the step in progress was rolled back; finished steps are kept and the next start continues\. Raise the limit for a very large database on a slow disk$/,
  );

  // The bound covers all startup work together: a check after a migration
  // gets only what is left.
  const total = startup({ initMs: 200, workMs: 400, heartbeatMs: 1000 });
  total.post({ startup: { phase: "migrating", from: 12, to: 13 } });
  await sleep(250);
  total.post({ startup: { phase: "checking" } });
  const late = await total.settled;
  assert.ok("error" in late);
  assert.ok(late.ms >= 390 && late.ms < 700, String(late.ms));
  // The integrity check writes nothing.
  assert.match(
    total.lines.find((line) => line.level === "error")!.message,
    /^integrity check did not finish within HM_STORAGE_STARTUP_TIMEOUT_S \(0\.4 s\); it was stopped and the database is unchanged\./,
  );

  // Initialisation before and after the work shares its 200 ms budget.
  const init = startup({ initMs: 200, workMs: 5000, heartbeatMs: 1000 });
  await sleep(120);
  init.post({ startup: { phase: "migrating", from: 12, to: 13 } });
  await sleep(300);
  init.post({ startup: { phase: "done" } });
  const stalled = await init.settled;
  assert.ok("error" in stalled);
  assert.equal(stalled.error.message, "storage_startup_timeout");
  assert.ok(stalled.ms >= 490 && stalled.ms < 800, String(stalled.ms));

  // So does one that dies copying the database before it: no step ran.
  const copying = startup({ initMs: 200, workMs: 5000, heartbeatMs: 1000 });
  copying.post({ startup: { phase: "copying", from: 12, to: 13 } });
  copying.worker.emit("exit", 1);
  assert.ok("error" in (await copying.settled));
  assert.deepEqual(copying.phases, ["migrating"]);
  assert.match(
    copying.lines.find((line) => line.level === "error")!.message,
    /^copy of the database before schema migration 12 -> 13 failed after \d+(\.\d)? s; the database is unchanged$/,
  );

  // A worker that dies while migrating fails at once and says what is kept.
  const crash = startup({ initMs: 200, workMs: 5000, heartbeatMs: 1000 });
  crash.post({ startup: { phase: "migrating", from: 12, to: 13 } });
  await sleep(30);
  crash.worker.emit("exit", 1);
  const died = await crash.settled;
  assert.ok("error" in died);
  assert.equal(died.error.message, "storage_startup_failed");
  assert.ok(died.ms < 200);
  assert.match(
    crash.lines.find((line) => line.level === "error")!.message,
    /^schema migration 12 -> 13 failed after \d+(\.\d)? s; the step in progress was rolled back; finished steps are kept and the next start continues$/,
  );
});

/** Counts PRAGMA quick_check calls on every connection while installed. */
function countQuickChecks() {
  const pragma = Database.prototype.pragma;
  let calls = 0;
  Database.prototype.pragma = function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
    if (/quick_check/i.test(source)) calls++;
    return pragma.call(this, source, options);
  };
  return {
    calls: () => calls,
    restore: () => void (Database.prototype.pragma = pragma),
  };
}

test("the full integrity check runs only after an unclean shutdown, and a damaged file is refused unchanged", async () => {
  const f = fixture();
  const counter = countQuickChecks();
  try {
    f.store.close();
    const open = () => {
      const work: StartupWork[] = [];
      const store = new Store(f.config, (item) => work.push(item));
      return { store, work };
    };
    // After a graceful close: no full check.
    let opened = open();
    assert.equal(counter.calls(), 0);
    assert.deepEqual(opened.work, [{ phase: "done" }]);
    opened.store.close();

    // A real crash: the owner is killed while it holds the database.
    const child = fork(new URL("./crash-fixture.js", import.meta.url), [f.directory], {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const [message] = await once(child, "message");
    assert.equal(message, "committed");
    child.kill("SIGKILL");
    await once(child, "exit");
    opened = open();
    assert.equal(counter.calls(), 1);
    assert.deepEqual(opened.work, [{ phase: "checking" }, { phase: "done" }]);
    opened.store.close();
    // Its own graceful close makes the next start skip the check again.
    opened = open();
    assert.equal(counter.calls(), 1);
    opened.store.close();

    // Damage an index page, then leave the footprint of a crashed owner.
    const raw = new Database(f.store.filename);
    const { rootpage } = raw
      .prepare("SELECT rootpage FROM sqlite_schema WHERE name='rollups_query'")
      .get() as { rootpage: number };
    const pageSize = raw.pragma("page_size", { simple: true }) as number;
    raw.prepare("INSERT INTO collector_owner VALUES(1,?,?)").run(2147483647, "lock:crashed");
    raw.close();
    const fd = openSync(f.store.filename, "r+");
    writeSync(fd, Buffer.alloc(8, 0xff), 0, 8, (rootpage - 1) * pageSize);
    closeSync(fd);
    assert.throws(() => open(), /SQLite integrity check failed; preserve files and restore a verified backup/);
    assert.equal(counter.calls(), 2);
    // Nothing was written: the crashed owner's row is still the one there.
    const check = new Database(f.store.filename, { readonly: true });
    try {
      assert.deepEqual(check.prepare("SELECT pid, boot FROM collector_owner").all(), [
        { pid: 2147483647, boot: "lock:crashed" },
      ]);
    } finally {
      check.close();
    }
  } finally {
    counter.restore();
    f.destroy();
  }
});

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, "close");
  return port;
}

test("the public listener reports a slow migration while it runs, then the runtime serves the migrated database", async () => {
  const f = fixture();
  try {
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13);
    old.close();
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const starting = createStorageRuntime({
      config: f.config,
      timers: false,
      background: false,
      listen: { host: "127.0.0.1", port },
      mount: {
        module: new URL("./slow-migration-mount.js", import.meta.url).href,
        options: {},
      },
    });
    let started = false;
    starting.then(
      () => (started = true),
      () => (started = true),
    );
    const seen = new Set<string>();
    const answer = async (path: string) => {
      try {
        const response = await fetch(base + path);
        return `${path} ${response.status} ${response.headers.get("retry-after") ?? "-"} ${await response.text()}`;
      } catch {
        return `${path} refused`;
      }
    };
    while (!started) {
      for (const path of ["/readyz", "/healthz", "/v1/apps"])
        seen.add(await answer(path));
      await sleep(50);
    }
    const runtime = await starting;
    try {
      assert.ok(seen.has('/readyz 503 - {"status":"starting","phase":"migrating"}'), [...seen].join("\n"));
      assert.ok(seen.has('/healthz 200 - {"status":"starting"}'), [...seen].join("\n"));
      assert.ok(seen.has('/v1/apps 503 5 {"error":"storage_starting"}'), [...seen].join("\n"));
      assert.equal(await answer("/readyz"), '/readyz 200 - {"status":"ready"}');
      assert.equal(await answer("/healthz"), '/healthz 200 - {"status":"alive"}');
      const read = await fetch(base + "/v1/apps", {
        headers: { authorization: "Bearer " + f.read.token },
      });
      assert.equal(read.status, 200);
    } finally {
      await runtime.close();
    }
    const check = new Database(f.store.filename, { readonly: true });
    try {
      assert.equal(
        check.pragma("user_version", { simple: true }),
        migrations.at(-1)!.version,
      );
    } finally {
      check.close();
    }
  } finally {
    f.destroy();
  }
});
