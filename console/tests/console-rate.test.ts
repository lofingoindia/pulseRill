import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actorSignature } from "../../src/actor.js";
import { harness, holdMinute } from "./harness.js";

test("signed-in users have their own request budget, shared by all their sessions; other clients share one per address group (#66)", async (t) => {
  holdMinute(t);
  const h = await harness(t),
    first = await h.login(),
    second = await h.login();
  await h.operator("Viewer");
  const other = await h.login("viewer");
  const session = (cookie: string | undefined, remoteAddress: string) =>
    h.app.inject({
      url: "/console/auth/session",
      remoteAddress,
      headers: cookie ? { cookie } : {},
    });
  // Unauthenticated clients anywhere in one IPv6 /64 share 300 a minute.
  for (let i = 0; i < 300; i++)
    assert.equal(
      (await session(undefined, `2001:db8:5:5::${(i % 200) + 1}`)).statusCode,
      401,
    );
  const limited = await session(undefined, "2001:db8:5:5::ffff");
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error, "console_rate_limit");
  // A made-up cookie does not buy a fresh budget.
  assert.equal(
    (await session(`pulserill-local=${"A".repeat(43)}`, "2001:db8:5:5::7"))
      .statusCode,
    429,
  );
  // Signed-in users in the same /64 are not affected. Each user has 600,
  // shared by all of their sessions, so more sessions buy no more requests.
  for (let i = 0; i < 600; i++)
    assert.equal(
      (await session(i % 2 ? first.cookie : second.cookie, "2001:db8:5:5::1"))
        .statusCode,
      200,
    );
  assert.equal(
    (await session(first.cookie, "2001:db8:5:5::1")).statusCode,
    429,
  );
  assert.equal(
    (await session(second.cookie, "2001:db8:5:5::2")).statusCode,
    429,
  );
  assert.equal(
    (await session(other.cookie, "2001:db8:5:5::3")).statusCode,
    200,
  );
  // Another /64 has its own address budget.
  assert.equal((await session(undefined, "2001:db8:5:6::1")).statusCode, 401);
});

test("pages and assets do not use up a signed-in user's API budget, and stay limited", async (t) => {
  holdMinute(t);
  const root = mkdtempSync(join(tmpdir(), "pulserill-rate-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<title>Console</title>");
  writeFileSync(join(root, "assets", "app.js"), "");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = await harness(t, { staticDir: root }),
    user = await h.login();
  const get = async (url: string, cookie?: string) =>
    (
      await h.app.inject({
        url,
        remoteAddress: "2001:db8:5:7::1",
        headers: cookie ? { cookie } : {},
      })
    ).statusCode;
  // The API's budget is whole after as many page loads as are allowed, and
  // pages still open once it is spent.
  for (let i = 0; i < 599; i++)
    assert.equal(
      await get(i % 2 ? "/overview" : "/assets/app.js", user.cookie),
      200,
    );
  for (let i = 0; i < 600; i++)
    assert.equal(await get("/console/auth/session", user.cookie), 200);
  assert.equal(await get("/console/auth/session", user.cookie), 429);
  assert.equal(await get("/overview", user.cookie), 200);
  assert.equal(await get("/assets/app.js", user.cookie), 429);
  // Without a session they count against the address, with everything else.
  for (let i = 0; i < 300; i++)
    assert.equal(await get(i % 2 ? "/login" : "/assets/app.js"), 200);
  assert.equal(await get("/login"), 429);
  assert.equal(await get("/console/auth/session"), 429);
});

test("thousands of distinct clients never lock every client out of the Console (#66)", async (t) => {
  holdMinute(t);
  const h = await harness(t),
    user = await h.login();
  const codes: Record<number, number> = {};
  for (let i = 0; i < 3050; i++) {
    const response = await h.app.inject({
      url: "/console/auth/session",
      remoteAddress: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`,
    });
    codes[response.statusCode] = (codes[response.statusCode] ?? 0) + 1;
  }
  assert.deepEqual(codes, { 401: 3050 });
  const login = await h.app.inject({
    method: "POST",
    url: "/console/auth/login",
    remoteAddress: "198.51.100.50",
    headers: { origin: h.origin },
    payload: { username: "nobody", password: "wrong" },
  });
  assert.equal(login.statusCode, 401);
  assert.equal(
    (
      await h.app.inject({
        url: "/console/auth/session",
        headers: { cookie: user.cookie },
      })
    ).statusCode,
    200,
  );
});

test("a forged or disabled Console actor on the installed reader token is refused, and rate-limited per credential", async (t) => {
  holdMinute(t);
  const limit = 10,
    path = "/v1/apps";
  for (const kind of ["forged", "disabled", "unknown"] as const) {
    const h = await harness(t, {
      environment: { HM_REQUESTS_PER_MINUTE: String(limit) },
    });
    const viewer = await h.operator("Viewer"),
      reader = h.store.authenticate("Bearer " + h.secrets.readToken);
    const send = (id: string, key = h.secrets.actorKey) => {
      const actor = {
        actor: "console:" + id,
        timestamp: Date.now(),
        nonce: randomBytes(16).toString("hex"),
      };
      return h.app.inject({
        url: path,
        headers: {
          authorization: "Bearer " + h.secrets.readToken,
          "x-monitor-actor": actor.actor,
          "x-monitor-time": String(actor.timestamp),
          "x-monitor-nonce": actor.nonce,
          "x-monitor-signature": actorSignature(
            key,
            reader.id,
            "GET",
            path,
            null,
            actor,
          ),
        },
      });
    };
    // An enabled operator's signed request passes, so what follows is
    // refused for the actor and not for a broken request.
    assert.equal((await send(viewer.id)).statusCode, 200);
    h.store.run("UPDATE console_users SET enabled=0 WHERE id=?", viewer.id);
    const attempt = () =>
      kind === "forged"
        ? send(h.owner.id, "0".repeat(64))
        : send(kind === "disabled" ? viewer.id : "nobody");
    for (let i = 0; i < limit; i++) {
      const refused = await attempt();
      assert.equal(refused.statusCode, 403, `${kind} attempt ${i + 1}`);
      assert.equal(refused.json().error, "actor_assertion_invalid");
    }
    const limited = await attempt();
    assert.equal(limited.statusCode, 429, kind);
    assert.equal(limited.json().error, "rate_limit");
    // The Console's own reads for a valid operator are not affected.
    assert.equal((await send(h.owner.id)).statusCode, 200, kind);
  }
});
