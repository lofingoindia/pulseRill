// Every recorded span is stored, rejected, buffered, pending or counted as
// dropped with a reason, exactly once (#123).
import test from "node:test";
import assert from "node:assert/strict";
import { MonitorClient, type ExportErrorEvent, type MonitorOptions } from "../sdk/index.js";

const options = {
  app: "shop",
  environment: "test",
  service: "api",
  instance: "node-1",
  endpoint: "http://127.0.0.1:1",
  token: "hm_" + "1".repeat(24) + "." + "a".repeat(43),
  timers: false,
  sampleRate: 1,
  maxTracesPerSecond: Infinity,
  onError: () => {},
} satisfies MonitorOptions;

type Packet = { spans: { spanId: string }[]; sequence: number };
const total = (reasons: Record<string, number>) => Object.values(reasons).reduce((a, b) => a + b, 0);

test("every recorded span is accounted for exactly once, whatever the collector answers", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  let accepted = 0;
  const answers = new Set<string>();
  const client = new MonitorClient({
    ...options,
    maxPending: 5,
    maxSpansPerTrace: 20,
    transport: async (url, init) => {
      if (!url.endsWith("/traces")) return new Response("{}");
      const count = (JSON.parse(init.body) as Packet).spans.length;
      const answer = ["ok", "partial", "refused", "down", "down", "down", "quota"][random(7)]!;
      answers.add(answer);
      if (answer === "down") throw new Error("down");
      if (answer === "refused") return Response.json({ error: "invalid_span" }, { status: 422 });
      if (answer === "quota") return Response.json({ error: "trace_quota" }, { status: 429 });
      const rejectedSpans = answer === "partial" ? 1 + random(count) : 0;
      accepted += count - rejectedSpans;
      return Response.json({ rejectedSpans, rejectReasons: { trace_quota: rejectedSpans } });
    },
  });
  let ended = 0;
  const check = (when: string) => {
    const stats = client.stats();
    assert.equal(
      accepted + stats.rejectedSpans + total(stats.droppedSpans) + stats.traceBudgetDropped + stats.spans + stats.pendingSpans,
      ended,
      when,
    );
  };
  const step = async (attributes: Record<string, string> = {}) => {
    await client.span("step", "internal", async () => {}, { attributes });
    ended++;
  };
  for (let round = 0; round < 120; round++) {
    const burst = round % 17 === 0 ? 2500 : random(60);
    for (let i = 0; i < burst; i++) await step();
    // Over the per-trace budget: counted there only.
    await client.span("root", "internal", async () => {
      for (let i = 0; i < 25; i++) await step();
      client.spanSync("sync", "internal", () => ended++);
      client.beginOperation("db.query", "db")("success");
      ended++;
    });
    ended++;
    // More than 1 MiB once serialized.
    if (round % 10 === 0) await step(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`k${i}`, "\u0001".repeat(2000)])));
    // An attribute that cannot be read.
    if (round % 10 === 5)
      await step(Object.defineProperty({}, "bad", { enumerable: true, get: () => { throw new Error("unreadable"); } }));
    await client.flush();
    check(`round ${round}`);
    now += random(4) * 20000;
  }
  const late = client.span("late", "internal", () => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  let finish!: () => void;
  const leaf = client.span("leaf", "internal", async () => {
    const done = client.beginOperation("db.query", "db");
    await new Promise<void>((resolve) => (finish = resolve));
    done("success");
  });
  let filled!: () => void;
  const full = new Promise<void>((resolve) => (filled = resolve));
  // A failed span past the per-trace budget that ends after shutdown counts there only.
  const over = client.span("over", "internal", async () => {
    for (let i = 0; i < 25; i++) await step();
    const extra = client.span("extra", "internal", () => new Promise((_, reject) => setTimeout(reject, 20, new Error("late"))));
    filled();
    await extra.catch(() => {});
  });
  await full;
  const closing = client.shutdown();
  finish();
  await Promise.all([late, leaf, over, closing]);
  ended += 5;
  check("after shutdown");
  const { droppedSpans, rejectedSpans, traceBudgetDropped } = client.stats();
  assert.equal(droppedSpans.stopped, 4);
  assert.deepEqual([...answers].sort(), ["down", "ok", "partial", "quota", "refused"]);
  assert.ok(rejectedSpans && traceBudgetDropped);
  for (const reason of ["buffer_full", "queue_full", "too_large", "invalid", "rejected", "expired"] as const)
    assert.ok(droppedSpans[reason] > 0, reason);
});

for (const stored of [true, false])
  test(`spans cut from a packet that timed out are not counted as dropped if the collector ${stored ? "had" : "had not"} stored it`, async () => {
    let calls = 0;
    let accepted = 0;
    const client = new MonitorClient({
      ...options,
      timeoutMs: 100,
      maxPending: 4, // One place for a trace packet: most parts find none.
      maxSpansPerTrace: 1000,
      transport: async (url, init) => {
        if (!url.endsWith("/traces")) return new Response("{}");
        if (++calls === 1) return new Promise<never>(() => {});
        if (stored && calls === 2) {
          accepted += 301;
          return Response.json({ error: "batch_conflict" }, { status: 409 });
        }
        accepted += (JSON.parse(init.body) as Packet).spans.length;
        return new Response("{}");
      },
    });
    for (let i = 0; i < 300; i++) await client.span("big", "internal", async () => {}, { attributes: { note: "x".repeat(1500) } });
    // Fits a 1 MiB packet, but none of the 256 KiB parts.
    await client.span("huge", "internal", async () => {}, {
      attributes: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, "\u0001".repeat(2000)])),
    });
    await client.flush();
    assert.equal(client.stats().droppedSpans.too_large, 1);
    const during = client.stats().droppedSpans.queue_full;
    for (let i = 0; i < 5 && client.stats().pending; i++) await client.flush();
    const { droppedSpans, spans, pending } = client.stats();
    assert.equal(pending + spans, 0);
    assert.equal(accepted + total(droppedSpans), 301);
    if (stored) assert.equal(total(droppedSpans), 0);
    else assert.ok(during > 0 && droppedSpans.queue_full === during);
    await client.shutdown();
  });

test("a full queue is reported once, through onError or one warning", async (t) => {
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", (_message: string, { code }: { code: string }) => void warnings.push(code));
  const events: ExportErrorEvent[] = [];
  for (const onError of [(event: ExportErrorEvent) => void events.push(event), undefined]) {
    const client = new MonitorClient({
      ...options,
      onError,
      transport: async () => {
        throw new Error("down");
      },
    });
    for (let i = 0; i < 5000; i++) client.spanSync("step", "internal", () => {});
    assert.equal(client.stats().droppedSpans.buffer_full, 5000 - 2048);
    for (let i = 0; i < 20; i++) client.event("deploy", "info");
    await client.shutdown();
  }
  const full = events.filter((event) => event.code === "queue_full");
  assert.equal(full.length, 1);
  assert.equal(full[0].kind, "rejected");
  assert.match(full[0].message!, /export queue is full/);
  assert.equal(warnings.filter((code) => code === "PULSERILL_SDK_QUEUE_FULL").length, 1);
});

test("a span longer than an hour is counted as too long", async (t) => {
  let shift = 0;
  const real = performance.now.bind(performance);
  t.mock.method(performance, "now", () => real() + shift);
  const client = new MonitorClient({ ...options, transport: async () => new Response("{}") });
  await client.span("long", "internal", async () => void (shift += 3_600_001));
  client.spanSync("long", "internal", () => void (shift += 3_600_001));
  await client.span("short", "internal", async () => {});
  const { droppedSpans, dropped, spans } = client.stats();
  assert.deepEqual({ too_long: droppedSpans.too_long, all: total(droppedSpans), dropped, spans }, { too_long: 2, all: 2, dropped: 2, spans: 1 });
  await client.shutdown();
});
