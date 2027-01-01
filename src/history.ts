import { createHash } from "node:crypto";
import { ClickHouseError, type ClickHouse } from "./clickhouse.js";
import { clients, onReplica } from "./trace-cluster.js";
import { HistoryDelivery, packetKey, type Delivery, type HistoryTarget } from "./history-delivery.js";
import { MonitorError, type Scope, type Identity } from "./protocol.js";
import type { HistoryStart, Store } from "./store.js";
import type { Policy } from "./config.js";

export function historyReader(): Pick<ClickHouse,"query"> {
  const group = clients("read")[0];
  return { query: <T>(sql:string, params?:Record<string,string|number>, limitMs?:number, settings?:Record<string,string|number>) =>
    onReplica(group, db => db.query<T>(sql,params,limitMs,settings)) };
}

type Snapshot = Scope & { resolution?: number; buckets?: string };
export function retention(policy:Policy, row: Snapshot) {
  return row.resolution === 60000 ? policy.minuteDays :
    row.resolution === 300000 ? policy.fiveMinuteDays :
    row.resolution ? policy.hourlyDays : policy.eventDays;
}
/** A SQLite row as ClickHouse stores it. */
const historyRow = (policy:Policy, {buckets,...row}: Snapshot) => ({
  ...row, ...(buckets === undefined ? {} : {buckets:JSON.parse(buckets) as number[]}),
  retention_days:retention(policy,row),
});

type Start = { at: number; oldest: Map<number, number>; reading?: Promise<void> };
const starts = new WeakMap<Store, Map<string, Start>>();
/**
 * Where each resolution's history starts: at its oldest stored bucket, but not
 * before the current retention. Expiry only moves the stored start forward,
 * which the retention already covers, so a start once found holds for a while
 * and serves while the next one is read. That reads every row of the app, so it
 * has limits of its own; past them the retention alone counts.
 */
export async function historyStart(store: Store, scope: Scope, reader = historyReader()): Promise<HistoryStart> {
  let known = starts.get(store);
  if (!known) starts.set(store, (known = new Map()));
  const key = JSON.stringify([scope.app, scope.environment]);
  const found: Start = known.get(key) ?? { at: 0, oldest: new Map() };
  known.set(key, found);
  // The first rows of a new app must show at once.
  const missing = found.oldest.size < 3;
  if (missing || found.at < Date.now() - 600000) {
    const reading = found.reading ??= reader.query<{ resolution: number; start: number }>(
      `SELECT resolution, min(bucket) AS start FROM metric_rollups
       WHERE app={app:String} AND environment={env:String} GROUP BY resolution`,
      { app: scope.app, env: scope.environment }, 10000, { max_rows_to_read: 0 })
      .catch((error: unknown) => {
        if (!(error instanceof ClickHouseError && error.limit)) throw error;
        return [60000, 300000, 3600000].map(resolution => ({ resolution, start: 0 }));
      })
      .then(rows => {
        found.oldest = new Map(rows.map(row => [row.resolution, row.start]));
        found.at = Date.now();
      })
      .finally(() => { found.reading = undefined; });
    if (missing) await reading;
    else reading.catch(() => undefined);
  }
  const { policy } = store.policy(scope), { oldest } = found, now = Date.now();
  return resolution => Math.max(oldest.get(resolution) ?? Infinity, Math.ceil((now -
    retention(policy, { ...scope, resolution }) * 86400000) / resolution) * resolution);
}

/** What a waiting packet takes in SQLite: its rows and two index entries. */
const pendingBytes = (payload: string) => Buffer.byteLength(payload) + 256;
const addPending = (store: Store, bytes: number) =>
  store.run("UPDATE metadata SET value=value+? WHERE key='history_pending_bytes'", bytes);

// Called inside the same savepoint as admission, receipt and rollup updates.
export function enqueueHistory(store:Store, target:HistoryTarget, batch:Identity, rows:Snapshot[], now:number) {
  if (!rows.length || store.memoryTraces) return;
  // Bound what an outage can add to the control database. Past it senders keep
  // their packets, and heartbeats and settings still have room.
  const waiting = store.one<{value:number}>("SELECT value FROM metadata WHERE key='history_pending_bytes'")!.value;
  if (waiting >= store.config.softBytes / 4)
    throw new MonitorError(503,"clickhouse_unavailable",undefined,30);
  const policy = store.policy(batch).policy;
  const payload = JSON.stringify(rows.map(row => historyRow(policy,row)));
  store.run("INSERT INTO history_pending(packet,target,payload,created) VALUES(?,?,?,?)",
    packetKey(target,batch),target,payload,now);
  addPending(store,pendingBytes(payload));
}

/** The oldest stored bucket as last read, without asking ClickHouse. */
export const knownHistoryStart = (store: Store, scope: Scope, resolution: number) =>
  starts.get(store)?.get(JSON.stringify([scope.app, scope.environment]))?.oldest.get(resolution) || null;

// Every stored column but the retention, as text that both databases write
// alike: numbers with a fraction by their bits, arrays as JSON.
const copied = {
  rollups: {
    target: "metric_rollups", time: "bucket",
    columns: ["app","environment","service","instance","metric","labels","resolution","bucket","value","count","sum","buckets","measured","received"],
  },
  events: {
    target: "events", time: "measured",
    columns: ["app","environment","service","id","code","severity","duration","measured","received"],
  },
} as const;
const real = new Set(["value","sum","duration"]);
const float = new Float64Array(1), bits = new BigUint64Array(float.buffer);
type Source = Snapshot & { received:number } & Record<string,string|number|null>;
function rowHash(columns: readonly string[], row: Source) {
  const text = columns.map(name => {
    const value = row[name];
    if (value === null || !real.has(name)) return String(value);
    float[0] = Number(value) + 0; // JSON has no negative zero.
    return String(bits[0]);
  }).join("\n");
  return createHash("sha256").update(text).digest().readBigUInt64LE(0).toString();
}
const hashSql = (columns: readonly string[]) => "reinterpretAsUInt64(substring(SHA256(concat(" + columns.map(name =>
  name === "buckets" ? "toJSONString(buckets)" :
    `ifNull(toString(${real.has(name) ? `reinterpretAsUInt64(${name})` : name}),'null')`).join(",'\n',") + ")),1,8))";

/** The rows of a copied page that ClickHouse does not hold exactly as SQLite has them. */
async function missing(source: keyof typeof copied, rows: Source[], reader: Pick<ClickHouse,"query">) {
  const { target, time, columns } = copied[source];
  const hashes = new Map(rows.map(row => [rowHash(columns,row),row]));
  const times = rows.map(row => Number(row[time]));
  const list = (values: string[]) => "[" + [...new Set(values)].map(value =>
    "'" + value.replace(/[\\']/g,"\\$&") + "'").join(",") + "]";
  // The hashes stand in the query: a parameter holds at most 128 KiB.
  const found = await reader.query<{found:string}>(
    `SELECT DISTINCT ${hashSql(columns)} AS hash, toString(hash) AS found FROM ${target}
     WHERE app IN {apps:Array(String)} AND environment IN {envs:Array(String)}
       AND ${time}>={from:Int64} AND ${time}<={to:Int64} AND hash IN (${[...hashes.keys()].join(",")})`,
    { apps:list(rows.map(row => row.app)), envs:list(rows.map(row => row.environment)),
      from:Math.min(...times), to:Math.max(...times) }, 30000);
  for (const { found: hash } of found) hashes.delete(hash);
  return [...hashes.values()];
}

const cursorKey = (source: keyof typeof copied) => "history_" + source + "_cursor";
export async function importCursor(store:Store, source: keyof typeof copied, reader = historyReader()) {
  const key = cursorKey(source);
  const previous = store.one<{value:number}>("SELECT value FROM metadata WHERE key=?",key)!.value;
  if (previous === 0) return 0;
  const present = await reader.query("SELECT 1 FROM " + copied[source].target + " LIMIT 1");
  if (present.length) return previous;
  // A restored SQLite backup can point at a newly provisioned history store.
  store.run("UPDATE metadata SET value=0 WHERE key=?",key);
  return 0;
}

/**
 * Copies what SQLite held before the upgrade, a page at a time, and reads each
 * page back before the cursor passes it. Only then may SQLite drop its rows. A
 * crash repeats a page. A page has the version of the newest packet it can
 * include: later packets win over it, and it wins over what ClickHouse still
 * holds from before a rollback.
 */
export async function copyHistory(store: Store, source: keyof typeof copied,
  insert: (target:HistoryTarget, rows:object[], token:string) => Promise<void>, reader = historyReader()) {
  const { target } = copied[source], pageRows = 5000;
  let cursor = await importCursor(store,source,reader);
  while (cursor >= 0) {
    const version = store.one<{seq:number}>("SELECT seq FROM sqlite_sequence WHERE name='history_pending'")!.seq;
    const page = store.all<Source & {pos:number}>(
      `SELECT rowid AS pos,${copied[source].columns.join(",")} FROM ${source} WHERE rowid>? ORDER BY rowid LIMIT ?`,cursor,pageRows);
    // ClickHouse drops rows past their retention as they arrive.
    const policies = new Map<string,Policy>(), now = Date.now();
    let rows = page.map(({pos,...row}) => {
      void pos;
      const name = JSON.stringify([row.app,row.environment]);
      if (!policies.has(name)) policies.set(name,store.policy(row).policy);
      return row as Source;
    }).filter(row => row.received > now + 3600000 -
      retention(policies.get(JSON.stringify([row.app,row.environment]))!,row) * 86400000);
    for (let attempt = 0; rows.length; attempt++) {
      if (attempt === 3) {
        store.warn({ source, rows:rows.length },"history_copy_incomplete");
        throw new ClickHouseError(true);
      }
      const values = rows.map(row => ({
        ...historyRow(policies.get(JSON.stringify([row.app,row.environment]))!,row), version }));
      await insert(target,values,createHash("sha256").update(JSON.stringify([target,attempt,now,values])).digest("hex"));
      rows = (await missing(source,rows,reader)).filter(row => source === "events" ||
        // Packets go on while this runs; an updated row is delivered by itself.
        store.one("SELECT 1 FROM rollups WHERE app=? AND environment=? AND service=? AND instance=? AND metric=? AND labels=? AND resolution=? AND bucket=? AND received=?",
          ...["app","environment","service","instance","metric","labels","resolution","bucket","received"].map(name => row[name]!)));
    }
    cursor = page.length === pageRows ? page[page.length-1].pos : -1;
    store.run("UPDATE metadata SET value=? WHERE key=?",cursor,cursorKey(source));
    starts.delete(store);
  }
}

/**
 * A restored SQLite backup counts from an older version than ClickHouse holds,
 * and the older version would win. Time keeps versions above every earlier one.
 */
export function raiseVersion(store: Store) {
  store.transaction(() => {
    store.run("INSERT INTO sqlite_sequence(name,seq) SELECT 'history_pending',0 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='history_pending')");
    store.run("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='history_pending'",Date.now()*1000);
  });
}

/** Refused packets are kept this long: a later version may be able to store them. */
const refusedMs = 7 * 86400000;

export async function historyRuntime(store: Store) {
  const group = clients("write")[0];
  const insert = (target:HistoryTarget,rows:object[],token:string) => onReplica(group, db => db.insert(target,rows,token));
  let refused = 0;
  const delivery = new HistoryDelivery(insert, (item,invalid) => store.transaction(() => {
    const now = Date.now();
    if (invalid) {
      refused++;
      if (item.created > now - refusedMs) {
        store.run("UPDATE history_pending SET retry_at=? WHERE version=?",now+600000,item.version);
        return;
      }
      store.warn({ target:item.target },"history_rows_lost");
    }
    if (store.run("DELETE FROM history_pending WHERE version=?",item.version).changes)
      addPending(store,-pendingBytes(item.payload));
  }));
  raiseVersion(store);
  // Goes on from its cursor each time. An outage ends it for now. So does a row
  // that ClickHouse refuses: /readyz keeps failing and SQLite keeps everything,
  // but new packets must not wait for it.
  let nextCopy = 0;
  const load = async () => {
    try {
      for (const source of ["rollups","events"] as const) await copyHistory(store,source,insert);
      store.historyCopied = true;
    } catch (error) {
      if (!(error instanceof ClickHouseError) || !error.invalid) throw error;
      nextCopy = Date.now() + 60000;
      store.warn({},"history_import_failed");
    }
  };
  await load().catch(error => {
    if (!(error instanceof ClickHouseError)) throw error;
    store.warn({ reason:error.reason },"clickhouse_unavailable");
  });
  // A packet is already durable in SQLite, so no request waits for ClickHouse
  // or holds a storage slot meanwhile. During an outage, or with many packets
  // on their way, only the timer below tries.
  let recovering = false, down = !store.historyCopied, closed = false, sending = 0, nextWarning = 0;
  const attempt = async (item: Delivery) => {
    sending++;
    try {
      await delivery.send(item);
      down = false;
    } catch (error) {
      if (!(error instanceof ClickHouseError && error.invalid)) down = true;
    } finally { sending--; }
  };
  const recover = async () => {
    if (recovering) return;
    recovering = true;
    try {
      if (!store.historyCopied && Date.now() >= nextCopy) await load();
      for (let more = true; more && !closed;) {
        // A few probes while it is down, then drain the backlog.
        const limit = down ? 8 : 128;
        const pending = store.all<Delivery>("SELECT * FROM history_pending WHERE retry_at<=? ORDER BY retry_at,version LIMIT ?",Date.now(),limit);
        if (!pending.length) down = false;
        await Promise.all(pending.map(attempt));
        more = !down && pending.length === limit;
      }
      if (refused && Date.now() >= nextWarning) {
        store.warn({ packets:refused },"history_rows_refused");
        refused = 0;
        nextWarning = Date.now() + 60000;
      }
    } catch (error) {
      // An outage was reported when it began; this runs every second.
      if (!(error instanceof ClickHouseError)) store.warn({},"history_delivery_failed");
    }
    finally { recovering=false; }
  };
  void recover();
  const timer = setInterval(recover,1000);
  return {
    async confirm(kind:string, batch: Identity) {
      if (down || sending >= 64) return;
      const item = store.one<Delivery>("SELECT * FROM history_pending WHERE packet=? AND retry_at=0",
        packetKey(kind === "metrics" ? "metric_rollups" : "events",batch));
      if (item) void attempt(item);
    },
    ready: () => store.historyCopied,
    async close() { closed = true; clearInterval(timer); await delivery.close(); },
  };
}

type EventQuery = Scope & {
  from:number; to:number; service?:string; event?:string; severity?:string;
  cursor?:number; cursorId?:string;
};
export async function historyEvents(store:Store, q: EventQuery, limit:number, reader = historyReader()) {
  const params: Record<string,number|string> = {
    app:q.app,env:q.environment,from:q.from,to:q.to,
    retained:Date.now()-store.policy(q).policy.eventDays*86400000,
    before:q.cursor ?? Number.MAX_SAFE_INTEGER,id:Number(q.cursorId ?? Number.MAX_SAFE_INTEGER),limit,
  };
  let where = "";
  for (const [key,value] of [["service",q.service],["severity",q.severity],["code",q.event]] as const) {
    if (value === undefined) continue;
    params[key] = value;
    where += " AND " + key + "={" + key + ":String}";
  }
  return reader.query<{id:number;measured:number}>(
    `SELECT id,app,environment,service,measured,received,code,severity,duration FROM events FINAL
      WHERE app={app:String} AND environment={env:String} AND measured>={from:Int64} AND measured<{to:Int64}
      AND received>={retained:Int64} AND (measured,id)<({before:Int64},{id:UInt64}) ${where}
      ORDER BY measured DESC,id DESC LIMIT {limit:UInt32}`,params);
}
