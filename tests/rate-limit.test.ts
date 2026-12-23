import test from "node:test";
import assert from "node:assert/strict";
import { Agent, request as httpRequest } from "node:http";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.js";
import { createStorageRuntime } from "../src/storage-runtime.js";
import { MinuteLimiter, clientKey } from "../src/rate-limit.js";

type Sent = { status: number; error?: string };

/** A storage runtime behind HM_TRUSTED_PROXIES=127.0.0.1 with two ingest sources. */
async function runtime(env: NodeJS.ProcessEnv = {}) {
  const f = fixture({
    NODE_ENV: "test",
    HM_TRUSTED_PROXIES: "127.0.0.1",
    ...env,
  });
  f.store.register({
    ...f.scope,
    service: "worker",
    type: "worker",
    displayName: "Worker",
    metricNames: ["http.requests"],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  const worker = f.store.issue({
    role: "ingest",
    owner: "tests",
    scopes: [f.scope],
    service: "worker",
  });
  f.store.close();
  const monitor = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
    mount: {
      module: new URL("./one-minute-mount.js", import.meta.url).href,
      options: {},
    },
  });
  const endpoint = new URL(
    await monitor.app.listen({ host: "127.0.0.1", port: 0 }),
  );
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const send = (
    path: string,
    options: {
      forwarded?: string;
      token?: string;
      body?: unknown;
      localAddress?: string;
    } = {},
  ) =>
    new Promise<Sent>((resolve, reject) => {
      const payload =
        options.body === undefined ? undefined : JSON.stringify(options.body);
      const request = httpRequest(
        {
          host: endpoint.hostname,
          port: endpoint.port,
          path,
          method: payload ? "POST" : "GET",
          // An alias source address needs its own socket.
          ...(options.localAddress
            ? { agent: false, localAddress: options.localAddress }
            : { agent }),
          headers: {
            ...(options.forwarded
              ? { "x-forwarded-for": options.forwarded }
              : {}),
            ...(options.token
              ? { authorization: "Bearer " + options.token }
              : {}),
            ...(payload ? { "content-type": "application/json" } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            let error: string | undefined;
            try {
              error = (JSON.parse(text) as { error?: string }).error;
            } catch {}
            resolve({ status: response.statusCode!, error });
          });
        },
      );
      request.on("error", reject);
      request.end(payload);
    });
  const sequences = new Map<string, { boot: string; sequence: number }>();
  const heartbeat = (service: "api" | "worker") => {
    const state = sequences.get(service) ?? { boot: randomUUID(), sequence: 0 };
    sequences.set(service, state);
    const now = Date.now() - 100;
    return {
      version: 1,
      ...f.scope,
      service,
      instance: "node-1",
      boot: state.boot,
      sequence: ++state.sequence,
      start: now,
      end: now,
      status: "Healthy",
      reason: "connected",
      capabilities: [],
      dependencies: [],
    };
  };
  return {
    send,
    tokens: { api: f.ingest.token, worker: worker.token, read: f.read.token },
    // Authenticated ingest from one client.
    ingest: (
      service: "api" | "worker",
      client: { forwarded?: string; localAddress?: string },
    ) =>
      send("/v1/ingest/heartbeat", {
        ...client,
        token: service === "api" ? f.ingest.token : worker.token,
        body: heartbeat(service),
      }),
    // A guessed (well-formed, unknown) token from one client.
    guess: (forwarded: string) =>
      send("/v1/apps", {
        forwarded,
        token: "hm_" + "0".repeat(24) + "." + "A".repeat(43),
      }),
    close: async () => {
      agent.destroy();
      try {
        await monitor.close();
      } finally {
        f.destroy();
      }
    },
  };
}

function ipv4(index: number) {
  return `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`;
}

/** Whether this host can originate connections from 127.0.0.0/8 aliases. */
async function loopbackAliases() {
  const { createServer } = await import("node:net");
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    return await new Promise<boolean>((resolve) => {
      import("node:net").then(({ connect }) => {
        const socket = connect({ host: "127.0.0.1", port, localAddress: "127.0.0.2" });
        socket.once("connect", () => {
          socket.destroy();
          resolve(true);
        });
        socket.once("error", () => resolve(false));
      });
    });
  } finally {
    server.close();
  }
}

test("client keys group IPv6 by /64, keep IPv4 whole and unwrap IPv4-mapped IPv6", () => {
  assert.equal(clientKey("203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("::FFFF:cb00:7109"), "203.0.113.9");
  assert.equal(clientKey("2001:db8:1:2::5"), "2001:db8:1:2::/64");
  assert.equal(
    clientKey("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff"),
    "2001:db8:1:2::/64",
  );
  assert.equal(clientKey("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(clientKey("::1"), "0:0:0:0::/64");
  assert.equal(clientKey("64:ff9b::203.0.113.9"), "64:ff9b:0:0::/64");
  assert.notEqual(clientKey("2001:db8:1:2::1"), clientKey("2001:db8:1:3::1"));
  // Not an address: used as given rather than merged with anything.
  assert.equal(clientKey("unknown"), "unknown");
  // A closed socket has no address; it must not throw.
  assert.equal(clientKey(undefined), "");
});

test("the minute limiter evicts least recently used keys and never exceeds its bound", () => {
  let now = 120000;
  const limiter = new MinuteLimiter(10000, () => now);
  for (let i = 0; i < 100000; i++) limiter.hit(clientKey(ipv4(i)));
  assert.equal(limiter.size, 10000);
  // The newest keys survive; the oldest were evicted.
  assert.equal(limiter.count(ipv4(99999)), 1);
  assert.equal(limiter.count(ipv4(0)), 0);
  // A recently used key is kept while untouched ones are evicted around it.
  const small = new MinuteLimiter(3, () => now);
  small.hit("a");
  small.hit("b");
  small.hit("c");
  small.hit("a");
  small.hit("d");
  assert.equal(small.count("a"), 2);
  assert.equal(small.count("b"), 0);
  assert.equal(small.size, 3);
  // Counts only describe the current minute.
  now += 60000;
  assert.equal(limiter.size, 0);
  assert.equal(small.count("a"), 0);
});

test("1,500 distinct clients with valid tokens are never refused for address capacity", async () => {
  const r = await runtime({
    HM_REQUESTS_PER_MINUTE: "1000",
    HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
    HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
    HM_MAX_APP_POINTS_PER_MINUTE: "50000",
    HM_MAX_INGEST_POINTS_PER_MINUTE: "100000",
  });
  try {
    const aliases = (await loopbackAliases()) ? 100 : 0;
    const statuses = new Map<string, number>();
    for (let i = 0; i < 1500; i++) {
      // Alternate sources so each token stays below its 1,000 a minute.
      const service = i % 2 ? "worker" : "api";
      const result =
        i < aliases
          ? // Direct peers 127.0.0.2..: untrusted, so each is its own client.
            await r.ingest(service, { localAddress: `127.0.0.${i + 2}` })
          : // Through the trusted proxy, one distinct client each.
            await r.ingest(service, { forwarded: ipv4(i) });
      const key = `${result.status} ${result.error ?? ""}`.trim();
      statuses.set(key, (statuses.get(key) ?? 0) + 1);
    }
    assert.deepEqual(Object.fromEntries(statuses), { "200": 1500 });
  } finally {
    await r.close();
  }
});

test("failed authentication is limited per client address", async () => {
  // HM_REQUESTS_PER_MINUTE=10 allows 100 failed attempts per client a minute.
  const r = await runtime({ HM_REQUESTS_PER_MINUTE: "10" });
  try {
    for (let i = 0; i < 100; i++)
      assert.equal((await r.guess("203.0.113.1")).status, 401);
    assert.deepEqual(await r.guess("203.0.113.1"), {
      status: 429,
      error: "rate_limit",
    });
    // Missing and malformed tokens count the same way and stay refused.
    assert.equal(
      (await r.send("/v1/apps", { forwarded: "203.0.113.1" })).status,
      429,
    );
    // An IPv4-mapped form of the same address is the same client.
    assert.equal((await r.guess("::ffff:203.0.113.1")).status, 429);
    // Other clients and valid tokens elsewhere are unaffected.
    assert.equal((await r.guess("203.0.113.2")).status, 401);
    assert.equal(
      (await r.send("/v1/apps", { forwarded: "203.0.113.2", token: r.tokens.read }))
        .status,
      200,
    );
    // Valid credentials are never limited by address: users sharing the
    // limited address (NAT, CGNAT) keep working with their own tokens.
    assert.equal(
      (await r.send("/v1/apps", { forwarded: "203.0.113.1", token: r.tokens.read }))
        .status,
      200,
    );
    assert.equal((await r.ingest("api", { forwarded: "203.0.113.1" })).status, 200);
    assert.equal((await r.guess("203.0.113.1")).status, 429);
  } finally {
    await r.close();
  }
});

test("failed authentication from one IPv6 /64 is limited as one client", async () => {
  const r = await runtime({ HM_REQUESTS_PER_MINUTE: "10" });
  try {
    for (let i = 0; i < 100; i++)
      assert.equal(
        (await r.guess(`2001:db8:1:2:${(i + 1).toString(16)}::${i + 7}`))
          .status,
        401,
      );
    assert.deepEqual(await r.guess("2001:db8:1:2:ffff:ffff:ffff:ffff"), {
      status: 429,
      error: "rate_limit",
    });
    // A valid token from inside the limited /64 still works.
    assert.equal(
      (
        await r.send("/v1/apps", {
          forwarded: "2001:db8:1:2::beef",
          token: r.tokens.read,
        })
      ).status,
      200,
    );
    assert.equal((await r.guess("2001:db8:1:3::1")).status, 401);
    assert.equal(
      (
        await r.send("/v1/apps", {
          forwarded: "2001:db8:1:3::2",
          token: r.tokens.read,
        })
      ).status,
      200,
    );
  } finally {
    await r.close();
  }
});

test("many distinct failing clients never block a valid token", async () => {
  const r = await runtime({ HM_REQUESTS_PER_MINUTE: "10" });
  try {
    // More distinct failing addresses than the old hard 1,000 key cap.
    for (let i = 0; i < 1500; i++)
      assert.equal((await r.guess(ipv4(i))).status, 401);
    assert.equal(
      (await r.send("/v1/apps", { forwarded: "198.51.100.7", token: r.tokens.read }))
        .status,
      200,
    );
    assert.equal((await r.ingest("api", { forwarded: "198.51.100.8" })).status, 200);
  } finally {
    await r.close();
  }
});

test("the per-token limit holds whichever addresses a token is used from", async () => {
  const r = await runtime({ HM_REQUESTS_PER_MINUTE: "10" });
  try {
    for (let i = 0; i < 10; i++)
      assert.equal(
        (await r.send("/v1/apps", { forwarded: ipv4(i), token: r.tokens.read }))
          .status,
        200,
      );
    assert.deepEqual(
      await r.send("/v1/apps", { forwarded: ipv4(99), token: r.tokens.read }),
      { status: 429, error: "rate_limit" },
    );
    // Another credential has its own allowance.
    assert.equal((await r.ingest("api", { forwarded: ipv4(99) })).status, 200);
    // Hitting a credential limit is not a failed authentication.
    assert.equal((await r.guess(ipv4(99))).status, 401);
  } finally {
    await r.close();
  }
});
