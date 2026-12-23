import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  openSync,
  closeSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "redis";
import { fixtureDirectory } from "./owned-directory.js";

/** Independent test-only Redis owner with durable private data; shared Redis resources are never stopped. */
export async function nativeBullRedisFixture() {
  let packageRoot = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(packageRoot, "package.json"))) {
    const parent = dirname(packageRoot);
    if (parent === packageRoot)
      throw Error("Native fixture package root missing");
    packageRoot = parent;
  }
  const workspace = packageRoot;
  const executable =
    process.env.REDIS_SERVER_PATH ||
    (process.platform === "win32"
      ? join(
          workspace,
          ".local",
          "redis",
          "Redis-8.0.5-Windows-x64-cygwin",
          "redis-server.exe",
        )
      : "redis-server");
  if (process.platform === "win32" && !existsSync(executable))
    throw Error(
      "Native Redis 8.0.5 toolchain required; configure REDIS_SERVER_PATH",
    );
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((accept, reject) =>
    server.close((error) => (error ? reject(error) : accept())),
  );
  const allocation = fixtureDirectory("pulserill-bull-redis-");
  const directory = allocation.directory;
  const password = randomBytes(32).toString("hex"),
    configuration = join(directory, "redis.conf");
  try {
    writeFileSync(
      configuration,
      [
        "bind 127.0.0.1",
        `port ${port}`,
        "protected-mode yes",
        `requirepass ${password}`,
        'save ""',
        "appendonly yes",
        "appendfsync always",
        'dir "."',
        'logfile "redis.log"',
        "loglevel warning",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
  } catch (error) {
    allocation.cleanup();
    throw error;
  }
  let child: ChildProcess | undefined;
  const client = (reconnect = false) => {
    const raw = createClient({
      password,
      socket: {
        host: "127.0.0.1",
        port,
        connectTimeout: 500,
        reconnectStrategy: reconnect ? () => 200 : false,
      },
      disableOfflineQueue: !reconnect,
    });
    raw.on("error", () => {}); // Owner fixture policy; the monitor does not create this handler.
    return raw;
  };
  async function start() {
    if (child?.exitCode === null)
      throw Error("Disposable native Redis already running");
    const startupLog = openSync(join(directory, "startup.log"), "a", 0o600);
    child = spawn(executable, ["redis.conf"], {
      cwd: directory,
      windowsHide: true,
      stdio: ["ignore", startupLog, startupLog],
    });
    child.once("close", () => closeSync(startupLog));
    let spawnFailure = false;
    child.once("error", () => {
      spawnFailure = true;
    });
    const raw = client(),
      deadline = Date.now() + 12000;
    try {
      for (;;) {
        if (spawnFailure || child.exitCode !== null)
          throw Error("Disposable native Redis startup failed");
        try {
          await raw.connect();
          const info = await raw.info("server");
          if (!/^redis_version:8\.0\.5\r?$/m.test(info))
            throw Error("Native qualification requires Redis 8.0.5");
          break;
        } catch (error) {
          if (raw.isOpen) raw.destroy();
          if (
            Date.now() >= deadline ||
            (error instanceof Error &&
              error.message === "Native qualification requires Redis 8.0.5")
          )
            throw error;
          await new Promise((accept) => setTimeout(accept, 50));
        }
      }
    } finally {
      if (raw.isOpen) raw.destroy();
    }
  }
  async function stop() {
    const previous = child;
    child = undefined;
    if (!previous?.pid || previous.exitCode !== null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = once(previous, "exit");
    previous.kill();
    try {
      await Promise.race([
        exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(Error("Owned native Redis stop deadline")),
            5000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  try {
    await start();
  } catch (error) {
    await stop();
    allocation.cleanup();
    throw error;
  }
  // Test-process IPC only. Never put this private password in argv, reports or logs.
  const connection = Object.freeze({ host: "127.0.0.1", port, password });
  return {
    directory,
    port,
    connection,
    client,
    start,
    stop,
    async close() {
      await stop();
      allocation.cleanup();
    },
  };
}
