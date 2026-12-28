import assert from "node:assert/strict";
import test from "node:test";
import { tracePage, type SummaryRow } from "../src/trace-page.js";

test("bounded list pages never skip a midnight, empty slice, boundary or microsecond tie",async()=>{
  const midnight = Date.UTC(2026,8,15);
  const from = midnight-4*3600000, to = midnight+60000;
  const rows = [1,0,0,0,-1,-60000000,-7200000000,-14400000000].map((offset,i):SummaryRow=>({
    started:midnight*1000+offset,finished:midnight*1000+offset+10000,
    span_count:2,error_count:1,root:["request","api"],service_names:["api"],
    id:(100-i).toString(16).padStart(32,"0"),
  }));
  for (const limit of [1,2,3,5,8]) {
    const seen:string[]=[];
    let cursor:string|null=null,pages=0;
    do {
      const [time,cursorId]:string[] = (cursor ?? "").split(":");
      const page = await tracePage({app:"a",environment:"e",from,to,limit,cursor:time ? Number(time):undefined,cursorId},
        async s=>({rows:rows.filter(r=>r.started >= s.from && r.started < s.to &&
          (r.started < s.beforeStart || (r.started === s.beforeStart && r.id < s.beforeId))).slice(0,s.limit)}));
      seen.push(...page.data.map(row=>row.id));
      cursor=page.nextCursor;
      assert(++pages < 20);
    } while(cursor);
    assert.deepEqual(seen,rows.map(r=>r.id));
  }
});
