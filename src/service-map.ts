import type { Store } from "./store.js";
import type { TraceListQuery } from "./traces.js";
import { mapLimit, serviceEdges, type MapSpan } from "./service-edges.js";
import { traceList, traceReader, traceTable } from "./trace-read.js";

export async function serviceMap(store: Store, q: TraceListQuery) {
  const { data, nextCursor } = await traceList(store, q);
  const ids = data.map(trace => trace.id);
  let rows: MapSpan[] = [];
  if (ids.length && store.memoryTraces) {
    rows = store.memoryTraces.rows.filter(row =>
      row.app === q.app && row.environment === q.environment && ids.includes(row.t))
      .sort((a, b) => Number(a.start) - Number(b.start) || a.t.localeCompare(b.t) ||
        a.s.localeCompare(b.s) || Number(a.received) - Number(b.received) ||
        a.service.localeCompare(b.service) || a.instance.localeCompare(b.instance) ||
        a.name.localeCompare(b.name));
  } else if (ids.length) {
    rows = await traceReader().query<MapSpan>(
      `SELECT lower(hex(trace_id)) AS t, lower(hex(span_id)) AS s, lower(hex(parent_id)) AS p,
          service, status, duration_us
       FROM ${traceTable("spans")}
       WHERE app = {app:String} AND environment = {env:String}
         AND trace_id IN (SELECT toFixedString(unhex(arrayJoin(JSONExtract({ids:String}, 'Array(String)'))), 16))
         AND start >= fromUnixTimestamp64Micro({lo:Int64})
         AND start <= fromUnixTimestamp64Micro({hi:Int64})
       ORDER BY start, trace_id, span_id, received, service, instance, name
       LIMIT 1 BY trace_id, span_id LIMIT {cap:UInt32}`,
      {
        app: q.app, env: q.environment, ids: JSON.stringify(ids), cap: mapLimit + 1,
        lo: Math.round(Math.min(...data.map(t => t.start)) * 1000),
        hi: Math.round(Math.max(...data.map(t => t.start + t.duration)) * 1000),
      },
    );
  }
  const map = serviceEdges(rows, store.config.maxTraceDepth);
  map.partial ||= nextCursor !== null || data.some(t => t.partial) ||
    map.traces !== data.length || rows.length < data.reduce((sum, t) => sum + t.spans, 0);
  return map;
}
