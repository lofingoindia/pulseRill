import { checkAdmission } from "./trace-admission.js";
import { claimOperations } from "./trace-operations.js";
import { Worker } from "node:worker_threads";
import { clients } from "./trace-cluster.js";
import { guardDisk, diskSpace } from "./trace-disk.js";
import { migrateReplicas } from "./clickhouse-schema.js";
import { MonitorError } from "./protocol.js";
import { ClickHouseError } from "./clickhouse.js";
import { schema } from "./clickhouse-schema.js";
import type { Store } from "./store.js";
import { gatewaySettings } from "./trace-settings.js";
import { unavailable, type TraceInput, type TraceResult } from "./trace-ingest.js";

export async function traceRuntime(store: Store) {
  const memory = store.memoryTraces;
  if (memory) {
    const gateway = memory.gateway;
    return {
      ready: () => true,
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
  schema(); // Configuration errors stop the start; an outage does not.
  // Registrations, health and the Console work without ClickHouse. Traces are
  // refused and /readyz fails until every shard has been provisioned once.
  let ready = false, waiting = groups, provisioning = false;
  async function provision() {
    if (provisioning || !waiting.some(group => group.length)) return;
    provisioning = true;
    try {
      const rest = await migrateReplicas(waiting, process.env, ready);
      if (!ready && rest.some(group => group.length)) store.warn({}, "clickhouse_replica_unavailable");
      waiting = rest;
      ready = true;
    } catch (error) {
      if (!(error instanceof ClickHouseError)) throw error;
      if (!ready) store.warn({ reason: error.reason }, "clickhouse_unavailable");
    } finally { provisioning = false; store.tracesReady = ready; }
  }
  await provision();
  store.clickhouseUnavailable = !ready;
  // An outage may have ended just before this start: an open trace incident
  // resolves only on a full window of evidence.
  store.tracesLostAt = Date.now();
  let polling = false;
  async function diskCheck() {
    if (polling || !ready) return;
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
  const source = import.meta.url.endsWith(".ts");
  const worker = new Worker(new URL(source ? "./ingest-worker.ts" : "./ingest-worker.js",import.meta.url),
    {
      // Not the --import options of the main thread, which may need its environment.
      execArgv: source ? ["--import", "tsx"] : [],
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
  const provisionTimer = setInterval(()=>{provision().catch(()=>store.warn({},"clickhouse_provisioning_failed"));},5000);
  const diskTimer = setInterval(diskCheck, 60000);
  const settingsTimer = setInterval(()=>{try {refresh();} catch {store.warn({},"gateway_refresh_failed");}},5000);
  const countersTimer = setInterval(()=>{try {flush();} catch {store.warn({},"gateway_counters_failed");}},10000);
  return {
    ready: () => ready,
    send(input:TraceInput) {
      if (!ready || dead || pending.size >= 64 || counters.length >= 100000) throw unavailable();
      store.currentCredential(input.credential,input.now);
      return new Promise<TraceResult>((resolve,reject)=>{
        pending.set(++id,{resolve,reject});
        worker.postMessage({id,input});
      });
    },
    async close() {
      clearInterval(provisionTimer);
      clearInterval(diskTimer);
      clearInterval(settingsTimer);
      clearInterval(countersTimer);
      fail();
      await worker.terminate();
      flush();
    },
  };
}
