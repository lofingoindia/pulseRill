import { clients, onReplica } from "./trace-cluster.js";
import type { ClickHouse } from "./clickhouse.js";
import { engineFilterValues, labelKeys, MonitorError } from "./protocol.js";
import type { Store } from "./store.js";
import type { TraceListQuery } from "./traces.js";
import { tracePage, type Slice, type SummaryRow } from "./trace-page.js";
import type { TraceRow } from "./trace-row.js";

export function traceTable(name: "spans" | "trace_index" | "service_minute") {
  if (!process.env.HM_CLICKHOUSE_SHARDS) return name;
  const database = process.env.HM_CLICKHOUSE_DATABASE || "pulserill";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) throw new MonitorError(503,"clickhouse_unavailable");
  return "cluster('pulserill', '" + database + "', '" + name + "')";
}
export function traceReader(): Pick<ClickHouse,"query"> {
  const group = clients("read")[0];
  return { query: <T>(sql:string, params?:Record<string,string|number>) =>
    onReplica(group, db => db.query<T>(sql,params)) };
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
  const having:string[] = [];
  if (q.minDurationMs !== undefined) {
    params.duration = q.minDurationMs*1000;
    having.push("finished - started >= {duration:Int64}");
  }
  if (q.status==="error") having.push("error_count > 0");
  if (q.rootName !== undefined) {
    params.rootName = q.rootName;
    having.push("tupleElement(root,1) = {rootName:String}");
  }
  return {params,where,having,checks};
}

export function listSQL(q:TraceListQuery) {
  const {params,where,having} = filters(q);
  const sql = `WITH matching AS (
    SELECT trace_id, min(start) AS matched FROM ${traceTable("spans")}
    WHERE app = {app:String} AND environment = {env:String}
      AND start >= fromUnixTimestamp64Micro({from:Int64})
      AND start < fromUnixTimestamp64Micro({to:Int64}) ${where.length ? "+ INTERVAL 1 HOUR" : ""}
      ${where.map(w=>"AND "+w).join(" ")}
    GROUP BY trace_id
  )
  SELECT lower(hex(i.trace_id)) AS id,
    toUnixTimestamp64Micro(min(i.start)) AS started, toUnixTimestamp64Micro(max(i.finish)) AS finished,
    sum(i.spans) AS span_count, sum(i.errors) AS error_count,
    argMinMerge(i.root) AS root, groupUniqArrayArray(i.services) AS service_names
  FROM ${traceTable("trace_index")} AS i
  GLOBAL INNER JOIN matching AS m ON i.trace_id = m.trace_id
  WHERE i.app = {app:String} AND i.environment = {env:String}
    AND day >= toDate(fromUnixTimestamp64Micro({from:Int64})) - 1
    AND day <= toDate(fromUnixTimestamp64Micro({to:Int64}) + INTERVAL 1 HOUR)
  GROUP BY i.trace_id
  HAVING started >= {from:Int64} AND started < {to:Int64}
    AND toUnixTimestamp64Micro(min(m.matched)) <= started + 3600000000
    AND (started, id) < ({beforeStart:Int64}, {beforeId:String})
    ${having.map(h=>"AND "+h).join(" ")}
  ORDER BY started DESC, id DESC LIMIT {limit:UInt32}`;
  return {sql,params};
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
  const {sql,params} = listSQL(q);
  return tracePage(q,async slice=>store.memoryTraces ? inMemory(store.memoryTraces.rows,q,slice) :
    traceReader().query<SummaryRow>(sql,{...params,...slice}));
}
