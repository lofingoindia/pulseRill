import amqp from "amqplib";
import { MessageTraceTrust } from "@pulserill/sdk/message-trace";
import {
  rabbitmqPublisher,
  rabbitmqConsumer,
  rabbitmqAcknowledgements,
  rabbitmqConnection,
} from "@pulserill/sdk/rabbitmq";
import {
  settings,
  applicationDatabase,
  databaseOperation,
  httpApplication,
  validId,
} from "./common.mjs";

export async function startRestaurant(options) {
  const config = settings(options, "restaurant", ["amqp:", "amqps:"]);
  const database = applicationDatabase(config.directory);
  const identity = { engine: "rabbitmq", queue: "orders", vhost: "demo" };
  const { api, worker } = options.monitors ?? {};
  let connection,
    publisherChannel,
    consumerChannel,
    publisher,
    connectionObserver,
    http,
    consumerTag;
  let healthy = false,
    blocked = false,
    closing;
  const close = () =>
    (closing ??= (async () => {
      healthy = false;
      await http?.close().catch(() => {});
      publisher?.dispose?.();
      connectionObserver?.dispose();
      if (consumerTag)
        await consumerChannel.cancel(consumerTag).catch(() => {});
      await Promise.allSettled(
        [() => publisherChannel?.close(), () => consumerChannel?.close()].map(
          (stop) => Promise.resolve().then(stop),
        ),
      );
      await Promise.resolve()
        .then(() => connection?.close())
        .catch(() => {});
      database.close();
    })());
  try {
    connection = await amqp.connect(config.broker.href, { timeout: 2000 });
    connection.on("error", () => {
      healthy = false;
    });
    connection.on("close", () => {
      healthy = false;
    });
    connection.on("blocked", () => {
      blocked = true;
    });
    connection.on("unblocked", () => {
      blocked = false;
    });
    publisherChannel = await connection.createConfirmChannel();
    consumerChannel = await connection.createChannel();
    publisherChannel.on("error", () => {
      healthy = false;
    });
    consumerChannel.on("error", () => {
      healthy = false;
    });
    publisherChannel.on("close", () => {
      healthy = false;
    });
    consumerChannel.on("close", () => {
      healthy = false;
    });
    await publisherChannel.assertQueue(config.queueName, { durable: true });
    await consumerChannel.prefetch(2);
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
    publisher = api
      ? rabbitmqPublisher(api, publisherChannel, identity, {
          confirms: true,
          queueName: config.queueName,
          confirmDeadlineMs: 2000,
          trust: trust(api, "destinations", worker),
          destinationService: worker?.options.service,
        })
      : publisherChannel;
    if (api) connectionObserver = rabbitmqConnection(api, connection, identity);
    const acknowledgements = worker
      ? rabbitmqAcknowledgements(worker, identity)
      : () => {};
    const process = async (message) => {
      const input = JSON.parse(message.content.toString("utf8"));
      if (!validId(input.id)) throw Error("invalid_business_message");
      try {
        return await databaseOperation(worker, () => database.commit(input.id));
      } catch (error) {
        healthy = false;
        throw error;
      }
    };
    const handler = worker
      ? rabbitmqConsumer(worker, identity, process, {
          trust: trust(worker, "peers", api),
        })
      : process;
    const consumer = await consumerChannel.consume(
      config.queueName,
      (message) => {
        if (!message) {
          healthy = false;
          return;
        }
        void handler(message)
          .then(() => {
            consumerChannel.ack(message); // Source ACK only after the database commit.
            acknowledgements("ack");
          })
          .catch(() => {
            try {
              consumerChannel.nack(message, false, false); // Source-owned terminal policy.
              acknowledgements("nack", { requeue: false });
            } catch {
              healthy = false;
            }
          });
      },
      { noAck: false },
    );
    consumerTag = consumer.consumerTag;
    healthy = true;
    http = await httpApplication({
      resource: "/orders",
      apiKey: options.apiKey,
      monitor: api,
      database,
      healthy: () => healthy && !blocked,
      port: options.port,
      enqueue: (id) =>
        new Promise((accept, reject) => {
          const timer = setTimeout(() => {
            publisher.sweep?.();
            reject(Error("publish_uncertain"));
          }, 2000);
          try {
            publisher.sendToQueue(
              config.queueName,
              Buffer.from(JSON.stringify({ id })),
              { persistent: true },
              (error) => {
                clearTimeout(timer);
                error ? reject(Error("publish_failed")) : accept();
              },
            );
          } catch {
            clearTimeout(timer);
            reject(Error("publish_failed"));
          }
        }),
    });
    return {
      ...http,
      close,
      healthy: () => healthy && !blocked,
      directory: config.directory,
      queueName: config.queueName,
      database,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
