import type { TraceListQuery } from "./traces.js";

export type SummaryRow = {
  id:string; started:number; finished:number; span_count:number; error_count:number;
  root:[string,string]; service_names:string[];
};
export type Slice = {from:number; to:number; beforeStart:number; beforeId:string; limit:number};
const micros = (ms:number) => Math.round(ms*1000);
const cursor = (us:number,id:string) => String(us/1000) + ":" + id;

// Time ranges are half open. Preserve the entire equal-start tie group when
// resuming inside a slice, and exclude the boundary after exhausting a slice.
export async function tracePage(q:TraceListQuery, read:(slice:Slice)=>Promise<SummaryRow[]>) {
  const from = micros(q.from), end = micros(q.to);
  let beforeStart = Math.min(end,micros(q.cursor ?? q.to));
  let beforeId = beforeStart < end ? (q.cursorId ?? "") : "";
  let to = beforeStart + Number(beforeId !== "");
  const rows: SummaryRow[] = [];
  const deadline = performance.now()+3000;
  for (let width = 60_000_000; to > from && width <= 1_920_000_000; width *= 2) {
    const start = Math.max(from,to-width);
    rows.push(...await read({from:start,to,beforeStart,beforeId,limit:q.limit+1-rows.length}));
    to = beforeStart = start;
    beforeId = "";
    if (rows.length > q.limit || performance.now() >= deadline) break;
  }
  const last = rows[q.limit-1];
  return {
    data:rows.slice(0,q.limit).map(row=>({
      id:row.id,start:row.started/1000,duration:(row.finished-row.started)/1000,
      spans:row.span_count, errors:row.error_count, rootName:row.root[0] || null,
      rootService:row.root[1] || null, services:row.service_names.sort(), partial:!row.root[1],
    })),
    nextCursor:rows.length > q.limit ? cursor(last.started,last.id) :
      to > from ? String(to/1000) : null,
  };
}
