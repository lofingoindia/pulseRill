import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, cpSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { fixtureDirectory } from "../../tests/owned-directory.js";
import { configuration } from "../../src/config.js";
import { Store } from "../../src/store.js";
import { metricBatch } from "../../tests/fixture.js";
import {
  revertSchema12,
  revertSchema13,
  revertSchema14,
  revertSchema15,
  revertSchema16,
  revertSchema17,
  revertSchema18,
  revertSchema19,
} from "../../tests/schema-history.js";
import { migrations } from "../../src/migrations.js";
import { bootstrapOwner } from "../server/bootstrap/service.js";
import { readSecrets } from "../server/integration/secrets.js";
import { seal, totp } from "../server/auth/crypto.js";
import { createMonitor } from "../../src/server.js";
import { mountConsole } from "../server/integration/mount.js";
import { testPassword } from "./harness.js";

const fingerprint = (database: Database.Database) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        [
          "console_users",
          "credentials",
          "services",
          "events",
          "rollups",
          "audit",
        ].map((table) =>
          database.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
        ),
      ),
    )
    .digest("hex");

async function oldInstallation(t: TestContext) {
  const allocation = fixtureDirectory("pulserill-owned-v10-");
  const config = configuration({
    HM_DATA_DIR: allocation.directory,
    HM_STORAGE_SOFT_MB: "8",
    HM_STORAGE_HARD_MB: "16",
    HM_DISK_HEADROOM_MB: "0",
    HM_ACTOR_KEY: "a".repeat(64),
  });
  const store = new Store(config);
  t.after(() => {
    try {
      store.close();
    } finally {
      allocation.cleanup();
    }
  });
  const owner = await bootstrapOwner(store, "owner", testPassword),
    secrets = readSecrets(allocation.directory);
  store.run(
    "UPDATE console_users SET totp=? WHERE id=?",
    seal(
      "JBSWY3DPEHPK3PXP",
      Buffer.from(secrets.encryptionKey, "base64url"),
      owner.id,
    ),
    owner.id,
  );
  const scope = { app: "restaurant", environment: "test" };
  store.register({
    ...scope,
    service: "api",
    type: "api",
    displayName: "Owned upgrade source",
    metricNames: ["http.requests"],
    labels: { route: ["/orders/:id"] },
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const issued = store.issue({
    role: "ingest",
    owner: "upgrade-regression",
    service: "api",
    scopes: [scope],
  });
  const credential = store.authenticate("Bearer " + issued.token);
  store.ingestMetrics(metricBatch(), credential);
  const at = Date.now() - 1;
  store.ingestEvents(
    {
      version: 1,
      ...scope,
      service: "api",
      instance: "node-1",
      boot: randomUUID(),
      sequence: 1,
      start: at,
      end: at,
      events: Array.from({ length: 20 }, () => ({
        code: "timeout",
        severity: "warning" as const,
      })),
    },
    credential,
  );
  // Version 11 adds exactly this index (and versions 12 to 19 the objects
  // that revertSchema19 to revertSchema12 remove). Recreate v10 only in this
  // new fixture.
  store.db.exec(
    revertSchema19 +
      revertSchema18 +
      revertSchema17 +
      revertSchema16 +
      revertSchema15 +
      revertSchema14 +
      revertSchema13 +
      revertSchema12,
  );
  store.db.exec("DROP INDEX events_measured");
  store.db.pragma("user_version = 10");
  store.close();
  return {
    config,
    directory: allocation.directory,
    token: issued.token,
    secrets,
  };
}

test("core v10 index upgrade denies optional growth at soft pressure without altering Owner, MFA or telemetry", async (t) => {
  const f = await oldInstallation(t);
  const prior = new Database(join(f.directory, "monitor.sqlite"), {
    readonly: true,
  });
  const before = fingerprint(prior);
  prior.close();
  writeFileSync(
    join(f.directory, "owned-pressure.bin"),
    Buffer.alloc(8 * 1048576),
  );
  let opened: Store | undefined;
  try {
    assert.throws(
      () => {
        opened = new Store(f.config);
      },
      { code: "storage_pressure" },
    );
  } finally {
    opened?.close();
  }
  const after = new Database(join(f.directory, "monitor.sqlite"), {
    readonly: true,
  });
  try {
    assert.equal(after.pragma("user_version", { simple: true }), 10);
    assert.equal(
      after
        .prepare("SELECT name FROM sqlite_master WHERE name='events_measured'")
        .get(),
      undefined,
    );
    assert.equal(
      (
        after.prepare("SELECT COUNT(*) AS n FROM collector_owner").get() as {
          n: number;
        }
      ).n,
      0,
    );
    assert.equal(after.pragma("quick_check", { simple: true }), "ok");
    assert.equal(fingerprint(after), before);
  } finally {
    after.close();
  }
});

test("owned stopped v10 backup upgrades intact and restores intact into a new directory", async (t) => {
  const f = await oldInstallation(t);
  const prior = new Database(join(f.directory, "monitor.sqlite"), {
    readonly: true,
  });
  const before = fingerprint(prior),
    backup = join(f.directory, "backup-10.sqlite");
  try {
    await prior.backup(backup);
  } finally {
    prior.close();
  }
  const restored = fixtureDirectory("pulserill-owned-restore-");
  let current: Store | undefined, recovery: Store | undefined;
  t.after(() => {
    try {
      current?.close();
      recovery?.close();
    } finally {
      restored.cleanup();
    }
  });
  copyFileSync(backup, join(restored.directory, "monitor.sqlite"));
  cpSync(
    join(f.directory, ".console-private"),
    join(restored.directory, ".console-private"),
    { recursive: true },
  );
  try {
    current = new Store(f.config);
    recovery = new Store({ ...f.config, dataDir: restored.directory });
    for (const installation of [current, recovery]) {
      assert.equal(
        installation.db.pragma("user_version", { simple: true }),
        migrations.at(-1)!.version,
      );
      assert.equal(
        installation.db.pragma("quick_check", { simple: true }),
        "ok",
      );
      assert.ok(
        installation.one(
          "SELECT name FROM sqlite_master WHERE name='events_measured'",
        ),
      );
      assert.equal(fingerprint(installation.db), before);
      assert.equal(
        installation.authenticate("Bearer " + f.token).spec.service,
        "api",
      );
      assert.deepEqual(readSecrets(installation.config.dataDir), f.secrets);
      const origin = "http://127.0.0.1:4499";
      const monitor = await createMonitor({
        config: installation.config,
        store: installation,
        timers: false,
        logger: false,
        mountConsole: async (app, store) => {
          await mountConsole(app, store, {
            secrets: f.secrets,
            origin,
            staticDir: resolve("dist"),
          });
        },
      });
      try {
        const login = await monitor.app.inject({
          method: "POST",
          url: "/console/auth/login",
          headers: { origin },
          payload: { username: "owner", password: testPassword },
        });
        assert.equal(login.statusCode, 200);
        const cookie = String(login.headers["set-cookie"]).split(";")[0];
        assert.equal(login.json().verified, false);
        assert.equal(
          (
            await monitor.app.inject({
              url: "/console/api/catalog",
              headers: { cookie },
            })
          ).statusCode,
          401,
        );
        const verified = await monitor.app.inject({
          method: "POST",
          url: "/console/auth/verify",
          headers: { origin, cookie, "x-csrf-token": login.json().csrf },
          payload: {
            code: totp("JBSWY3DPEHPK3PXP", Math.floor(Date.now() / 30000)),
          },
        });
        assert.equal(verified.statusCode, 200);
        assert.equal(verified.json().verified, true);
        const verifiedCookie = String(verified.headers["set-cookie"]).split(
          ";",
        )[0];
        assert.equal(
          (
            await monitor.app.inject({
              url: "/console/api/catalog",
              headers: { cookie: verifiedCookie },
            })
          ).statusCode,
          200,
        );
      } finally {
        await monitor.close();
      }
    }
  } finally {
    current?.close();
    recovery?.close();
  }
});
