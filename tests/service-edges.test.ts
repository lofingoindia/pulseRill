import assert from "node:assert/strict";
import test from "node:test";
import { mapLimit, serviceEdges, type MapSpan } from "../src/service-edges.js";

const span = (t: string, s: string, service: string, p = "0000000000000000"): MapSpan =>
  ({ t, s, service, p, status: "ok", duration_us: 5123 });

test("cross-service calls join direct parents within each trace, ignoring duplicates and local work", () => {
  const child = span("a", "2", "db", "1");
  const map = serviceEdges([
    child, span("a", "1", "api"), child, span("a", "3", "db", "2"),
    span("b", "1", "jobs"), span("b", "2", "db", "1"),
    { ...child, s: "4", status: "error" },
  ], 10);
  assert.deepEqual(map, {
    traces: 2, partial: false, edges: [
      { source: "api", target: "db", calls: 2, errors: 1, durationMs: 10.246 },
      { source: "jobs", target: "db", calls: 1, errors: 0, durationMs: 5.123 },
    ],
  });
});

test("missing parents, cycles, depth and sample limits mark partial coverage", () => {
  const root = span("a", "1", "api");
  for (const rows of [
    [root, span("b", "2", "db", "1")],
    [span("a", "1", "api", "2"), span("a", "2", "db", "1")],
    [root, span("a", "2", "db", "1")],
    Array<MapSpan>(mapLimit + 1).fill(root),
  ]) {
    const map = serviceEdges(rows, 1);
    assert.equal(map.partial, true);
    assert.deepEqual(map.edges, []);
  }
});
