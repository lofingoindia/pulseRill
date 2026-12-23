import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixtureDirectory } from "../../tests/owned-directory.js";
import { configuration } from "../../src/config.js";
import { Store } from "../../src/store.js";
import { createMonitor } from "../../src/server.js";
import { mountConsole } from "../server/integration/mount.js";
import {
  findSecrets,
  readSecrets,
  secretPath,
} from "../server/integration/secrets.js";
import {
  bootstrapOwner,
  recoverOperator,
} from "../server/bootstrap/service.js";
import { createUser, type User } from "../server/auth/identity.js";
import { harness, testPassword } from "./harness.js";

const newPassword = "Replaced-password-2026";
const users = (store: Store) =>
  store.all<User>("SELECT * FROM console_users ORDER BY created");
function open(directory: string) {
  return new Store(
    configuration({
      NODE_ENV: "test",
      HM_DATA_DIR: directory,
      HM_DISK_HEADROOM_MB: "0",
    }),
  );
}
/**
 * Runs `work` and copies the data directory at every step it takes on the
 * secret file and once at the end: what a crash at each moment leaves behind.
 */
async function crashPoints(
  t: TestContext,
  directory: string,
  work: () => Promise<unknown>,
) {
  const points: { step: string; directory: string }[] = [],
    names = new Map<number, string>();
  let copying = false;
  const snapshot = (step: string) => {
    copying = true;
    const copy = fixtureDirectory("pulserill-crash-");
    t.after(copy.cleanup);
    fs.cpSync(directory, copy.directory, {
      recursive: true,
      filter: (path) => !path.endsWith(".pulserill-fixture-owner"),
    });
    points.push({ step, directory: copy.directory });
    copying = false;
  };
  const of = (target: unknown) =>
    String(typeof target === "number" ? names.get(target) : target).replace(
      directory,
      "",
    );
  const real = { ...fs };
  const step = (name: string, target: unknown) => {
    if (!copying) snapshot(`before ${name} ${of(target)}`);
  };
  const mocks = [
    t.mock.method(fs, "openSync", ((path: string, ...rest: [never]) => {
      const fd = real.openSync(path, ...rest);
      names.set(fd, path);
      return fd;
    }) as typeof fs.openSync),
    t.mock.method(fs, "writeFileSync", ((
      target: number,
      data: string,
      ...rest: [never]
    ) => {
      if (copying) return real.writeFileSync(target, data, ...rest);
      step("write", target);
      // Half of it, as if the crash came in the middle.
      real.writeSync(target, data.slice(0, 40));
      step("the rest of the write", target);
      real.writeSync(target, data.slice(40));
    }) as typeof fs.writeFileSync),
    t.mock.method(fs, "fsyncSync", (target: number) => {
      step("fsync", target);
      real.fsyncSync(target);
    }),
    t.mock.method(fs, "renameSync", (from: string, to: string) => {
      step("rename", from);
      real.renameSync(from, to);
    }),
  ];
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
  snapshot("the end");
  return points;
}
/** Starts the Console on a directory and signs in with the password. */
async function signIn(directory: string, username: string, password: string) {
  const secrets = readSecrets(directory),
    origin = "http://127.0.0.1:4187",
    config = configuration({
      NODE_ENV: "test",
      HM_DATA_DIR: directory,
      HM_DISK_HEADROOM_MB: "0",
      HM_ACTOR_KEY: secrets.actorKey,
    }),
    store = new Store(config);
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  try {
    monitor = await createMonitor({
      store,
      config,
      timers: false,
      logger: false,
      mountConsole: async (app, store) => {
        await mountConsole(app, store, { secrets, origin, staticDir: "none" });
      },
    });
    const { statusCode } = await monitor.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin },
      payload: { username, password },
    });
    // The Console's own credentials belong to this database.
    for (const token of [secrets.readToken, secrets.adminToken])
      store.authenticate("Bearer " + token);
    return statusCode;
  } finally {
    if (monitor) await monitor.close();
    else store.close();
  }
}

test("a bootstrap cut short at any moment leaves either a working Owner or an installation that can bootstrap again", async (t) => {
  const { directory, cleanup } = fixtureDirectory("pulserill-bootstrap-");
  t.after(cleanup);
  const store = open(directory);
  t.after(() => store.db.open && store.close());
  const points = await crashPoints(t, directory, () =>
    bootstrapOwner(store, "owner", testPassword),
  );
  // The file is flushed before it gets its name, and its name and that of the
  // new private directory before the Owner is committed.
  const file = "/.console-private/secrets.json.new";
  assert.deepEqual(
    points.map((point) => point.step),
    [
      `before write ${file}`,
      `before the rest of the write ${file}`,
      `before fsync ${file}`,
      `before rename ${file}`,
      "before fsync /.console-private",
      "before fsync ",
      "the end",
    ],
  );
  if (process.platform !== "win32")
    assert.equal(fs.statSync(secretPath(directory)).mode & 0o777, 0o600);
  for (const { step, directory } of points)
    await t.test(step, async () => {
      const copy = open(directory),
        count = users(copy).length;
      assert.equal(count, step === "the end" ? 1 : 0);
      if (!count) await bootstrapOwner(copy, "owner", testPassword);
      await assert.rejects(
        bootstrapOwner(copy, "second", testPassword),
        /already consumed/,
      );
      copy.close();
      assert.equal(await signIn(directory, "owner", testPassword), 200);
      assert.deepEqual(fs.readdirSync(join(directory, ".console-private")), [
        "secrets.json",
      ]);
    });
});

test("the Console does not start on the secrets of a bootstrap that never finished", async (t) => {
  const { directory, cleanup } = fixtureDirectory("pulserill-bootstrap-");
  t.after(cleanup);
  const store = open(directory);
  await bootstrapOwner(store, "owner", testPassword);
  store.run("DELETE FROM console_users");
  store.close();
  await assert.rejects(
    signIn(directory, "owner", testPassword),
    /no Owner yet; run the trusted local bootstrap/,
  );
});

for (const damage of ["missing", "empty", "half written"])
  test(`recovery with a ${damage} secret file replaces it once confirmed, whenever it is cut short`, async (t) => {
    const h = await harness(t),
      directory = h.store.config.dataDir,
      path = secretPath(directory);
    await h.login();
    await createUser(h.store, "viewer", testPassword, "Viewer", [
      { app: "restaurant", environment: "production" },
    ]);
    const viewer = await h.login("viewer"),
      old = readSecrets(directory);
    await h.stop();
    const whole = fs.readFileSync(path, "utf8");
    if (damage === "missing") fs.rmSync(path);
    else fs.writeFileSync(path, damage === "empty" ? "" : whole.slice(0, 90));
    assert.throws(() => readSecrets(directory), /missing or damaged/);
    const store = open(directory);
    t.after(() => store.db.open && store.close());
    const before = users(store);
    // Unconfirmed, or for nobody: nothing changes.
    await assert.rejects(
      recoverOperator(store, "owner", newPassword),
      /must be confirmed/,
    );
    await assert.rejects(
      recoverOperator(store, "nobody", newPassword, { replaceSecrets: true }),
      /No matching/,
    );
    assert.deepEqual(users(store), before);
    assert.equal(findSecrets(directory), null);
    const points = await crashPoints(t, directory, () =>
      recoverOperator(store, "owner", newPassword, { replaceSecrets: true }),
    );
    store.close();
    assert.equal(points.length, 7);
    for (const { step, directory } of points)
      await t.test(step, async () => {
        if (!findSecrets(directory)) {
          const again = open(directory);
          await recoverOperator(again, "owner", newPassword, {
            replaceSecrets: true,
          });
          again.close();
        }
        const secrets = readSecrets(directory);
        assert.notEqual(secrets.encryptionKey, old.encryptionKey);
        assert.notEqual(secrets.actorKey, old.actorKey);
        assert.equal(await signIn(directory, "owner", newPassword), 200);
        assert.equal(await signIn(directory, "viewer", testPassword), 200);
        const after = open(directory);
        for (const token of [old.readToken, old.adminToken])
          assert.throws(() => after.authenticate("Bearer " + token), {
            code: "unauthorized",
          });
        // Exactly one working pair is left, however often it was cut short.
        assert.equal(
          after.one<{ n: number }>(
            "SELECT count(*) AS n FROM credentials WHERE revoked_at IS NULL AND json_extract(spec,'$.owner') LIKE 'pulserill-%'",
          )!.n,
          2,
        );
        for (const user of users(after)) {
          assert.equal(user.totp, null);
          assert.equal(user.recovery, "[]");
          assert(
            user.auth_version >
              before.find(({ id }) => id === user.id)!.auth_version,
          );
        }
        assert.equal(
          after.one("SELECT 1 FROM console_sessions WHERE verified=1"),
          undefined,
          "the viewer's session is over: " + viewer.session.user.username,
        );
        assert(
          after.one(
            "SELECT 1 FROM console_audit WHERE action='console_secrets_replaced'",
          ),
        );
        after.close();
      });
  });

test("secrets of another database are named as such, at start and in recovery, and never replaced", async (t) => {
  const h = await harness(t),
    other = await harness(t),
    directory = h.store.config.dataDir,
    path = secretPath(directory);
  await h.stop();
  await other.stop();
  fs.copyFileSync(secretPath(other.store.config.dataDir), path);
  const foreign = fs.readFileSync(path, "utf8");
  await assert.rejects(
    signIn(directory, "owner", testPassword),
    /belong to another database/,
  );
  const store = open(directory);
  t.after(() => store.close());
  await assert.rejects(
    recoverOperator(store, "owner", newPassword, { replaceSecrets: true }),
    /belong to another database/,
  );
  assert.equal(fs.readFileSync(path, "utf8"), foreign);
});

test("recovery never replaces secrets that are intact, or that only cannot be read", async (t) => {
  const h = await harness(t),
    directory = h.store.config.dataDir,
    path = secretPath(directory);
  await h.stop();
  const whole = fs.readFileSync(path, "utf8"),
    store = open(directory);
  t.after(() => store.close());
  await recoverOperator(store, "owner", newPassword, { replaceSecrets: true });
  assert.equal(fs.readFileSync(path, "utf8"), whole);
  const refused = t.mock.method(fs, "readFileSync", () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      recoverOperator(store, "owner", newPassword, { replaceSecrets: true }),
      { code: "EACCES" },
    );
  } finally {
    refused.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(path, "utf8"), whole);
});
