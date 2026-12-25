import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture, metricBatch } from "./fixture.js";
import { createMonitor } from "../src/server.js";
import type { Store } from "../src/store.js";

// Counts outermost transactions, i.e. durable COMMITs.
function countCommits(store: Store) {
  const original = store.transaction.bind(store);
  const counter = { commits: 0 };
  store.transaction = (<T>(work: () => T): T => {
    if (!store.db.inTransaction) counter.commits++;
    return original(work);
  }) as Store["transaction"];
  return counter;
}

function packets(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...metricBatch(),
    instance: "node-" + index,
    boot: randomUUID(),
  }));
}

const receipts = (store: Store) =>
  store.one<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")!.count;

test("concurrent ingest packets share one durable commit and are all acknowledged", async () => {
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const counter = countCommits(f.store);
    const responses = await Promise.all(
      packets(8).map((payload) =>
        monitor.app.inject({
          method: "POST",
          url: "/v1/ingest/metrics",
          headers: { authorization: "Bearer " + f.ingest.token },
          payload,
        }),
      ),
    );
    assert.deepEqual(responses.map((response) => response.statusCode), Array(8).fill(200));
    assert.ok(counter.commits < 8, `expected fewer commits than packets, got ${counter.commits}`);
    assert.equal(receipts(f.store), 8);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a rejected packet rolls back alone and a duplicate in the same group is reported as a duplicate", async () => {
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const [first, second] = packets(2);
    const rejected = {
      ...metricBatch(),
      instance: "node-bad",
      boot: randomUUID(),
      // A custom name with no definition refuses the whole packet in the
      // storage transaction (built-in names need no registration, #180).
      metrics: [
        { name: "custom.not_defined", value: 1, labels: {}, definitionRevision: 1 },
      ],
    };
    const send = (payload: unknown) =>
      monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        headers: { authorization: "Bearer " + f.ingest.token },
        payload: payload as object,
      });
    const [a, bad, b, again] = await Promise.all([send(first), send(rejected), send(second), send(first)]);
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200);
    assert.ok(bad.statusCode >= 400 && bad.statusCode < 500, String(bad.statusCode));
    assert.equal(again.statusCode, 200);
    assert.equal(a.json().data.duplicate, false);
    assert.equal(again.json().data.duplicate, true);
    assert.equal(receipts(f.store), 2);
    assert.equal(
      f.store.one("SELECT 1 FROM receipts WHERE instance='node-bad'"),
      undefined,
    );
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("when the shared commit fails, no packet in the group is acknowledged or stored, and a retry commits once", async () => {
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const original = f.store.transaction.bind(f.store);
    let fail = true;
    f.store.transaction = (<T>(work: () => T): T => {
      if (f.store.db.inTransaction || !fail) return original(work);
      // The group's work succeeds, then the durable commit step fails.
      return original(() => {
        work();
        throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
      });
    }) as Store["transaction"];
    const group = packets(4);
    const send = (payload: unknown) =>
      monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        headers: { authorization: "Bearer " + f.ingest.token },
        payload: payload as object,
      });
    const failed = await Promise.all(group.map(send));
    assert.deepEqual(failed.map((response) => response.statusCode), Array(4).fill(503));
    assert.equal(receipts(f.store), 0);
    fail = false;
    const retried = await Promise.all(group.map(send));
    assert.deepEqual(retried.map((response) => response.statusCode), Array(4).fill(200));
    assert.ok(retried.every((response) => response.json().data.duplicate === false));
    assert.equal(receipts(f.store), 4);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a single packet with no concurrency is committed and acknowledged as before", async () => {
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    const counter = countCommits(f.store);
    for (const payload of packets(3)) {
      const response = await monitor.app.inject({
        method: "POST",
        url: "/v1/ingest/metrics",
        headers: { authorization: "Bearer " + f.ingest.token },
        payload,
      });
      assert.equal(response.statusCode, 200);
    }
    assert.equal(counter.commits, 3);
    assert.equal(receipts(f.store), 3);
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("packets that take long share a commit only for 100 ms, and the rest follow in their order", async (t) => {
  const f = fixture();
  const monitor = await createMonitor({ config: f.config, store: f.store, timers: false, logger: false });
  try {
    let now = 0,
      stored: string[] = [];
    const commits: string[][] = [];
    t.mock.method(performance, "now", () => now);
    // Every packet takes 40 ms.
    const ingest = f.store.ingestMetrics.bind(f.store);
    f.store.ingestMetrics = (batch, credential) => {
      now += 40;
      stored.push(batch.instance);
      return ingest(batch, credential);
    };
    const transaction = f.store.transaction.bind(f.store);
    f.store.transaction = (<T>(work: () => T): T => {
      if (f.store.db.inTransaction) return transaction(work);
      const result = transaction(work);
      if (stored.length) commits.push(stored);
      stored = [];
      return result;
    }) as Store["transaction"];
    const group = packets(8);
    const responses = await Promise.all(
      group.map((payload) =>
        monitor.app.inject({
          method: "POST",
          url: "/v1/ingest/metrics",
          headers: { authorization: "Bearer " + f.ingest.token },
          payload,
        }),
      ),
    );
    assert.deepEqual(responses.map((response) => response.statusCode), Array(8).fill(200));
    assert.equal(receipts(f.store), 8);
    assert.deepEqual(commits.flat(), group.map((packet) => packet.instance));
    assert.equal(Math.max(...commits.map((commit) => commit.length)), 3);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
