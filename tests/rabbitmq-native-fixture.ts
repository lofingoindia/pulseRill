import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { fixtureDirectory } from "./owned-directory.js";

/** Test-only broker in an official container. Never installs a service or changes a production broker. */
export async function nativeRabbitFixture(metrics = true) {
  if (process.platform !== "linux")
    throw Error("Native RabbitMQ fixture requires Linux with Docker");
  return containerRabbitFixture(metrics);
}

const rabbitImage = "rabbitmq:4.3.6-management";
const run = (args: string[], timeout = 30000) =>
  new Promise<string>((accept, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", () => {});
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      code === 0
        ? accept(out.trim())
        : reject(Error(`docker ${args[0]} failed`));
    });
  });

/** Linux: the same RabbitMQ 4.3.6 broker as an official container, loopback-only ports. */
async function containerRabbitFixture(metrics: boolean) {
  const freePort = () =>
    new Promise<number>((accept, reject) => {
      const listener = createServer();
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", () => {
        const address = listener.address();
        if (!address || typeof address === "string")
          return reject(Error("Missing native test port"));
        listener.close((error) =>
          error ? reject(error) : accept(address.port),
        );
      });
    });
  const [amqp, management, prometheus] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
  ]);
  if (new Set([amqp, management, prometheus]).size !== 3)
    throw Error("Native fixture port collision; retry allocation");
  const allocation = fixtureDirectory("pulserill-rabbit-");
  const directory = allocation.directory;
  const name = "hm-rabbit-" + randomBytes(6).toString("hex");
  const node = `rabbit@${name}`;
  const username = "fixture-admin",
    password = randomBytes(32).toString("hex"),
    vhost = "hm-native";
  // The broker runs as the image's rabbitmq user, so the mounted files are
  // world-readable; the fixture directory itself stays private (0700).
  writeFileSync(
    join(directory, "rabbitmq.conf"),
    [
      "listeners.tcp.1 = 0.0.0.0:5672",
      "management.tcp.port = 15672",
      ...(metrics ? ["prometheus.tcp.port = 15692"] : []),
      `default_user = ${username}`,
      `default_pass = ${password}`,
      `default_vhost = ${vhost}`,
      "default_user_tags.administrator = true",
      "log.console = false",
      "log.file.level = warning",
      "disk_free_limit.absolute = 50MB",
    ].join("\n") + "\n",
    { mode: 0o644 },
  );
  writeFileSync(
    join(directory, "enabled_plugins"),
    `[rabbitmq_management${metrics ? ",rabbitmq_prometheus" : ""}].\n`,
    { mode: 0o644 },
  );
  const owner = process.env.PULSERILL_QA_TOKEN
    ? createHash("sha256").update(process.env.PULSERILL_QA_TOKEN).digest("hex")
    : "unowned-test";
  const headers = {
    Authorization:
      "Basic " + Buffer.from(username + ":" + password).toString("base64"),
    "Content-Type": "application/json",
  };
  const managementUrl = `http://127.0.0.1:${management}`;
  const request = (path: string, init: RequestInit = {}) =>
    fetch(managementUrl + path, {
      ...init,
      headers: { ...headers, ...init.headers },
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
  async function ready() {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      let overview: { rabbitmq_version: string } | undefined;
      try {
        const response = await request("/api/overview");
        if (response.ok)
          overview = (await response.json()) as { rabbitmq_version: string };
        await response.body?.cancel();
      } catch {
        /* Readiness may precede the Management listener. */
      }
      if (overview) {
        if (overview.rabbitmq_version !== "4.3.6")
          throw Error("Unexpected native broker version");
        return;
      }
      await new Promise((accept) => setTimeout(accept, 200));
    }
    throw Error("Native broker readiness deadline");
  }
  const remove = () => run(["rm", "-f", "-v", name]).catch(() => {});
  try {
    await run(
      [
        "run",
        "-d",
        "--name",
        name,
        "--hostname",
        name,
        "--label",
        `io.pulserill.qa.owner=${owner}`,
        "--cpus",
        "2",
        "--memory",
        "768m",
        "-p",
        `127.0.0.1:${amqp}:5672`,
        "-p",
        `127.0.0.1:${management}:15672`,
        ...(metrics ? ["-p", `127.0.0.1:${prometheus}:15692`] : []),
        "-v",
        `${join(directory, "rabbitmq.conf")}:/etc/rabbitmq/rabbitmq.conf:ro`,
        "-v",
        `${join(directory, "enabled_plugins")}:/etc/rabbitmq/enabled_plugins:ro`,
        rabbitImage,
      ],
      120000,
    );
    await ready();
  } catch (error) {
    await remove();
    allocation.cleanup();
    throw error;
  }
  return {
    directory,
    vhost,
    node,
    username,
    password,
    managementUrl,
    amqpUrl: `amqp://${username}:${password}@127.0.0.1:${amqp}/${vhost}`,
    metricsUrl: `http://127.0.0.1:${prometheus}`,
    request,
    async restart() {
      await run(["restart", "-t", "10", name], 60000);
      await ready();
    },
    async memoryAlarm(enabled: boolean) {
      await run(
        [
          "exec",
          name,
          "rabbitmqctl",
          "set_vm_memory_high_watermark",
          ...(enabled ? ["absolute", "1048576"] : ["0.4"]),
        ],
        20000,
      ).catch(() => {
        throw Error("Native memory alarm control failed");
      });
    },
    async close() {
      try {
        await remove();
      } finally {
        allocation.cleanup();
      }
    },
  };
}
