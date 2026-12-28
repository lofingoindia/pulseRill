// What a person at a terminal sees when an operator command or the collector
// itself cannot run: one line on stderr and exit code 1, never a stack for a
// mistake they can fix, and never the content of a private file or setting.
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureDirectory } from "./owned-directory.js";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
import { createBackup } from "../src/backup.js";
import { ExpectedError, reportFailure } from "../src/expected-error.js";

const secret = "do-not-print-this-value";

async function run(
  script: "operator" | "main",
  args: string[],
  env: Record<string, string>,
) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL(`../src/${script}.js`, import.meta.url)), ...args],
    {
      env: { PATH: process.env.PATH, NODE_ENV: "test", HM_DISK_HEADROOM_MB: "0", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20000,
    },
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

/** Exactly one line, exit 1, no stack and no secret. */
function assertOneLine(
  result: Awaited<ReturnType<typeof run>>,
  expected: RegExp,
) {
  assert.match(result.stderr, /^ERROR: [^\n]+\n$/);
  assert.match(result.stderr, expected);
  assert.equal(result.code, 1);
  assert.ok(!(result.stderr + result.stdout).includes(secret));
}

const registration = {
  app: "shop",
  environment: "production",
  service: "api",
  type: "api",
  displayName: "Shop",
  metricNames: ["http.requests"],
  labels: {},
  dependencies: [],
  expectedCadenceSeconds: 60,
};

test("operator commands print one line and exit 1 for every mistake the operator can fix", async () => {
  const allocation = fixtureDirectory("operator-cli-");
  try {
    const data = join(allocation.directory, "data");
    const backups = join(allocation.directory, "backups");
    mkdirSync(backups);
    const env = { HM_DATA_DIR: data };
    const operator = (...args: string[]) => run("operator", args, env);
    const file = (name: string, content: string) => {
      const path = join(allocation.directory, name);
      writeFileSync(path, content);
      return path;
    };
    const sources = file("sources.json", JSON.stringify(registration));
    const registered = await operator("register", sources);
    assert.deepEqual(registered, { code: 0, stdout: "Sources registered.\n", stderr: "" });

    assertOneLine(await operator(), /Usage: operator version/);
    assertOneLine(await operator("revoke", "not-an-id"), /Usage: operator version/);
    assertOneLine(
      await operator("register", join(allocation.directory, "missing.json")),
      /ENOENT: no such file or directory, open '.*missing\.json'/,
    );
    assertOneLine(
      await operator("register", file("broken.json", `{"token": ${secret}}`)),
      /broken\.json is not valid JSON/,
    );
    assertOneLine(
      await operator("register", file("invalid.json", JSON.stringify({ ...registration, service: secret + "!" }))),
      /ERROR: service: /,
    );
    assertOneLine(await operator("register", file("empty.json", "[]")), /lists no service to register/);
    assertOneLine(
      await operator("register", file("second.json", JSON.stringify([registration, { ...registration, service: secret + "!" }]))),
      /ERROR: entry 1 \(counted from 0\): service: /,
    );
    assertOneLine(await operator("revoke", "0".repeat(24)), /No credential has the ID 0{24}; nothing was revoked/);
    assertOneLine(
      await operator("register", file("changed.json", JSON.stringify({ ...registration, displayName: "Other" }))),
      /registration_conflict: shop\/production\/api is already registered with different values/,
    );
    assertOneLine(
      await operator("issue", file("scope.json", JSON.stringify({ role: "read", owner: "ops", scopes: [{ app: "unknown", environment: "production" }] }))),
      /unknown_scope/,
    );
    assertOneLine(
      await run("operator", ["check"], { ...env, HM_ACTOR_KEY: secret }),
      /HM_ACTOR_KEY needs at least 32 bytes/,
    );
    assertOneLine(await run("operator", ["check"], { ...env, HM_PORT: secret }), /Invalid HM_PORT/);

    const { path } = await createBackup(data, backups);
    assertOneLine(await operator("restore", path), /Restore only into an empty data directory/);
    const live = new Store(configuration({ HM_DATA_DIR: data, HM_DISK_HEADROOM_MB: "0" }));
    try {
      for (const args of [["check"], ["backup", backups], ["restore", path]])
        assertOneLine(await operator(...args), /Another collector owns this database/);
    } finally {
      live.close();
    }
    appendFileSync(join(path, "monitor.sqlite"), "x");
    assertOneLine(await operator("verify", path), /Backup file does not match its checksum: monitor\.sqlite/);
    assertOneLine(await operator("verify", backups), /is not a complete PulseRill backup/);
    // The stack is one variable away.
    const debug = await run("operator", ["verify", path], { ...env, HM_DEBUG: "1" });
    assert.equal(debug.code, 1);
    assert.match(debug.stderr, /^ERROR: Backup file does not match[^\n]*\n[\s\S]*\n    at /);
  } finally {
    allocation.cleanup();
  }
});

test("the collector prints one line and exits 1 when it cannot start", async () => {
  const allocation = fixtureDirectory("collector-start-");
  const busy = createServer().listen(0, "127.0.0.1");
  await once(busy, "listening");
  try {
    const data = join(allocation.directory, "data");
    const port = String((busy.address() as { port: number }).port);
    const free = createServer().listen(0, "127.0.0.1");
    await once(free, "listening");
    const env = {
      HM_DATA_DIR: data,
      HM_PORT: String((free.address() as { port: number }).port),
      // Nothing listens there: the collector starts without ClickHouse.
      HM_CLICKHOUSE_URL: "http://127.0.0.1:1",
    };
    free.close();
    await once(free, "close");
    const live = new Store(configuration({ HM_DATA_DIR: data, HM_DISK_HEADROOM_MB: "0" }));
    try {
      assertOneLine(await run("main", [], env), /Another collector owns this database/);
    } finally {
      live.close();
    }
    // Each failed start closed the database: a row left here makes the next
    // start check the whole file.
    const assertClosed = () => {
      const db = new Database(join(data, "monitor.sqlite"), { readonly: true });
      try {
        assert.equal(db.prepare("SELECT 1 FROM collector_owner").get(), undefined);
      } finally {
        db.close();
      }
    };
    assertOneLine(await run("main", [], { ...env, HM_PORT: port }), /EADDRINUSE/);
    assertClosed();
    assertOneLine(await run("main", [], { ...env, HM_PORT: "80a" }), /Invalid HM_PORT/);
    assertOneLine(await run("main", [], { ...env, HM_CLICKHOUSE_URL: "" }), /ClickHouse is required/);
    assertClosed();
    // Failures inside the storage worker keep their reason.
    assertOneLine(
      await run("main", [], { ...env, HM_PROBES_FILE: join(allocation.directory, "none.json") }),
      /HM_PROBES_FILE: ENOENT: no such file or directory, open '.*none\.json'/,
    );
    assertClosed();
    const probes = join(allocation.directory, "probes.json");
    writeFileSync(probes, `[{"app": "${secret}!"}]`);
    assertOneLine(await run("main", [], { ...env, HM_PROBES_FILE: probes }), /ERROR: HM_PROBES_FILE: 0\.app: /);
    assertClosed();
    assertOneLine(
      await run("main", [], { ...env, HM_ALERT_URL: secret, HM_ALERT_TOKEN: "t".repeat(32) }),
      /HM_ALERT_URL or HM_ALERT_IPS refused: unsafe_network_target/,
    );
    assertClosed();
    assertOneLine(
      await run("main", [], { ...env, HM_ALERT_URL: "https://alerts.example", HM_ALERT_TOKEN: secret }),
      /HM_ALERT_TOKEN/,
    );
    assertClosed();
  } finally {
    busy.close();
    allocation.cleanup();
  }
});

test("test-alert sends one message as the collector would and says what became of it, also while the collector runs", async () => {
  const allocation = fixtureDirectory("operator-alert-");
  const bodies: Record<string, unknown>[] = [];
  let status = 200;
  const receiver = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    bodies.push({ path: request.url, key: request.headers["idempotency-key"], ...JSON.parse(body) });
    // A receiver may repeat what it was sent.
    response.writeHead(status).end(`${request.url} ${request.headers.authorization}`);
  }).listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const { port } = receiver.address() as { port: number };
  const env = {
    HM_DATA_DIR: join(allocation.directory, "data"),
    HM_ALERT_FORMAT: "slack",
    HM_ALERT_URL: `http://localhost:${port}/${secret}`,
    HM_ALERT_IPS: "127.0.0.1",
    HM_ALERT_ALLOW_LOOPBACK: "1",
  };
  const live = new Store(configuration({ HM_DATA_DIR: env.HM_DATA_DIR, HM_DISK_HEADROOM_MB: "0" }));
  const test = (overrides = {}) => run("operator", ["test-alert"], { ...env, ...overrides });
  try {
    const sent = { code: 0, stdout: `Test alert accepted by localhost:${port}.\n`, stderr: "" };
    assert.deepEqual(await test(), sent);
    assert.deepEqual(await test({ HM_ALERT_FORMAT: "", HM_ALERT_TOKEN: secret.repeat(2) }), sent);
    const [chat, own] = bodies;
    assert.equal(chat.text, "Test alert from PulseRill. Incidents will be announced here.");
    assert.match(String(own.key), /^test-\d+$/);
    assert.deepEqual(own, { path: `/${secret}`, key: own.key, version: 1, deliveryId: own.key, event: "test" });

    status = 404;
    assertOneLine(await test(), /ERROR: localhost:\d+ refused the test alert: HTTP 404\n/);
    receiver.close();
    receiver.closeAllConnections();
    assertOneLine(await test(), /did not reach localhost:\d+: .*ECONNREFUSED/);
    assertOneLine(await test({ HM_ALERT_IPS: "127.0.0.1,::1" }), /did not reach localhost:\d+: .*ECONNREFUSED/);
    assertOneLine(await test({ HM_ALERT_IPS: "" }), /unsafe_network_target.*HM_ALERT_IPS is required/);
    assertOneLine(await test({ HM_ALERT_URL: "" }), /HM_ALERT_URL is not set/);
    assert.equal(bodies.length, 3);
  } finally {
    live.close();
    receiver.close();
    allocation.cleanup();
  }
});

test("a defect keeps its stack and cause, without the fields of the error object", (t) => {
  let written = "";
  t.mock.method(process.stderr, "write", (chunk: string) => {
    written += chunk;
    return true;
  });
  reportFailure(
    Object.assign(new TypeError("Invalid URL", { cause: new Error("inner") }), {
      code: "ERR_INVALID_URL",
      input: secret,
    }),
  );
  const defect = written;
  written = "";
  reportFailure(new ExpectedError("two\nlines"));
  t.mock.restoreAll();
  assert.match(defect, /^ERROR: unexpected failure\nTypeError: Invalid URL\n    at [\s\S]*\nError: inner\n    at /);
  assert.ok(!defect.includes(secret));
  assert.equal(written, "ERROR: two lines\n");
});
