import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureDirectory } from "../../tests/owned-directory.js";
import { configuration } from "../../src/config.js";
import { Store } from "../../src/store.js";
import { createMonitor } from "../../src/server.js";
import { migrateConsole } from "../server/integration/schema.js";
import { mountConsole } from "../server/integration/mount.js";
import { bootstrapOwner } from "../server/bootstrap/service.js";
import { readSecrets } from "../server/integration/secrets.js";
import { seal } from "../server/auth/crypto.js";
import { testPassword } from "./harness.js";

function installation(t: TestContext) {
  const allocation = fixtureDirectory("pulserill-schema-pressure-");
  let store: Store | undefined;
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  t.after(async () => {
    try {
      if (monitor) await monitor.close();
      else if (store?.db.open) store.close();
    } finally {
      allocation.cleanup();
    }
  });
  const config = configuration({
    HM_DATA_DIR: allocation.directory,
    HM_STORAGE_SOFT_MB: "8",
    HM_STORAGE_HARD_MB: "16",
    HM_DISK_HEADROOM_MB: "0",
    HM_ACTOR_KEY: "a".repeat(64),
  });
  store = new Store(config);
  return {
    get store() {
      return store!;
    },
    reopen() {
      store!.close();
      store = new Store(config);
      return store;
    },
    mount: async (options: Parameters<typeof mountConsole>[2]) => {
      monitor = await createMonitor({
        store: store!,
        config,
        timers: false,
        logger: false,
        mountConsole: async (app, current) => {
          await mountConsole(app, current, options);
        },
      });
      return monitor;
    },
    softPressure() {
      writeFileSync(
        join(allocation.directory, "owned-pressure.bin"),
        Buffer.alloc(8 * 1048576),
      );
      assert.equal(store!.storage().pressure, "soft");
    },
  };
}

test("existing complete Console starts under soft pressure and preserves Owner MFA credentials", async (t) => {
  const f = installation(t);
  const owner = await bootstrapOwner(f.store, "owner", testPassword);
  const secrets = readSecrets(f.store.config.dataDir);
  f.store.run(
    "UPDATE console_users SET totp=? WHERE id=?",
    seal(
      "JBSWY3DPEHPK3PXP",
      Buffer.from(secrets.encryptionKey, "base64url"),
      owner.id,
    ),
    owner.id,
  );
  const fingerprint = () =>
    createHash("sha256")
      .update(
        JSON.stringify(
          f.store.one("SELECT * FROM console_users WHERE id=?", owner.id),
        ),
      )
      .digest("hex");
  const before = fingerprint();
  f.softPressure();
  f.reopen();
  const runtime = await f.mount({
    secrets,
    origin: "http://127.0.0.1:4187",
    staticDir: join(f.store.config.dataDir, "no-public-assets"),
  });
  assert.equal(fingerprint(), before);
  const login = await runtime.app.inject({
    method: "POST",
    url: "/console/auth/login",
    headers: { origin: "http://127.0.0.1:4187" },
    payload: { username: "owner", password: testPassword },
  });
  assert.equal(login.statusCode, 200);
  assert.equal(login.json().verified, false);
  assert.equal(fingerprint(), before);
});

test("new Console schema still requires storage admission and creates no partial auth tables on denial", (t) => {
  const f = installation(t);
  f.softPressure();
  assert.throws(() => migrateConsole(f.store), { code: "storage_pressure" });
  assert.equal(
    f.store.one("SELECT name FROM sqlite_master WHERE name='console_schema'"),
    undefined,
  );
});

test("unsupported or incomplete Console schema cannot bypass required migration checks", (t) => {
  const f = installation(t);
  migrateConsole(f.store);
  f.store.run("UPDATE console_schema SET version=2 WHERE id=1");
  f.softPressure();
  assert.throws(() => migrateConsole(f.store), /Unsupported Console schema/);
  f.store.run("UPDATE console_schema SET version=1 WHERE id=1");
  f.store.db.exec("DROP INDEX console_sessions_expiry");
  assert.throws(() => migrateConsole(f.store), { code: "storage_pressure" });
  assert.equal(
    f.store.one(
      "SELECT name FROM sqlite_master WHERE name='console_sessions_expiry'",
    ),
    undefined,
  );
});
