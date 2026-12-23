import { Worker, createNodeRedisClient } from "bullmq";
import { createClient } from "redis";
import { MonitorClient, type MonitorOptions } from "../../sdk/index.js";
import { MessageTraceTrust } from "../../sdk/message-trace.js";
import { bullmqProcessor, bullmqWorker } from "../../sdk/bullmq.js";

type Configuration = {
  connection: { host: string; port: number; password: string };
  queue: string;
  monitor?: MonitorOptions;
  peer?: { service: string; key: string };
  concurrency?: number;
  hold?: boolean;
  delayMs?: number;
  performanceCount?: number;
  deterministicSampling?: boolean;
};
const send = (message: object) => {
  if (process.connected) process.send?.(message);
};
// A real independent business worker. Private credentials arrive only through inherited IPC.
process.once("message", async (configuration: Configuration) => {
  // This isolated test process exercises sampled paths deterministically; SDK sampling caps remain unchanged.
  if (configuration.deterministicSampling) Math.random = () => 0;
  const raw = createClient({
    password: configuration.connection.password,
    socket: {
      host: configuration.connection.host,
      port: configuration.connection.port,
      connectTimeout: 1000,
      reconnectStrategy: () => 200,
    },
  });
  raw.on("error", () => {});
  const client = configuration.monitor
    ? new MonitorClient(configuration.monitor)
    : undefined;
  const identity = { engine: "bullmq" as const, queue: configuration.queue };
  const trust =
    client && configuration.peer
      ? new MessageTraceTrust(client.options, {
          peers: [{ ...identity, ...configuration.peer }],
        })
      : undefined;
  let release!: () => void;
  const held = new Promise<void>((accept) => {
    release = accept;
  });
  let worker: Worker | undefined;
  let observer: ReturnType<typeof bullmqWorker> | undefined;
  let closing = false,
    processed = 0;
  let cpu = process.cpuUsage(),
    start = performance.now(),
    rss = process.memoryUsage().rss;
  try {
    // Explicit qualification negotiation; ordinary business startup has no monitor dependency.
    if (client && configuration.deterministicSampling) {
      client.heartbeat("Healthy", "connected");
      await client.flush();
    }
    await raw.connect();
    const processor = async () => {
      if (configuration.hold) await held;
      if (configuration.delayMs)
        await new Promise((accept) =>
          setTimeout(accept, configuration.delayMs),
        );
      return { privateResult: "NATIVE-OWNER-ONLY" };
    };
    worker = new Worker(
      configuration.queue,
      client
        ? bullmqProcessor(client, identity, processor, { trust })
        : processor,
      {
        connection: createNodeRedisClient(raw),
        autorun: false,
        concurrency: configuration.concurrency ?? 1,
        lockDuration: 750,
        stalledInterval: 250,
      },
    );
    worker.on("error", () => {});
    worker.on("active", () => {
      if (!configuration.performanceCount) send({ event: "active" });
    });
    worker.on("completed", () => {
      processed++;
      if (!configuration.performanceCount)
        send({ event: "completed", processed });
      else if (processed === configuration.performanceCount) {
        const consumed = process.cpuUsage(cpu);
        send({
          event: "performance",
          processed,
          durationMs: performance.now() - start,
          cpuMs: (consumed.user + consumed.system) / 1000,
          rssStartBytes: rss,
          rssEndBytes: process.memoryUsage().rss,
        });
      }
    });
    if (client)
      observer = bullmqWorker(client, worker, identity, { fromStart: true });
    await worker.waitUntilReady();
    cpu = process.cpuUsage();
    start = performance.now();
    rss = process.memoryUsage().rss;
    send({ event: "ready" });
    const run = worker.run().catch(() => send({ event: "run_failed" }));
    process.on("message", async (message: { event?: string }) => {
      if (message.event === "release") release();
      if (message.event !== "close" || closing) return;
      closing = true;
      release();
      observer?.dispose();
      try {
        await worker!.close();
        await run;
        if (client) {
          await client.flush();
          await client.shutdown();
        }
        if (raw.isOpen) raw.destroy();
        send({ event: "closed", processed });
        process.disconnect?.();
      } catch {
        send({ event: "close_failed" });
        process.exitCode = 1;
      }
    });
  } catch {
    send({ event: "startup_failed" });
    if (raw.isOpen) raw.destroy();
    if (client) await client.shutdown();
    process.exitCode = 1;
    process.disconnect?.();
  }
});
