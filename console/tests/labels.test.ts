import { test } from "node:test";
import assert from "node:assert/strict";
import {
  humanize,
  filterLabel,
  filterValueLabel,
  filterValueLabels,
  queueStateLabel,
} from "../src/lib/labels.js";

test("humanize turns identifiers into sentence case", () => {
  assert.equal(humanize("captureReason"), "Capture reason");
  assert.equal(humanize("server_error"), "Server error");
  assert.equal(humanize("queue-depth"), "Queue depth");
  assert.equal(humanize("HTTPStatus"), "Http status");
  assert.equal(humanize("slow"), "Slow");
  assert.equal(humanize(""), "");
});

test("every trace filter key has a human label, never the raw key", () => {
  for (const key of [
    "instance",
    "kind",
    "error",
    "boundary",
    "captureReason",
    "route",
    "method",
    "outcome",
    "engine",
    "queue",
    "vhost",
  ]) {
    const label = filterLabel(key);
    assert.notEqual(label, key);
    assert.match(label, /^[A-Z][a-z]/);
  }
  assert.equal(filterLabel("captureReason"), "Why it was kept");
  assert.equal(filterLabel("boundary"), "Entry point");
  assert.equal(filterLabel("someNewKey"), "Some new key");
});

test("known enum values map to plain labels; unknown ones stay readable", () => {
  assert.equal(filterValueLabel("captureReason", "error"), "Error");
  assert.equal(filterValueLabel("captureReason", "slow"), "Slow");
  assert.equal(filterValueLabel("captureReason", "sampled"), "Sampled");
  assert.equal(
    filterValueLabel("captureReason", "legacy"),
    "Not recorded (older SDK)",
  );
  assert.equal(filterValueLabel("boundary", "public"), "Public request");
  assert.equal(filterValueLabel("error", "server_error"), "Server error");
  assert.equal(filterValueLabel("kind", "worker"), "Background job");
  assert.equal(
    filterValueLabel("captureReason", "tailSampled"),
    "Tail sampled",
  );
  for (const [key, values] of Object.entries(filterValueLabels))
    for (const [value, label] of Object.entries(values)) {
      assert.equal(filterValueLabel(key, value), label);
      assert.notEqual(label, value);
    }
});

test("user-defined label filters keep their values verbatim", () => {
  assert.equal(filterValueLabel("route", "/orders/:id"), "/orders/:id");
  assert.equal(filterValueLabel("method", "GET"), "GET");
  assert.equal(filterValueLabel("queue", "order_events"), "order_events");
});

test("inherited object keys never leak through as labels", () => {
  for (const value of [
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
  ]) {
    assert.equal(typeof filterValueLabel("kind", value), "string");
    assert.equal(filterValueLabel("kind", value), humanize(value));
    assert.equal(typeof filterLabel(value), "string");
    assert.equal(typeof queueStateLabel(value), "string");
  }
  assert.equal(filterValueLabel("constructor", "x"), "x");
});

test("queue states have one shared plain label", () => {
  assert.equal(queueStateLabel("observed"), "Reported");
  assert.equal(queueStateLabel("stale"), "Stale");
  assert.equal(queueStateLabel("unobserved"), "Not reported");
});
