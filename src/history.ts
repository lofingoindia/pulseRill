import { createHash } from "node:crypto";
import { ClickHouseError, type ClickHouse } from "./clickhouse.js";
import { clients, onReplica } from "./trace-cluster.js";
import { HistoryDelivery, packetKey, type Delivery, type HistoryTarget } from "./history-delivery.js";
import { MonitorError, type Scope, type Identity } from "./protocol.js";
import type { HistoryStart, Store } from "./store.js";
import type { Policy } from "./config.js";

export function historyReader(): Pick<ClickHouse,"query"> {
  const group = clients("read")[0];
  return { query: <T>(sql:string, params?:Record<string,string|number>) =>
    onReplica(group, db => db.query<T>(sql,params)) };
}

/** Metric and event packets that may wait in SQLite for ClickHouse. */
const maxPending = 50000;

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

const starts = new WeakMap<Store, Map<string, { at: number; oldest: Map<number, number> }>>();
/**
 * Where each resolution's history starts: at its oldest stored bucket, but not
 * before the current retention. Expiry only moves the stored start forward,
 * which the retention already covers, so a start once found holds for a while.
 */
export async function historyStart(store: Store, scope: Scope, reader = historyReader()): Promise<HistoryStart> {
  let known = starts.get(store);
  if (!known) starts.set(store, (known = new Map()));
  const key = JSON.stringify([scope.app, scope.environment]);
  let found = known.get(key);
  if (!found || found.at < Date.now() - 600000) {
    const rows = await reader.query<{ resolution: number; start: number }>(
      `SELECT resolution, min(bucket) AS start FROM metric_rollups
       WHERE app={app:String} AND environment={env:String} GROUP BY resolution`,
      { app: scope.app, env: scope.environment });
    found = { at: Date.now(), oldest: new Map(rows.map(row => [row.resolution, row.start])) };
    // The first rows of a new app must show at once.
    if (rows.length === 3) known.set(key, found);
  }
  const { policy } = store.policy(scope), { oldest } = found, now = Date.now();
  return resolution => Math.max(oldest.get(resolution) ?? Infinity, Math.ceil((now -
    retention(policy, { ...scope, resolution }) * 86400000) / resolution) * resolution);
}

// Called inside the same savepoint as admission, receipt and rollup updates.
export function enqueueHistory(store:Store, target:HistoryTarget, batch:Identity, rows:Snapshot[], now:number) {
  if (!rows.length || store.memoryTraces) return;
  const policy = store.policy(batch).policy;
  // Bound what an outage can add to the control database.
  if (store.one<{waiting:number}>("SELECT count(*) AS waiting FROM (SELECT 1 FROM history_pending LIMIT ?)",maxPending)!.waiting >= maxPending)
    throw new MonitorError(503,"clickhouse_unavailable",undefined,30);
  const payload = JSON.stringify(rows.map(row => historyRow(policy,row)));
  const packet = packetKey(target,batch);
  store.run("INSERT INTO history_pending(packet,target,payload,created) VALUES(?,?,?,?)",
    packet,target,payload,now);
}

export async function importCursor(store:Store, target: HistoryTarget, reader = historyReader()) {
  const key = target === "events" ? "history_events_cursor" : "history_rollups_cursor";
  const previous = store.one<{value:number}>("SELECT value FROM metadata WHERE key=?",key)!.value;
  if (previous === 0) return 0;
  const present = await reader.query("SELECT 1 FROM " + target + " LIMIT 1");
  if (present.length) return previous;
  // A restored SQLite backup can point at a newly provisioned history store.
  store.run("UPDATE metadata SET value=0 WHERE key=?",key);
  return 0;
}

export async function historyRuntime(store: Store) {
  const group = clients("write")[0];
  const delivery = new HistoryDelivery(
    (target,rows,token) => onReplica(group, db => db.insert(target,rows,token)),
    (item,invalid) => store.transaction(() => {
      if (invalid) store.run("UPDATE history_pending SET invalid=1,payload='[]' WHERE version=?",item.version);
      else store.run("DELETE FROM history_pending WHERE version=?",item.version);
    }),
  );
  // A restored SQLite backup counts from an older version than ClickHouse holds,
  // and the older version would win. Time keeps versions above every earlier one.
  store.transaction(() => {
    store.run("INSERT INTO sqlite_sequence(name,seq) SELECT 'history_pending',0 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='history_pending')");
    store.run("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='history_pending'",Date.now()*1000);
  });
  let ready = false;
  // Import pre-upgrade SDK data only. A crash before cursor commit repeats
  // identical complete snapshots. A live snapshot always wins over version 0.
  const load = async () => {
    for (const source of ["rollups","events"] as const) {
      const key = "history_" + source + "_cursor";
      const target = source === "rollups" ? "metric_rollups" : "events";
      let cursor = await importCursor(store,target);
      while (cursor >= 0) {
        const page = store.all<Snapshot & {pos:number}>(
          "SELECT rowid AS pos,* FROM " + source + " WHERE rowid>?" +
          (source === "rollups" ? " AND instance<>''" : "") + " ORDER BY rowid LIMIT 2000", cursor);
        if (page.length) {
          const policies = new Map<string,Policy>();
          const rows = page.map(({pos,...row}) => {
            void pos;
            const name = JSON.stringify([row.app,row.environment]);
            if (!policies.has(name)) policies.set(name,store.policy(row).policy);
            return {...historyRow(policies.get(name)!,row), version:0};
          });
          const token = createHash("sha256").update(target).update(JSON.stringify(rows)).digest("hex");
          await onReplica(group, db => db.insert(target,rows,token));
        }
        cursor = page.length === 2000 ? page[page.length-1].pos : -1;
        store.run("UPDATE metadata SET value=? WHERE key=?",cursor,key);
        starts.delete(store);
      }
    }
    ready = true;
  };
  await load().catch(error => {
    // Resume the import at its cursor once ClickHouse is back.
    if (!(error instanceof ClickHouseError) || error.invalid) throw error;
    store.warn({},"clickhouse_unavailable");
  });
  // A packet is already durable in SQLite, so no request waits for ClickHouse
  // or holds a storage slot meanwhile. During an outage, or with many packets
  // on their way, only the timer below tries.
  let recovering = false, down = !ready, closed = false, sending = 0;
  const attempt = async (item: Delivery) => {
    sending++;
    try {
      await delivery.send(item);
      down = false;
    } catch (error) {
      if (!(error instanceof ClickHouseError && error.invalid)) down = true;
      else store.warn({},"history_row_refused");
    } finally { sending--; }
  };
  const recover = async () => {
    if (recovering) return;
    recovering = true;
    try {
      // A refused legacy row keeps /readyz failing, not new packets waiting.
      if (!ready) await load().catch(error => {
        if (!(error instanceof ClickHouseError) || !error.invalid) throw error;
        store.warn({},"history_import_failed");
      });
      for (let more = true; more && !closed;) {
        // A few probes while it is down, then drain the backlog.
        const limit = down ? 8 : 128;
        const pending = store.all<Delivery>("SELECT * FROM history_pending WHERE invalid=0 ORDER BY version LIMIT ?",limit);
        if (!pending.length) down = false;
        await Promise.all(pending.map(attempt));
        more = !down && pending.length === limit;
      }
      store.run("DELETE FROM history_pending WHERE version IN (SELECT version FROM history_pending WHERE invalid=1 AND created<? LIMIT 64)",Date.now()-600000);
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
      const packet = packetKey(kind === "metrics" ? "metric_rollups" : "events",batch);
      const item = store.one<Delivery>("SELECT * FROM history_pending WHERE packet=?",packet);
      if (!item) return;
      if (item.invalid) throw new MonitorError(400,"invalid_row");
      if (!down && sending < 64) void attempt(item);
    },
    ready: () => ready,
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
