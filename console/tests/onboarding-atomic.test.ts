import { test } from "node:test";
import assert from "node:assert/strict";
import { harness } from "./harness.js";

test("onboarding metadata failure rolls back source, revision, audits, nonce and sequence; retry creates exactly once", async (t) => {
  const h = await harness(t),
    user = await h.login(),
    scope = { app: "restaurant", environment: "production" };
  h.store.register({
    ...scope,
    service: "seed",
    type: "api",
    displayName: "Seed",
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const before = {
    sequence: h.store.sequence(),
    audits: h.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM audit")!.n,
    consoleAudits: h.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM console_audit",
    )!.n,
    nonces: h.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM actor_nonces",
    )!.n,
  };
  const run = h.store.run.bind(h.store);
  let fail = true;
  t.mock.method(h.store, "run", (...args: Parameters<typeof h.store.run>) => {
    if (fail && args[0].startsWith("INSERT INTO console_service_metadata")) {
      fail = false;
      throw Error("owned metadata fault");
    }
    return run(...args);
  });
  const request = () =>
    h.app.inject({
      method: "POST",
      url: "/console/onboarding",
      headers: user.headers,
      payload: {
        ...scope,
        name: "Orders Atomic",
        description: "Owned atomic registration",
        profile: "api",
        routes: ["/health"],
      },
    });
  assert.equal((await request()).statusCode, 503);
  assert.equal(h.store.service({ ...scope, service: "orders-atomic" }), undefined);
  assert.equal(h.store.sequence(), before.sequence);
  assert.equal(
    h.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM audit")!.n,
    before.audits,
  );
  assert.equal(
    h.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM console_audit")!.n,
    before.consoleAudits,
  );
  assert.equal(
    h.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM actor_nonces")!.n,
    before.nonces,
  );
  const retry = await request();
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().sequence, h.store.sequence());
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM services WHERE id='orders-atomic'",
    )!.n,
    1,
  );
  assert.equal(
    h.store.one<{ description: string }>(
      "SELECT description FROM console_service_metadata WHERE service='orders-atomic'",
    )!.description,
    "Owned atomic registration",
  );
  assert.equal(
    (await request()).statusCode,
    409,
    "a second completed creation is still a revision conflict",
  );
});
