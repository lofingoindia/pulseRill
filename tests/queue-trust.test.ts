import { test, mock } from "node:test";
import assert from "node:assert/strict";
import {
  MessageTraceTrust,
  takeVerifiedMessage,
} from "../sdk/message-trace.js";
import { MonitorClient } from "../sdk/index.js";
import { rabbitmqConsumer } from "../sdk/rabbitmq.js";

const identity = { app: "restaurant", environment: "test", service: "api" };
const receiver = { ...identity, service: "worker" };
const queue = {
  engine: "rabbitmq" as const,
  queue: "orders",
  vhost: "orders-vhost",
};
const parent = "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01";
const key = "edge-key-".repeat(8);
const sender = () =>
  new MessageTraceTrust(identity, {
    destinations: [{ ...queue, service: "worker", key }],
  });
const consumer = () =>
  new MessageTraceTrust(receiver, {
    peers: [{ ...queue, service: "api", key }],
  });

test("queue provenance binds app, environment, engine, queue, vhost and sender independently of HTTP", () => {
  const headers = sender().sign(queue, "worker", parent)!;
  const trust = consumer();
  assert.ok(trust.verify(queue, headers));
  for (const target of [
    { ...queue, queue: "payments" },
    { ...queue, engine: "bullmq" as const },
    { ...queue, vhost: "hotel-vhost" },
  ])
    assert.equal(trust.verify(target, headers), undefined);
  for (const scope of [
    { ...receiver, app: "hotel" },
    { ...receiver, environment: "production" },
    { ...receiver, service: "other" },
  ])
    assert.equal(
      new MessageTraceTrust(scope, {
        peers: [{ ...queue, service: "api", key }],
      }).verify(queue, headers),
      undefined,
    );
  assert.equal(
    new MessageTraceTrust(receiver).verify(queue, headers),
    undefined,
  );
  assert.equal(sender().sign(queue, "other", parent), undefined);
});
test("message proofs reject tampering, forged contexts, malformed input and substituted W3C parent", () => {
  const headers = sender().sign(queue, "worker", parent)!;
  const trust = consumer();
  for (const metadata of [
    null,
    "text",
    {},
    { ...headers, traceparent: parent.slice(0, -2) + "00" },
    {
      ...headers,
      "x-monitor-message-proof": headers["x-monitor-message-proof"] + "x",
    },
    { traceparent: parent, "x-monitor-message-proof": "x".repeat(2049) },
  ])
    assert.equal(trust.verify(queue, metadata), undefined);
  assert.equal(takeVerifiedMessage({} as never, receiver), undefined);
  const proof = headers["x-monitor-message-proof"].split(".");
  const data = JSON.parse(Buffer.from(proof[0], "base64url").toString());
  data.parent = "00-" + "c".repeat(32) + "-" + "d".repeat(16) + "-01";
  assert.equal(
    trust.verify(queue, {
      traceparent: data.parent,
      "x-monitor-message-proof":
        Buffer.from(JSON.stringify(data)).toString("base64url") +
        "." +
        proof[1],
    }),
    undefined,
  );
});
test("queue proofs expire, reject future clock skew and enforce operator maximum delayed lifetime", () => {
  const now = Date.now();
  // Sign at exactly `now`, so the age bounds below are exact (a sign a
  // millisecond later used to make the maximum-age check flaky).
  mock.method(Date, "now", () => now);
  const headers = sender().sign(queue, "worker", parent)!;
  mock.restoreAll();
  const trust = consumer();
  try {
    mock.method(Date, "now", () => now - 6000);
    assert.equal(trust.verify(queue, headers), undefined);
    mock.restoreAll();
    mock.method(Date, "now", () => now + 3600001);
    assert.equal(trust.verify(queue, headers), undefined);
  } finally {
    mock.restoreAll();
  }
  assert.equal(
    new MessageTraceTrust(receiver, {
      peers: [{ ...queue, service: "api", key }],
      maxAgeSeconds: 60,
    }).verify(queue, headers),
    undefined,
  );
  assert.throws(
    () => new MessageTraceTrust(receiver, { maxAgeSeconds: 604801 }),
  );
});
test("opaque queue capabilities are scope-bound and consumed once, while genuine retries may verify again", () => {
  const headers = sender().sign(queue, "worker", parent)!,
    trust = consumer();
  const ingress = trust.verify(queue, headers)!;
  assert.equal(
    takeVerifiedMessage(structuredClone(ingress), receiver),
    undefined,
  );
  assert.ok(takeVerifiedMessage(ingress, receiver));
  assert.equal(takeVerifiedMessage(ingress, receiver), undefined);
  assert.ok(takeVerifiedMessage(trust.verify(queue, headers), receiver));
  assert.equal(
    takeVerifiedMessage(trust.verify(queue, headers), {
      ...receiver,
      app: "hotel",
    }),
    undefined,
  );
});
test("redeliveries start distinct finite execution roots linked to a trusted producer without payload export", async () => {
  const packets: Record<string, unknown>[] = [];
  const client = new MonitorClient({
    ...receiver,
    instance: "worker-1",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
    timers: false,
    sampleRate: 0.1,
    transport: async (_url, init) => {
      packets.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    },
  });
  const metadata = sender().sign(queue, "worker", parent)!;
  let calls = 0;
  const handle = rabbitmqConsumer(
    client,
    queue,
    async (message: {
      fields: { deliveryTag: number; redelivered: boolean };
      properties: { headers: Record<string, unknown> };
      content: Buffer;
    }) => {
      calls++;
      assert.ok(message.content.length);
      return "owner-result";
    },
    { trust: consumer() },
  );
  try {
    client.heartbeat("Healthy", "connected");
    await client.flush();
    const message = {
      fields: { deliveryTag: 1, redelivered: false },
      properties: { headers: metadata },
      content: Buffer.from("PRIVATE-CUSTOMER-PAYLOAD"),
    };
    assert.equal(await handle(message), "owner-result");
    assert.equal(
      await handle({
        ...message,
        fields: { deliveryTag: 2, redelivered: true },
      }),
      "owner-result",
    );
    await client.flush();
    const spans = packets.flatMap(
      (packet) =>
        (packet.spans ?? []) as {
          traceId: string;
          parentId?: string;
          kind: string;
          attributes: Record<string, unknown>;
          links?: unknown[];
        }[],
    );
    // The verified producer's sampled decision is followed (whatever the local
    // rate), but each delivery is its own trace linked to the producer.
    assert.equal(spans.length, 2);
    assert.notEqual(spans[0].traceId, spans[1].traceId);
    for (const span of spans) {
      assert.notEqual(span.traceId, "a".repeat(32));
      assert.equal(span.kind, "consumer");
      assert.deepEqual(span.links, [
        {
          traceId: "a".repeat(32),
          spanId: "b".repeat(16),
          attributes: { "service.name": "api" },
        },
      ]);
      assert.equal(span.parentId, undefined);
      assert.equal(span.attributes["pulserill.boundary"], "internal");
    }
    assert.equal(calls, 2);
    assert.equal(
      JSON.stringify(packets).includes("PRIVATE-CUSTOMER-PAYLOAD"),
      false,
    );
  } finally {
    mock.restoreAll();
    await client.shutdown();
  }
});
test("unsigned or invalid queue ingress cannot force remote sampling or link a public execution", async () => {
  const client = new MonitorClient({
    ...receiver,
    instance: "worker-1",
    endpoint: "http://127.0.0.1:1",
    token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
    timers: false,
    sampleRate: 0,
    transport: async () => new Response("{}"),
  });
  try {
    const handle = rabbitmqConsumer(client, queue, async () => "processed", {
      trust: consumer(),
    });
    assert.equal(
      await handle({
        fields: { deliveryTag: 1, redelivered: false },
        properties: {
          headers: {
            traceparent: parent,
            "x-monitor-message-proof": "invalid",
          },
        },
      }),
      "processed",
    );
    assert.equal(client.stats().spans, 0);
  } finally {
    await client.shutdown();
  }
});
