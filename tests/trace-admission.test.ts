import { migrations } from "../src/migrations.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { fixture, metricBatch } from "./fixture.js";
import { revertSchema17, revertSchema18, revertSchema19 } from "./schema-history.js";
import { Store } from "../src/store.js";
import { storageCapacity } from "../src/storage-capacity.js";
import { gatewaySettings } from "../src/trace-settings.js";
import {
  tracesPacketSchema,
  type SpanV2,
} from "../src/protocol.js";

type Fixture = ReturnType<typeof fixture>;
const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: "test",
  HM_REQUESTS_PER_MINUTE: "1000",
  HM_MAX_APP_BATCHES_PER_MINUTE: "3000",
  HM_MAX_INGEST_BATCHES_PER_MINUTE: "6000",
  ...extra,
});
const tid = (n: number) => (n + 1).toString(16).padStart(32, "0");
const sid = (n: number) => (n + 1).toString(16).padStart(16, "0");
const minuteMs = 60000,
  hourMs = 3600000;
/** A time 1 s into the minute before the current one, so every later minute used is not in the future. */
const startOfMinute = () =>
  Math.floor(Date.now() / minuteMs) * minuteMs - 10 * minuteMs + 1000;
const span = (
  trace: number,
  id: number,
  parent: number | null,
  now: number,
): SpanV2 => ({
  traceId: tid(trace),
  spanId: sid(id),
  ...(parent === null ? {} : { parentId: sid(parent) }),
  name: `op ${id}`,
  kind: "internal",
  start: now - 1000,
  durationMs: 1,
});
/** A trace: a root (span 0) and `children` spans below it. */
const trace = (n: number, children: number, now: number) => [
  span(n, 0, null, now),
  ...Array.from({ length: children }, (_, i) => span(n, i + 1, 0, now)),
];
function identity(now: number, sequence: number, boot: string) {
  const { metrics: _metrics, ...base } = metricBatch(now);
  void _metrics;
  return { ...base, service: "api", instance: "node-1", boot, sequence };
}
function sender(f: Fixture) {
  const boot = randomUUID();
  let sequence = 0;
  const packet = (spans: SpanV2[], now: number) => ({
    ...identity(now, ++sequence, boot),
    version: 2 as const,
    resource: { attributes: { "service.name": "api" } },
    spans,
  });
  return {
    packet,
    ingest: (body: ReturnType<typeof packet>, now: number) =>
      f.store.ingestTraces(tracesPacketSchema.parse(body), f.credential, now),
    send: (spans: SpanV2[], now: number) =>
      f.store.ingestTraces(
        tracesPacketSchema.parse(packet(spans, now)),
        f.credential,
        now,
      ).rejectReasons,
  };
}
test("the span quota admits whole traces, records drops by hour and recovers in a new window",()=>{
  const f = fixture(env({HM_MAX_SPANS_PER_SECOND:"100"}));
  try {
    const now = startOfMinute();
    const warnings:object[] = [];
    f.store.warn = fields=>warnings.push(fields);
    const {send} = sender(f);
    assert.deepEqual(send(trace(1,998,now),now),{});
    assert.deepEqual(send(trace(2,1,now),now),{span_quota:2});
    assert.deepEqual(send(trace(3,0,now),now),{});
    assert.deepEqual(send(trace(4,1,now),now),{span_quota:2});
    assert.equal(warnings.length,1);
    assert.equal(f.store.memoryTraces!.rows.length,1000);
    const dropped = storageCapacity(f.store,f.scope,now).traces.dropped;
    assert.deepEqual(dropped.reasons,{span_quota:{spans:4,traces:2}});
    assert.deepEqual(dropped.hourly,[{hour:Math.floor(now/hourMs)*hourMs,spans:4,traces:2}]);
    assert.deepEqual(send(trace(5,1,now+10000),now+10000),{});
  } finally {f.destroy();}
});

test("a queue sent after an outage is stored whole without sampling new spans",()=>{
  const f = fixture(env({HM_MAX_SPANS_PER_SECOND:"100",HM_SPAN_BURST_SECONDS:"3600"}));
  try {
    const now = startOfMinute();
    const {send} = sender(f);
    for (let i = 0; i < 10; i++) assert.deepEqual(send(trace(i,999,now),now),{});
    assert.equal(f.store.memoryTraces!.rows.length,10000);
    assert.deepEqual(gatewaySettings(f.store,now+5000).ratios,{});
  } finally {f.destroy();}
});

test("a post-commit warning failure cannot erase a drop or prevent the next transaction",()=>{
  const f = fixture(env({HM_MAX_SPANS_PER_SECOND:"100"}));
  try {
    const now = startOfMinute();
    const {send} = sender(f);
    send(trace(1,999,now),now);
    f.store.warn = ()=>{throw Error("logger");};
    assert.deepEqual(send(trace(2,1,now),now),{span_quota:2});
    assert.equal(storageCapacity(f.store,f.scope,now).traces.dropped.spans,2);
    assert.deepEqual(send(trace(3,1,now+10000),now+10000),{});
  } finally {f.destroy();}
});

test("schema 17 adds the refused-trace count to span_rejects on an existing schema 16 database", () => {
  const f = fixture(env());
  try {
    const now = Date.now();
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18 + revertSchema17);
    old
      .prepare("INSERT INTO span_rejects VALUES(?,?,?,?,?,?)")
      .run(f.scope.app, f.scope.environment, "api", Math.floor(now / hourMs) * hourMs, "too_old", 3);
    old.close();
    const store = new Store(f.config);
    try {
      assert.equal(store.db.pragma("user_version", { simple: true }), migrations.at(-1)!.version);
      assert.deepEqual(
        store.all("SELECT reason,spans,traces FROM span_rejects"),
        [{ reason: "too_old", spans: 3, traces: 0 }],
      );
      assert.deepEqual(storageCapacity(store, f.scope, now).traces.dropped.reasons, {
        too_old: { spans: 3, traces: 0 },
      });
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});

test("schema 18 drops the receipts' sequence gap and keeps the receipts: a packet stored before the upgrade still replays", () => {
  const f = fixture(env());
  try {
    const packet = metricBatch();
    assert.equal(f.store.ingestMetrics(packet, f.credential).duplicate, false);
    f.store.close();
    const old = new Database(f.store.filename);
    old.exec(revertSchema19 + revertSchema18);
    old.close();
    const store = new Store(f.config);
    try {
      assert.ok(
        !store
          .all<{ name: string }>("PRAGMA table_info(receipts)")
          .some((column) => column.name === "gap"),
      );
      assert.equal(store.ingestMetrics(packet, f.credential).duplicate, true);
      assert.throws(
        () => store.ingestMetrics({ ...packet, end: packet.end - 1 }, f.credential),
        /batch_conflict/,
      );
    } finally {
      store.close();
    }
  } finally {
    f.destroy();
  }
});
