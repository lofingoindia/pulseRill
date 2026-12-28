// Pure helpers for trace search and the trace waterfall. No React, so the
// tree, windowing and parsing rules are unit-tested (tests/traces.test.ts).
import type { ServiceMap, Span } from "../api/types.js";
import { formatAttribute, maskAttribute } from "./attributes.js";
import { filterValueLabel } from "./labels.js";
import { num } from "./metrics.js";

// The Console's relative clock keeps moving while a user pages. Carry the
// first page's bounds with its opaque continuation, including on empty pages.
// Filter changes and First page already clear the cursor and resume live time.
export function nextTraceCursor(
  cursor: string | null | undefined,
  url: string | undefined,
) {
  if (!cursor || !url) return;
  const query = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  const from = query.get("from"),
    to = query.get("to");
  return from && to ? `${from},${to},${cursor}` : cursor;
}

export function traceSelection(cursor: string | null): Record<string, string> {
  if (!cursor) return {};
  const bounds = /^(\d{1,13}),(\d{1,13}),(.+)$/.exec(cursor);
  return bounds
    ? { from: bounds[1], to: bounds[2], cursor: bounds[3] }
    : { cursor };
}

/** One row of the waterfall, in display (pre-)order. */
export type TraceNode =
  | {
      type: "span";
      key: string;
      span: Span;
      depth: number;
      /** Rows below this one that belong to its subtree. */
      size: number;
      parentKey: string | null;
    }
  | {
      /** Stands in for a parent that isn't stored (or a loop of parents). */
      type: "gap";
      key: string;
      reason: "missing" | "loop";
      /** The missing parent span id; null for a loop. */
      parent: string | null;
      depth: 0;
      size: number;
      parentKey: null;
    };

const byStart = (spans: Span[]) => (a: number, b: number) =>
  spans[a].start - spans[b].start || a - b;

/**
 * Builds the parent/child tree of a trace's spans as a flat pre-order list.
 * Children sort by start time. A span whose parent isn't stored goes under a
 * "missing parent" gap row for that parent id, never silently at the root.
 * Spans only reachable through a loop of parents (the collector cuts these,
 * but the view must not hang on one) go under a single "loop" gap row.
 * Iterative, so a deep chain can't overflow the stack.
 */
export function buildTraceTree(spans: Span[]): TraceNode[] {
  const index = new Map<string, number>();
  spans.forEach((span, i) => {
    if (!index.has(span.id)) index.set(span.id, i);
  });
  const children = new Map<number, number[]>(),
    roots: number[] = [],
    orphans = new Map<string, number[]>();
  spans.forEach((span, i) => {
    const parent = span.parent ? index.get(span.parent) : undefined;
    if (!span.parent) roots.push(i);
    else if (parent === undefined) {
      const list = orphans.get(span.parent) ?? [];
      list.push(i);
      orphans.set(span.parent, list);
    } else if (parent === i) roots.push(i);
    else {
      const list = children.get(parent) ?? [];
      list.push(i);
      children.set(parent, list);
    }
  });
  const order = byStart(spans);
  for (const list of children.values()) list.sort(order);
  const out: TraceNode[] = [],
    visited = new Set<number>();
  const subtree = (root: number, depth: number, parentKey: string | null) => {
    // [span, depth, parent key, closing]: a closing frame sets the size.
    const stack: [number, number, string | null, number][] = [
      [root, depth, parentKey, -1],
    ];
    while (stack.length) {
      const [i, level, parent, opened] = stack.pop()!;
      if (opened >= 0) {
        out[opened].size = out.length - opened - 1;
        continue;
      }
      if (visited.has(i)) continue;
      visited.add(i);
      const key = `span:${i}`;
      stack.push([i, level, parent, out.length]);
      out.push({
        type: "span",
        key,
        span: spans[i],
        depth: level,
        size: 0,
        parentKey: parent,
      });
      const kids = children.get(i) ?? [];
      for (let k = kids.length - 1; k >= 0; k--)
        if (!visited.has(kids[k])) stack.push([kids[k], level + 1, key, -1]);
    }
  };
  const gap = (
    key: string,
    reason: "missing" | "loop",
    parent: string | null,
    members: number[],
  ) => {
    const at = out.length;
    out.push({
      type: "gap",
      key,
      reason,
      parent,
      depth: 0,
      size: 0,
      parentKey: null,
    });
    for (const member of members) subtree(member, 1, key);
    out[at].size = out.length - at - 1;
  };
  const top = [
    ...roots.map((i) => ({
      start: spans[i].start,
      at: i,
      emit: () => subtree(i, 0, null),
    })),
    ...[...orphans].map(([parent, members]) => {
      members.sort(order);
      return {
        start: spans[members[0]].start,
        at: members[0],
        emit: () => gap(`gap:${parent}`, "missing", parent, members),
      };
    }),
  ].sort((a, b) => a.start - b.start || a.at - b.at);
  for (const item of top) item.emit();
  const rest = spans.map((_, i) => i).filter((i) => !visited.has(i));
  if (rest.length) gap("gap:loop", "loop", null, rest.sort(order));
  return out;
}

/** Positions in `nodes` that show, skipping the subtrees of collapsed rows. */
export function visibleRows(
  nodes: TraceNode[],
  collapsed: ReadonlySet<string>,
) {
  const rows: number[] = [];
  for (let i = 0; i < nodes.length;) {
    rows.push(i);
    i += collapsed.has(nodes[i].key) ? nodes[i].size + 1 : 1;
  }
  return rows;
}

/**
 * The slice of fixed-height rows to render for a scroll position, with
 * `overscan` extra rows on each side. `end` is exclusive.
 */
export function windowRange(
  scrollTop: number,
  viewport: number,
  rowHeight: number,
  count: number,
  overscan = 8,
) {
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight),
    last = Math.ceil(
      (Math.max(0, scrollTop) + Math.max(0, viewport)) / rowHeight,
    );
  return {
    start: Math.max(0, Math.min(count, first - overscan)),
    end: Math.max(0, Math.min(count, last + overscan)),
  };
}

/** The scrollTop that brings row `index` fully into view, or null if it is. */
export function scrollToRow(
  index: number,
  scrollTop: number,
  viewport: number,
  rowHeight: number,
) {
  const top = index * rowHeight,
    bottom = top + rowHeight;
  if (top < scrollTop) return top;
  if (bottom > scrollTop + viewport) return bottom - viewport;
  return null;
}

/**
 * How far to scroll the page so a row (its top and bottom in window
 * coordinates) sits between `min` (below a sticky bar) and `max` (the
 * window's height), with a small margin; 0 when it already does.
 */
export function pageShift(
  top: number,
  bottom: number,
  min: number,
  max: number,
  margin = 8,
) {
  if (top < min) return top - min - margin;
  if (bottom > max) return bottom - max + margin;
  return 0;
}

/**
 * Reads a trace id from what people paste: a 32-hex id, or a W3C
 * traceparent (optionally with its header name). Trims and lowercases.
 */
export function parseTraceId(
  input: string,
): { id: string } | { error: string } {
  const value = input
    .trim()
    .toLowerCase()
    .replace(/^traceparent\s*[:=]\s*/, "");
  const id = /^[0-9a-f]{32}$/.test(value)
    ? value
    : /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(value)?.[1];
  if (!id)
    return { error: "Enter a 32-character trace ID or a traceparent header." };
  if (/^0+$/.test(id)) return { error: "An all-zero trace ID is never valid." };
  return { id };
}

/**
 * Colour slot (1-5, the chart series) of each service of one trace. Slots
 * follow the sorted service names, so a trace's row in the list and its
 * detail colour each service the same way.
 */
export function serviceSlots(services: Iterable<string>) {
  return new Map(
    [...new Set(services)]
      .sort()
      .map((service, i) => [service, (i % 5) + 1] as const),
  );
}

/** Rounded tick positions (ms) across [0, duration], about `target` of them. */
export function axisTicks(duration: number, target = 5) {
  if (!(duration > 0)) return [0];
  const raw = duration / Math.max(1, target - 1),
    power = 10 ** Math.floor(Math.log10(raw)),
    step =
      [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ??
      10 * power;
  const ticks: number[] = [];
  for (let at = 0; at <= duration + step * 1e-9; at += step)
    ticks.push(Number(at.toPrecision(12)));
  return ticks;
}

/** Axis ticks of a trace's timeline; one tick when the total shows as 0. */
export function traceTicks(total: number) {
  return spanTime(total) === spanTime(0)
    ? [0]
    : axisTicks(Math.max(0.001, total));
}

/** A failed span: an error kind, or an OpenTelemetry error status. */
export const failed = (span: Span) =>
  span.error !== null || span.otel?.status.code === "error";

/** An exception event's type and message, masked like attributes. */
function exceptionText(span: Span) {
  const event = span.otel?.events.find((item) => item.name === "exception");
  if (!event) return undefined;
  const text = ["exception.type", "exception.message"].flatMap((key) => {
    const value = event.attributes[key];
    return value === undefined || value === ""
      ? []
      : [maskAttribute(key, value) ?? formatAttribute(value)];
  });
  return text.length ? text.join(": ") : undefined;
}

/**
 * Why a failed span failed, in a few words: its status message, else its
 * exception, else its error kind. Undefined when nothing says why.
 */
export function errorReason(span: Span) {
  return (
    span.otel?.status.message ||
    exceptionText(span) ||
    (span.error ? filterValueLabel("error", span.error) : undefined)
  );
}

/**
 * The error row worth showing first: a root often only passes a failure up,
 * so prefer the first error span (tree order) with an exception or a status
 * message, then the deepest one, then the first.
 */
export function firstUsefulError(nodes: TraceNode[], errorRows: number[]) {
  const span = (at: number) => {
    const node = nodes[at];
    return node.type === "span" ? node.span : undefined;
  };
  const explained = errorRows.find((at) => {
    const value = span(at);
    return Boolean(
      value?.otel?.status.message ||
      value?.otel?.events.some((event) => event.name === "exception"),
    );
  });
  if (explained !== undefined) return explained;
  return errorRows.reduce<number | undefined>(
    (deepest, at) =>
      deepest === undefined || nodes[at].depth > nodes[deepest].depth
        ? at
        : deepest,
    undefined,
  );
}

/**
 * The row of the span with the most time of its own: its duration without the
 * parts during which a child was running. A root always lasts longest, so
 * plain duration would only ever point there. Undefined for a trace with a
 * single span, or one that took no time.
 */
export function slowestSpan(nodes: TraceNode[]) {
  // Children come in start order, so one pass per parent merges overlaps.
  const covered = new Map<string, { until: number; time: number }>();
  const bounds = new Map<string, { start: number; end: number }>();
  for (const node of nodes) {
    if (node.type !== "span") continue;
    const { start, duration } = node.span;
    bounds.set(node.key, { start, end: start + duration });
    const parent = node.parentKey ? bounds.get(node.parentKey) : undefined;
    if (!parent) continue;
    const seen = covered.get(node.parentKey!) ?? {
      until: parent.start,
      time: 0,
    };
    const from = Math.max(start, seen.until),
      to = Math.min(start + duration, parent.end);
    if (to > from) {
      seen.time += to - from;
      seen.until = to;
    }
    covered.set(node.parentKey!, seen);
  }
  if (bounds.size < 2) return undefined;
  let slowest: number | undefined,
    most = 0;
  nodes.forEach((node, at) => {
    if (node.type !== "span") return;
    const own = node.span.duration - (covered.get(node.key)?.time ?? 0);
    if (own > most) {
      most = own;
      slowest = at;
    }
  });
  return slowest;
}

/** A span time: milliseconds below a second, seconds above. */
export function spanTime(milliseconds: number) {
  return milliseconds >= 1000
    ? num(milliseconds / 1000, " s")
    : num(milliseconds, " ms");
}

/** Minimum-duration presets of trace search, in milliseconds. */
export const durationPresets = ["100", "500", "1000", "5000"];

/** A pair is committed atomically so both fields describe the same span. */
export function attributeSelection(attributeKey: string, attributeValue: string) {
  if (!attributeKey || attributeKey.length > 128 || !attributeValue || attributeValue.length > 2048)
    return { error: "Enter both an attribute key and its exact value." };
  if (maskAttribute(attributeKey, attributeValue) !== undefined && attributeValue !== "[REDACTED]")
    return { error: "This attribute is sensitive. Search for [REDACTED] instead." };
  return { selection: { attributeKey, attributeValue } };
}

export function serviceConnections(edges: ServiceMap["edges"]) {
  const maximum = edges.reduce((n, edge) => Math.max(n, edge.calls), 1);
  return edges.map(edge => ({
    ...edge,
    meanMs: edge.calls ? edge.durationMs / edge.calls : 0,
    weight: edge.calls / maximum,
  })).sort((a, b) => b.calls - a.calls || b.errors - a.errors ||
    a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
}
