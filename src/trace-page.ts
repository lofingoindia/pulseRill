import { ClickHouseError } from "./clickhouse.js";
import type { TraceListQuery } from "./traces.js";

export type SummaryRow = {
  id:string; started:number; finished:number; span_count:number; error_count:number;
  root:[string,string]; service_names:string[];
};
export type Slice = {from:number; to:number; beforeStart:number; beforeId:string; limit:number};
/** `last` is the position read up to, unless the whole slice was read. */
export type SliceResult = {rows:SummaryRow[]; last?:{start:number; id:string}};
const micros = (ms:number) => Math.round(ms*1000);
const cursor = (us:number,id:string) => String(us/1000) + ":" + id;
const budgetMs = 3000;

// Time ranges are half open. Preserve the entire equal-start tie group when
// resuming inside a slice, and exclude the boundary after exhausting a slice.
// Slices grow while they are cheap, so sparse data needs few requests, and
// shrink when one exceeds a query limit, so dense data still makes progress.
export async function tracePage(q:TraceListQuery, read:(slice:Slice,timeoutMs:number)=>Promise<SliceResult>) {
  const from = micros(q.from), end = micros(q.to);
  let beforeStart = Math.min(end,micros(q.cursor ?? q.to));
  let beforeId = beforeStart < end ? (q.cursorId ?? "") : "";
  let to = beforeStart + Number(beforeId !== "");
  const rows: SummaryRow[] = [];
  const deadline = performance.now()+budgetMs;
  let width = 60_000_000, progress = false;
  while (to > from && rows.length <= q.limit) {
    const began = performance.now(), left = deadline-began;
    // Leave a query enough time to be useful; the cursor continues from here.
    if (progress && left < 250) break;
    const start = Math.max(from,to-width);
    let result: SliceResult;
    try {
      result = await read({from:start,to,beforeStart,beforeId,limit:q.limit+1-rows.length},Math.max(250,left));
    } catch (error) {
      if (!(error instanceof ClickHouseError) || !error.limit) throw error;
      if (width > 1_000_000 && deadline-performance.now() >= 250) { width = Math.ceil(width/8); continue; }
      if (progress) break;
      throw error;
    }
    rows.push(...result.rows);
    progress = true;
    if (result.last) {
      beforeStart = result.last.start;
      beforeId = result.last.id;
      to = beforeStart+1;
      continue;
    }
    to = beforeStart = start;
    beforeId = "";
    const spent = performance.now()-began;
    if (spent*2 < deadline-performance.now()) width *= 4;
  }
  const last = rows[q.limit-1];
  return {
    data:rows.slice(0,q.limit).map(row=>({
      id:row.id,start:row.started/1000,duration:(row.finished-row.started)/1000,
      spans:row.span_count, errors:row.error_count, rootName:row.root[0] || null,
      rootService:row.root[1] || null, services:row.service_names.sort(), partial:!row.root[1],
    })),
    nextCursor:rows.length > q.limit ? cursor(last.started,last.id) :
      to <= from ? null : beforeId ? cursor(beforeStart,beforeId) : String(to/1000),
  };
}
