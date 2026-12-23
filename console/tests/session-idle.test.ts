import { test } from "node:test";
import assert from "node:assert/strict";
import { harness } from "./harness.js";

test("background session/catalog reads cannot renew idle expiry; authenticated activity renews idle without extending absolute expiry", async (t) => {
  const h = await harness(t),
    user = await h.login();
  const original = h.store.one<{ touched: number; expires: number }>(
    "SELECT touched,expires FROM console_sessions WHERE verified=1",
  )!;
  let now = original.touched;
  t.mock.method(Date, "now", () => now);
  const read = () =>
    h.app.inject({
      url: "/console/auth/session",
      headers: { cookie: user.cookie },
    });
  for (let minute = 1; minute < 30; minute++) {
    now = original.touched + minute * 60000;
    assert.equal((await read()).statusCode, 200);
  }
  assert.equal(
    h.store.one<{ touched: number }>(
      "SELECT touched FROM console_sessions WHERE verified=1",
    )!.touched,
    original.touched,
  );
  const rejected = await h.app.inject({
    method: "POST",
    url: "/console/auth/activity",
    headers: { ...user.headers, "x-csrf-token": "wrong" },
    payload: {},
  });
  assert.equal(rejected.statusCode, 403);
  const renewed = await h.app.inject({
    method: "POST",
    url: "/console/auth/activity",
    headers: user.headers,
    payload: {},
  });
  assert.equal(renewed.statusCode, 200);
  assert.equal(renewed.json().idleExpires, now + 1800000);
  assert.equal(
    h.store.one<{ expires: number }>(
      "SELECT expires FROM console_sessions WHERE verified=1",
    )!.expires,
    original.expires,
  );
  now += 1800000;
  assert.equal((await read()).statusCode, 401);
  assert.equal(
    (
      await h.app.inject({
        method: "POST",
        url: "/console/auth/activity",
        headers: user.headers,
        payload: {},
      })
    ).statusCode,
    401,
    "activity cannot resurrect an expired session",
  );
});
