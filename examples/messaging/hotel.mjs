import { Queue, Worker, createNodeRedisClient } from "bullmq";
import { createClient } from "redis";
import { MessageTraceTrust } from "@pulserill/sdk/message-trace";
import {
  bullmqProducer,
  bullmqProcessor,
  bullmqWorker,
} from "@pulserill/sdk/bullmq";
import {
  settings,
  applicationDatabase,
  databaseOperation,
  httpApplication,
} from "./common.mjs";

export async function startHotel(options) {
  const config = settings(options, "hotel", ["redis:", "rediss:"]);
  const database = applicationDatabase(config.directory);
  const { api, worker: workerMonitor } = options.monitors ?? {};
  const identity = { engine: "bullmq", queue: "checkins" };
  const raw = createClient({
    url: config.broker.href,
    disableOfflineQueue: true,
    socket: { connectTimeout: 2000, reconnectStrategy: false },
  });
  let queue,
    worker,
    observer,
    http,
    healthy = false,
    closing;
  raw.on("error", () => {
    healthy = false;
  });
  raw.on("end", () => {
    healthy = false;
  });
  const close = () =>
    (closing ??= (async () => {
      healthy = false;
      await http?.close().catch(() => {});
      observer?.dispose();
      await worker?.close(true).catch(() => {});
      await queue?.close().catch(() => {});
      if (raw.isOpen) raw.destroy();
      database.close();
    })());
  try {
    await raw.connect();
    const connection = createNodeRedisClient(raw);
    queue = new Queue("checkins", { connection, prefix: config.queueName });
    queue.on("error", () => {
      healthy = false;
    });
    const trust = (client, direction, peer) =>
      client && peer && options.messageKey
        ? new MessageTraceTrust(client.options, {
            [direction]: [
              {
                ...identity,
                service: peer.options.service,
                key: options.messageKey,
              },
            ],
          })
        : undefined;
    const families = { checkin: "checkin" };
    const process = async (job) => {
      try {
        return await databaseOperation(workerMonitor, () =>
          database.commit(job.data.id, job.opts.delay ?? 0),
        );
      } catch (error) {
        healthy = false;
        throw error;
      }
    };
    const processor = workerMonitor
      ? bullmqProcessor(workerMonitor, identity, process, {
          trust: trust(workerMonitor, "peers", api),
          families,
          eligibleAt: (job) =>
            job.attemptsMade === 0
              ? job.timestamp + (job.opts.delay ?? 0)
              : undefined,
        })
      : process;
    worker = new Worker("checkins", processor, {
      connection,
      prefix: config.queueName,
      concurrency: 2,
    });
    worker.on("error", () => {
      healthy = false;
    });
    if (workerMonitor)
      observer = bullmqWorker(workerMonitor, worker, identity, {
        families,
        fromStart: true,
      });
    await worker.waitUntilReady();
    const producer = api
      ? bullmqProducer(api, queue, identity, {
          trust: trust(api, "destinations", workerMonitor),
          destinationService: workerMonitor?.options.service,
          families,
          messageMetadata: !!options.messageKey && !!workerMonitor,
        })
      : queue;
    healthy = true;
    http = await httpApplication({
      resource: "/checkins",
      apiKey: options.apiKey,
      monitor: api,
      database,
      healthy: () => healthy,
      port: options.port,
      enqueue: (id, delay) =>
        producer.add(
          "checkin",
          { id },
          {
            jobId: id,
            delay,
            attempts: 1,
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 100 },
          },
        ),
    });
    return {
      ...http,
      close,
      healthy: () => healthy,
      directory: config.directory,
      queueName: config.queueName,
      database,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
