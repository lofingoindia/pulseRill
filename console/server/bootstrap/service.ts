import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ExpectedError } from "../../../src/expected-error.js";
import type { Store } from "../../../src/store.js";
import { audit, migrateConsole } from "../integration/schema.js";
import {
  findSecrets,
  requireOwnSecrets,
  secretPath,
  stageSecrets,
  type Secrets,
} from "../integration/secrets.js";
import {
  createUser,
  passwordSchema,
  usernameSchema,
  type User,
} from "../auth/identity.js";
import { passwordHash } from "../auth/crypto.js";

// Trusted offline operator boundary only. Never mount these functions on HTTP.
function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (lstatSync(path).isSymbolicLink())
    throw new Error("Private directory must not be a link");
  if (process.platform !== "win32") {
    chmodSync(path, 0o700);
    return;
  }
  const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  }).match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (!sid) throw new Error("Cannot resolve local operator identity");
  execFileSync("icacls.exe", [path, "/reset"], {
    stdio: "pipe",
    windowsHide: true,
  });
  execFileSync(
    "icacls.exe",
    [path, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`],
    { stdio: "pipe", windowsHide: true },
  );
}
const userCount = (store: Store) =>
  store.one<{ n: number }>("SELECT count(*) AS n FROM console_users")!.n;
const consoleCredentials = ["pulserill-reader", "pulserill-provisioner"];
/** Issues the Console's own credentials and stages its secrets with them. */
function issueSecrets(store: Store) {
  privateDirectory(dirname(secretPath(store.config.dataDir)));
  const scopes = [{ app: "initial-app", environment: "production" }],
    [reader, provisioner] = consoleCredentials;
  const read = store.issue({
    role: "read",
    owner: reader,
    scopes,
    authority: "installation",
  });
  const admin = store.issue({
    role: "admin",
    owner: provisioner,
    scopes,
    authority: "installation",
    provisioning: true,
  });
  const secrets: Secrets = {
    version: 1,
    readToken: read.token,
    adminToken: admin.token,
    actorKey: store.config.actorKey ?? randomBytes(32).toString("hex"),
    encryptionKey: randomBytes(32).toString("base64url"),
  };
  return stageSecrets(store.config.dataDir, secrets);
}
/**
 * Creates the first Owner. The secrets are on disk before the Owner is
 * committed, so an Owner never exists without them. An attempt that was cut
 * short leaves at most secrets without a user; those open nothing, and the
 * next bootstrap replaces them.
 */
export async function bootstrapOwner(
  store: Store,
  username: string,
  password: string,
) {
  migrateConsole(store);
  const unused = () => {
    if (userCount(store)) throw new ExpectedError("Bootstrap already consumed");
  };
  unused();
  return createUser(store, username, password, "Owner", [], false, () => {
    unused();
    issueSecrets(store)();
  });
}
/**
 * Restores one operator's access with a new password. When the secrets are
 * lost, `replaceSecrets` also issues new ones. Nobody's MFA can be read
 * without the old key, so every user is then signed out and back to their
 * password alone until they enrol again. Secrets that can still be read are
 * never replaced.
 */
export async function recoverOperator(
  store: Store,
  username: string,
  password: string,
  { replaceSecrets = false } = {},
) {
  migrateConsole(store);
  usernameSchema.parse(username);
  passwordSchema.parse(password);
  const secrets = findSecrets(store.config.dataDir),
    lost = !secrets;
  if (secrets) requireOwnSecrets(store, secrets);
  if (lost && !replaceSecrets)
    throw new ExpectedError(
      "Console secrets are missing or damaged; replacing them must be confirmed",
    );
  const user = store.one<User>(
    "SELECT * FROM console_users WHERE username=?",
    username,
  );
  if (!user) throw new ExpectedError("No matching local operator");
  const verifier = await passwordHash(password);
  const place = store.transaction(() => {
    let place: (() => void) | undefined;
    if (lost) {
      for (const { id } of store.all<{ id: string }>(
        `SELECT id FROM credentials WHERE revoked_at IS NULL
          AND json_extract(spec,'$.authority')='installation'
          AND json_extract(spec,'$.owner') IN (?,?)`,
        ...consoleCredentials,
      ))
        store.revoke(id);
      store.run(
        "UPDATE console_users SET totp=NULL,recovery='[]',last_step=-1,auth_version=auth_version+1,changed=?",
        Date.now(),
      );
      store.run("DELETE FROM console_sessions");
      audit(store, "local-operator", "console_secrets_replaced", user.id);
      place = issueSecrets(store);
    }
    store.run(
      "UPDATE console_users SET password=?,totp=NULL,recovery='[]',last_step=-1,auth_version=auth_version+1,enabled=1,must_change=0,changed=? WHERE id=?",
      verifier,
      Date.now(),
      user.id,
    );
    store.run("DELETE FROM console_sessions WHERE user_id=?", user.id);
    // Recovery restores access, so no earlier failed guess may keep the
    // recovered operator throttled, from any address or network. The table
    // holds only throttle state, so it is cleared whole. The auth version
    // above also invalidates the operator's known-device cookies.
    store.run("DELETE FROM console_attempts");
    audit(store, "local-operator", "local_recovery", user.id);
    return place;
  });
  // Only now, unlike in bootstrap: cut short before this, the secrets are
  // still missing and recovery can simply run again. Placed earlier, they
  // would look intact but belong to credentials that were never committed.
  place?.();
}
