import { visibleSpans } from "./trace-tree.js";
import type { TraceRow } from "./trace-row.js";

export type MapSpan = Pick<TraceRow, "t" | "s" | "p" | "service" | "status" | "duration_us">;
type Edge = { source: string; target: string; calls: number; errors: number; durationMs: number };

export const mapLimit = 20_000;

// A parent may be on a different shard after the cluster expands. Join the
// bounded sample here and scope every parent lookup to its own trace.
export function serviceEdges(rows: MapSpan[], maxDepth: number) {
  const groups = new Map<string, Map<string, MapSpan>>();
  const edges = new Map<string, Edge>();
  let partial = rows.length > mapLimit;
  for (const row of rows.slice(0, mapLimit)) {
    let group = groups.get(row.t);
    if (!group) groups.set(row.t, group = new Map());
    if (!group.has(row.s)) group.set(row.s, row);
  }
  for (const group of groups.values()) {
    const visible = visibleSpans([...group.values()], maxDepth);
    if (visible.size !== group.size) partial = true;
    for (const id of visible) {
      const child = group.get(id)!;
      if (child.p === "0000000000000000") continue;
      const parent = group.get(child.p);
      if (!parent) {
        partial = true;
        continue;
      }
      const source = parent.service, target = child.service;
      if (source === target) continue;
      const key = JSON.stringify([source, target]);
      let edge = edges.get(key);
      if (!edge) edges.set(key, edge = { source, target, calls: 0, errors: 0, durationMs: 0 });
      edge.calls++;
      edge.errors += Number(child.status === "error");
      edge.durationMs += child.duration_us / 1000;
    }
  }
  return {
    edges: [...edges.values()].sort((a, b) =>
      b.calls - a.calls || a.source.localeCompare(b.source) || a.target.localeCompare(b.target)),
    traces: groups.size,
    partial,
  };
}
