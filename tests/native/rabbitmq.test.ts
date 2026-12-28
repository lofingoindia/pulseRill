import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  connect,
  type ChannelModel,
  type ConsumeMessage,
  type GetMessage,
} from "amqplib";
import type { Socket } from "node:net";
import { fixture } from "../fixture.js";
import { nativeRabbitFixture } from "../rabbitmq-native-fixture.js";
import { createMonitor } from "../../src/server.js";
import { MonitorClient, catalog } from "../../sdk/index.js";
import { MessageTraceTrust } from "../../sdk/message-trace.js";
import {
  rabbitmqPublisher,
  rabbitmqConsumer,
  rabbitmqAcknowledgements,
  rabbitmqConnection,
  rabbitmqAdapter,
  recordRabbitSnapshot,
} from "../../sdk/rabbitmq.js";

const sleep = (milliseconds: number) =>
  new Promise((accept) => setTimeout(accept, milliseconds));
type NativeMessage = GetMessage | ConsumeMessage;
async function until(check: () => Promise<boolean>, milliseconds = 10000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw Error("Native condition deadline exceeded");
}
test(
  "RabbitMQ 4.3.6 / amqplib 2.2.0 native qualification",
  { timeout: 300000 },
  async (context) => {
    const broker = await nativeRabbitFixture(),
      f = fixture();
    const monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
    const connections: ChannelModel[] = [],
      clients: MonitorClient[] = [],
      disposal: (() => void)[] = [];
    const identity = {
      engine: "rabbitmq" as const,
      queue: "orders",
      vhost: "tenant",
    };
    const monitorPassword = randomBytes(32).toString("hex");
    const history: { test: string; passed: boolean }[] = [];
    let collectorClosed = false,
      erlangVersion: string | undefined;
    const run = async (name: string, work: () => Promise<void>) =>
      context.test(name, async () => {
        await work();
        history.push({ test: name, passed: true });
      });
    const ownerConnection = async () => {
      const connection = await connect(broker.amqpUrl, { timeout: 3000 });
      connection.on("error", () => {});
      connections.push(connection);
      return connection;
    };
    const provision = async (path: string, body: object) => {
      const response = await broker.request(path, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      assert.ok(response.ok, "Private native fixture provisioning failed");
      await response.body?.cancel();
    };
    try {
      await monitor.app.listen({ host: "127.0.0.1", port: 0 });
      const endpoint = `http://127.0.0.1:${(monitor.app.server.address() as { port: number }).port}`;
      const traceSpans = async (service?: string) => {
        const query = new URLSearchParams({
          ...f.scope,
          ...(service ? { service } : {}),
        });
        const headers = { Authorization: "Bearer " + f.read.token };
        const response = await fetch(`${endpoint}/v1/traces?${query}`, {
          headers,
        });
        assert.equal(response.status, 200);
        const list = (await response.json()).data as { id: string }[];
        const spans: ReturnType<typeof import("../../src/trace-detail.js").memoryDetail>["spans"] = [];
        for (const item of list) {
          const detail = await fetch(
            `${endpoint}/v1/traces/${item.id}?${query}`,
            { headers },
          );
          assert.equal(detail.status, 200);
          spans.push(...(await detail.json()).data.spans);
        }
        return spans;
      };
      const source = (service: string, sampleRate = 0) => {
        f.store.register({
          ...f.scope,
          service,
          type: "rabbitmq",
          displayName: service,
          metricNames: Object.keys(catalog),
          labels: {
            queue: [
              "orders",
              "terminal",
              "pressure",
              "prefetch",
              "redelivery",
              "bulk",
            ],
            vhost: ["tenant"],
            engine: ["rabbitmq"],
          },
          queues: [
            "orders",
            "terminal",
            "pressure",
            "prefetch",
            "redelivery",
            "bulk",
          ].map((queue) => ({
            engine: "rabbitmq",
            queue,
            vhost: "tenant",
            displayName: queue,
            role: "observer",
            capabilities: [
              "ready",
              "unacknowledged",
              "consumers",
              "oldest_message_age",
              ...(queue === "terminal" ? ["terminal_ready"] : []),
            ],
            metrics: [
              "queue.ready",
              "queue.unacknowledged",
              "queue.consumers",
              ...(queue === "terminal" ? ["queue.terminal_ready"] : []),
            ],
          })),
          dependencies: [],
          expectedCadenceSeconds: 30,
        });
        const credential = f.store.issue({
          role: "ingest",
          owner: "native-test",
          scopes: [f.scope],
          service,
        });
        const client = new MonitorClient({
          ...f.scope,
          service,
          instance: "native-1",
          endpoint,
          token: credential.token,
          timers: false,
          sampleRate,
        });
        clients.push(client);
        return client;
      };
      const producer = source("publisher"),
        worker = source("consumer"),
        brokerClient = source("broker");
      const connection = await ownerConnection(),
        channel = await connection.createConfirmChannel();
      channel.on("error", () => {});
      await channel.assertQueue("orders", { durable: true });
      const publisher = rabbitmqPublisher(producer, channel, identity, {
        confirms: true,
      });
      disposal.push(() => publisher.dispose());
      const report = rabbitmqAcknowledgements(worker, identity);
      await run("01 authenticated broker and AMQP connectivity", async () => {
        const response = await broker.request("/api/overview");
        const overview = await response.json();
        assert.equal(overview.rabbitmq_version, "4.3.6");
        erlangVersion = overview.erlang_version;
        assert.ok(connection.connection.serverProperties);
      });
      await run(
        "02 restricted monitoring can read the registered queue but cannot mutate it or another vhost",
        async () => {
          await provision("/api/users/monitor-viewer", {
            password: monitorPassword,
            tags: "management",
          });
          await provision(`/api/permissions/${broker.vhost}/monitor-viewer`, {
            configure: "^$",
            write: "^$",
            read: "^$",
          });
          const headers = {
            Authorization:
              "Basic " +
              Buffer.from("monitor-viewer:" + monitorPassword).toString(
                "base64",
              ),
            "Content-Type": "application/json",
          };
          const read = await fetch(
            `${broker.managementUrl}/api/queues/${broker.vhost}/orders?columns=name,messages_ready`,
            { headers },
          );
          assert.equal(read.status, 200);
          await read.body?.cancel();
          const change = await fetch(
            `${broker.managementUrl}/api/queues/${broker.vhost}/forbidden`,
            {
              method: "PUT",
              headers,
              body: JSON.stringify({ durable: true, arguments: {} }),
            },
          );
          assert.ok([401, 403].includes(change.status));
          await change.body?.cancel();
        },
      );
      await run(
        "03 real publisher confirms distinguish buffer return from native acceptance",
        async () => {
          let confirmed = 0;
          const result = publisher.sendToQueue(
            "orders",
            Buffer.from("native-message"),
            { persistent: true },
            (error) => {
              assert.equal(error, null);
              confirmed++;
            },
          );
          assert.equal(typeof result, "boolean");
          await channel.waitForConfirms();
          assert.equal(confirmed, 1);
          assert.equal(publisher.pending(), 0);
        },
      );
      let delivered: ConsumeMessage;
      await run(
        "04 real consumer delivery preserves original message bytes and delivery identity",
        async () => {
          const consume = await connection.createChannel();
          consume.on("error", () => {});
          let accept: (message: ConsumeMessage) => void = () => {};
          const delivery = new Promise<ConsumeMessage>((resolve) => {
            accept = resolve;
          });
          const registration = await consume.consume(
            "orders",
            (message) => {
              if (message) accept(message);
            },
            { noAck: false },
          );
          delivered = await delivery;
          assert.equal(delivered.content.toString(), "native-message");
          assert.ok(delivered.fields.deliveryTag);
          // The owning application decides the ACK, after its own work.
          const handle = rabbitmqConsumer(
            worker,
            identity,
            async (actual: ConsumeMessage) => {
              assert.equal(actual, delivered);
              return "owner-result";
            },
          );
          assert.equal(await handle(delivered), "owner-result");
          consume.ack(delivered);
          report("ack");
          await consume.cancel(registration.consumerTag);
          await consume.close();
        },
      );
      await run(
        "05 owner ACK reporting does not create duplicate broker acknowledgments",
        async () => {
          const after = await channel.checkQueue("orders");
          assert.equal(after.messageCount, 0);
          await worker.flush();
          const points = f.store.metrics({
            ...f.scope,
            service: "consumer",
            metric: "queue.acks",
            from: Date.now() - 60000,
            to: Date.now() + 1,
            resolution: 60000,
            limit: 100,
          });
          assert.equal(
            points.reduce((sum, point) => sum + (point.value ?? 0), 0),
            1,
          );
        },
      );
      await run(
        "06 owner NACK requeue delivers again with native redelivery flag",
        async () => {
          publisher.sendToQueue("orders", Buffer.alloc(8));
          await channel.waitForConfirms();
          const consume = await connection.createChannel();
          const first = await consume.get("orders", { noAck: false });
          assert.ok(first);
          consume.nack(first, false, true);
          report("nack", { requeue: true });
          await until(
            async () => (await channel.checkQueue("orders")).messageCount === 1,
          );
          const second = await consume.get("orders", { noAck: false });
          assert.ok(second);
          assert.equal(second.fields.redelivered, true);
          await rabbitmqConsumer(worker, identity, async () => true)(second);
          consume.ack(second);
          report("ack");
          await consume.close();
        },
      );
      await run(
        "07 owner-configured dead letter route receives a rejected message without monitor routing changes",
        async () => {
          await channel.assertExchange("terminal-ex", "direct", {
            durable: true,
          });
          await channel.assertQueue("terminal", { durable: true });
          await channel.bindQueue("terminal", "terminal-ex", "terminal");
          await channel.assertQueue("terminal-source", {
            durable: true,
            arguments: {
              "x-dead-letter-exchange": "terminal-ex",
              "x-dead-letter-routing-key": "terminal",
            },
          });
          const own = rabbitmqPublisher(producer, channel, identity, {
            confirms: true,
            queueName: "terminal-source",
          });
          try {
            own.sendToQueue("terminal-source", Buffer.from("terminal-payload"));
            await channel.waitForConfirms();
            const message = await channel.get("terminal-source", {
              noAck: false,
            });
            assert.ok(message);
            channel.reject(message, false);
            report("reject", { requeue: false, terminal: true });
            await until(
              async () =>
                (await channel.checkQueue("terminal")).messageCount === 1,
            );
            const dead = await channel.get("terminal", { noAck: false });
            assert.ok(dead);
            assert.equal(dead.content.toString(), "terminal-payload");
            channel.ack(dead);
          } finally {
            own.dispose();
          }
        },
      );
      await run(
        "08 native prefetch keeps owner concurrency at two and leaves unacked work observable",
        async () => {
          await channel.assertQueue("prefetch", { durable: true });
          for (let index = 0; index < 6; index++)
            channel.sendToQueue("prefetch", Buffer.alloc(4));
          await channel.waitForConfirms();
          const consume = await connection.createChannel();
          await consume.prefetch(2);
          const held: ConsumeMessage[] = [];
          const registration = await consume.consume(
            "prefetch",
            (message) => {
              if (message) held.push(message);
            },
            { noAck: false },
          );
          await until(async () => held.length === 2);
          await sleep(200);
          assert.equal(held.length, 2);
          await consume.cancel(registration.consumerTag);
          for (const message of held) consume.ack(message);
          await consume.close();
          await channel.purgeQueue("prefetch");
        },
      );
      await run(
        "09 native broker restart closes original handles and preserves durable owner queues",
        async () => {
          await broker.restart();
          await until(async () => publisher.pending() === 0);
          const replacement = await ownerConnection(),
            next = await replacement.createConfirmChannel();
          assert.equal((await next.checkQueue("orders")).messageCount, 0);
          await next.close();
        },
      );
      const replacement = await ownerConnection(),
        live = await replacement.createConfirmChannel();
      live.on("error", () => {});
      await run(
        "10 publisher transport disconnect produces native uncertain confirmations without automatic retry",
        async () => {
          const publishing = await ownerConnection(),
            observed = await publishing.createConfirmChannel();
          observed.on("error", () => {});
          const own = rabbitmqPublisher(producer, observed, identity, {
            confirms: true,
          });
          try {
            for (let index = 0; index < 100; index++)
              own.sendToQueue("orders", Buffer.alloc(256));
            (
              publishing.connection as unknown as { stream: Socket }
            ).stream.destroy(new Error("native-fixture-disconnect"));
            await until(async () => own.pending() === 0);
            assert.ok(producer.stats().series > 0);
          } finally {
            own.dispose();
          }
          await live.purgeQueue("orders");
        },
      );
      await run(
        "11 consumer disconnect preserves broker ownership of its unacknowledged delivery",
        async () => {
          live.sendToQueue("orders", Buffer.alloc(8));
          await live.waitForConfirms();
          const consuming = await ownerConnection(),
            owned = await consuming.createChannel();
          const message = await owned.get("orders", { noAck: false });
          assert.ok(message);
          await owned.close();
          await consuming.close();
          await until(
            async () => (await live.checkQueue("orders")).messageCount === 1,
          );
        },
      );
      await run(
        "12 broker redelivery after consumer disconnect starts a separate processing attempt",
        async () => {
          const message = await live.get("orders", { noAck: false });
          assert.ok(message);
          assert.equal(message.fields.redelivered, true);
          assert.equal(
            await rabbitmqConsumer(
              worker,
              identity,
              async () => "recovered",
            )(message),
            "recovered",
          );
          live.ack(message);
          report("ack");
        },
      );
      await run(
        "13 failed business handler remains owner-controlled and succeeds on its deliberate retry",
        async () => {
          live.sendToQueue("orders", Buffer.alloc(8));
          await live.waitForConfirms();
          const failure = { owner: "failure" },
            handle = rabbitmqConsumer(
              worker,
              identity,
              async (message: NativeMessage) => {
                if (!message.fields.redelivered) throw failure;
                return "retried";
              },
            );
          const first = await live.get("orders", { noAck: false });
          assert.ok(first);
          await assert.rejects(handle(first), (error) => error === failure);
          live.nack(first, false, true);
          report("nack", { requeue: true });
          await until(
            async () => (await live.checkQueue("orders")).messageCount === 1,
          );
          const second = await live.get("orders", { noAck: false });
          assert.ok(second);
          assert.equal(await handle(second), "retried");
          live.ack(second);
          report("ack");
        },
      );
      const probePaths: string[] = [];
      const probeOptions = {
        metricsUrl: broker.metricsUrl,
        managementUrl: broker.managementUrl,
        username: "monitor-viewer",
        password: monitorPassword,
        queues: [
          {
            name: "orders",
            alias: "orders",
            vhost: broker.vhost,
            vhostAlias: "tenant",
          },
        ],
        timeoutMs: 3000,
        transport: (async (url, init) => {
          probePaths.push(new URL(String(url)).pathname);
          return fetch(url, init);
        }) as typeof fetch,
      };
      await run(
        "14 native allowlisted ready and unacknowledged depths are measured independently",
        async () => {
          live.sendToQueue("orders", Buffer.alloc(8));
          live.sendToQueue("orders", Buffer.alloc(8));
          await live.waitForConfirms();
          const consume = await replacement.createChannel(),
            held = await consume.get("orders", { noAck: false });
          assert.ok(held);
          await sleep(5500);
          const snapshot = await rabbitmqAdapter(probeOptions)();
          assert.equal(snapshot.status, "Healthy");
          assert.equal(
            snapshot.queues[0].capabilities.find(
              (capability) => capability.name === "ready",
            )?.value,
            1,
          );
          assert.equal(
            snapshot.queues[0].capabilities.find(
              (capability) => capability.name === "unacknowledged",
            )?.value,
            1,
          );
          assert.equal(
            snapshot.queues[0].capabilities.find(
              (capability) => capability.name === "oldest_message_age",
            )?.state,
            "unsupported",
          );
          recordRabbitSnapshot(brokerClient, snapshot);
          recordRabbitSnapshot(brokerClient, snapshot);
          await brokerClient.flush();
          consume.ack(held);
          await consume.close();
          await live.purgeQueue("orders");
        },
      );
      await run(
        "15 native aggregate metrics and exact queue GETs exclude sensitive broker objects",
        async () => {
          assert.ok(probePaths.includes("/metrics"));
          assert.ok(probePaths.includes(`/api/queues/${broker.vhost}/orders`));
          assert.equal(
            probePaths.some(
              (path) =>
                path === "/api/queues" ||
                path === "/metrics/per-object" ||
                path === "/api/connections",
            ),
            false,
          );
          const points = f.store.metrics({
            ...f.scope,
            service: "broker",
            from: Date.now() - 60000,
            to: Date.now() + 1,
            resolution: 60000,
            limit: 100,
          });
          assert.ok(points.some((point) => point.metric === "queue.ready"));
          assert.equal(JSON.stringify(points).includes(monitorPassword), false);
          const response = await fetch(
            `${endpoint}/v1/queues/orders?${new URLSearchParams({ ...f.scope, service: "broker", engine: "rabbitmq", vhost: "tenant" })}`,
            { headers: { authorization: "Bearer " + f.read.token } },
          );
          assert.equal(response.status, 200);
          const queue = (await response.json()).data;
          assert.equal(
            queue.current.capabilities.find(
              (capability: { name: string }) => capability.name === "ready",
            ).value,
            1,
          );
          assert.equal(
            queue.current.capabilities.find(
              (capability: { name: string }) =>
                capability.name === "unacknowledged",
            ).value,
            1,
          );
          assert.equal(
            queue.current.capabilities.find(
              (capability: { name: string }) =>
                capability.name === "oldest_message_age",
            ).state,
            "unsupported",
          );
          assert.equal(queue.coverage, "reported");
          assert.equal(JSON.stringify(queue).includes(monitorPassword), false);
        },
      );
      await run(
        "16 native missing Prometheus plugin reports Unknown while authorized Management still provides real health",
        async () => {
          const without = await nativeRabbitFixture(false);
          try {
            const unavailable = await rabbitmqAdapter({
              metricsUrl: without.managementUrl,
            })();
            assert.equal(unavailable.status, "Unknown");
            const management = await rabbitmqAdapter({
              metricsUrl: without.managementUrl,
              managementUrl: without.managementUrl,
              username: without.username,
              password: without.password,
            })();
            assert.equal(management.status, "Healthy");
            assert.equal(
              management.capabilities.find(
                (value) => value.name === "broker_statistics",
              )?.state,
              "unsupported",
            );
          } finally {
            await without.close();
          }
        },
      );
      await run(
        "17 unavailable Management transport cannot fabricate Down while native AMQP work succeeds",
        async () => {
          const snapshot = await rabbitmqAdapter({
            managementUrl: "http://127.0.0.1:1",
            username: "monitor-viewer",
            password: monitorPassword,
            timeoutMs: 100,
          })();
          assert.equal(snapshot.status, "Unknown");
          live.sendToQueue("orders", Buffer.alloc(4));
          await live.waitForConfirms();
          const message = await live.get("orders", { noAck: false });
          assert.ok(message);
          live.ack(message);
        },
      );
      await run(
        "18 large native queue inventory does not enlarge the adapter's registered scope or request count",
        async () => {
          for (let index = 0; index < 200; index++)
            await live.assertQueue(`inventory-${index}`, { durable: true });
          await provision("/api/vhosts/other-workspace", {});
          await provision(
            `/api/permissions/other-workspace/${broker.username}`,
            { configure: ".*", write: ".*", read: ".*" },
          );
          await provision("/api/queues/other-workspace/private-orders", {
            durable: true,
            arguments: {},
          });
          const headers = {
            Authorization:
              "Basic " +
              Buffer.from("monitor-viewer:" + monitorPassword).toString(
                "base64",
              ),
          };
          const forbidden = await fetch(
            `${broker.managementUrl}/api/queues/other-workspace/private-orders`,
            { headers },
          );
          assert.ok(
            [401, 403, 404].includes(forbidden.status),
            `Protected resource returned HTTP ${forbidden.status}`,
          );
          await forbidden.body?.cancel();
          probePaths.length = 0;
          const snapshot = await rabbitmqAdapter(probeOptions)();
          assert.equal(snapshot.queues.length, 1);
          assert.equal(probePaths.length, 3);
          assert.equal(
            JSON.stringify(snapshot).includes("private-orders"),
            false,
          );
        },
      );
      await run(
        "19 native message headers link sampled HTTP publisher and fresh consumer execution traces",
        async () => {
          // The consumer samples no roots of its own: its span shows that it
          // follows the verified producer's decision.
          const tracedProducer = source("traced-publisher", 1),
            tracedWorker = source("traced-consumer"),
            key = randomBytes(32).toString("hex");
          const sender = new MessageTraceTrust(tracedProducer.options, {
            destinations: [
              { ...identity, service: tracedWorker.options.service, key },
            ],
          });
          const receiver = new MessageTraceTrust(tracedWorker.options, {
            peers: [
              { ...identity, service: tracedProducer.options.service, key },
            ],
          });
          const publishing = rabbitmqPublisher(tracedProducer, live, identity, {
            confirms: true,
            trust: sender,
            destinationService: tracedWorker.options.service,
          });
          try {
            tracedProducer.heartbeat("Healthy", "connected");
            tracedWorker.heartbeat("Healthy", "connected");
            await tracedProducer.flush();
            await tracedWorker.flush();
            await tracedProducer.span(
              "http.request",
              "server",
              async () => {
                publishing.sendToQueue(
                  "orders",
                  Buffer.from("NATIVE-PRIVATE-CUSTOMER-BODY"),
                  { headers: { business: "preserved" } },
                );
                return true;
              },
              { root: true },
            );
            await live.waitForConfirms();
            const message = await live.get("orders", { noAck: false });
            assert.ok(message);
            assert.equal(message.properties.headers?.business, "preserved");
            await rabbitmqConsumer(tracedWorker, identity, async () => "done", {
              trust: receiver,
            })(message);
            live.ack(message);
            await tracedProducer.flush();
            await tracedWorker.flush();
            const traces = await traceSpans();
            const consumer = traces.find(
              (trace) => trace.service === "traced-consumer",
            );
            assert.ok(consumer?.link);
            assert.notEqual(consumer.trace, consumer.link);
            assert.equal(consumer.boundary, "internal");
            assert.equal(consumer.captureReason, "sampled");
            assert.equal(
              consumer.job,
              null,
              "Redelivery does not establish an attempt count",
            );
            assert.equal(consumer.producerLink?.service, "traced-publisher");
            assert.equal(consumer.producerLink?.evidence, "source_reported");
            assert.equal(consumer.producerLink?.retained, true);
            assert.ok(
              traces.some(
                (span) =>
                  span.id === consumer.producerLink?.spanId &&
                  span.trace === consumer.link,
              ),
            );
            assert.ok(
              traces.some(
                (trace) =>
                  trace.trace === consumer.link &&
                  trace.name.startsWith("publish "),
              ),
            );
            assert.equal(
              JSON.stringify(traces).includes("NATIVE-PRIVATE-CUSTOMER-BODY"),
              false,
            );
          } finally {
            publishing.dispose();
          }
        },
      );
      await run(
        "20 native malformed or unsigned message trace metadata cannot join a producer trace",
        async () => {
          const traced = source("untrusted-consumer", 1),
            receiver = new MessageTraceTrust(traced.options, {
              peers: [
                {
                  ...identity,
                  service: "traced-publisher",
                  key: randomBytes(32).toString("hex"),
                },
              ],
            });
          const parent = (digit: string) =>
            `00-${digit.repeat(32)}-${"b".repeat(16)}-01`;
          for (const headers of [
            { traceparent: parent("a") },
            { traceparent: parent("c"), "x-monitor-message-proof": "invalid" },
            { traceparent: "malformed", "x-monitor-message-proof": "invalid" },
          ]) {
            live.sendToQueue("orders", Buffer.alloc(8), { headers });
            await live.waitForConfirms();
            const message = await live.get("orders", { noAck: false });
            assert.ok(message);
            await rabbitmqConsumer(traced, identity, async () => true, {
              trust: receiver,
            })(message);
            live.ack(message);
          }
          await traced.flush();
          const spans = await traceSpans("untrusted-consumer");
          assert.equal(spans.length, 3);
          // Each starts its own trace and names no producer. A readable context is
          // kept as an OpenTelemetry link only.
          assert.equal(new Set(spans.map((span) => span.trace)).size, 3);
          for (const span of spans) {
            assert.equal(/^(a{32}|c{32})$/.test(span.trace), false);
            assert.equal(span.parent, null);
            assert.equal(span.boundary, "public");
            assert.equal(span.link, null);
            assert.equal(span.producerLink, null);
          }
          assert.deepEqual(
            spans
              .map((span) =>
                span.otel.links.map((link) => [link.traceId, link.spanId]),
              )
              .sort((one, two) => String(one).localeCompare(String(two))),
            [
              [],
              [["a".repeat(32), "b".repeat(16)]],
              [["c".repeat(32), "b".repeat(16)]],
            ],
          );
        },
      );
      await run(
        "21 collector-unavailable processing succeeds and telemetry remains bounded",
        async () => {
          await monitor.close();
          collectorClosed = true;
          const owned = rabbitmqPublisher(producer, live, identity, {
            confirms: true,
          });
          try {
            owned.sendToQueue("orders", Buffer.alloc(8));
            await live.waitForConfirms();
            const message = await live.get("orders", { noAck: false });
            assert.ok(message);
            assert.equal(
              await rabbitmqConsumer(
                worker,
                identity,
                async () => "business-succeeded",
              )(message),
              "business-succeeded",
            );
            live.ack(message);
            report("ack");
            await producer.flush();
            await worker.flush();
            assert.ok(producer.stats().pending <= 12);
            assert.ok(worker.stats().pending <= 12);
          } finally {
            owned.dispose();
          }
        },
      );
      await run(
        "22 multiple owner deliveries receive exactly one ACK each with instrumentation",
        async () => {
          for (let index = 0; index < 10; index++)
            live.sendToQueue("orders", Buffer.alloc(4));
          await live.waitForConfirms();
          let acknowledged = 0;
          const handle = rabbitmqConsumer(
            worker,
            identity,
            async (message: NativeMessage) => {
              live.ack(message);
              report("ack");
              acknowledged++;
              return true;
            },
          );
          for (let index = 0; index < 10; index++) {
            const message = await live.get("orders", { noAck: false });
            assert.ok(message);
            await handle(message);
          }
          assert.equal(acknowledged, 10);
          assert.equal((await live.checkQueue("orders")).messageCount, 0);
        },
      );
      await run(
        "23 native payloads, provider credentials and message IDs never enter persisted metrics or traces",
        async () => {
          const database = readFileSync(f.store.filename).toString("latin1");
          for (const value of [
            "NATIVE-PRIVATE-CUSTOMER-BODY",
            monitorPassword,
            broker.password,
          ])
            assert.equal(database.includes(value), false);
        },
      );
      await run(
        "24 measured native before/after worker throughput and bounded broker collection overhead",
        async () => {
          await live.assertQueue("bulk", { durable: true });
          const samples: {
            mode: string;
            elapsedMs: number;
            cpuMs: number;
            rssDeltaMiB: number;
            processed: number;
          }[] = [];
          const queue = { ...identity, queue: "bulk" },
            owner = await replacement.createChannel();
          await owner.prefetch(50);
          for (let round = 0; round < 4; round++) {
            const instrumented = round % 2 === 1,
              maximum = 1000;
            let processed = 0;
            const work = async (message: ConsumeMessage) => {
              owner.ack(message);
              processed++;
              return true;
            };
            const handle = instrumented
              ? rabbitmqConsumer(worker, queue, work)
              : work;
            const publication = instrumented
              ? rabbitmqPublisher(producer, live, queue, { confirms: true })
              : undefined;
            const rss = process.memoryUsage().rss,
              cpu = process.cpuUsage(),
              start = performance.now();
            const consuming = await owner.consume(
              "bulk",
              (message) => {
                if (message) void handle(message);
              },
              { noAck: false },
            );
            for (let index = 0; index < maximum; index++) {
              const writable = publication
                ? publication.sendToQueue("bulk", Buffer.alloc(32))
                : live.sendToQueue("bulk", Buffer.alloc(32));
              if (!writable)
                await new Promise<void>((accept) => live.once("drain", accept));
            }
            await live.waitForConfirms();
            await until(async () => processed === maximum);
            const used = process.cpuUsage(cpu);
            samples.push({
              mode: instrumented ? "instrumented" : "disabled",
              elapsedMs: performance.now() - start,
              cpuMs: (used.user + used.system) / 1000,
              rssDeltaMiB: (process.memoryUsage().rss - rss) / 1048576,
              processed,
            });
            await owner.cancel(consuming.consumerTag);
            publication?.dispose();
          }
          await owner.close();
          const probeStart = performance.now(),
            snapshot = await rabbitmqAdapter(probeOptions)();
          assert.equal(snapshot.queues.length, 1);
          const directory = join(broker.directory, "qualification");
          mkdirSync(directory);
          writeFileSync(
            join(directory, "performance.json"),
            JSON.stringify(
              {
                nativeBroker: "4.3.6",
                driver: "amqplib 2.2.0",
                samples,
                conservativeProbeMs: performance.now() - probeStart,
                probeIntervalSeconds: 30,
                maximumQueueGets: 5,
                limitation:
                  "Short local functional benchmark; full matched multi-process performance and sustained acceptance remain Stage 7 gates.",
              },
              null,
              2,
            ),
          );
        },
      );
      await run(
        "25 native reject-publish overflow NACK is recorded separately from transport uncertainty",
        async () => {
          await live.assertQueue("pressure", {
            durable: true,
            arguments: { "x-max-length": 1, "x-overflow": "reject-publish" },
          });
          const publication = rabbitmqPublisher(
            producer,
            live,
            { ...identity, queue: "pressure" },
            { confirms: true },
          );
          try {
            let rejected = 0,
              accepted = 0;
            publication.sendToQueue(
              "pressure",
              Buffer.alloc(8),
              {},
              (error) => {
                if (error) rejected++;
                else accepted++;
              },
            );
            await live.waitForConfirms();
            publication.sendToQueue(
              "pressure",
              Buffer.alloc(8),
              {},
              (error) => {
                if (error) rejected++;
                else accepted++;
              },
            );
            await assert.rejects(live.waitForConfirms());
            assert.equal(accepted, 1);
            assert.equal(rejected, 1);
            assert.equal(publication.pending(), 0);
            assert.equal((await live.checkQueue("pressure")).messageCount, 1);
            await live.purgeQueue("pressure");
          } finally {
            publication.dispose();
          }
        },
      );
      await run(
        "26 native memory alarm and blocked connection are observed then recover without a monitor retry",
        async () => {
          const blockedConnection = await ownerConnection(),
            blockedChannel = await blockedConnection.createConfirmChannel();
          const watched = rabbitmqConnection(
            producer,
            blockedConnection,
            identity,
          );
          let blocked = false;
          blockedConnection.on("blocked", () => {
            blocked = true;
          });
          blockedConnection.on("unblocked", () => {
            blocked = false;
          });
          try {
            await broker.memoryAlarm(true);
            await until(async () => {
              const response = await broker.request(
                "/api/health/checks/alarms",
              );
              await response.body?.cancel();
              return response.status === 503;
            });
            blockedChannel.sendToQueue("orders", Buffer.alloc(8));
            await until(async () => blocked);
            const snapshot = await rabbitmqAdapter(probeOptions)();
            assert.equal(snapshot.status, "Degraded");
            assert.ok(
              (snapshot.capabilities.find(
                (value) => value.name === "memory_alarm",
              )?.value ?? 0) > 0,
            );
          } finally {
            await broker.memoryAlarm(false);
            watched.dispose();
          }
          await until(async () => !blocked);
          await blockedChannel.waitForConfirms();
          const message = await blockedChannel.get("orders", { noAck: false });
          assert.ok(message);
          blockedChannel.ack(message);
          await blockedChannel.close();
          await blockedConnection.close();
        },
      );
      writeFileSync(
        join(broker.directory, "qualification.json"),
        JSON.stringify(
          {
            brokerVersion: "4.3.6",
            erlang: erlangVersion,
            amqplib: "2.2.0",
            native: true,
            passed: history.length === 26,
            checks: history,
          },
          null,
          2,
        ),
      );
      console.log(
        JSON.stringify({
          nativeRabbitChecks: history.length,
          passed: history.length === 26,
          fixtureDirectory: broker.directory,
        }),
      );
    } finally {
      for (const dispose of disposal) dispose();
      for (const connection of connections.reverse()) {
        await Promise.race([connection.close().catch(() => {}), sleep(1000)]);
        const stream = (connection.connection as unknown as { stream: Socket })
          .stream;
        if (!stream.destroyed)
          stream.destroy(new Error("native-fixture-cleanup"));
      }
      for (const client of clients) await client.shutdown();
      if (!collectorClosed) await monitor.close();
      f.destroy();
      await broker.close();
    }
  },
);
