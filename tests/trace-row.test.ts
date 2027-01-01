import test from "node:test";
import assert from "node:assert/strict";
import { redacted, type Span, type SpanV2 } from "../src/protocol.js";
import { otelView } from "../src/traces.js";
import {
  prepareResource,
  spanRow,
  traceRow,
  traceRowBytes,
  type TraceResource,
} from "../src/trace-row.js";

const now = 1798445128153;
const source = { app: "store", environment: "prod", service: "api", instance: "pod-1" };
const base = {
  traceId: "1".repeat(32), spanId: "2".repeat(16), name: "request",
  start: now - 1000, durationMs: 7.001,
};
const resource = {
  attributes: { "service.name": "api", count: 7, values: [false, true], password: "S3CRET" },
  droppedAttributesCount: 9,
};

test("JSONEachRow preserves attribute types, labels and normalized OpenTelemetry data", () => {
  const item: SpanV2 = {
    ...base, start: now - 0.125, kind: "server", traceState: "vendor=opaque",
    status: { code: "error", message: "timeout" },
    attributes: {
      "http.method": "GET", "http.route": "/orders/:id", "http.status_code": "504",
      "user.id": 42, string: "42", flag: false, list: [1, 2.5], empty: [], bools: [true],
      strings: ["x", "true", "[]"], authorization: "S3CRET",
      ["__proto__"]: true, constructor: "false",
    },
    events: [{ name: "retry", time: now, attributes: { attempts: [1, 2], password: "S3CRET" } }],
    links: [{ traceId: "a".repeat(32), spanId: "b".repeat(16), attributes: { secure: true } }],
    droppedAttributesCount: 2, droppedEventsCount: 3, droppedLinksCount: 4,
  };
  const row = traceRow(source, item, resource, now, 7, true, prepareResource(resource));
  const body = JSON.stringify(row);
  assert.equal(traceRowBytes(row), Buffer.byteLength(body + "\n"));
  assert.doesNotMatch(body, /S3CRET/);
  assert.equal(row.start, "1798445128.152875");
  assert.equal(row.received, "1798445128.153");
  assert.equal(row.p, "0".repeat(16));
  assert.equal(row.duration_us, 7001);
  assert.equal(row.request_method, "GET");
  assert.equal(row.request_outcome, "timeout");
  assert.equal(row.http_status, 504);
  assert.equal(row.attributes["user.id"], "42");
  assert.equal(row.attribute_types["user.id"], "number");
  assert.equal(Object.hasOwn(row.attribute_types, "string"), false);

  const resources = new Map<string, TraceResource>();
  const stored = spanRow(JSON.parse(body), resources);
  assert.equal(stored.start, item.start);
  assert.equal(stored.received, now);
  assert.equal(stored.duration, item.durationMs);
  assert.equal(stored.parent, null);
  assert.deepEqual(JSON.parse(stored.attributes), { route: "/orders/:id", method: "GET" });
  assert.deepEqual(otelView(stored), {
    kind: "server", status: item.status, traceState: item.traceState,
    attributes: {
      "http.request.method": "GET", "http.route": "/orders/:id", "http.response.status_code": "504",
      "user.id": 42, string: "42", flag: false, list: [1, 2.5], empty: [], bools: [true],
      strings: ["x", "true", "[]"], authorization: redacted,
      ["__proto__"]: true, constructor: "false",
    },
    events: [{ name: "retry", time: now, attributes: { attempts: [1, 2], password: redacted }, droppedAttributesCount: 0 }],
    links: [{ traceId: "a".repeat(32), spanId: "b".repeat(16), attributes: { secure: true }, droppedAttributesCount: 0 }],
    droppedAttributesCount: 2, droppedEventsCount: 3, droppedLinksCount: 4, resource: 1,
  });
  assert.deepEqual([...resources.values()], [{
    id: 1, attributes: { ...resource.attributes, password: redacted }, droppedAttributesCount: 9,
  }]);
  const again = traceRow(source, item, {
    ...resource, attributes: Object.fromEntries(Object.entries(resource.attributes).reverse()),
  }, now, 7, false);
  assert.equal(spanRow(again, resources).resource, 1);
  assert.equal(spanRow({ ...row, dropped_resource_attributes: 10 }, resources).resource, 2);
  assert.equal(again.request_outcome, "");
  assert.equal(again.request_method, "");
  const client = traceRow(source, { ...item, kind: "client" }, resource, now, 7, true);
  assert.equal(client.request_outcome, "");
  assert.equal(client.request_method, "");
});

test("legacy and OpenTelemetry jobs keep producer evidence and the v1 vocabulary", () => {
  const producer = { traceId: "3".repeat(32), spanId: "4".repeat(16), service: "worker" };
  const item: Span = {
    ...base, kind: "worker", producer, link: producer.traceId, job: { attempt: 3 },
    attributes: { queue: "invoices" }, boundary: "internal", captureReason: "diagnostic",
  };
  const first = traceRow(source, item, undefined, now, 7, false);
  const second = traceRow(source, {
    ...base, kind: "consumer", attributes: {
      "messaging.destination.name": "invoices", "pulserill.job.attempt": 3,
      "pulserill.boundary": "internal", "pulserill.capture_reason": "diagnostic",
    },
    links: [{
      traceId: producer.traceId, spanId: producer.spanId, attributes: { "service.name": producer.service },
    }],
  }, resource, now, 7, false);
  for (const row of [first, second]) {
    const stored = spanRow(row);
    assert.equal(stored.kind, "worker");
    assert.equal(stored.link, producer.traceId);
    assert.equal(stored.boundary, "internal");
    assert.equal(stored.capture_reason, "diagnostic");
    assert.deepEqual(JSON.parse(stored.attributes), item.attributes);
    assert.deepEqual(JSON.parse(stored.producer!), producer);
    assert.deepEqual(JSON.parse(stored.job!), item.job);
    assert.equal(otelView(stored).kind, "consumer");
  }
  assert.equal(spanRow(first).resource, null);
  assert.equal(spanRow(second).resource, 1);
});

test("detail distinguishes empty status messages and trace state from missing values", () => {
  for (const message of [undefined, "", "\0content"]) {
    const row = traceRow(source, {
      ...base, kind: "client", status: { code: "error", message }, traceState: message === "" ? "" : undefined,
    }, resource, now, 7, false);
    const detail = otelView(spanRow(row));
    assert.equal(detail.status.message, message);
    assert.equal(detail.traceState, message === "" ? "" : null);
  }
});
