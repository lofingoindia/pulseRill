import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { harness, holdMinute, testPassword } from "./harness.js";

const get = (
  h: Awaited<ReturnType<typeof harness>>,
  cookie: string,
  remoteAddress: string,
) =>
  h.app.inject({
    method: "GET",
    url: "/console/api/catalog",
    remoteAddress,
    headers: { cookie },
  });

test("signed-in users in one IPv6 /64 each get their own Console budget", async (t) => {
  holdMinute(t);
  const h = await harness(t);
  await h.operator("Viewer");
  const owner = await h.login(),
    viewer = await h.login("viewer");
  // Exhaust the owner's budget (sign-in steps before MFA completes count
  // against the address, not the owner).
  let status = 200;
  for (let i = 0; i < 301 && status === 200; i++)
    status = (await get(h, owner.cookie, "2001:db8:1:2::a")).statusCode;
  assert.equal(status, 429);
  assert.equal(
    (await get(h, viewer.cookie, "2001:db8:1:2::b")).statusCode,
    200,
  );
});

test("invalid session cookies share the address budget", async (t) => {
  holdMinute(t);
  const h = await harness(t);
  const name = (await h.login()).cookie.split("=")[0];
  const forged = () => name + "=" + randomBytes(32).toString("base64url");
  for (let i = 0; i < 300; i++)
    assert.equal((await get(h, forged(), "2001:db8:9:9::1")).statusCode, 401);
  assert.equal((await get(h, forged(), "2001:db8:9:9::2")).statusCode, 429);
});

test("an MFA-pending session counts against its address, not the verified user's budget", async (t) => {
  holdMinute(t);
  const h = await harness(t);
  const owner = await h.login();
  // A second password-only sign-in for the enrolled owner: the session cookie
  // is set but MFA is still pending.
  const pending = await h.app.inject({
    method: "POST",
    url: "/console/auth/login",
    remoteAddress: "2001:db8:7:7::1",
    headers: {
      origin: "http://127.0.0.1:4187",
      "content-type": "application/json",
    },
    payload: { username: "owner", password: testPassword },
  });
  assert.equal(pending.statusCode, 200);
  const cookie = String(pending.headers["set-cookie"]).split(";")[0];
  let status = 0;
  let spent = 0;
  for (; spent < 301; spent++) {
    status = (await get(h, cookie, "2001:db8:7:7::1")).statusCode;
    if (status === 429) break;
    assert.equal(status, 401);
  }
  assert.equal(status, 429);
  // The pending session's address is exhausted, also for cookie-less requests.
  assert.equal((await get(h, "", "2001:db8:7:7::2")).statusCode, 429);
  // The fully signed-in owner, elsewhere, still has its whole budget.
  for (let i = 0; i < 300; i++)
    assert.equal(
      (await get(h, owner.cookie, "2001:db8:8:8::1")).statusCode,
      200,
      `verified request ${i + 1}`,
    );
});
