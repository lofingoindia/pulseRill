import { clients, onReplica } from "./trace-cluster.js";
import type { ClickHouse } from "./clickhouse.js";
import { engineFilterValues, labelKeys, MonitorError } from "./protocol.js";
import type { Store } from "./store.js";
import type { TraceListQuery } from "./traces.js";
import { tracePage, type Slice, type SliceResult, type SummaryRow } from "./trace-page.js";
import type { TraceRow } from "./trace-row.js";

export function traceTable(name: "spans" | "trace_index" | "service_minute") {
  if (!process.env.HM_CLICKHOUSE_SHARDS) return name;
  const database = process.env.HM_CLICKHOUSE_DATABASE || "pulserill";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) throw new MonitorError(503,"clickhouse_unavailable");
  return "cluster('pulserill', '" + database + "', '" + name + "')";
}
export function traceReader(): Pick<ClickHouse,"query"> {
  const group = clients("read")[0];
  return { query: <T>(sql:string, params?:Record<string,string|number>, timeoutMs?:number, settings?:Record<string,string|number>) =>
    onReplica(group, db => db.query<T>(sql,params,timeoutMs,settings)) };
}
let active = 0;

export async function traceRead<T>(run:()=>Promise<T>) {
  if (active >= 4) throw new MonitorError(503,"trace_busy",undefined,1);
  active++;
  try { return await run(); }
  finally { active--; }
}

// Keys and columns are compiler-owned. Only typed parameter values come from a query.
const fields = {
  service:"service",instance:"instance",kind:"v1_kind",error:"error",
  boundary:"boundary",captureReason:"capture_reason",spanKind:"kind",
} as const;
function filters(q:TraceListQuery) {
  const params: Record<string,string|number> = { app:q.app,env:q.environment };
  const where:string[] = [], checks:((row:TraceRow)=>boolean)[] = [];
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const value = q[key];
    if (value === undefined) continue;
    params[key] = value;
    where.push(fields[key]+" = {"+key+":String}");
    checks.push(row=>row[fields[key]] === value);
  }
  for (const key of labelKeys) {
    const value = q[key];
    if (value === undefined) continue;
    if (key === "vhost" && !value) {
      where.push("NOT mapContains(labels,'vhost')");
      checks.push(row=>!Object.hasOwn(row.labels,"vhost"));
      continue;
    }
    if (!value) where.push("mapContains(labels,'"+key+"')");
    const choices = key==="engine" ? engineFilterValues(value) : [value];
    const bindings = choices.map((choice,i)=>{
      const name = key+i;
      params[name] = choice;
      return "{"+name+":String}";
    });
    where.push("labels['"+key+"'] IN ("+bindings.join(",")+")");
    checks.push(row=>Object.hasOwn(row.labels,key) && choices.includes(row.labels[key] ?? ""));
  }
  const {attributeKey,attributeValue} = q;
  if (attributeKey !== undefined || attributeValue !== undefined) {
    if (attributeKey === undefined || attributeValue === undefined)
      throw new MonitorError(422, "attribute_pair_required");
    Object.assign(params, {attrKey:attributeKey, attrValue:attributeValue, item:attributeKey+"="+attributeValue});
    // Match the text index, then disambiguate '=' in keys and values.
    where.push("has(arrayMap((k, v) -> concat(k, '=', v), mapKeys(attributes), mapValues(attributes)), {item:String})",
      "mapContains(attributes, {attrKey:String}) AND attributes[{attrKey:String}] = {attrValue:String}");
    checks.push(row=>Object.hasOwn(row.attributes,attributeKey) && row.attributes[attributeKey]===attributeValue);
  }
  // Trace-level filters. `any` finds a superset from the spans, `exact`
  // decides on the summary of the whole trace.
  const any:string[] = [], exact:((row:SummaryRow)=>boolean)[] = [];
  const {minDurationMs,rootName} = q;
  if (q.status==="error") {
    any.push("status = 'error'");
    exact.push(row=>row.error_count > 0);
  }
  if (rootName !== undefined) {
    params.rootName = rootName;
    any.push("parent_id = toFixedString('', 8) AND name = {rootName:String}");
    exact.push(row=>row.root[0] === rootName);
  }
  if (minDurationMs !== undefined) {
    params.duration = minDurationMs*1000;
    exact.push(row=>row.finished-row.started >= minDurationMs*1000);
  }
  return {params,where,checks,any,exact};
}

// The newest traces that start in the slice, found from the spans in it. The
// first span in the slice is the start of the trace, unless the trace began
// earlier; its summary then tells. A filter matches a span or the length of a
// trace up to one hour after the slice.
export function listSQL(q:TraceListQuery) {
  const {params,where,any} = filters(q);
  const scope = "app = {app:String} AND environment = {env:String} AND start >= fromUnixTimestamp64Micro({from:Int64})";
  const inSlice = scope + " AND start < fromUnixTimestamp64Micro({to:Int64})";
  const later = scope + " AND start < fromUnixTimestamp64Micro({to:Int64}) + INTERVAL 1 HOUR";
  const spans = traceTable("spans");
  const among = " AND trace_id GLOBAL IN (SELECT trace_id FROM " + spans + " WHERE " + inSlice + ")";
  // An attribute has an index and usually few matches. Bound every other
  // filter by the traces of the slice instead.
  const matching = [...(where.length ? [where.join(" AND ")] : []),...any].map(match=>
    `SELECT trace_id FROM ${spans} WHERE ${later} AND ${match}${match.includes("{item:") ? "" : among}`);
  if (q.minDurationMs !== undefined) matching.push(
    `SELECT trace_id FROM ${spans} WHERE ${later}${among} GROUP BY trace_id
      HAVING max(toUnixTimestamp64Micro(start) + duration_us) - toUnixTimestamp64Micro(min(start)) >= {duration:Int64}`);
  const sql = `SELECT lower(hex(trace_id)) AS id, toUnixTimestamp64Micro(min(start)) AS started
  FROM ${spans} WHERE ${inSlice}
    ${matching.map(m=>"AND trace_id GLOBAL IN (" + m + ")").join("\n    ")}
  GROUP BY trace_id
  HAVING (started, id) < ({beforeStart:Int64}, {beforeId:String})
  ORDER BY started DESC, id DESC LIMIT {limit:UInt32}`;
  return {sql,params};
}

// Without toFixedString an id that ends in a zero byte never matches.
function summarySQL() {
  return `SELECT lower(hex(trace_id)) AS id,
    toUnixTimestamp64Micro(min(start)) AS started, toUnixTimestamp64Micro(max(finish)) AS finished,
    sum(spans) AS span_count, sum(errors) AS error_count,
    argMinMerge(root) AS root, groupUniqArrayArray(services) AS service_names
  FROM ${traceTable("trace_index")}
  WHERE app = {app:String} AND environment = {env:String}
    AND trace_id IN (SELECT toFixedString(unhex(arrayJoin({ids:Array(String)})), 16))
    AND day >= toDate(fromUnixTimestamp64Micro({from:Int64})) - 1
    AND day <= toDate(fromUnixTimestamp64Micro({to:Int64})) + 1
  GROUP BY trace_id`;
}

async function readSlice(q:TraceListQuery,slice:Slice,timeoutMs:number):Promise<SliceResult> {
  const {sql,params} = listSQL(q), {exact} = filters(q);
  const reader = traceReader(), began = performance.now();
  const found = await reader.query<{id:string; started:number}>(sql,{...params,...slice},timeoutMs);
  if (!found.length) return {rows:[]};
  const summaries = new Map((await reader.query<SummaryRow>(summarySQL(),{
    app:q.app,env:q.environment,from:slice.from,to:slice.to,
    ids:"[" + found.map(({id})=>"'" + id + "'").join() + "]",
  },Math.max(250,timeoutMs-(performance.now()-began)))).map(row=>[row.id,row]));
  const last = found[found.length-1];
  return {
    rows:found.flatMap(({id,started})=>{
      const row = summaries.get(id);
      return row?.started === started && exact.every(matches=>matches(row)) ? [row] : [];
    }),
    ...(found.length === slice.limit ? {last:{start:last.started,id:last.id}} : {}),
  };
}

const start = (row:TraceRow) => Math.round(Number(row.start)*1e6);
function inMemory(rows:TraceRow[],q:TraceListQuery,s:Slice) {
  const {checks} = filters(q);
  const groups = new Map<string,TraceRow[]>();
  for (const row of rows) {
    if (row.app !== q.app || row.environment !== q.environment) continue;
    const group = groups.get(row.t) ?? [];
    group.push(row);
    groups.set(row.t,group);
  }
  const result:SummaryRow[] = [];
  for (const [id,group] of groups) {
    group.sort((a,b)=>start(a)-start(b) || a.s.localeCompare(b.s));
    const started = start(group[0]);
    if (started < s.from || started >= s.to || started > s.beforeStart ||
        (started === s.beforeStart && id >= s.beforeId)) continue;
    if (!group.some(row=>start(row)<=started+3600e6 && checks.every(matches=>matches(row)))) continue;
    const root = group.find(row=>row.p==="0".repeat(16));
    const finished = group.reduce((max,row)=>Math.max(max,start(row)+row.duration_us),started);
    const errors = group.filter(row=>row.status==="error").length;
    if ((q.rootName !== undefined && q.rootName !== root?.name) || (q.status==="error" && !errors) ||
        finished-started < (q.minDurationMs ?? 0)*1000) continue;
    result.push({id,started,finished,span_count:group.length,error_count:errors,
      root:[root?.name ?? "",root?.service ?? ""],service_names:[...new Set(group.map(r=>r.service))]});
  }
  return result.sort((a,b)=>b.started-a.started || b.id.localeCompare(a.id)).slice(0,s.limit);
}

export function traceList(store:Store,q:TraceListQuery) {
  return tracePage(q,async(slice,timeoutMs)=>store.memoryTraces
    ? {rows:inMemory(store.memoryTraces.rows,q,slice)} : readSlice(q,slice,timeoutMs));
}
