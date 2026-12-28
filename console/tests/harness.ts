import { resolve } from "node:path";
import { fixtureDirectory } from "../../tests/owned-directory.js";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import { configuration } from "../../src/config.js";
import { Store } from "../../src/store.js";
import { MemoryTraces } from "../../src/memory-traces.js";
import { createMonitor } from "../../src/server.js";
import { mountConsole } from "../server/integration/mount.js";
import { migrateConsole } from "../server/integration/schema.js";
import { createUser, type User, type Role } from "../server/auth/identity.js";
import { bootstrapOwner } from "../server/bootstrap/service.js";
import { readSecrets } from "../server/integration/secrets.js";
import { totp, unseal } from "../server/auth/crypto.js";
import type { AuthSession, Envelope } from "../src/api/types.js";

export const testPassword = "Console-test-password-2026";
type HarnessOptions = {
  timers?: boolean;
  origin?: string;
  directory?: string;
  streamLifetimeMs?: number;
  /** Failed-login rows kept before eviction (scaled down for flood tests). */
  attemptCapacity?: number;
  beforeMount?: (app: FastifyInstance) => void;
  staticDir?: string;
  /** Extra collector configuration (HM_*) for qualification fixtures. */
  environment?: Record<string, string>;
};
/**
 * Stops the clock one second into a minute, so a test that counts requests
 * per minute cannot cross into the next minute. Call it before `harness`:
 * the limiters take the clock when they are created.
 */
export function holdMinute(t: TestContext) {
  const now = Math.floor(Date.now() / 60000) * 60000 + 1000;
  t.mock.method(Date, "now", () => now);
}
export async function harness(t?: TestContext, options: HarnessOptions = {}) {
  const allocation = fixtureDirectory("pulserill-console-", options.directory);
  let opened: Store | undefined;
  let stop: (() => Promise<void>) | undefined;
  const cleanup = async () => {
    try {
      if (stop) await stop();
      else if (opened?.db.open) opened.close();
    } finally {
      allocation.cleanup();
    }
  };
  t?.after(cleanup);
  try {
    return await createHarness(
      allocation.directory,
      options,
      cleanup,
      (store) => {
        opened = store;
        stop = undefined;
      },
      (close) => {
        stop = close;
      },
    );
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function createHarness(
  data: string,
  {
    timers = false,
    origin = "http://127.0.0.1:4187",
    streamLifetimeMs,
    attemptCapacity,
    beforeMount,
    staticDir,
    environment = {},
  }: HarnessOptions,
  cleanup: () => Promise<void>,
  opened: (store: Store) => void,
  started: (stop: () => Promise<void>) => void,
) {
  const actorKey = randomBytes(32).toString("hex");
  const config = configuration({
    NODE_ENV: "test",
    HM_DATA_DIR: data,
    HM_DISK_HEADROOM_MB: "0",
    HM_ACTOR_KEY: actorKey,
    HM_REQUESTS_PER_MINUTE: "120",
    HM_MAX_SAMPLE_RATE: "0.1",
    HM_MAX_DIAGNOSTIC_SAMPLE_RATE: "0.1",
    ...environment,
  });
  // The demo and browser fixtures also run outside node:test. Keep their
  // telemetry isolated from any ClickHouse installation on the host.
  let traces: MemoryTraces | undefined;
  const openStore = () => {
    const current = new Store(config);
    traces = new MemoryTraces(config, current, traces);
    return Object.assign(current, { memoryTraces: traces });
  };
  let store = openStore();
  opened(store);
  migrateConsole(store);
  const scopes = [{ app: "restaurant", environment: "production" }];
  const owner = await bootstrapOwner(store, "owner", testPassword);
  const secrets = readSecrets(config.dataDir);
  const runtime = () =>
    createMonitor({
      store,
      config,
      timers,
      logger: false,
      mountConsole: async (app, store) => {
        beforeMount?.(app);
        await mountConsole(app, store, {
          secrets,
          origin,
          staticDir:
            staticDir ??
            process.env.PULSERILL_TEST_STATIC_DIR ??
            resolve("dist"),
          streamLifetimeMs,
          attemptCapacity,
        });
      },
    });
  let monitor = await runtime();
  let stopped = false;
  let address: { address: string; port: number } | null = null;
  const stop = async () => {
    if (!stopped) {
      const current = monitor.app.server.address();
      address = current && typeof current !== "string" ? current : null;
      await monitor.close();
      stopped = true;
    }
  };
  const restart = async () => {
    if (!stopped) throw new Error("Stop test collector before restart");
    store = openStore();
    opened(store);
    monitor = await runtime();
    stopped = false;
    started(stop);
    if (address)
      await monitor.app.listen({ host: address.address, port: address.port });
  };
  started(stop);
  async function login(username = "owner", password = testPassword) {
    const response = await monitor.app.inject({
      method: "POST",
      url: "/console/auth/login",
      headers: { origin, "content-type": "application/json" },
      payload: { username, password },
    });
    if (response.statusCode !== 200)
      throw new Error(`Test login rejected: ${response.statusCode}`);
    let cookie = String(response.headers["set-cookie"]).split(";")[0],
      session = response.json<AuthSession>();
    const user = store.one<User>(
      "SELECT * FROM console_users WHERE username=?",
      username,
    )!;
    let code: string;
    if (!user.totp) {
      const enrollment = await monitor.app.inject({
        method: "POST",
        url: "/console/auth/enrollment",
        headers: { origin, cookie, "x-csrf-token": session.csrf },
        payload: {},
      });
      code = totp(enrollment.json<{ secret: string }>().secret);
    } else {
      const recovery = await monitor.app.inject({
        method: "GET",
        url: "/console/auth/session",
        headers: { cookie },
      });
      void recovery;
      const secret = unseal(
        user.totp,
        Buffer.from(secrets.encryptionKey, "base64url"),
        user.id,
      );
      code = totp(secret, Math.floor(Date.now() / 30000) + 1);
    }
    const verified = await monitor.app.inject({
      method: "POST",
      url: "/console/auth/verify",
      headers: { origin, cookie, "x-csrf-token": session.csrf },
      payload: { code },
    });
    if (verified.statusCode !== 200)
      throw new Error(`Test MFA rejected: ${verified.statusCode}`);
    const cookies = [verified.headers["set-cookie"] ?? []]
      .flat()
      .map((value) => String(value).split(";")[0]);
    cookie = cookies[0];
    session = verified.json<AuthSession>();
    return {
      cookie,
      /** The known-device cookie set by the verified login. */
      device: cookies.find((value) => value.includes("-device=")),
      session,
      headers: { origin, cookie, "x-csrf-token": session.csrf },
    };
  }
  async function operator(role: Role, scope = scopes) {
    return createUser(store, role.toLowerCase(), testPassword, role, scope);
  }
  async function get<T>(url: string, cookie: string) {
    return monitor.app
      .inject({ method: "GET", url, headers: { cookie } })
      .then((response) => ({ response, value: response.json<Envelope<T>>() }));
  }
  return {
    get app() {
      return monitor.app;
    },
    get store() {
      return store;
    },
    evaluate: (now?: number) => monitor.evaluate(now),
    publish: () => monitor.publish(),
    close: stop,
    stop,
    restart,
    secrets,
    owner,
    data,
    origin,
    login,
    operator,
    get,
    cleanup,
  };
}
