import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { MonitorClient, parseTraceparent } from "../sdk/index.js";
import {
  rabbitmqPublisher,
  rabbitmqConsumer,
  rabbitmqAcknowledgements,
  rabbitmqConnection,
  rabbitmqAdapter,
  parseRabbitMetrics,
} from "../sdk/rabbitmq.js";
import { MessageTraceTrust } from "../sdk/message-trace.js";

const queue = { engine: "rabbitmq" as const, queue: "orders", vhost: "tenant" };
function capture(sampleRate = 0) {
  const packets: {
    metrics?: { name: string; value?: number }[];
    spans?: unknown[];
  }[] = [];
  const client = new MonitorClient({
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
    timers: false,
    sampleRate,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    },
  });
  const values = async () => {
    await client.flush();
    return Object.fromEntries(
      packets
        .flatMap((packet) => packet.metrics ?? [])
        .map((metric) => [metric.name, metric.value]),
    );
  };
  return { client, packets, values };
}
class Channel extends EventEmitter {
  calls = 0;
  result = false;
  callbacks: ((error: unknown, reply?: unknown) => void)[] = [];
  options?: { headers?: Record<string, unknown> };
  content?: Buffer;
  publish(
    _exchange: string,
    _key: string,
    content: Buffer,
    options?: { headers?: Record<string, unknown> },
    callback?: (error: unknown, reply?: unknown) => void,
  ) {
    this.calls++;
    this.options = options;
    this.content = content;
    if (callback) this.callbacks.push(callback);
    return this.result;
  }
  sendToQueue(
    queue: string,
    content: Buffer,
    options?: { headers?: Record<string, unknown> },
    callback?: (error: unknown, reply?: unknown) => void,
  ) {
    return this.publish("", queue, content, options, callback);
  }
}
test("publisher preserves synchronous backpressure and distinguishes invocation from broker confirmation", async () => {
  const f = capture(),
    channel = new Channel(),
    publisher = rabbitmqPublisher(f.client, channel, queue, { confirms: true });
  try {
    const content = Buffer.from("private"),
      options = { headers: { business: "untouched" } };
    let replies = 0;
    assert.equal(
      publisher.sendToQueue("orders", content, options, (error) => {
        assert.equal(error, null);
        replies++;
      }),
      false,
    );
    assert.equal(channel.content, content);
    // Headers are copied, never mutated: W3C context (not sampled at rate 0)
    // is added beside the owner's untouched headers.
    assert.notEqual(channel.options, options);
    assert.deepEqual(Object.keys(channel.options!.headers!).sort(), [
      "business",
      "traceparent",
    ]);
    assert.equal(channel.options!.headers!.business, "untouched");
    assert.equal(
      parseTraceparent(channel.options!.headers!.traceparent as string)
        ?.sampled,
      false,
    );
    assert.deepEqual(options, { headers: { business: "untouched" } });
    assert.equal(publisher.pending(), 1);
    assert.equal(replies, 0);
    channel.callbacks[0](null);
    assert.equal(replies, 1);
    assert.equal(publisher.pending(), 0);
    // propagate: false hands the owner's exact options through.
    const plain = rabbitmqPublisher(f.client, channel, queue, {
      propagate: false,
    });
    assert.equal(plain.sendToQueue("orders", content, options), false);
    assert.equal(channel.options, options);
    plain.dispose();
    const metrics = await f.values();
    assert.equal(metrics["queue.published"], 2);
    assert.equal(metrics["queue.confirmed"], 1);
    assert.equal(metrics["queue.backpressure"], 2);
  } finally {
    publisher.dispose();
    await f.client.shutdown();
  }
});
test("publisher rejects no work, never adds an error listener, and disposes only its own listeners", async () => {
  const f = capture(),
    channel = new Channel(),
    owner = () => {};
  channel.on("close", owner);
  const publisher = rabbitmqPublisher(f.client, channel, queue);
  assert.equal(channel.listenerCount("error"), 0);
  publisher.dispose();
  publisher.dispose();
  assert.equal(channel.listenerCount("close"), 1);
  assert.equal(channel.listenerCount("drain"), 0);
  assert.equal(publisher.sendToQueue("orders", Buffer.alloc(0)), false);
  assert.equal(channel.calls, 1);
  await f.client.shutdown();
});
test("closed pending publishes are uncertain while native NACK markers are definite observed rejection", async () => {
  const f = capture(),
    channel = new Channel(),
    publisher = rabbitmqPublisher(f.client, channel, queue, { confirms: true });
  try {
    publisher.sendToQueue("orders", Buffer.alloc(0));
    channel.callbacks[0](new Error("message nacked"));
    publisher.sendToQueue("orders", Buffer.alloc(0));
    channel.callbacks[1](new Error("channel closed"));
    publisher.sendToQueue("orders", Buffer.alloc(0));
    channel.emit("close");
    channel.callbacks[2](new Error("channel closed"));
    const metrics = await f.values();
    assert.equal(metrics["queue.publish_failed"], 1);
    assert.equal(metrics["queue.publish_uncertain"], 2);
    assert.equal(metrics["queue.confirmed"], undefined);
  } finally {
    publisher.dispose();
    await f.client.shutdown();
  }
});
test("confirmation bookkeeping is capped while all owner callbacks and routing retain their behavior", async () => {
  const f = capture(),
    channel = new Channel(),
    publisher = rabbitmqPublisher(f.client, channel, queue, {
      confirms: true,
      maxPending: 2,
    });
  try {
    let callbacks = 0;
    for (let index = 0; index < 6; index++)
      publisher.sendToQueue("orders", Buffer.alloc(0), {}, () => callbacks++);
    assert.equal(publisher.pending(), 2);
    publisher.sendToQueue(
      "unregistered",
      Buffer.alloc(0),
      {},
      () => callbacks++,
    );
    publisher.publish(
      "other",
      "orders",
      Buffer.alloc(0),
      {},
      () => callbacks++,
    );
    for (const callback of channel.callbacks) callback(null);
    assert.equal(callbacks, 8);
    assert.equal(channel.calls, 8);
    const metrics = await f.values();
    assert.equal(metrics["queue.publish_attempts"], 6);
    assert.equal(metrics["queue.confirmed"], 2);
    assert.equal(metrics["queue.observation_dropped"], 4);
  } finally {
    publisher.dispose();
    await f.client.shutdown();
  }
});
test("expired observation deadlines preserve the exact late owner callback argument count and this binding", async (context) => {
  const f = capture(),
    channel = new Channel(),
    publisher = rabbitmqPublisher(f.client, channel, queue, {
      confirms: true,
      confirmDeadlineMs: 1000,
    });
  let calls = 0;
  try {
    const receiver = {};
    publisher.sendToQueue(
      "orders",
      Buffer.alloc(0),
      {},
      function (this: unknown, error) {
        assert.equal(this, receiver);
        assert.equal(arguments.length, 1);
        assert.equal(error, null);
        calls++;
      },
    );
    const now = performance.now();
    context.mock.method(performance, "now", () => now + 1001);
    publisher.sweep();
    assert.equal(publisher.pending(), 0);
    context.mock.restoreAll();
    channel.callbacks[0].call(receiver, null);
    assert.equal(calls, 1);
    const metrics = await f.values();
    assert.equal(metrics["queue.publish_uncertain"], 1);
    assert.equal(metrics["queue.confirmed"], undefined);
  } finally {
    publisher.dispose();
    await f.client.shutdown();
  }
});
test("tracing failures before and after publish cannot duplicate, swallow or change owner returns/errors", async (context) => {
  for (const after of [false, true]) {
    const f = capture(),
      channel = new Channel(),
      publisher = rabbitmqPublisher(f.client, channel, queue);
    context.mock.method(
      f.client,
      "spanSync",
      (_name: string, _kind: string, work: () => unknown) => {
        if (after) work();
        throw Error("monitor failure");
      },
    );
    assert.equal(publisher.sendToQueue("orders", Buffer.alloc(0)), false);
    assert.equal(channel.calls, 1);
    const failure = { owner: true };
    context.mock.method(channel, "sendToQueue", () => {
      channel.calls++;
      throw failure;
    });
    assert.throws(
      () => publisher.sendToQueue("orders", Buffer.alloc(0)),
      (error) => error === failure,
    );
    assert.equal(channel.calls, 2);
    publisher.dispose();
    await f.client.shutdown();
  }
});
test("message metadata is cloned only for approved targets and existing tracing headers are preserved", async () => {
  const f = capture(0.1),
    channel = new Channel();
  const trust = new MessageTraceTrust(f.client.options, {
    destinations: [{ ...queue, service: "worker", key: "k".repeat(64) }],
  });
  const publisher = rabbitmqPublisher(f.client, channel, queue, {
    trust,
    destinationService: "worker",
  });
  try {
    const options = Object.freeze({
      headers: Object.freeze({ business: "same" }),
    });
    publisher.sendToQueue("orders", Buffer.alloc(0), options);
    assert.notEqual(channel.options, options);
    assert.equal(channel.options?.headers?.business, "same");
    assert.equal(Object.hasOwn(options.headers, "traceparent"), false);
    assert.equal(
      typeof channel.options?.headers?.["x-monitor-message-proof"],
      "string",
    );
    const otherTrace = { headers: { traceparent: "", other: "same" } };
    publisher.sendToQueue("orders", Buffer.alloc(0), otherTrace);
    assert.equal(channel.options, otherTrace);
    publisher.sendToQueue("other", Buffer.alloc(0), options);
    assert.equal(channel.options, options);
  } finally {
    publisher.dispose();
    await f.client.shutdown();
  }
});
test("consumer observes results/errors and redelivery without any ACK, retry, payload or result export", async (context) => {
  const f = capture(),
    failure = { application: "error" },
    result = { customer: "private-result" };
  const message = {
    fields: { deliveryTag: 7, redelivered: true },
    properties: {},
    content: Buffer.from("PRIVATE-BODY"),
  };
  let executions = 0;
  const handler = rabbitmqConsumer(f.client, queue, async (actual) => {
    assert.equal(actual, message);
    executions++;
    return result;
  });
  try {
    context.mock.method(
      f.client,
      "span",
      async (_name: string, _kind: string, work: () => Promise<unknown>) => {
        await work();
        throw Error("tracer failure");
      },
    );
    assert.equal(await handler(message), result);
    assert.equal(executions, 1);
    const failed = rabbitmqConsumer(f.client, queue, async () => {
      executions++;
      throw failure;
    });
    await assert.rejects(failed(message), (error) => error === failure);
    assert.equal(executions, 2);
    const metrics = await f.values();
    assert.equal(metrics["queue.delivered"], 2);
    assert.equal(metrics["queue.redelivered"], 2);
    assert.equal(metrics["queue.acks"], undefined);
    assert.equal(JSON.stringify(f.packets).includes("PRIVATE-BODY"), false);
    assert.equal(JSON.stringify(f.packets).includes("private-result"), false);
  } finally {
    await f.client.shutdown();
  }
});
test("ACK reporting counts only owner-specified operations and never invents terminal routes", async () => {
  const f = capture(),
    report = rabbitmqAcknowledgements(f.client, queue);
  try {
    report("ack", { count: 3 });
    report("nack", { requeue: true });
    report("reject", { requeue: false });
    const metrics = await f.values();
    assert.equal(metrics["queue.acks"], 3);
    assert.equal(metrics["queue.nacks"], 2);
    assert.equal(metrics["queue.requeues"], 1);
    assert.equal(metrics["queue.terminal"], undefined);
  } finally {
    await f.client.shutdown();
  }
});
test("connection listener disposal preserves owner handlers and never suppresses error events", async () => {
  const f = capture(),
    connection = new EventEmitter(),
    owner = () => {};
  connection.on("close", owner);
  const observed = rabbitmqConnection(f.client, connection, queue);
  assert.equal(connection.listenerCount("error"), 0);
  connection.emit("blocked", "NEVER-EXPORTED-REASON");
  connection.emit("unblocked");
  connection.emit("close");
  observed.dispose();
  assert.equal(connection.listenerCount("close"), 1);
  assert.equal(connection.listenerCount("blocked"), 0);
  const metrics = await f.values();
  assert.equal(metrics["queue.connection_ready"], 0);
  assert.equal(metrics["queue.blocked"], 0);
  assert.equal(
    JSON.stringify(f.packets).includes("NEVER-EXPORTED-REASON"),
    false,
  );
  await f.client.shutdown();
});
test("aggregate metrics parsing rejects per-object data, malformed numbers and oversized bodies", () => {
  const values = parseRabbitMetrics(
    'rabbitmq_connections 4\nrabbitmq_channels{queue="private"} 999\nrabbitmq_global_messages_received_total{protocol="amqp091",queue_type="classic"} 12\nrabbitmq_global_messages_received_total{protocol="amqp091",queue_type="quorum"} 3\nrabbitmq_alarms_memory_used_watermark 0\nrabbitmq_alarms_free_disk_space_watermark NaN\n',
  );
  assert.equal(
    values.find((value) => value.name === "broker_connections")?.value,
    4,
  );
  assert.equal(
    values.find((value) => value.name === "broker_channels")?.state,
    "unsupported",
  );
  assert.equal(
    values.find((value) => value.name === "broker_published_total")?.value,
    15,
  );
  assert.throws(() => parseRabbitMetrics("x".repeat(262145)));
  assert.equal(JSON.stringify(values).includes("private"), false);
});
test("broker probes use exact allowlisted read paths, cache their original measurement time and never follow redirects", async () => {
  const calls: string[] = [];
  const probe = rabbitmqAdapter({
    managementUrl: "http://127.0.0.1:1",
    username: "monitor",
    password: "private",
    queues: [
      { name: "orders/raw", alias: "orders", vhost: "/", vhostAlias: "tenant" },
    ],
    transport: async (url, init) => {
      calls.push(String(url));
      assert.equal(init?.redirect, "error");
      return Response.json(
        String(url).includes("protocol-listener")
          ? { status: "ok" }
          : {
              messages_ready: 3,
              messages_unacknowledged: 2,
              consumers: 1,
              customer_data: "NEVER-EXPORTED",
            },
      );
    },
  });
  const first = await probe(),
    second = await probe();
  assert.equal(first, second);
  assert.equal(calls.length, 2);
  assert.equal(first.status, "Healthy");
  assert.ok(calls[1].includes("/api/queues/%2F/orders%2Fraw?columns="));
  assert.equal(JSON.stringify(first).includes("NEVER-EXPORTED"), false);
  assert.equal(
    first.queues[0].capabilities.find(
      (value) => value.name === "oldest_message_age",
    )?.state,
    "unsupported",
  );
  assert.throws(
    () => rabbitmqAdapter({ intervalSeconds: 1 }),
    /intervalSeconds must be an integer from 30 to 3600/,
  );
  assert.throws(
    () => rabbitmqAdapter({ timeoutMs: 99 }),
    /timeoutMs must be an integer from 100 to 5000/,
  );
});
test("Management credentials never cross into a separately configured metrics endpoint", async () => {
  const requests: { url: string; authorization: string | null }[] = [];
  const probe = rabbitmqAdapter({
    metricsUrl: "https://metrics.example",
    managementUrl: "https://management.example",
    username: "observer",
    password: "private-management-key",
    transport: async (url, init) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return String(url).startsWith("https://metrics.example")
        ? new Response("rabbitmq_connections 2\n")
        : Response.json({ status: "ok" });
    },
  });
  assert.equal((await probe()).status, "Healthy");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].authorization, null);
  assert.equal(
    requests[1].authorization,
    "Basic " +
      Buffer.from("observer:private-management-key").toString("base64"),
  );
});

test("RabbitMQ queue snapshots preserve not-configured, denied and timed-out evidence without invented zeros", async () => {
  const options = {
    queues: [
      {
        name: "orders",
        alias: "orders",
        vhost: "/",
        vhostAlias: "tenant",
        terminal: true,
      },
    ],
  };
  const absent = await rabbitmqAdapter(options)();
  assert.equal(absent.status, "Unknown");
  assert.equal(absent.queues.length, 1);
  assert.equal(
    absent.queues[0].capabilities.find((value) => value.name === "ready")
      ?.state,
    "not_configured",
  );
  const denied = await rabbitmqAdapter({
    ...options,
    managementUrl: "http://127.0.0.1:1",
    username: "observer",
    password: "private",
    transport: async () => new Response(null, { status: 403 }),
  })();
  assert.equal(
    denied.queues[0].capabilities.find(
      (value) => value.name === "terminal_ready",
    )?.state,
    "permission_denied",
  );
  let calls = 0;
  const never = rabbitmqAdapter({
    ...options,
    managementUrl: "http://127.0.0.1:1",
    username: "observer",
    password: "private",
    timeoutMs: 100,
    transport: async () => {
      calls++;
      return new Promise<Response>(() => {});
    },
  });
  const timeout = await never();
  assert.equal(
    timeout.queues[0].capabilities.find((value) => value.name === "ready")
      ?.state,
    "unavailable",
  );
  assert.equal(timeout.queues[0].observedAt, timeout.observedAt);
  assert.equal(await never(), timeout);
  assert.equal(calls, 1);
  for (const snapshot of [absent, denied, timeout]) {
    assert.equal(
      snapshot.queues[0].capabilities.find(
        (value) => value.name === "oldest_message_age",
      )?.state,
      "unsupported",
    );
    assert.equal(
      snapshot.queues[0].capabilities.some(
        (value) => value.value !== undefined,
      ),
      false,
    );
  }
});
test("absent plugins, permission failures and ignored-abort transports do not fabricate broker Down or multiply operations", async () => {
  const denied = rabbitmqAdapter({
    metricsUrl: "http://127.0.0.1:1",
    transport: async () => new Response("", { status: 403 }),
  });
  assert.equal((await denied()).status, "Unknown");
  assert.equal((await denied()).capabilities[0].state, "permission_denied");
  const missing = rabbitmqAdapter({
    metricsUrl: "http://127.0.0.1:1",
    transport: async () => new Response("", { status: 404 }),
  });
  assert.equal((await missing()).status, "Unknown");
  let calls = 0;
  const never = rabbitmqAdapter({
    metricsUrl: "http://127.0.0.1:1",
    timeoutMs: 100,
    transport: async () => {
      calls++;
      return new Promise<Response>(() => {});
    },
  });
  const result = await never();
  assert.equal(result.reason, "probe_timeout");
  for (let index = 0; index < 20; index++) await never();
  assert.equal(calls, 1);
});
test("an async timing callback never reaches the host (#173)", async () => {
  const f = capture();
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const handle = rabbitmqConsumer(f.client, queue, async () => "done", {
      timing: (async () => {
        throw new Error("timing callback failed");
      }) as never,
    });
    assert.equal(
      await handle({ content: Buffer.from("{}"), fields: { redelivered: false }, properties: { headers: {} } } as never),
      "done",
    );
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", listener);
    await f.client.shutdown();
  }
  assert.deepEqual(unhandled, []);
});
test("a cancelled consumer's null message reaches the handler and records nothing", async () => {
  const f = capture();
  try {
    const seen: unknown[] = [];
    const handle = rabbitmqConsumer(
      f.client,
      queue,
      async (message: { fields: { deliveryTag: number; redelivered: boolean }; properties: object } | null) => {
        seen.push(message);
        return "resubscribed";
      },
    );
    assert.equal(await handle(null), "resubscribed");
    // A message without the fields the SDK reads is still the handler's to judge.
    const foreign = { body: "other driver" } as never;
    assert.equal(await handle(foreign), "resubscribed");
    assert.deepEqual(seen, [null, foreign]);
    const metrics = await f.values();
    assert.equal(metrics["queue.delivered"], 1);
    assert.equal(metrics["queue.processed"], 1);
  } finally {
    await f.client.shutdown();
  }
});
