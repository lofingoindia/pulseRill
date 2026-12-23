import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { harness, testPassword } from "./harness.js";
import {
  bootstrapOwner,
  recoverOperator,
} from "../server/bootstrap/service.js";
import { Store } from "../../src/store.js";
import type { FastifyRequest } from "fastify";
import { Identity, createUser, type User } from "../server/auth/identity.js";
import {
  passwordHash,
  passwordMatches,
  totp,
  validStep,
  seal,
  unseal,
} from "../server/auth/crypto.js";

test("password verifiers are salted and TOTP matches RFC 6238 with replay protection", async () => {
  const one = await passwordHash(testPassword),
    two = await passwordHash(testPassword);
  assert.notEqual(one, two);
  assert.equal(await passwordMatches(testPassword, one), true);
  assert.equal(await passwordMatches("wrong", one), false);
  // RFC SHA1 secret ASCII 12345678901234567890, six digit variant of 94287082.
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(totp(secret, 1), "287082");
  assert.equal(validStep(secret, "287082", -1, 59000), 1);
  assert.equal(validStep(secret, "287082", 1, 59000), null);
  // One step of clock skew either way, and no more.
  const now = 100 * 30000;
  for (const [step, accepted] of [
    [97, null],
    [98, null],
    [99, 99],
    [100, 100],
    [101, 101],
    [102, null],
    [103, null],
  ] as const)
    assert.equal(
      validStep(secret, totp(secret, step), -1, now),
      accepted,
      `code for step ${step} at step 100`,
    );
  const key = Buffer.alloc(32, 7),
    encrypted = seal(secret, key, "owner");
  assert.equal(unseal(encrypted, key, "owner"), secret);
  assert.throws(() => unseal(encrypted, key, "other"));
  assert(!encrypted.includes(secret));
});
/** A verifier as releases before `scrypt-v2` stored it. */
function oldVerifier(password: string) {
  const salt = randomBytes(32);
  return `scrypt-v1:${salt.toString("hex")}:${scryptSync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 67108864 }).toString("hex")}`;
}
test("a right password replaces an older verifier without ending sessions or refusing a sign-in that runs meanwhile", async (t) => {
  const h = await harness(t);
  const identity = new Identity(
    h.store,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    h.origin,
  );
  const context = await h.login(),
    owner = () =>
      h.store.one<User>("SELECT * FROM console_users WHERE username='owner'")!,
    old = oldVerifier(testPassword);
  h.store.run("UPDATE console_users SET password=?", old);
  const before = owner();
  const signIn = (password = testPassword) =>
    h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin: h.origin },
      payload: { username: "owner", password },
    });
  assert.equal((await signIn("Wrong-password-2026")).statusCode, 401);
  assert.equal(owner().password, old, "a wrong password changes nothing");
  // The first sign-in stores a new verifier while the second's check, begun
  // on the old one, still runs.
  const second = async () => {
    const verify = identity.verifyPassword(before, testPassword);
    h.store.run(
      "UPDATE console_users SET password=? WHERE id=?",
      await passwordHash(testPassword),
      before.id,
    );
    return verify;
  };
  assert.equal((await second()).id, before.id);
  h.store.run("UPDATE console_users SET password=?", old);
  const parallel = await Promise.all([signIn(), signIn()]);
  assert.deepEqual(
    parallel.map((response) => response.statusCode),
    [200, 200],
  );
  const after = owner();
  assert.match(after.password, /^scrypt-v2:/);
  assert.deepEqual({ ...after, password: "" }, { ...before, password: "" });
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: context.cookie },
      })
    ).statusCode,
    200,
    "the session from before is still good",
  );
  assert.equal((await signIn()).statusCode, 200);
  assert.equal(owner().password, after.password, "replaced once");
  assert.equal((await signIn("Wrong-password-2026")).statusCode, 401);
  // A password changed while the new verifier was made wins.
  const changed = await passwordHash("Another-password-2026");
  h.store.run("UPDATE console_users SET password=?", old);
  const stale = owner();
  h.store.run("UPDATE console_users SET password=?", changed);
  await identity.upgradeVerifier(stale, testPassword);
  assert.equal(owner().password, changed);
});
test("a password check costs the same for an old verifier, a new one and an unknown account", async () => {
  const user = (password: string) =>
    ({ id: "u", enabled: 1, password }) as User;
  const identity = Object.create(Identity.prototype) as Identity;
  const accounts = {
    old: user(oldVerifier(testPassword)),
    new: user(await passwordHash(testPassword)),
    unknown: undefined,
  };
  // The fastest of several runs: noise only ever adds time.
  const fastest: Record<string, number> = {};
  for (let run = 0; run < 6; run++)
    for (const [name, account] of Object.entries(accounts)) {
      const start = performance.now();
      await assert.rejects(identity.verifyPassword(account, "wrong"), {
        code: "invalid_credentials",
      });
      fastest[name] = Math.min(
        fastest[name] ?? Infinity,
        performance.now() - start,
      );
    }
  const times = Object.values(fastest);
  // An unpadded old check would take a third of the others.
  assert(
    Math.min(...times) > Math.max(...times) * 0.6,
    JSON.stringify(fastest),
  );
});
test("fresh Owner must enroll MFA; sessions are rotated, HttpOnly and denied after logout", async (t) => {
  const h = await harness(t);
  assert.equal((await h.app.inject("/console/api/catalog")).statusCode, 401);
  const login = await h.app.inject({
    method: "POST",
    url: "/console/auth/login",
    headers: { origin: h.origin },
    payload: { username: "owner", password: testPassword },
  });
  assert.equal(login.statusCode, 200);
  const pendingCookie = String(login.headers["set-cookie"]).split(";")[0];
  assert.match(
    String(login.headers["set-cookie"]),
    /HttpOnly; SameSite=Strict/,
  );
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: pendingCookie },
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/auth/logout-all",
        headers: {
          origin: h.origin,
          cookie: pendingCookie,
          "x-csrf-token": login.json().csrf,
        },
        payload: {},
      })
    ).statusCode,
    401,
  );
  const user = await h.login();
  assert.notEqual(user.cookie, pendingCookie);
  assert.equal(user.session.verified, true);
  assert.equal(user.session.recoveryCodes?.length, 10);
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: user.cookie },
      })
    ).statusCode,
    200,
  );
  const persisted = h.store.one<{
    totp: string;
    password: string;
    recovery: string;
  }>(
    "SELECT totp,password,recovery FROM console_users WHERE id=?",
    h.owner.id,
  )!;
  assert(persisted.totp && !persisted.password.includes(testPassword));
  for (const code of user.session.recoveryCodes!)
    assert(!persisted.recovery.includes(code));
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/auth/logout",
        headers: user.headers,
        payload: {},
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: user.cookie },
      })
    ).statusCode,
    401,
  );
});
test("authenticated mutations do not require repeated MFA; Origin, CSRF, safe errors and throttling remain enforced", async (t) => {
  const h = await harness(t),
    user = await h.login();
  const body = {
    kind: "application",
    app: "restaurant",
    environment: "production",
    displayName: "Restaurant",
    revision: 0,
    reason: "Reviewed application setup",
  };
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/registrations",
        headers: { ...user.headers, origin: "https://evil.example" },
        payload: body,
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/registrations",
        headers: { origin: h.origin, cookie: user.cookie },
        payload: body,
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/api/registrations",
        headers: user.headers,
        payload: body,
      })
    ).statusCode,
    200,
  );
  const missing = await h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin: h.origin },
      payload: { username: "missing", password: "wrong" },
    }),
    wrong = await h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin: h.origin },
      payload: { username: "owner", password: "wrong" },
    });
  assert.deepEqual(missing.json(), wrong.json());
  for (let i = 0; i < 11; i++)
    await h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin: h.origin },
      payload: { username: "attacked", password: "wrong" },
    });
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/auth/login",
        headers: { origin: h.origin },
        payload: { username: "attacked", password: "wrong" },
      })
    ).statusCode,
    429,
  );
});
test("recovery codes are single-use and privilege changes revoke server sessions", async (t) => {
  const h = await harness(t),
    user = await h.login(),
    code = user.session.recoveryCodes![0];
  const verifyLogin = async () => {
    const login = await h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin: h.origin },
      payload: { username: "owner", password: testPassword },
    });
    assert.equal(login.statusCode, 200);
    return h.app.inject({
      method: "POST",
      url: "/console/auth/verify",
      headers: {
        origin: h.origin,
        cookie: String(login.headers["set-cookie"]).split(";")[0],
        "x-csrf-token": login.json().csrf,
      },
      payload: { code },
    });
  };
  assert.equal((await verifyLogin()).statusCode, 200);
  assert.equal((await verifyLogin()).statusCode, 401);
  await h.operator("Viewer");
  const viewer = await h.login("viewer"),
    target = h.store.one<{ id: string }>(
      "SELECT id FROM console_users WHERE username='viewer'",
    )!;
  const change = await h.app.inject({
    method: "PATCH",
    url: `/console/auth/users/${target.id}`,
    headers: user.headers,
    payload: {
      role: "Viewer",
      enabled: false,
      reason: "Reviewed operator access removal",
      scopes: [{ app: "restaurant", environment: "production" }],
      currentPassword: testPassword,
    },
  });
  assert.equal(change.statusCode, 200);
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: viewer.cookie },
      })
    ).statusCode,
    401,
  );
});
test("independent identity never grants collector bearer access, and sessions expire", async (t) => {
  const h = await harness(t),
    user = await h.login();
  assert.equal(
    (await h.app.inject({ url: "/v1/apps", headers: { cookie: user.cookie } }))
      .statusCode,
    401,
  );
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { authorization: "Bearer " + h.secrets.readToken },
      })
    ).statusCode,
    401,
  );
  h.store.run("UPDATE console_sessions SET expires=?", Date.now() - 1);
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/auth/logout-all",
        headers: user.headers,
        payload: {},
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: user.cookie },
      })
    ).statusCode,
    401,
  );
});

test("password changes (with the current password) and session revocation sign out every session", async (t) => {
  for (const action of ["password", "logout-all"]) {
    const h = await harness(t),
      user = await h.login();
    const response = await h.app.inject({
      method: "POST",
      url: `/console/auth/${action}`,
      headers: user.headers,
      payload:
        action === "password"
          ? {
              currentPassword: testPassword,
              password: "New-permanent-password-2026",
            }
          : {},
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(
      h.store.one<{ n: number }>("SELECT count(*) n FROM console_sessions")!.n,
      0,
    );
    assert.equal(
      (
        await h.app.inject({
          url: "/console/api/catalog",
          headers: { cookie: user.cookie },
        })
      ).statusCode,
      401,
    );
    assert(
      h.store.one<{ totp: string }>(
        "SELECT totp FROM console_users WHERE id=?",
        h.owner.id,
      )!.totp,
    );
    if (action === "password") {
      assert.equal(
        (await h.login("owner", "New-permanent-password-2026")).session
          .verified,
        true,
      );
    }
  }
});
test("a live session alone cannot change the password or provision an operator (#67)", async (t) => {
  const h = await harness(t),
    user = await h.login();
  const send = (url: string, payload: Record<string, unknown>) =>
    h.app.inject({ method: "POST", url, headers: user.headers, payload });
  const operator = {
    username: "stolen-cookie",
    role: "Admin",
    scopes: [{ app: "restaurant", environment: "production" }],
    reason: "Reviewed operator provisioning request",
  };
  const password = "Attacker-chosen-password-2026";
  // The current password is required, and a wrong one is refused as 403 so
  // the client never reads it as an expired session.
  assert.equal(
    (await send("/console/auth/password", { password })).statusCode,
    422,
  );
  assert.equal((await send("/console/auth/users", operator)).statusCode, 422);
  for (const [url, payload] of [
    ["/console/auth/password", { password, currentPassword: "wrong" }],
    ["/console/auth/users", { ...operator, currentPassword: "wrong" }],
  ] as const) {
    const refused = await send(url, payload);
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().error, "current_password_invalid");
  }
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT count(*) AS n FROM console_users WHERE username='stolen-cookie'",
    )!.n,
    0,
  );
  // Wrong current passwords are throttled like failed logins from that address
  // (two above, three more reach the five free failures).
  for (let i = 0; i < 3; i++)
    assert.equal(
      (
        await send("/console/auth/password", {
          password,
          currentPassword: "wrong",
        })
      ).statusCode,
      403,
    );
  const throttled = await send("/console/auth/password", {
    password,
    currentPassword: testPassword,
  });
  assert.equal(throttled.statusCode, 429);
  assert.equal(throttled.json().error, "auth_rate_limit");
  h.store.run("DELETE FROM console_attempts");
  const created = await send("/console/auth/users", {
    ...operator,
    currentPassword: testPassword,
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(
    JSON.stringify(
      h.store.all(
        "SELECT details FROM console_audit WHERE action='user_provisioned'",
      ),
    ).includes(testPassword),
    false,
  );
});
test("only a signed-in Owner lists or creates operators and reads the audit log; everyone sees only their own security record", async (t) => {
  const h = await harness(t),
    owner = await h.login();
  const get = (url: string, cookie?: string) =>
    h.app.inject({ url, headers: cookie ? { cookie } : {} });
  const operator = {
    username: "minted",
    role: "Admin",
    scopes: [{ app: "restaurant", environment: "production" }],
    reason: "Reviewed operator provisioning request",
  };
  for (const role of ["Admin", "Viewer"] as const) {
    const { id } = await h.operator(role),
      user = await h.login(role.toLowerCase());
    for (const url of ["/console/auth/users", "/console/auth/audit"]) {
      const refused = await get(url, user.cookie);
      assert.equal(refused.statusCode, 403, `${role} ${url}`);
      assert.equal(refused.json().error, "role_denied");
    }
    // Refused for the role, before the password is even looked at.
    for (const currentPassword of ["wrong", testPassword]) {
      const created = await h.app.inject({
        method: "POST",
        url: "/console/auth/users",
        headers: user.headers,
        payload: { ...operator, currentPassword },
      });
      assert.equal(created.statusCode, 403, role);
      assert.equal(created.json().error, "role_denied");
    }
    // Their security page shows their own sessions and records only.
    const security = await get("/console/auth/security", user.cookie);
    assert.equal(security.statusCode, 200);
    const { sessions, audit, recoveryCodesRemaining } = security.json<{
      sessions: unknown[];
      audit: { action: string; target: string }[];
      recoveryCodesRemaining: number;
    }>();
    assert.equal(sessions.length, 1);
    assert.equal(recoveryCodesRemaining, 10);
    assert(audit.some((entry) => entry.action === "login"));
    assert(
      audit.every((entry) => entry.target === id),
      JSON.stringify(audit),
    );
  }
  assert.equal(
    h.store.one("SELECT id FROM console_users WHERE username='minted'"),
    undefined,
  );
  assert.deepEqual(
    (await get("/console/auth/users", owner.cookie))
      .json<{ username: string }[]>()
      .map((user) => user.username)
      .sort(),
    ["admin", "owner", "viewer"],
  );
  assert.equal(
    (await get("/console/auth/audit", owner.cookie)).statusCode,
    200,
  );
  // Without a session, or before MFA, every one of them is closed.
  const pending = await h.app.inject({
    method: "POST",
    url: "/console/auth/login",
    headers: { origin: h.origin },
    payload: { username: "owner", password: testPassword },
  });
  for (const cookie of [
    undefined,
    String(pending.headers["set-cookie"]).split(";")[0],
  ])
    for (const url of [
      "/console/auth/users",
      "/console/auth/audit",
      "/console/auth/security",
    ])
      assert.equal((await get(url, cookie)).statusCode, 401, url);
});

test("a permanent password is set only during first-use setup and ends the user's other sessions", async (t) => {
  const h = await harness(t),
    owner = await h.login(),
    temporary = "Temporary-password-2026",
    chosen = "Chosen-permanent-password-2026";
  const target = await createUser(
    h.store,
    "newcomer",
    temporary,
    "Viewer",
    [{ app: "restaurant", environment: "production" }],
    true,
  );
  const signIn = async (password: string) => {
    const response = await h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin: h.origin },
      payload: { username: "newcomer", password },
    });
    assert.equal(response.statusCode, 200, response.body);
    return {
      origin: h.origin,
      cookie: String(response.headers["set-cookie"]).split(";")[0],
      "x-csrf-token": response.json<{ csrf: string }>().csrf,
    };
  };
  const setPassword = (headers: Record<string, string>, password: string) =>
    h.app.inject({
      method: "POST",
      url: "/console/auth/permanent-password",
      headers,
      payload: { password },
    });
  const session = (headers: { cookie: string }) =>
    h.app
      .inject({
        url: "/console/auth/session",
        headers: { cookie: headers.cookie },
      })
      .then((response) => response.statusCode);
  const verifier = (id: string) =>
    h.store.one<{ password: string }>(
      "SELECT password FROM console_users WHERE id=?",
      id,
    )!.password;
  // A fully signed-in session has no setup left: it must go through the
  // password change, which asks for the current password. That holds even
  // while the account is flagged for setup.
  const before = verifier(h.owner.id);
  for (const flag of [0, 1]) {
    h.store.run(
      "UPDATE console_users SET must_change=? WHERE id=?",
      flag,
      h.owner.id,
    );
    const refused = await setPassword(owner.headers, chosen);
    assert.equal(refused.statusCode, 409, `must_change=${flag}`);
    assert.equal(refused.json().error, "setup_not_required");
  }
  h.store.run("UPDATE console_users SET must_change=0 WHERE id=?", h.owner.id);
  assert.equal(verifier(h.owner.id), before);
  // Two people hold the temporary password. The one who completes setup
  // stays signed in and the other's session ends.
  const other = await signIn(temporary),
    own = await signIn(temporary);
  assert.deepEqual([await session(other), await session(own)], [200, 200]);
  assert.equal((await setPassword(own, chosen)).statusCode, 200);
  assert.deepEqual([await session(other), await session(own)], [401, 200]);
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT count(*) AS n FROM console_sessions WHERE user_id=?",
      target.id,
    )!.n,
    1,
  );
  // Setup is done, also for a password-only session: whoever knows the
  // password cannot replace it before MFA.
  const again = await setPassword(own, temporary);
  assert.equal(again.statusCode, 409);
  assert.equal(
    (await setPassword(await signIn(chosen), temporary)).statusCode,
    409,
  );
});
test("a live session alone cannot change another operator's role, access or scopes", async (t) => {
  const h = await harness(t),
    user = await h.login();
  const target = await h.operator("Viewer");
  const change = {
    role: "Admin",
    enabled: true,
    reason: "Reviewed operator access escalation",
    scopes: [{ app: "restaurant", environment: "production" }],
  };
  const patch = (payload: Record<string, unknown>) =>
    h.app.inject({
      method: "PATCH",
      url: `/console/auth/users/${target.id}`,
      headers: user.headers,
      payload,
    });
  assert.equal((await patch(change)).statusCode, 422);
  const refused = await patch({ ...change, currentPassword: "wrong" });
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.json().error, "current_password_invalid");
  const unchanged = h.store.one<{ role: string; auth_version: number }>(
    "SELECT role, auth_version FROM console_users WHERE id=?",
    target.id,
  )!;
  assert.deepEqual(unchanged, { role: "Viewer", auth_version: 1 });
  const accepted = await patch({ ...change, currentPassword: testPassword });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(
    h.store.one<{ role: string }>(
      "SELECT role FROM console_users WHERE id=?",
      target.id,
    )!.role,
    "Admin",
  );
  // The audit record keeps the change and reason, never the password.
  const details = JSON.stringify(
    h.store.all(
      "SELECT details FROM console_audit WHERE action='user_authority_changed'",
    ),
  );
  assert(details.includes("Reviewed operator access escalation"));
  assert(!details.includes(testPassword));
});
test("a stolen cookie cannot guess the current password from many addresses", async (t) => {
  const h = await harness(t),
    stolen = await h.login(),
    other = await h.login();
  const confirm = (
    headers: Record<string, string>,
    remoteAddress: string,
    currentPassword: string,
  ) =>
    h.app.inject({
      method: "POST",
      url: "/console/auth/users",
      remoteAddress,
      headers,
      payload: {
        username: "provisioned",
        role: "Viewer",
        scopes: [{ app: "restaurant", environment: "production" }],
        reason: "Reviewed operator provisioning request",
        currentPassword,
      },
    });
  // Five wrong passwords, each from a different network.
  for (let i = 1; i <= 5; i++)
    assert.equal(
      (await confirm(stolen.headers, `198.51.${i}.1`, "wrong")).statusCode,
      403,
    );
  // The session is now throttled from any address, even with the password.
  const throttled = await confirm(stolen.headers, "192.0.2.77", testPassword);
  assert.equal(throttled.statusCode, 429);
  assert.equal(throttled.json().error, "auth_rate_limit");
  // The owner's other session is unaffected.
  assert.equal(
    (await confirm(other.headers, "192.0.2.78", testPassword)).statusCode,
    200,
  );
});
test("terminal bootstrap is consumed, live store ownership fails closed and restricted recovery resets MFA and all sessions", async (t) => {
  const h = await harness(t),
    user = await h.login();
  await assert.rejects(
    bootstrapOwner(h.store, "another-owner", testPassword),
    /consumed/,
  );
  assert.throws(() => new Store(h.store.config), /owns this database/);
  const config = h.store.config;
  await h.stop();
  const offline = new Store(config);
  try {
    await recoverOperator(offline, "owner", "New-permanent-password-2026");
    assert.equal(
      offline.one<{ n: number }>("SELECT count(*) AS n FROM console_sessions")!
        .n,
      0,
    );
    assert.equal(
      offline.one<{ totp: string | null }>(
        "SELECT totp FROM console_users WHERE username='owner'",
      )!.totp,
      null,
    );
    assert.equal(
      offline.one<{ n: number }>(
        "SELECT count(*) AS n FROM console_audit WHERE action='local_recovery'",
      )!.n,
      1,
    );
  } finally {
    offline.close();
  }
  await h.restart();
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: user.cookie },
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (await h.login("owner", "New-permanent-password-2026")).session.verified,
    true,
  );
});
test("a fully verified login marks the browser as a known device: an HttpOnly, SameSite=Strict MAC cookie bound to the user and auth version", async (t) => {
  for (const origin of ["http://127.0.0.1:4187", "https://console.test"]) {
    const h = await harness(t, { origin });
    const identity = new Identity(
      h.store,
      Buffer.from(h.secrets.encryptionKey, "base64url"),
      h.origin,
    );
    const known = (cookie: string, id = h.owner.id) =>
      identity.knownDevice(
        { headers: { cookie } } as FastifyRequest,
        h.store.one<User>("SELECT * FROM console_users WHERE id=?", id)!,
      );
    // A password-only login sets no device cookie.
    const pending = await h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin },
      payload: { username: "owner", password: testPassword },
    });
    assert.equal([pending.headers["set-cookie"]].flat().length, 1);
    const user = await h.login();
    assert(user.device);
    assert(
      user.device.startsWith(
        origin.startsWith("https:")
          ? "__Host-pulserill-device="
          : "pulserill-local-device=",
      ),
      user.device,
    );
    // Every verified login issues a fresh device id.
    const verified = await h.login();
    assert(verified.device);
    assert.notEqual(verified.device, user.device);
    const deviceId = known(user.device);
    assert.match(deviceId ?? "", /^[A-Za-z0-9_-]{22}$/);
    // Bound to its user, and to its MAC.
    const viewer = await h.operator("Viewer");
    assert.equal(known(user.device, viewer.id), undefined);
    const [name, value] = user.device.split("=");
    const tampered = `${name}=${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`;
    assert.equal(known(tampered), undefined);
    // It passes the same throttle gates as anyone, and never skips MFA.
    for (let i = 0; i < 20; i++)
      await h.app.inject({
        method: "POST",
        url: "/console/auth/login",
        remoteAddress: "192.0.2.90",
        headers: { origin },
        payload: { username: `guess${i}`, password: "wrong" },
      });
    const deviceLogin = (remoteAddress: string) =>
      h.app.inject({
        method: "POST",
        url: "/console/auth/login",
        remoteAddress,
        headers: { origin, cookie: user.device! },
        payload: { username: "owner", password: testPassword },
      });
    const throttled = await deviceLogin("192.0.2.90");
    assert.equal(throttled.statusCode, 429);
    assert.equal(throttled.json().error, "auth_rate_limit");
    const clean = await deviceLogin("192.0.2.91");
    assert.equal(clean.statusCode, 200);
    assert.equal(clean.json().verified, false);
    // A password change rotates the auth version and retires it.
    const changed = await h.app.inject({
      method: "POST",
      url: "/console/auth/password",
      headers: verified.headers,
      payload: {
        currentPassword: testPassword,
        password: "New-permanent-password-2026",
      },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal(known(user.device), undefined);
    assert.equal(known(verified.device), undefined);
  }
});
test("the known-device cookie is HttpOnly, SameSite=Strict, Path=/, long-lived and Secure on HTTPS", async (t) => {
  for (const origin of ["http://127.0.0.1:4187", "https://console.test"]) {
    const h = await harness(t, { origin });
    const login = await h.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin },
      payload: { username: "owner", password: testPassword },
    });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const enrollment = await h.app.inject({
      method: "POST",
      url: "/console/auth/enrollment",
      headers: { origin, cookie, "x-csrf-token": login.json().csrf },
      payload: {},
    });
    const verified = await h.app.inject({
      method: "POST",
      url: "/console/auth/verify",
      headers: { origin, cookie, "x-csrf-token": login.json().csrf },
      payload: { code: totp(enrollment.json().secret) },
    });
    assert.equal(verified.statusCode, 200, verified.body);
    const set = [verified.headers["set-cookie"]].flat().map(String);
    assert.equal(set.length, 2, set.join(" | "));
    const device = set.find((value) => value.includes("-device="))!;
    assert(device, set.join(" | "));
    for (const attribute of [
      "Path=/",
      "HttpOnly",
      "SameSite=Strict",
      "Max-Age=31536000",
    ])
      assert(device.includes(attribute), device);
    assert.equal(device.includes("Secure"), origin.startsWith("https:"));
  }
});

/** A password-only login (the pending step), optionally with a device cookie. */
const passwordStep = (
  h: Awaited<ReturnType<typeof harness>>,
  remoteAddress: string,
  device?: string,
) =>
  h.app.inject({
    method: "POST",
    url: "/console/auth/login",
    remoteAddress,
    headers: { origin: h.origin, ...(device ? { cookie: device } : {}) },
    payload: { username: "owner", password: testPassword },
  });
/** Finishes a pending login with the Owner's next TOTP code. */
const verifyStep = async (
  h: Awaited<ReturnType<typeof harness>>,
  pending: Awaited<ReturnType<typeof passwordStep>>,
) => {
  const owner = h.store.one<User>(
    "SELECT * FROM console_users WHERE id=?",
    h.owner.id,
  )!;
  const secret = unseal(
    owner.totp!,
    Buffer.from(h.secrets.encryptionKey, "base64url"),
    owner.id,
  );
  return h.app.inject({
    method: "POST",
    url: "/console/auth/verify",
    headers: {
      origin: h.origin,
      cookie: String(pending.headers["set-cookie"]).split(";")[0],
      "x-csrf-token": pending.json().csrf,
    },
    payload: { code: totp(secret, Math.floor(Date.now() / 30000) + 1) },
  });
};

test("password-only logins never end a verified session (#209)", async (t) => {
  const h = await harness(t);
  const owner = await h.login();
  for (let i = 0; i < 8; i++)
    assert.equal(
      (await passwordStep(h, `203.0.113.${100 + i}`)).statusCode,
      200,
    );
  assert.equal(
    (
      await h.app.inject({
        url: "/console/api/catalog",
        headers: { cookie: owner.cookie },
      })
    ).statusCode,
    200,
  );
  // Pending sessions keep their own small cap.
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT count(*) AS n FROM console_sessions WHERE verified=0",
    )!.n,
    2,
  );
});

test("password-only logins from other browsers cannot displace a pending session from the Owner's known device (#209)", async (t) => {
  const h = await harness(t);
  const { device } = await h.login();
  assert(device);
  const pending = await passwordStep(h, "198.51.100.7", device);
  assert.equal(pending.statusCode, 200, pending.body);
  for (let i = 0; i < 8; i++)
    assert.equal(
      (await passwordStep(h, `203.0.113.${100 + i}`)).statusCode,
      200,
    );
  const verified = await verifyStep(h, pending);
  assert.equal(verified.statusCode, 200, verified.body);
});

test("pending sessions cannot fill the session table against verified or known-device sign-ins (#209)", async (t) => {
  const h = await harness(t);
  const { device } = await h.login();
  assert(device);
  // A thousand live pending sessions of another user (more than any flood
  // can make: at most two per user and device kind).
  const viewer = await h.operator("Viewer"),
    now = Date.now();
  for (let i = 0; i < 1000; i++)
    h.store.run(
      "INSERT INTO console_sessions(id,user_id,auth_version,csrf,verified,created,touched,expires) VALUES(?,?,1,'x',0,?,?,?)",
      `filler-${i}`,
      viewer.id,
      now,
      now,
      now + 300000,
    );
  const unknown = await passwordStep(h, "203.0.113.9");
  assert.equal(unknown.statusCode, 429, unknown.body);
  assert.equal(unknown.json().error, "session_capacity");
  const pending = await passwordStep(h, "198.51.100.7", device);
  assert.equal(pending.statusCode, 200, pending.body);
  const verified = await verifyStep(h, pending);
  assert.equal(verified.statusCode, 200, verified.body);
});
