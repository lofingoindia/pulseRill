import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { MonitorError } from "../../../src/protocol.js";
import {
  Identity,
  createUser,
  safeUser,
  passwordSchema,
  usernameSchema,
  scopeList,
  attemptKey,
  loginThrottle,
  type User,
} from "./identity.js";
import { audit } from "../integration/schema.js";
import { clientKey } from "../../../src/rate-limit.js";
import {
  passwordHash,
  totpSecret,
  seal,
  unseal,
  validStep,
  recoveryHash,
} from "./crypto.js";
export const consoleRoute = { config: { pulserill: true }, bodyLimit: 65536 };
const codeSchema = z.string().min(6).max(64);
const currentPasswordSchema = z.string().min(1).max(256);
export function mountAuth(app: FastifyInstance, identity: Identity) {
  const store = identity.store;
  app.get("/console/auth/session", consoleRoute, async (request) => {
    const { session, user } = identity.read(request, false);
    return {
      user: safeUser(user),
      csrf: session.csrf,
      verified: Boolean(session.verified),
      needsPassword: Boolean(user.must_change),
      needsMfa: !user.totp,
      expires: session.expires,
    };
  });
  app.post("/console/auth/activity", consoleRoute, async (request) => {
    z.object({}).strict().parse(request.body);
    const { session } = identity.mutation(request, "Viewer");
    return {
      idleExpires: Math.min(session.expires, session.touched + 1800000),
    };
  });
  app.post("/console/auth/login", consoleRoute, async (request, reply) => {
    identity.originCheck(request);
    const body = z
      .object({
        username: usernameSchema,
        password: z.string().min(1).max(256),
      })
      .strict()
      .parse(request.body);
    const found = store.one<User>(
      "SELECT * FROM console_users WHERE username=?",
      body.username,
    );
    const throttle = loginThrottle(identity, request, body.username, found);
    const user = await identity.guard(
      throttle.gates,
      () => identity.verifyPassword(found, body.password, throttle.lane),
      throttle.reset,
      throttle.counted,
    );
    await identity.upgradeVerifier(user, body.password);
    // Replace any preceding session to prevent fixation and leaked pending sessions.
    try {
      store.run(
        "DELETE FROM console_sessions WHERE id=?",
        identity.read(request, false).session.id,
      );
    } catch {
      /* No prior session. */
    }
    const session = identity.newSession(
      user,
      reply,
      false,
      Boolean(identity.knownDevice(request, user)),
    );
    audit(store, user.id, "password_verified", user.id);
    return {
      user: safeUser(user),
      csrf: session.csrf,
      verified: false,
      needsMfa: !user.totp,
      needsPassword: Boolean(user.must_change),
    };
  });
  const pending = (request: Parameters<Identity["read"]>[0]) => {
    identity.originCheck(request);
    const context = identity.read(request, false);
    if (request.headers["x-csrf-token"] !== context.session.csrf)
      throw new MonitorError(403, "csrf_denied");
    return context;
  };
  app.post(
    "/console/auth/permanent-password",
    consoleRoute,
    async (request) => {
      const { user, session } = pending(request);
      if (!user.must_change || session.verified)
        throw new MonitorError(409, "setup_not_required");
      const body = z
        .object({ password: passwordSchema })
        .strict()
        .parse(request.body);
      const verifier = await passwordHash(body.password);
      store.transaction(() => {
        const current = identity.read(request, false);
        if (current.user.auth_version !== user.auth_version)
          throw new MonitorError(401, "session_expired");
        store.run(
          "UPDATE console_users SET password=?,must_change=0,auth_version=auth_version+1,changed=? WHERE id=?",
          verifier,
          Date.now(),
          user.id,
        );
        store.run(
          "DELETE FROM console_sessions WHERE user_id=? AND id<>?",
          user.id,
          session.id,
        );
        store.run(
          "UPDATE console_sessions SET auth_version=auth_version+1 WHERE id=?",
          session.id,
        );
        audit(store, user.id, "permanent_password_set", user.id);
      });
      return { ok: true };
    },
  );
  app.post("/console/auth/enrollment", consoleRoute, async (request) => {
    const { user, session } = pending(request);
    z.object({}).strict().parse(request.body);
    if (user.totp || user.must_change || session.verified)
      throw new MonitorError(409, "setup_not_required");
    const secret = session.enrollment
      ? unseal(session.enrollment, identity.key, user.id)
      : totpSecret();
    if (!session.enrollment)
      store.run(
        "UPDATE console_sessions SET enrollment=? WHERE id=?",
        seal(secret, identity.key, user.id),
        session.id,
      );
    return {
      secret,
      uri: `otpauth://totp/PulseRill:${encodeURIComponent(user.username)}?secret=${secret}&issuer=PulseRill&algorithm=SHA1&digits=6&period=30`,
    };
  });
  app.post("/console/auth/verify", consoleRoute, async (request, reply) => {
    const { user, session } = pending(request);
    const body = z.object({ code: codeSchema }).strict().parse(request.body);
    if (user.must_change || session.verified)
      throw new MonitorError(409, "setup_not_required");
    let recoveryCodes: string[] | undefined;
    // Six-digit codes share one gate per user. Recovery codes carry 80 random
    // bits, so they cannot be guessed online and are gated per (user, client
    // address group) instead: someone who knows the password cannot lock the
    // owner out of their recovery codes by sending wrong six-digit codes. A
    // second gate per session keeps one password-only session from spraying
    // recovery codes from many addresses (and churning the attempt table).
    const recovery = Boolean(user.totp) && !/^\d{6}$/.test(body.code);
    const mfa = recovery
      ? attemptKey("mfa-recovery:" + user.id, "ip:" + clientKey(request.ip))
      : attemptKey("mfa:" + user.id);
    await identity.guard(
      [
        { id: mfa, free: 5 },
        ...(recovery
          ? [{ id: attemptKey("mfa-session:" + session.id), free: 10 }]
          : []),
      ],
      () =>
        store.transaction(() => {
          if (!user.totp) {
            if (!session.enrollment)
              throw new MonitorError(401, "mfa_required");
            const step = validStep(
              unseal(session.enrollment, identity.key, user.id),
              body.code,
              -1,
            );
            if (step === null)
              throw new MonitorError(401, "invalid_credentials");
            recoveryCodes = Array.from({ length: 10 }, () =>
              randomBytes(10).toString("hex"),
            );
            store.run(
              "UPDATE console_users SET totp=?,recovery=?,last_step=?,changed=? WHERE id=? AND totp IS NULL",
              session.enrollment,
              JSON.stringify(
                recoveryCodes.map((code) => recoveryHash(code, identity.key)),
              ),
              step,
              Date.now(),
              user.id,
            );
            audit(store, user.id, "mfa_enrolled", user.id);
          } else identity.secondFactor(user, body.code);
          store.run("DELETE FROM console_sessions WHERE id=?", session.id);
        }),
      [mfa],
    );
    const freshUser = store.one<User>(
      "SELECT * FROM console_users WHERE id=?",
      user.id,
    )!;
    const fresh = identity.newSession(freshUser, reply, true);
    identity.rememberDevice(reply, freshUser);
    audit(store, user.id, "login", user.id);
    return {
      user: safeUser(freshUser),
      csrf: fresh.csrf,
      verified: true,
      ...(recoveryCodes ? { recoveryCodes } : {}),
    };
  });
  app.post("/console/auth/logout", consoleRoute, async (request, reply) => {
    const { user, session } = pending(request);
    z.object({}).strict().parse(request.body);
    store.run("DELETE FROM console_sessions WHERE id=?", session.id);
    identity.setCookie(reply, "", 0);
    audit(store, user.id, "logout", user.id);
    return { ok: true };
  });
  app.post("/console/auth/logout-all", consoleRoute, async (request, reply) => {
    const { user } = identity.mutation(request, "Viewer");
    z.object({}).strict().parse(request.body);
    store.run("DELETE FROM console_sessions WHERE user_id=?", user.id);
    identity.setCookie(reply, "", 0);
    audit(store, user.id, "sessions_revoked", user.id);
    return { ok: true };
  });
  app.get("/console/auth/security", consoleRoute, async (request) => {
    const { user } = identity.read(request);
    return {
      sessions: store.all(
        "SELECT created,touched,expires FROM console_sessions WHERE user_id=? AND verified=1 AND expires>? AND touched>? ORDER BY created DESC LIMIT 10",
        user.id,
        Date.now(),
        Date.now() - 1800000,
      ),
      audit: store.all(
        "SELECT at,action,target FROM console_audit WHERE actor=? OR target=? ORDER BY id DESC LIMIT 50",
        user.id,
        user.id,
      ),
      recoveryCodesRemaining: (JSON.parse(user.recovery) as string[]).length,
    };
  });
  app.post("/console/auth/password", consoleRoute, async (request, reply) => {
    const context = identity.mutation(request, "Viewer"),
      { user } = context;
    const body = z
      .object({
        currentPassword: currentPasswordSchema,
        password: passwordSchema,
      })
      .strict()
      .parse(request.body);
    // A live session alone (a stolen cookie, an unlocked browser) must not be
    // enough to take the account over permanently.
    await identity.confirmPassword(request, context, body.currentPassword);
    const verifier = await passwordHash(body.password);
    store.transaction(() => {
      identity.mutation(request, "Viewer");
      store.run(
        "UPDATE console_users SET password=?,auth_version=auth_version+1,changed=? WHERE id=?",
        verifier,
        Date.now(),
        user.id,
      );
      store.run("DELETE FROM console_sessions WHERE user_id=?", user.id);
      audit(store, user.id, "password_changed", user.id);
    });
    identity.setCookie(reply, "", 0);
    return { ok: true };
  });
  app.get("/console/auth/users", consoleRoute, async (request) => {
    const { user } = identity.read(request);
    if (user.role !== "Owner") throw new MonitorError(403, "role_denied");
    return store
      .all<User>("SELECT * FROM console_users ORDER BY created LIMIT 100")
      .map(safeUser);
  });
  app.post("/console/auth/users", consoleRoute, async (request) => {
    const context = identity.mutation(request, "Owner"),
      { user } = context;
    const body = z
      .object({
        username: usernameSchema,
        role: z.enum(["Admin", "Viewer"]),
        scopes: scopeList.min(1),
        reason: z.string().trim().min(10).max(240),
        currentPassword: currentPasswordSchema,
      })
      .strict()
      .parse(request.body);
    // Provisioning hands out a new login, so it needs the Owner's password too.
    await identity.confirmPassword(request, context, body.currentPassword);
    const temporaryPassword = randomBytes(18).toString("base64url");
    const target = await createUser(
      store,
      body.username,
      temporaryPassword,
      body.role,
      body.scopes,
      true,
      () => {
        identity.mutation(request, "Owner");
      },
      user.id,
    );
    audit(store, user.id, "user_provisioned", target.id, {
      role: body.role,
      scopes: body.scopes,
      reason: body.reason,
    });
    return { user: safeUser(target), temporaryPassword };
  });
  app.patch("/console/auth/users/:id", consoleRoute, async (request) => {
    const context = identity.mutation(request, "Owner"),
      { user } = context;
    const id = z.object({ id: z.string().uuid() }).parse(request.params).id;
    const { currentPassword, ...body } = z
      .object({
        role: z.enum(["Admin", "Viewer"]),
        enabled: z.boolean(),
        scopes: scopeList.min(1),
        reason: z.string().trim().min(10).max(240),
        currentPassword: currentPasswordSchema,
      })
      .strict()
      .parse(request.body);
    const target = store.one<User>(
      "SELECT * FROM console_users WHERE id=?",
      id,
    );
    if (!target || target.role === "Owner")
      throw new MonitorError(403, "owner_protected");
    // Changing another operator's authority needs the Owner's password, like
    // provisioning one.
    await identity.confirmPassword(request, context, currentPassword);
    store.transaction(() => {
      identity.mutation(request, "Owner");
      store.run(
        "UPDATE console_users SET role=?,enabled=?,scopes=?,auth_version=auth_version+1,changed=? WHERE id=?",
        body.role,
        Number(body.enabled),
        JSON.stringify(body.scopes),
        Date.now(),
        id,
      );
      store.run("DELETE FROM console_sessions WHERE user_id=?", id);
      audit(store, user.id, "user_authority_changed", id, body);
    });
    return { ok: true };
  });
  app.get("/console/auth/audit", consoleRoute, async (request) => {
    const { user } = identity.read(request);
    if (user.role !== "Owner") throw new MonitorError(403, "role_denied");
    const q = z
      .object({ cursor: z.string().regex(/^\d+$/).optional() })
      .strict()
      .parse(request.query);
    const rows = store.all<{ id: number }>(
      "SELECT id,at,actor,action,target,details FROM console_audit WHERE id<? ORDER BY id DESC LIMIT 51",
      Number(q.cursor ?? Number.MAX_SAFE_INTEGER),
    );
    return {
      data: rows.slice(0, 50),
      nextCursor: rows.length > 50 ? String(rows[49].id) : null,
    };
  });
}
