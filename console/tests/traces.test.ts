import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attributeSelection,
  axisTicks,
  buildTraceTree,
  errorReason,
  firstUsefulError,
  nextTraceCursor,
  slowestSpan,
  pageShift,
  parseTraceId,
  scrollToRow,
  serviceConnections,
  serviceSlots,
  spanTime,
  traceTicks,
  traceSelection,
  visibleRows,
  windowRange,
  type TraceNode,
} from "../src/lib/traces.js";
import type { Span } from "../src/api/types.js";

test("trace continuations preserve the original moving range and exact collector cursor", () => {
  const opaque = "1735574400000.123:" + "a".repeat(32);
  const cursor = nextTraceCursor(
    opaque,
    "/console/api/traces?from=1735574300000&to=1735574500000&limit=50",
  );
  assert.deepEqual(traceSelection(cursor!), {
    cursor: opaque,
    from: "1735574300000",
    to: "1735574500000",
  });
  assert.deepEqual(traceSelection(opaque), { cursor: opaque });
  assert.equal(nextTraceCursor(null, "/console/api/traces"), undefined);
  assert.deepEqual(traceSelection(null), {});
});

function span(id: string, parent: string | null, start: number): Span {
  return {
    app: "a",
    environment: "e",
    service: "api",
    instance: "i",
    trace: "t".repeat(32),
    id,
    parent,
    name: id,
    kind: "internal",
    start,
    duration: 1,
    error: null,
    attributes: {},
    missingParent: false,
    boundary: "local",
    captureReason: "sampled",
    job: null,
    producerLink: null,
    linkState: "none",
  };
}
// "name@depth" per row, gaps as "gap(reason:parent)@0", in display order.
const shape = (nodes: TraceNode[]) =>
  nodes.map((node) =>
    node.type === "gap"
      ? `gap(${node.reason}:${node.parent})@0`
      : `${node.span.id}@${node.depth}`,
  );

test("the tree nests children under parents, ordered by start", () => {
  const nodes = buildTraceTree([
    span("root", null, 0),
    span("b", "root", 30),
    span("a", "root", 10),
    span("a1", "a", 12),
    span("b1", "b", 31),
  ]);
  assert.deepEqual(shape(nodes), ["root@0", "a@1", "a1@2", "b@1", "b1@2"]);
  // size counts the rows of each subtree.
  assert.deepEqual(
    nodes.map((node) => node.size),
    [4, 1, 0, 1, 0],
  );
  assert.equal(nodes[2].parentKey, nodes[1].key);
});

test("spans whose parent isn't stored sit under one gap row per missing parent", () => {
  const nodes = buildTraceTree([
    span("root", null, 0),
    span("x", "gone", 5),
    span("y", "gone", 7),
    span("y1", "y", 8),
    span("z", "other", 50),
  ]);
  assert.deepEqual(shape(nodes), [
    "root@0",
    "gap(missing:gone)@0",
    "x@1",
    "y@1",
    "y1@2",
    "gap(missing:other)@0",
    "z@1",
  ]);
  assert.equal(nodes[1].size, 3);
  assert.equal(nodes[2].parentKey, "gap:gone");
});

test("gap rows sort among roots by their first child's start", () => {
  const nodes = buildTraceTree([
    span("early", "gone", 0),
    span("root", null, 10),
  ]);
  assert.deepEqual(shape(nodes), ["gap(missing:gone)@0", "early@1", "root@0"]);
});

test("loops and self-parents never hang or drop spans", () => {
  const nodes = buildTraceTree([
    span("a", "b", 0),
    span("b", "a", 1),
    span("c", "b", 2),
    span("self", "self", 3),
  ]);
  assert.deepEqual(shape(nodes), [
    "self@0",
    "gap(loop:null)@0",
    "a@1",
    "b@2",
    "c@3",
  ]);
  assert.equal(nodes.length, 5);
});

test("a duplicate span id keeps both rows; children follow the first", () => {
  const nodes = buildTraceTree([
    span("p", null, 0),
    span("p", null, 1),
    span("c", "p", 2),
  ]);
  assert.deepEqual(shape(nodes), ["p@0", "c@1", "p@0"]);
  assert.equal(new Set(nodes.map((node) => node.key)).size, 3);
});

test("a 2000-span chain builds without recursion", () => {
  const spans = Array.from({ length: 2000 }, (_, i) =>
    span(String(i), i ? String(i - 1) : null, i),
  );
  const nodes = buildTraceTree(spans);
  assert.equal(nodes.length, 2000);
  assert.equal(nodes[1999].depth, 1999);
  assert.equal(nodes[0].size, 1999);
});

test("collapsing a row hides its whole subtree, and only that", () => {
  const nodes = buildTraceTree([
    span("root", null, 0),
    span("a", "root", 1),
    span("a1", "a", 2),
    span("a2", "a", 3),
    span("b", "root", 4),
  ]);
  const ids = (collapsed: string[]) =>
    visibleRows(nodes, new Set(collapsed)).map((i) => shape(nodes)[i]);
  assert.deepEqual(ids([]).length, 5);
  assert.deepEqual(ids([nodes[1].key]), ["root@0", "a@1", "b@1"]);
  assert.deepEqual(ids([nodes[0].key]), ["root@0"]);
  // A collapsed row inside a collapsed subtree changes nothing more.
  assert.deepEqual(ids([nodes[0].key, nodes[1].key]), ["root@0"]);
});

test("windowing renders the visible rows plus overscan, clamped", () => {
  assert.deepEqual(windowRange(0, 400, 40, 2000, 5), { start: 0, end: 15 });
  assert.deepEqual(windowRange(4000, 400, 40, 2000, 5), {
    start: 95,
    end: 115,
  });
  // The bottom never runs past the last row.
  assert.deepEqual(windowRange(79600, 400, 40, 2000, 5), {
    start: 1985,
    end: 2000,
  });
  // Overscrolled (rubber band) and empty cases.
  assert.deepEqual(windowRange(-50, 400, 40, 3, 5), { start: 0, end: 3 });
  assert.deepEqual(windowRange(0, 400, 40, 0, 5), { start: 0, end: 0 });
  // A partly visible row counts as visible.
  assert.deepEqual(windowRange(20, 40, 40, 10, 0), { start: 0, end: 2 });
});

test("scrollToRow moves only as far as needed", () => {
  assert.equal(scrollToRow(5, 0, 400, 40), null);
  assert.equal(scrollToRow(12, 0, 400, 40), 120);
  assert.equal(scrollToRow(2, 200, 400, 40), 80);
});

test("trace ids are read from ids and traceparents, and checked", () => {
  const id = "4bf92f3577b34da6a3ce929d0e0e4736";
  assert.deepEqual(parseTraceId(id), { id });
  assert.deepEqual(parseTraceId(`  ${id.toUpperCase()}\n`), { id });
  assert.deepEqual(parseTraceId(`00-${id}-00f067aa0ba902b7-01`), { id });
  assert.deepEqual(parseTraceId(`traceparent: 00-${id}-00f067aa0ba902b7-01`), {
    id,
  });
  for (const bad of [
    "",
    id.slice(1),
    id + "0",
    `${id}g`.slice(1),
    `00-${id}-00f067aa0ba902b7`,
    `00-${id}`,
    "not a trace",
  ])
    assert.ok("error" in parseTraceId(bad), bad);
  assert.deepEqual(parseTraceId("0".repeat(32)), {
    error: "An all-zero trace ID is never valid.",
  });
});

test("service colours follow sorted names, so list and detail agree", () => {
  assert.deepEqual(
    [...serviceSlots(["web", "api", "worker", "api"])],
    [
      ["api", 1],
      ["web", 2],
      ["worker", 3],
    ],
  );
  const many = serviceSlots(["a", "b", "c", "d", "e", "f"]);
  assert.equal(many.get("f"), 1);
});

test("axis ticks are round numbers within the trace's duration", () => {
  assert.deepEqual(axisTicks(1000), [0, 250, 500, 750, 1000]);
  assert.deepEqual(axisTicks(130), [0, 50, 100]);
  assert.deepEqual(axisTicks(7), [0, 2, 4, 6]);
  assert.deepEqual(axisTicks(0), [0]);
  assert.ok(axisTicks(0.3).every((tick) => tick <= 0.3));
});

test("span times read in ms below a second, s above", () => {
  assert.equal(spanTime(12.345), "12.3 ms");
  assert.equal(spanTime(1500), "1.5 s");
});

test("a zero-length trace has one axis tick, not five 0 ms ticks", () => {
  assert.deepEqual(traceTicks(0), [0]);
  assert.deepEqual(traceTicks(0.0004), [0]);
  assert.deepEqual(traceTicks(1000), [0, 250, 500, 750, 1000]);
});

test("the page scrolls a row below the sticky bar and above the fold", () => {
  // Inside already: no scroll.
  assert.equal(pageShift(100, 140, 56, 1000), 0);
  // Below the fold (the reviewer's 1023-1063 row in a 1000 px window).
  assert.equal(pageShift(1023, 1063, 56, 1000), 71);
  // Under the sticky top bar.
  assert.equal(pageShift(20, 60, 56, 1000), -44);
});

/** A failed span with an OTel status message and/or an exception event. */
function failing(
  id: string,
  parent: string | null,
  start: number,
  extra: { message?: string; exception?: Record<string, string> } = {},
): Span {
  return {
    ...span(id, parent, start),
    error: "server_error",
    otel: {
      kind: "internal",
      status: { code: "error", message: extra.message },
      traceState: null,
      attributes: {},
      events: extra.exception
        ? [
            {
              name: "exception",
              time: start,
              attributes: extra.exception,
              droppedAttributesCount: 0,
            },
          ]
        : [],
      links: [],
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
      resource: 1,
    },
  };
}
const errorRowsOf = (nodes: TraceNode[]) =>
  nodes.flatMap((node, at) =>
    node.type === "span" && node.span.error ? [at] : [],
  );
const pick = (spans: Span[]) => {
  const nodes = buildTraceTree(spans),
    at = firstUsefulError(nodes, errorRowsOf(nodes));
  return at === undefined ? undefined : shape(nodes)[at];
};

test("Slowest span is the one with the most time of its own", () => {
  const timed = (
    id: string,
    parent: string | null,
    start: number,
    duration: number,
  ): Span => ({ ...span(id, parent, start), duration });
  const slowest = (spans: Span[]) => {
    const nodes = buildTraceTree(spans),
      at = slowestSpan(nodes);
    return at === undefined ? undefined : shape(nodes)[at];
  };
  // The root and "api" only wait for the query below them.
  assert.equal(
    slowest([
      timed("root", null, 0, 100),
      timed("api", "root", 5, 90),
      timed("query", "api", 10, 80),
      timed("render", "root", 96, 3),
    ]),
    "query@2",
  );
  // Children that overlap count once: the root's own time is 40, not 0.
  assert.equal(
    slowest([
      timed("root", null, 0, 100),
      timed("a", "root", 0, 30),
      timed("b", "root", 0, 30),
      timed("c", "root", 20, 40),
    ]),
    "root@0",
  );
  // A child that outlives its parent takes away only the shared part.
  assert.equal(
    slowest([timed("root", null, 0, 50), timed("late", "root", 45, 10)]),
    "root@0",
  );
  // A span under a missing parent counts too.
  assert.equal(
    slowest([timed("root", null, 0, 10), timed("lost", "gone", 5, 90)]),
    "lost@1",
  );
  // Nothing to point out: one span, no span, or no time at all.
  assert.equal(slowest([timed("root", null, 0, 100)]), undefined);
  assert.equal(slowest([]), undefined);
  assert.equal(
    slowest([timed("root", null, 0, 0), timed("a", "root", 0, 0)]),
    undefined,
  );
});

test("First error lands on the span that explains the failure", () => {
  // The root only passed the failure up; the child carries the exception.
  assert.equal(
    pick([
      failing("root", null, 0),
      span("ok", "root", 1),
      failing("db", "root", 2, { exception: { "exception.type": "Timeout" } }),
    ]),
    "db@1",
  );
  // A status message counts too; the first explained one in tree order wins.
  assert.equal(
    pick([
      failing("root", null, 0),
      failing("a", "root", 1, { message: "upstream said no" }),
      failing("b", "root", 2, { exception: { "exception.type": "Boom" } }),
    ]),
    "a@1",
  );
  // Nothing explains it: the deepest error span, the first of equals.
  assert.equal(
    pick([
      failing("root", null, 0),
      failing("a", "root", 1),
      failing("a1", "a", 2),
      failing("b", "root", 3),
      failing("b1", "b", 4),
    ]),
    "a1@2",
  );
  // One error: that one. None: nothing.
  assert.equal(pick([failing("root", null, 0)]), "root@0");
  assert.equal(pick([span("root", null, 0)]), undefined);
});

test("an error row's reason: status message, else exception, else kind", () => {
  assert.equal(
    errorReason(
      failing("a", null, 0, {
        message: "card declined",
        exception: { "exception.type": "PaymentDeclined" },
      }),
    ),
    "card declined",
  );
  assert.equal(
    errorReason(
      failing("a", null, 0, {
        exception: {
          "exception.type": "PaymentDeclined",
          "exception.message": "by issuer",
        },
      }),
    ),
    "PaymentDeclined: by issuer",
  );
  assert.equal(errorReason(failing("a", null, 0)), "Server error");
  assert.equal(errorReason(span("a", null, 0)), undefined);
});

test("attribute search commits an exact pair and refuses incomplete or sensitive values", () => {
  const pair = { attributeKey: "user.id", attributeValue: " a=b & C " };
  assert.deepEqual(attributeSelection(pair.attributeKey, pair.attributeValue), { selection: pair });
  assert.ok(attributeSelection("a".repeat(128), "b".repeat(2048)).selection);
  assert.ok(attributeSelection("authorization", "[REDACTED]").selection);
  for (const [key, value] of [
    ["", "v"], ["k", ""], ["k".repeat(129), "v"], ["k", "v".repeat(2049)],
    ["authorization", "private"], ["url.full", "https://example.com/?token=private"],
  ]) {
    const rejected = attributeSelection(key, value);
    assert.ok(rejected.error);
    assert.ok(!rejected.error.includes("private"));
    assert.equal(rejected.selection, undefined);
  }
});

test("service map preserves direction and ranks calls with relative width and mean latency", () => {
  const edges = [
    { source: "orders", target: "api", calls: 2, errors: 0, durationMs: 70 },
    { source: "api", target: "orders", calls: 4, errors: 1, durationMs: 10 },
  ];
  assert.deepEqual(serviceConnections(edges), [
    { ...edges[1], weight: 1, meanMs: 2.5 },
    { ...edges[0], weight: 0.5, meanMs: 35 },
  ]);
  assert.equal(edges[0].source, "orders");
  assert.deepEqual(serviceConnections([]), []);
});
