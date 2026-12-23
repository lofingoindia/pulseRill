import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
import { fixtureDirectory } from "../../tests/owned-directory.js";
import { configuration } from "../../src/config.js";
import { Store } from "../../src/store.js";
import { createStorageRuntime } from "../../src/storage-runtime.js";
import { bootstrapOwner } from "../server/bootstrap/service.js";
import { readSecrets } from "../server/integration/secrets.js";
import type { mountConsole } from "../server/integration/mount.js";
import { testPassword } from "./harness.js";

// Issue #204: the network front put console password checks in the same
// active slots and queue as SDK ingest. A password check can wait in the
// console's password pool for up to 10 s, so a few dozen parallel logins held
// every slot and the whole collector answered 503, ingest included.
//
// The ingest bound: an SDK-like stream (a metrics or a trace packet every
// 100 ms) keeps getting 2xx, with a median within INGEST_MEDIAN_MS and every
// packet within INGEST_MAX_MS, while 64 parallel logins (wrong passwords and
// unknown users, from random client addresses) run for FLOOD_MS. On a 4-vCPU
// machine the stream alone takes about 8 ms a packet; so does it during the
// flood (max about 30 ms). The tail bound is loose because the Console suite
// runs test files in parallel; the median is what tells a starved stream
// (about 200 ms when password checks held its upstream sockets).
const INGEST_MEDIAN_MS = 50;
const INGEST_MAX_MS = 1000;
const FLOOD_MS = 6000;
const FLOOD = 64;

test(
  "a 64-way login flood does not starve SDK ingest at the network front",
  { timeout: 60000 },
  async (t) => {
    const allocation = fixtureDirectory("pulserill-console-");
    t.after(() => allocation.cleanup());
    const origin = "http://127.0.0.1:4187";
    const config = configuration({
      NODE_ENV: "test",
      HM_DATA_DIR: allocation.directory,
      HM_DISK_HEADROOM_MB: "0",
      HM_ACTOR_KEY: randomBytes(32).toString("hex"),
      HM_REQUESTS_PER_MINUTE: "1000",
      // X-Forwarded-For stands in for many client networks.
      HM_TRUSTED_PROXIES: "127.0.0.1",
    });
    const scope = { app: "restaurant", environment: "production" };
    const store = new Store(config);
    let token: string;
    try {
      await bootstrapOwner(store, "owner", testPassword);
      store.register({
        ...scope,
        service: "api",
        type: "api",
        displayName: "Orders",
        metricNames: ["http.requests"],
        labels: { route: ["/orders/:id"] },
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
      token = store.issue({
        role: "ingest",
        owner: "flood-test",
        scopes: [scope],
        service: "api",
      }).token;
    } finally {
      store.close();
    }
    const runtime = await createStorageRuntime({
      config,
      timers: false,
      background: false,
      listen: { host: "127.0.0.1", port: 0 },
      mount: {
        module: new URL("../server/integration/mount.ts", import.meta.url).href,
        options: {
          secrets: readSecrets(config.dataDir),
          origin,
          staticDir: join(allocation.directory, "no-static"),
        } satisfies Parameters<typeof mountConsole>[2],
      },
    });
    t.after(() => runtime.close());
    const { port } = runtime.app.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    const boot = randomUUID();
    let sequence = 0,
      span = 0,
      metricsEnd = 0;
    const packet = (kind: "metrics" | "traces") => {
      const now = Date.now(),
        end = now - 100,
        minute = Math.floor(end / 60000) * 60000;
      const identity = {
        ...scope,
        service: "api",
        instance: "node-1",
        boot,
        sequence: ++sequence,
        // A packet's interval stays inside one minute.
        start: Math.max(end - 1000, minute),
        end,
      };
      if (kind === "metrics")
        return {
          // Metric intervals of one boot follow each other.
          ...identity,
          start: Math.max(metricsEnd, identity.start),
          end: (metricsEnd = end),
          version: 1,
          metrics: [
            {
              name: "http.requests",
              value: 1,
              labels: { route: "/orders/:id" },
            },
          ],
        };
      span++;
      return {
        ...identity,
        version: 2,
        resource: { attributes: { "service.name": "api" } },
        spans: [
          {
            traceId: span.toString(16).padStart(32, "0"),
            spanId: span.toString(16).padStart(16, "0"),
            name: "GET /orders/:id",
            kind: "server",
            start: now - 1000,
            durationMs: 3,
          },
        ],
      };
    };
    const ingest = async (kind: "metrics" | "traces") => {
      const started = performance.now();
      const response = await fetch(`${base}/v1/ingest/${kind}`, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          "x-forwarded-for": "10.200.0.1",
        },
        body: JSON.stringify(packet(kind)),
      });
      const body = await response.text();
      return {
        kind,
        status: response.status,
        ms: performance.now() - started,
        body,
      };
    };
    const address = () =>
      `${(1 + Math.random() * 222) | 0}.${(Math.random() * 256) | 0}.${(Math.random() * 256) | 0}.${1 + ((Math.random() * 254) | 0)}`;
    const login = async (username: string, password: string, from: string) => {
      const response = await fetch(`${base}/console/auth/login`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-forwarded-for": from,
        },
        body: JSON.stringify({ username, password }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      return `${response.status}${body.error ? ":" + body.error : ""}`;
    };

    // Baseline: the stream alone.
    const baseline: Awaited<ReturnType<typeof ingest>>[] = [];
    for (let i = 0; i < 10; i++) {
      baseline.push(await ingest(i % 2 ? "traces" : "metrics"));
      await pause(100);
    }
    assert.ok(
      baseline.every((result) => result.status === 200),
      JSON.stringify(baseline.filter((result) => result.status !== 200)),
    );

    let flooding = true;
    const codes: Record<string, number> = {};
    const flood = Array.from({ length: FLOOD }, async (_, worker) => {
      while (flooding) {
        // Wrong passwords for the Owner and for unknown users, each from a
        // new address so no single network or address gate cuts it off.
        const code = await login(
          worker % 2 ? "owner" : `nobody${worker}`,
          "wrong-password-" + worker,
          address(),
        );
        codes[code] = (codes[code] ?? 0) + 1;
      }
    });
    const stream: Awaited<ReturnType<typeof ingest>>[] = [];
    const owner: string[] = [];
    const deadline = performance.now() + FLOOD_MS;
    let tick = 0;
    await pause(300); // the flood is in full swing
    while (performance.now() < deadline) {
      const pending = ingest(tick % 2 ? "traces" : "metrics");
      // The Owner's correct password from another network, for the report.
      if (tick % 10 === 5)
        void login("owner", testPassword, address()).then((code) =>
          owner.push(code),
        );
      stream.push(await pending);
      tick++;
      await pause(100);
    }
    flooding = false;
    await Promise.all(flood);

    const latencies = stream.map((result) => result.ms).sort((a, b) => a - b);
    const quantile = (q: number) =>
      Math.round(
        latencies[
          Math.min(latencies.length - 1, Math.floor(q * latencies.length))
        ],
      );
    t.diagnostic(
      `baseline max ${Math.round(Math.max(...baseline.map((r) => r.ms)))} ms; ` +
        `during flood: ${stream.length} packets, p50 ${quantile(0.5)} ms, p99 ${quantile(0.99)} ms, max ${Math.round(latencies.at(-1)!)} ms; ` +
        `flood ${JSON.stringify(codes)}; owner ${JSON.stringify(owner)}`,
    );
    const attempts = Object.values(codes).reduce((sum, n) => sum + n, 0);
    assert.ok(attempts >= FLOOD, `the flood made ${attempts} attempts`);
    assert.ok(stream.length >= 30, `only ${stream.length} ingest packets ran`);
    const refused = stream.filter((result) => result.status !== 200);
    assert.deepEqual(
      refused.map((result) => `${result.kind} ${result.status} ${result.body}`),
      [],
      "ingest must keep getting 2xx during a login flood",
    );
    assert.ok(
      quantile(0.5) <= INGEST_MEDIAN_MS,
      `ingest took a median ${quantile(0.5)} ms during the flood (bound ${INGEST_MEDIAN_MS} ms)`,
    );
    assert.ok(
      latencies.at(-1)! <= INGEST_MAX_MS,
      `ingest took up to ${Math.round(latencies.at(-1)!)} ms during the flood (bound ${INGEST_MAX_MS} ms)`,
    );
    // Logins are refused only as logins: never as a full storage queue.
    assert.deepEqual(
      Object.keys(codes).filter((code) => code.includes("storage_")),
      [],
    );
  },
);
