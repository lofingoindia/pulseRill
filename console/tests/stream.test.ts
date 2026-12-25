import { test } from "node:test";
import assert from "node:assert/strict";
import { harness, testPassword } from "./harness.js";
import type { AuthSession } from "../src/api/types.js";
import { randomBytes } from "node:crypto";
import { actorSignature } from "../../src/actor.js";

type Harness = Awaited<ReturnType<typeof harness>>;
/**
 * Another verified session for an enrolled owner, verified with a recovery
 * code (the harness's TOTP login can only be repeated once per 30 s step).
 */
async function signIn(h: Harness, session: AuthSession) {
  const login = await h.app.inject({
    method: "POST",
    url: "/console/auth/login",
    headers: { origin: h.origin },
    payload: { username: "owner", password: testPassword },
  });
  const verified = await h.app.inject({
    method: "POST",
    url: "/console/auth/verify",
    headers: {
      origin: h.origin,
      cookie: String(login.headers["set-cookie"]).split(";")[0],
      "x-csrf-token": login.json().csrf,
    },
    payload: { code: session.recoveryCodes![0] },
  });
  assert.equal(verified.statusCode, 200);
  return { cookie: String(verified.headers["set-cookie"]).split(";")[0] };
}
/** Listens on a free port and returns the base URL to fetch from. */
async function listen(h: Harness) {
  return new URL(await h.app.listen({ host: "127.0.0.1", port: 0 })).origin;
}
async function frame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  event: string,
) {
  let pending = "";
  const decoder = new TextDecoder();
  while (true) {
    const value = await reader.read();
    if (value.done) throw new Error("Stream ended before expected event");
    pending += decoder.decode(value.value);
    if (pending.includes(`event: ${event}\n`)) return pending;
  }
}

test(
  "simultaneous same-session tabs retain independent streams, enforce a bounded cap and close together on revocation",
  { timeout: 15000 },
  async (t) => {
    const h = await harness(t),
      user = await h.login();
    const base = await listen(h);
    const controllers = Array.from({ length: 5 }, () => new AbortController());
    t.after(() => controllers.forEach((controller) => controller.abort()));
    const url = base + "/console/stream?app=restaurant&environment=production";
    const responses = await Promise.all(
      controllers.map((controller) =>
        fetch(url, {
          headers: { cookie: user.cookie },
          signal: controller.signal,
        }),
      ),
    );
    assert.equal(
      responses.filter((response) => response.status === 200).length,
      4,
    );
    assert.equal(
      responses.filter((response) => response.status === 429).length,
      1,
    );
    const readers = responses
      .filter((response) => response.status === 200)
      .map((response) => response.body!.getReader());
    await Promise.all(readers.map((reader) => frame(reader, "snapshot")));
    h.store.bump();
    h.publish();
    await Promise.all(readers.map((reader) => frame(reader, "change")));
    h.store.run("DELETE FROM console_sessions");
    h.publish();
    await Promise.all(
      readers.map(async (reader) => {
        while (!(await reader.read()).done) {}
      }),
    );
  },
);
test(
  "real scoped SSE emits invalidations and closes after session revocation",
  { timeout: 15000 },
  async (t) => {
    const h = await harness(t),
      user = await h.login();
    h.store.register({
      app: "restaurant",
      environment: "production",
      service: "api",
      type: "api",
      displayName: "API",
      metricNames: [],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const base = await listen(h);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(
      base + "/console/stream?app=restaurant&environment=production",
      { headers: { cookie: user.cookie }, signal: controller.signal },
    );
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await frame(reader, "snapshot");
    h.store.bump();
    h.publish();
    const change = await frame(reader, "change");
    assert(!change.includes(h.secrets.readToken));
    assert(!change.includes("metrics"));
    h.store.run("DELETE FROM console_sessions");
    let closed = false;
    while (!closed) closed = (await reader.read()).done;
    assert(closed);
    assert.equal(
      (
        await h.app.inject({
          url: "/console/api/catalog",
          headers: { cookie: user.cookie },
        })
      ).statusCode,
      401,
    );
  },
);
test(
  "SSE lifecycle rotates without extending authentication or upstream lifetime",
  { timeout: 10000 },
  async (t) => {
    const h = await harness(t, { streamLifetimeMs: 1000 }),
      user = await h.login();
    const base = await listen(h);
    const response = await fetch(
      base + "/console/stream?app=restaurant&environment=production",
      { headers: { cookie: user.cookie } },
    );
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await frame(reader, "snapshot");
    assert.equal((await reader.read()).done, true);
    assert.equal(
      (
        await h.app.inject({
          url: "/console/auth/session",
          headers: { cookie: user.cookie },
        })
      ).statusCode,
      200,
    );
  },
);
test(
  "Console streams are not held to the shared reader credential's ten-stream cap; other holders still are (#68)",
  { timeout: 30000 },
  async (t) => {
    const h = await harness(t);
    await h.operator("Admin");
    await h.operator("Viewer");
    const sessions = [
      await h.login(),
      await h.login("admin"),
      await h.login("viewer"),
    ];
    const base = await listen(h);
    const controllers: AbortController[] = [];
    t.after(() => controllers.forEach((controller) => controller.abort()));
    const open = (url: string, headers: Record<string, string>) => {
      const controller = new AbortController();
      controllers.push(controller);
      return fetch(url, { headers, signal: controller.signal });
    };
    const query = "?app=restaurant&environment=production";
    // Three users with four tabs each: twelve relayed streams.
    const tabs = await Promise.all(
      sessions.flatMap((session) =>
        [0, 1, 2, 3].map(() =>
          open(base + "/console/stream" + query, {
            cookie: session.cookie,
          }),
        ),
      ),
    );
    assert.deepEqual(
      tabs.map((response) => response.status),
      Array(12).fill(200),
    );
    await Promise.all(
      tabs.map((response) => frame(response.body!.getReader(), "snapshot")),
    );
    // A direct holder of the reader credential keeps the per-credential cap,
    // and the Console's streams do not use it up.
    const direct = [];
    for (let i = 0; i < 11; i++)
      direct.push(
        (
          await open(base + "/v1/stream" + query, {
            authorization: "Bearer " + h.secrets.readToken,
          })
        ).status,
      );
    assert.deepEqual(direct, [...Array(10).fill(200), 429]);
  },
);
test(
  "Console streams leave reserved collector slots to direct readers and are capped per user across sessions",
  { timeout: 30000 },
  async (t) => {
    // Ten slots: the Console's relayed streams may hold eight (two reserved).
    const h = await harness(t, { environment: { HM_MAX_SSE_CLIENTS: "10" } });
    await h.operator("Admin");
    await h.operator("Viewer");
    const first = await h.login(),
      owner = [first, await h.login(), await signIn(h, first.session)];
    const admin = await h.login("admin"),
      viewer = await h.login("viewer");
    const base = await listen(h);
    const controllers: AbortController[] = [];
    t.after(() => controllers.forEach((controller) => controller.abort()));
    const query = "?app=restaurant&environment=production";
    const open = async (url: string, headers: Record<string, string>) => {
      const controller = new AbortController();
      controllers.push(controller);
      const response = await fetch(url, {
        headers,
        signal: controller.signal,
      });
      if (response.status === 200)
        await frame(response.body!.getReader(), "snapshot");
      return response.status;
    };
    const tab = (cookie: string) =>
      open(base + "/console/stream" + query, { cookie });
    // One user with three sessions gets eight streams, not twelve.
    const ownerTabs = [];
    for (const session of owner)
      for (let i = 0; i < 4; i++) ownerTabs.push(await tab(session.cookie));
    assert.deepEqual(ownerTabs, [...Array(8).fill(200), 429, 429, 429, 429]);
    // Other users fill the rest of the Console's share, which stops at eight
    // of the ten collector slots.
    assert.equal(await tab(admin.cookie), 429);
    // Closing two of the owner's tabs frees two Console slots (once the
    // relay notices the disconnect).
    controllers.slice(0, 2).forEach((controller) => controller.abort());
    let admitted = 429;
    for (let i = 0; i < 50 && admitted !== 200; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      admitted = await tab(admin.cookie);
    }
    assert.equal(admitted, 200);
    assert.deepEqual(
      [await tab(viewer.cookie), await tab(viewer.cookie)],
      [200, 429],
    );
    // The reserved slots still take direct reader-token streams.
    const direct = [];
    for (let i = 0; i < 3; i++)
      direct.push(
        await open(base + "/v1/stream" + query, {
          authorization: "Bearer " + h.secrets.readToken,
        }),
      );
    assert.deepEqual(direct, [200, 200, 429]);
  },
);
test(
  "the collector itself keeps reserved stream slots from Console-signed streams",
  { timeout: 30000 },
  async (t) => {
    // Five slots: Console-signed streams may hold four.
    const h = await harness(t, { environment: { HM_MAX_SSE_CLIENTS: "5" } });
    const base = await listen(h);
    const credential = h.store.authenticate("Bearer " + h.secrets.readToken);
    const controllers: AbortController[] = [];
    t.after(() => controllers.forEach((controller) => controller.abort()));
    const path = "/v1/stream?app=restaurant&environment=production";
    const open = async (headers: Record<string, string>) => {
      const controller = new AbortController();
      controllers.push(controller);
      const response = await fetch(base + path, {
        headers: {
          authorization: "Bearer " + h.secrets.readToken,
          ...headers,
        },
        signal: controller.signal,
      });
      if (response.status === 200)
        await frame(response.body!.getReader(), "snapshot");
      return response.status;
    };
    // Signed the way the Console relay signs, straight to the collector.
    const signed = () => {
      const assertion = {
        actor: `console:${h.owner.id}`,
        timestamp: Date.now(),
        nonce: randomBytes(16).toString("hex"),
      };
      return open({
        "x-monitor-actor": assertion.actor,
        "x-monitor-time": String(assertion.timestamp),
        "x-monitor-nonce": assertion.nonce,
        "x-monitor-signature": actorSignature(
          h.secrets.actorKey,
          credential.id,
          "GET",
          path,
          null,
          assertion,
        ),
      });
    };
    const relayed = [];
    for (let i = 0; i < 5; i++) relayed.push(await signed());
    assert.deepEqual(relayed, [200, 200, 200, 200, 429]);
    assert.deepEqual([await open({}), await open({})], [200, 429]);
  },
);
test("a HEAD request opens no stream", { timeout: 10000 }, async (t) => {
  const h = await harness(t),
    user = await h.login();
  const base = await listen(h);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const url = base + "/console/stream?app=restaurant&environment=production";
  const headers = { cookie: user.cookie };
  // More than one session may hold.
  for (let i = 0; i < 5; i++) {
    const head = await fetch(url, {
      method: "HEAD",
      headers,
      signal: controller.signal,
    });
    assert.equal(head.status, 404);
  }
  const response = await fetch(url, { headers, signal: controller.signal });
  assert.equal(response.status, 200);
});
