import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { fixture } from "./fixture.js";
import { Store } from "../src/store.js";

// Simulates SIGKILL/OOM/power loss: connections vanish without close(), so the
// owner row stays behind with a PID that is alive again after a restart.
function crash(store: Store) {
  store.db.close();
  (store as unknown as { lock: { close(): void } }).lock.close();
}

test("a lock-era owner left by an unclean stop never blocks restart, even when its PID is alive", () => {
  const f = fixture();
  try {
    crash(f.store);
    for (const pid of [process.pid, 1]) {
      // Containers restart as PID 1, and PID 1 is always alive.
      const raw = new Store(f.config);
      raw.run("UPDATE collector_owner SET pid=?", pid);
      crash(raw);
      const reopened = new Store(f.config);
      assert.equal(
        reopened.one<{ pid: number }>("SELECT pid FROM collector_owner")!.pid,
        process.pid,
      );
      crash(reopened);
    }
  } finally {
    f.destroy();
  }
});

test("a live owner in another process blocks the data directory until it dies", async () => {
  const f = fixture();
  f.store.close();
  const store = fileURLToPath(new URL("../src/store.js", import.meta.url));
  const config = fileURLToPath(new URL("../src/config.js", import.meta.url));
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { Store } = await import(${JSON.stringify(store)});
       const { configuration } = await import(${JSON.stringify(config)});
       globalThis.held = new Store(configuration(JSON.parse(process.argv[1])));
       process.stdout.write("held\\n");
       setInterval(() => {}, 1000);`,
      JSON.stringify({
        HM_DATA_DIR: f.config.dataDir,
        HM_DISK_HEADROOM_MB: "0",
        HM_ACTOR_KEY: "a".repeat(64),
      }),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    const [chunk] = await once(child.stdout!, "data");
    assert.equal(String(chunk).trim(), "held");
    assert.throws(() => new Store(f.config), /Another collector owns/);
    child.kill("SIGKILL");
    await once(child, "exit");
    const store = new Store(f.config);
    store.close();
  } finally {
    child.kill("SIGKILL");
    f.destroy();
  }
});

test("close releases the lock so the next owner opens immediately", () => {
  const f = fixture();
  try {
    assert.throws(() => new Store(f.config), /Another collector owns/);
    f.store.close();
    const next = new Store(f.config);
    next.close();
  } finally {
    f.destroy();
  }
});
