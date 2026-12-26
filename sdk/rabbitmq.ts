import type { IncomingContext, MonitorClient } from "./index.js";
import {
  MessageTraceTrust,
  verifiedMessageAge,
  type QueueIdentity,
} from "./message-trace.js";
import { queueLabels, queueRecorder } from "./queues.js";
import { jobTiming } from "./jobs.js";
import { syncAnswer } from "./callbacks.js";
import type { JobTiming } from "./types.js";

export type RabbitPublishOptions = { headers?: Record<string, unknown> };
export type RabbitMessage = {
  fields: { deliveryTag: number; redelivered: boolean };
  properties: { headers?: Record<string, unknown> };
};
type Confirm = (error: unknown, reply?: unknown) => void;
export type RabbitChannel<
  Options extends RabbitPublishOptions = RabbitPublishOptions,
> = {
  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: Options,
    callback?: Confirm,
  ): boolean;
  sendToQueue(
    queue: string,
    content: Buffer,
    options?: Options,
    callback?: Confirm,
  ): boolean;
  on(event: "close" | "drain", listener: () => void): unknown;
  removeListener(event: "close" | "drain", listener: () => void): unknown;
};

/** A facade over the owner's existing channel. It never declares, reconnects or retries. */
export function rabbitmqPublisher<
  Options extends RabbitPublishOptions,
  Channel extends RabbitChannel<Options>,
>(
  client: MonitorClient,
  channel: Channel,
  identity: QueueIdentity,
  options: {
    confirms?: boolean;
    trust?: MessageTraceTrust;
    /** W3C traceparent/tracestate on each message (default true). */
    propagate?: boolean;
    destinationService?: string;
    maxPending?: number;
    confirmDeadlineMs?: number;
    queueName?: string;
    exchange?: string;
    routingKey?: string;
  } = {},
) {
  const labels = queueLabels(identity),
    bind = queueRecorder(client, labels);
  if (identity.engine !== "rabbitmq") throw Error("RabbitMQ identity required");
  if (
    options.trust &&
    ["app", "environment", "service"].some(
      (key) =>
        options.trust!.identity[key as "app" | "environment" | "service"] !==
        client.options[key as "app" | "environment" | "service"],
    )
  )
    throw Error("Message trace trust must own the producer source");
  const maximum = options.maxPending ?? 128,
    deadline = options.confirmDeadlineMs ?? 30000;
  const queueName = options.queueName ?? identity.queue;
  if (
    !Number.isSafeInteger(maximum) ||
    maximum < 1 ||
    maximum > 128 ||
    !Number.isSafeInteger(deadline) ||
    deadline < 1000 ||
    deadline > 60000
  )
    throw Error("Invalid publisher observation bound");
  const attempts = bind("queue.publish_attempts"),
    published = bind("queue.published"),
    failed = bind("queue.publish_failed"),
    uncertain = bind("queue.publish_uncertain"),
    confirmed = bind("queue.confirmed"),
    duration = bind("queue.publish_duration"),
    confirmDuration = bind("queue.confirm_duration"),
    pressure = bind("queue.backpressure"),
    ready = bind("queue.channel_ready"),
    dropped = bind("queue.observation_dropped");
  const pending = new Map<object, number>();
  let disposed = false;
  const expire = () => {
    const now = performance.now();
    for (const [token, at] of pending) {
      if (now - at <= deadline) break;
      pending.delete(token);
      uncertain();
    }
  };
  const close = () => {
    if (!disposed) {
      ready(0);
      uncertain(pending.size);
      pending.clear();
    }
  };
  const drain = () => {
    if (!disposed) ready(1);
  };
  ready(1);
  channel.on("close", close);
  channel.on("drain", drain);
  function invoke(
    call: (metadata: Options | undefined, confirm?: Confirm) => boolean,
    metadata?: Options,
    callback?: Confirm,
  ) {
    if (disposed) return call(metadata, callback);
    expire();
    attempts();
    const start = performance.now();
    const token = options.confirms && pending.size < maximum ? {} : undefined;
    if (token) pending.set(token, start);
    else if (options.confirms) dropped();
    const report: Confirm | undefined = token
      ? function (this: unknown, ...args) {
          const [error] = args;
          if (pending.delete(token)) {
            confirmDuration(performance.now() - start);
            if (!error) confirmed();
            // This fixed marker is verified against amqplib 2.2.0; arbitrary close errors are uncertain.
            else {
              try {
                if (
                  error instanceof Error &&
                  error.message === "message nacked"
                )
                  failed();
                else uncertain();
              } catch {
                uncertain();
              }
            }
          }
          callback?.apply(this, args);
        }
      : callback;
    let invoked = false,
      completed = false,
      businessResult = false,
      businessError: unknown;
    const work = () => {
      let actual = metadata;
      // Never replace a pre-existing tracing system or mutate caller options/headers.
      try {
        const headers = metadata?.headers;
        if (
          !headers ||
          (!Object.hasOwn(headers, "traceparent") &&
            !Object.hasOwn(headers, "x-monitor-message-proof"))
        ) {
          // W3C context by default, so the consumer continues this trace.
          const trace =
            options.propagate === false ? undefined : client.traceHeaders();
          const proof = options.destinationService
            ? options.trust?.sign(
                identity,
                options.destinationService,
                trace?.traceparent,
              )
            : undefined;
          if (trace || proof)
            actual = {
              ...metadata,
              headers: {
                ...headers,
                ...(trace?.tracestate && !Object.hasOwn(headers ?? {}, "tracestate")
                  ? { tracestate: trace.tracestate }
                  : {}),
                ...(trace ? { traceparent: trace.traceparent } : {}),
                ...proof,
              },
            } as unknown as Options;
        }
      } catch {
        dropped();
      }
      invoked = true;
      try {
        businessResult = call(actual, report);
        completed = true;
        return businessResult;
      } catch (error) {
        businessError = error;
        throw error;
      }
    };
    try {
      let result: boolean;
      try {
        result = client.spanSync("queue.publish", "producer", work, labels);
      } catch {
        if (!invoked) result = work();
        else if (completed) result = businessResult;
        else throw businessError;
      }
      published();
      if (!result) pressure();
      return result;
    } catch (error) {
      if (token) pending.delete(token);
      failed();
      throw error;
    } finally {
      duration(performance.now() - start);
    }
  }
  const facade = {
    publish(
      exchange: string,
      routingKey: string,
      content: Buffer,
      metadata?: Options,
      callback?: Confirm,
    ) {
      if (
        exchange !== (options.exchange ?? "") ||
        routingKey !== (options.routingKey ?? queueName)
      )
        return channel.publish(
          exchange,
          routingKey,
          content,
          metadata,
          callback,
        );
      return invoke(
        (actual, report) =>
          channel.publish(exchange, routingKey, content, actual, report),
        metadata,
        callback,
      );
    },
    sendToQueue(
      queue: string,
      content: Buffer,
      metadata?: Options,
      callback?: Confirm,
    ) {
      if (queue !== queueName)
        return channel.sendToQueue(queue, content, metadata, callback);
      return invoke(
        (actual, report) => channel.sendToQueue(queue, content, actual, report),
        metadata,
        callback,
      );
    },
    /** Call alongside the owner's existing deadline scheduler; never changes publisher callbacks. */
    sweep: expire,
    pending: () => pending.size,
    dispose() {
      if (disposed) return;
      uncertain(pending.size);
      pending.clear();
      disposed = true;
      channel.removeListener("close", close);
      channel.removeListener("drain", drain);
    },
  };
  // Retain the owner's exact options/callback declarations without importing its driver.
  return facade as Omit<typeof facade, "publish" | "sendToQueue"> &
    Pick<Channel, "publish" | "sendToQueue">;
}

/** Called by the owner only AFTER its ACK/NACK/reject succeeds. No delivery method is invoked here. */
export function rabbitmqAcknowledgements(
  client: MonitorClient,
  identity: QueueIdentity,
) {
  const bind = queueRecorder(client, queueLabels(identity));
  const acks = bind("queue.acks"),
    nacks = bind("queue.nacks"),
    requeues = bind("queue.requeues"),
    terminal = bind("queue.terminal");
  return (
    outcome: "ack" | "nack" | "reject",
    options: { requeue?: boolean; count?: number; terminal?: boolean } = {},
  ) => {
    const count = options.count ?? 1;
    if (!Number.isSafeInteger(count) || count < 1) return;
    if (outcome === "ack") acks(count);
    else {
      nacks(count);
      if (options.requeue) requeues(count);
      if (options.terminal) terminal(count);
    }
  };
}
/**
 * Preserve the handler's exact result/error and let the owner retain complete ACK/retry control.
 * The broker cancelling the consumer (its queue was deleted) is a `null` message, as in amqplib:
 * it goes to the handler as it is and records nothing.
 */
export function rabbitmqConsumer<Message extends RabbitMessage | null, Result>(
  client: MonitorClient,
  identity: QueueIdentity,
  handler: (message: Message) => Promise<Result>,
  options: {
    trust?: MessageTraceTrust;
    /** Continue the producer's W3C context from message headers (default true). */
    propagate?: boolean;
    /** Genuine owner-known attempt/eligibility wait/intentional delay; redelivered is not an attempt count. */
    timing?: (message: NonNullable<Message>) => JobTiming | undefined;
  } = {},
) {
  const labels = queueLabels(identity),
    bind = queueRecorder(client, labels);
  if (identity.engine !== "rabbitmq") throw Error("RabbitMQ identity required");
  const delivered = bind("queue.delivered"),
    redelivered = bind("queue.redelivered"),
    processed = bind("queue.processed"),
    failed = bind("queue.failed"),
    duration = bind("queue.processing_duration"),
    producerAge = bind("queue.producer_age"),
    wait = bind("queue.queue_wait"),
    delay = bind("queue.retry_delay");
  return async (message: Message): Promise<Result> => {
    if (message === null) return handler(message);
    delivered();
    const start = performance.now();
    let ingress, timing: JobTiming | undefined;
    try {
      if (message.fields.redelivered) redelivered();
      ingress = options.trust?.verify(identity, message.properties.headers);
      timing = jobTiming(syncAnswer(options.timing?.(message)));
      if (timing?.queueWaitMs !== undefined) wait(timing.queueWaitMs);
      if (timing?.retryDelayMs !== undefined) delay(timing.retryDelayMs);
    } catch {
      /* Trace provenance is optional. */
    }
    // Producer age includes network and queue transit; it is explicitly NOT eligibility wait time.
    const age = verifiedMessageAge(ingress, client.options);
    if (age !== undefined) producerAge(age);
    try {
      let invoked = false,
        completed = false,
        businessResult: Result,
        businessError: unknown;
      const work = async () => {
        invoked = true;
        try {
          businessResult = await handler(message);
          completed = true;
          return businessResult;
        } catch (error) {
          businessError = error;
          throw error;
        }
      };
      let result: Result;
      try {
        result = await client.span("queue.process", "consumer", work, {
          root: true,
          message: ingress,
          // Without a verified proof, continue the producer's W3C context.
          // With message trust configured, an unverified context is only linked.
          incoming:
            ingress || options.propagate === false
              ? undefined
              : (message.properties.headers as IncomingContext | undefined),
          requireProof: options.trust !== undefined,
          // A queue is not an HTTP route: a client-wide publicEndpoint never applies.
          publicEndpoint: false,
          attributes: labels,
          job: timing,
        });
      } catch {
        if (!invoked) result = await work();
        else if (completed) result = businessResult!;
        else throw businessError;
      }
      processed();
      return result;
    } catch (error) {
      failed();
      throw error;
    } finally {
      duration(performance.now() - start);
    }
  };
}
export function rabbitmqConnection(
  client: MonitorClient,
  connection: {
    on(event: "close" | "blocked" | "unblocked", listener: () => void): unknown;
    removeListener(
      event: "close" | "blocked" | "unblocked",
      listener: () => void,
    ): unknown;
  },
  identity: QueueIdentity,
) {
  const bind = queueRecorder(client, queueLabels(identity)),
    ready = bind("queue.connection_ready"),
    blocked = bind("queue.blocked");
  const onClose = () => ready(0),
    onBlocked = () => blocked(1),
    onUnblocked = () => blocked(0);
  ready(1);
  blocked(0);
  connection.on("close", onClose);
  connection.on("blocked", onBlocked);
  connection.on("unblocked", onUnblocked);
  return {
    dispose() {
      connection.removeListener("close", onClose);
      connection.removeListener("blocked", onBlocked);
      connection.removeListener("unblocked", onUnblocked);
    },
  };
}
export {
  rabbitmqAdapter,
  parseRabbitMetrics,
  recordRabbitSnapshot,
} from "./rabbitmq-probe.js";
export type {
  RabbitSnapshot,
  RabbitProbeOptions,
  RabbitProbeTransport,
} from "./rabbitmq-probe.js";
