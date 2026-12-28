import { checkAdmission } from "./trace-admission.js";
import { claimOperations } from "./trace-operations.js";
import { Worker } from "node:worker_threads";
import { clients } from "./trace-cluster.js";
import { guardDisk, diskSpace } from "./trace-disk.js";
import { migrateReplicas } from "./clickhouse-schema.js";
import { MonitorError } from "./protocol.js";
import type { Store } from "./store.js";
import { gatewaySettings } from "./trace-settings.js";
import { unavailable, type TraceInput, type TraceResult } from "./trace-ingest.js";

export async function traceRuntime(store: Store) {
  const memory = store.memoryTraces;
  if (memory) {
    const gateway = memory.gateway;
    return {
      async send(input:TraceInput) {
        store.currentCredential(input.credential,input.now);
        gateway.refresh(gatewaySettings(store,input.now));
        const result = await gateway.send(input);
        if (!result.duplicate) store.recordTraces([result]);
        return result;
      },
      async close() {},
    };
  }
  const groups = clients("migrate");
  await migrateReplicas(groups);
  let polling = false;
  async function diskCheck() {
    if (polling) return;
    polling = true;
    try {
      const states = await Promise.all(groups.map(async group => {
        if (group.length === 1) return guardDisk(group[0]);
        // Replicated DROP is submitted once, by the replica with least space.
        const checks = await Promise.all(group.map(async admin => ({
          admin, free: await diskSpace(admin).catch(() => Infinity),
        })));
        const worst = checks.sort((a,b) => a.free-b.free)[0];
        if (worst.free === Infinity) throw Error("disk_measurement_failed");
        return guardDisk(worst.admin);
      }));
      const state = states.includes("disk_full") ? "disk_full" : states.includes("low_disk") ? "low_disk" : "normal";
      if (state !== "normal" && state !== store.diskStatus) store.warn({ state }, "clickhouse_disk_pressure");
      store.diskStatus = state;
    } catch { store.warn({}, "clickhouse_disk_check_failed"); }
    finally { polling = false; }
  }
  await diskCheck();
  const worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./ingest-worker.ts" : "./ingest-worker.js",import.meta.url),
    {
      workerData: {...store.config,actorKey:undefined,alertToken:undefined,alertUrl:undefined},
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(?:HM_CLICKHOUSE_(?:URL|SHARDS|DATABASE|QUORUM|WRITE_USER|WRITE_PASSWORD)|NODE_EXTRA_CA_CERTS)$/.test(name))),
    });
  let id = 0, dead = false;
  const pending = new Map<number,{resolve:(r:TraceResult)=>void;reject:(e:Error)=>void}>();
  const counters: TraceResult[] = [];
  const flush = () => {
    if (counters.length) {
      store.recordTraces(counters);
      counters.length = 0;
    }
  };
  const fail = () => {
    dead = true;
    for (const p of pending.values()) p.reject(unavailable());
    pending.clear();
  };
  // A dead ingest worker must not leave a healthy-looking server that
  // permanently refuses writes. Let the storage owner's supervisor restart it.
  const unexpectedExit = () => {
    if (dead) return;
    fail();
    throw new Error("ingest_worker_stopped");
  };
  worker.on("error",unexpectedExit).on("exit",unexpectedExit);
  worker.on("message", (m) => {
    if (m.admission) {
      try { worker.postMessage({claim:m.claim,value:checkAdmission(store,m.admission)}); }
      catch { worker.postMessage({claim:m.claim}); }
      return;
    }
    if (m.operations) {
      let names: string[] | undefined;
      try { names = claimOperations(store,m.operations); }
      catch { store.warn({},"operation_registry_unavailable"); }
      worker.postMessage({claim:m.claim,value:names});
      return;
    }
    if (m.overflow) return store.demand.observe(m.overflow,Date.now());
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new MonitorError(m.error.status,m.error.code,undefined,m.error.retryAfter ?? (m.error.status===503 ? 1 : undefined)));
    else {
      if (!m.result.duplicate) counters.push(m.result);
      p.resolve(m.result);
    }
  });
  const refresh = () => worker.postMessage({settings:gatewaySettings(store,Date.now(),false)});
  refresh();
  const diskTimer = setInterval(diskCheck, 60000);
  const settingsTimer = setInterval(()=>{try {refresh();} catch {store.warn({},"gateway_refresh_failed");}},5000);
  const countersTimer = setInterval(()=>{try {flush();} catch {store.warn({},"gateway_counters_failed");}},10000);
  return {
    send(input:TraceInput) {
      if (dead || pending.size >= 64 || counters.length >= 100000) throw unavailable();
      store.currentCredential(input.credential,input.now);
      return new Promise<TraceResult>((resolve,reject)=>{
        pending.set(++id,{resolve,reject});
        worker.postMessage({id,input});
      });
    },
    async close() {
      clearInterval(diskTimer);
      clearInterval(settingsTimer);
      clearInterval(countersTimer);
      fail();
      await worker.terminate();
      flush();
    },
  };
}
