import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.js";
import { configuration } from "../src/config.js";
import { createStorageRuntime } from "../src/storage-runtime.js";

async function runtime(env: NodeJS.ProcessEnv) {
  const f = fixture({ NODE_ENV: "test", ...env });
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
  const endpoint = await monitor.app.listen({ host: "127.0.0.1", port: 0 });
  const client = async (forwarded?: string) => {
    const response = await fetch(endpoint + "/fixture/client", {
      headers: forwarded ? { "x-forwarded-for": forwarded } : {},
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { ip: string; forwarded: string };
  };
  const collector = (forwarded: string) =>
    fetch(endpoint + "/v1/apps", {
      headers: {
        "x-forwarded-for": forwarded,
        authorization: "Bearer hm_invalid",
      },
    }).then((response) => response.status);
  return {
    client,
    collector,
    close: async () => {
      try {
        await monitor.close();
      } finally {
        f.destroy();
      }
    },
  };
}

test("HM_TRUSTED_PROXIES accepts IPs and CIDRs and rejects anything else", () => {
  const base = { NODE_ENV: "test", HM_DATA_DIR: "/tmp/unused" };
  assert.deepEqual(
    configuration({
      ...base,
      HM_TRUSTED_PROXIES: " 10.0.0.0/8, ::1 ,fd00::/8,172.30.0.10",
    }).trustedProxies,
    ["10.0.0.0/8", "::1", "fd00::/8", "172.30.0.10"],
  );
  assert.deepEqual(configuration(base).trustedProxies, []);
  for (const bad of [
    "caddy",
    "10.0.0.0/33",
    "::1/129",
    "10.0.0.1/8/1",
    "10.0.0.0/",
    "10.0.0.0/-1",
    "*",
  ])
    assert.throws(
      () => configuration({ ...base, HM_TRUSTED_PROXIES: bad }),
      /HM_TRUSTED_PROXIES/,
      bad,
    );
});

test("without trusted proxies a forged X-Forwarded-For is ignored", async () => {
  const r = await runtime({});
  try {
    assert.deepEqual(await r.client("203.0.113.9"), {
      ip: "127.0.0.1",
      forwarded: "127.0.0.1",
    });
  } finally {
    await r.close();
  }
});

test("a peer outside HM_TRUSTED_PROXIES cannot forge its address", async () => {
  const r = await runtime({ HM_TRUSTED_PROXIES: "10.9.9.9,192.168.0.0/16" });
  try {
    assert.equal((await r.client("203.0.113.9")).ip, "127.0.0.1");
  } finally {
    await r.close();
  }
});

test("a trusted proxy resolves the rightmost untrusted client address", async () => {
  const r = await runtime({ HM_TRUSTED_PROXIES: "127.0.0.1" });
  try {
    assert.equal((await r.client()).ip, "127.0.0.1");
    assert.equal((await r.client("203.0.113.9")).ip, "203.0.113.9");
    // A client-supplied entry left of the proxy-appended address is ignored.
    assert.equal(
      (await r.client("198.51.100.1, 203.0.113.9")).ip,
      "203.0.113.9",
    );
    // Hops through further trusted proxies are skipped.
    assert.equal((await r.client("203.0.113.9, 127.0.0.1")).ip, "203.0.113.9");
    // The worker receives exactly one resolved address, never the raw chain.
    assert.deepEqual(await r.client("198.51.100.1, 203.0.113.9"), {
      ip: "203.0.113.9",
      forwarded: "203.0.113.9",
    });
  } finally {
    await r.close();
  }
});

test("behind a trusted proxy the per-IP limit applies per client, and an untrusted peer cannot rotate past it", async () => {
  // HM_REQUESTS_PER_MINUTE=10 gives a per-address cap of 100 per minute.
  const trusted = await runtime({
    HM_TRUSTED_PROXIES: "127.0.0.1",
    HM_REQUESTS_PER_MINUTE: "10",
  });
  try {
    for (let i = 0; i < 100; i++)
      assert.equal(await trusted.collector("203.0.113.1"), 401);
    assert.equal(await trusted.collector("203.0.113.1"), 429);
    assert.equal(await trusted.collector("203.0.113.2"), 401);
  } finally {
    await trusted.close();
  }
  const untrusted = await runtime({ HM_REQUESTS_PER_MINUTE: "10" });
  try {
    for (let i = 0; i < 100; i++)
      assert.equal(await untrusted.collector(`203.0.113.${i}`), 401);
    assert.equal(await untrusted.collector("198.51.100.200"), 429);
  } finally {
    await untrusted.close();
  }
});
