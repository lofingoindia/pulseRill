import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { fixtureDirectory } from "./owned-directory.js";
import { version } from "../src/version.js";
import { frontLogger } from "../src/log.js";

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, "close");
  return port;
}

test(
  "the collector reports its public address once and hides the worker's loopback listener",
  { timeout: 20000 },
  async () => {
    const allocation = fixtureDirectory("startup-log-");
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/main.js", import.meta.url))],
      {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "test",
          NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
          HM_PORT: String(port),
          HM_DATA_DIR: allocation.directory,
          HM_DISK_HEADROOM_MB: "0",
          HM_STORAGE_SOFT_MB: "80",
          HM_STORAGE_HARD_MB: "100",
          HM_ACTOR_KEY: "a".repeat(64),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    try {
      const deadline = Date.now() + 15000;
      while (!stdout.includes("pulserill_started") && Date.now() < deadline) {
        if (child.exitCode !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(health.status, 200);
      child.kill("SIGTERM");
      const [code] = await once(child, "exit");
      assert.equal(code, 0, stderr);
      const lines = stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const started = lines.filter((line) => line.msg === "pulserill_started");
      assert.equal(started.length, 1, stdout);
      assert.equal(started[0].level, 30);
      assert.equal(started[0].version, version);
      assert.equal(started[0].port, port);
      assert.equal(started[0].address, "127.0.0.1");
      assert.ok(
        !lines.some((line) => /Server listening/.test(String(line.msg))),
        stdout,
      );
      // A soft budget the hard one has no room for is lowered, and said once.
      assert.deepEqual(
        lines
          .filter((line) => /HM_STORAGE_SOFT_MB/.test(String(line.msg)))
          .map((line) => [line.level, line.softBytes / 1048576]),
        [[40, 70]],
      );
      assert.ok(!/a{64}/.test(stdout + stderr), "secrets must never be logged");
      assert.equal(stderr, "");
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
      allocation.cleanup();
    }
  },
);

test("what was said during the start is in the log", { timeout: 20000 }, async () => {
  const allocation = fixtureDirectory("startup-log-");
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", HM_PORT: String(await freePort()),
    HM_DATA_DIR: allocation.directory, HM_DISK_HEADROOM_MB: "0", HM_ACTOR_KEY: "a".repeat(64),
    HM_CLICKHOUSE_URL: `http://127.0.0.1:${await freePort()}` };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath,
    [fileURLToPath(new URL("../src/main.js", import.meta.url))], { env, stdio: ["ignore", "pipe", "inherit"] });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  try {
    while (!stdout.includes("pulserill_started") && child.exitCode === null)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(stdout, /"reason":"[^"]+","msg":"clickhouse_unavailable"/);
  } finally {
    child.kill("SIGKILL");
    await once(child, "exit");
    allocation.cleanup();
  }
});

test("front log lines go to stdout below error level and to stderr from error up", () => {
  const written: Array<[string, string]> = [];
  const out = process.stdout.write,
    err = process.stderr.write;
  process.stdout.write = ((line: string) => {
    written.push(["stdout", line]);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((line: string) => {
    written.push(["stderr", line]);
    return true;
  }) as typeof process.stderr.write;
  try {
    frontLogger.stream.write('{"level":30,"msg":"pulserill_started"}\n');
    frontLogger.stream.write(
      '{"level":50,"msg":"collector_shutdown_failed"}\n',
    );
    frontLogger.stream.write('{"level":60,"msg":"fatal"}\n');
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  assert.deepEqual(
    written.map(([stream]) => stream),
    ["stdout", "stderr", "stderr"],
  );
});
