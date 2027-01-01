import { MemoryTraces } from "../src/memory-traces.js";
import { gatewaySettings } from "../src/trace-settings.js";
import type { TraceInput } from "../src/trace-ingest.js";
import type { Credential,OtlpTraces } from "../src/store.js";
import type { TracesPacket } from "../src/protocol.js";
import { attrs,nanos,otlpRequest } from "./otlp-encode.js";
import { fixtureDirectory } from "./owned-directory.js";
import { randomUUID } from "node:crypto";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
import type { MetricsBatch } from "../src/protocol.js";
export function fixture(env: NodeJS.ProcessEnv = { NODE_ENV: "test" }) {
  if (env.HM_DATA_DIR !== undefined)
    throw new Error("HM_DATA_DIR cannot override an owned test fixture");
  const allocation = fixtureDirectory("monitor-fault-");
  const { directory } = allocation;
  let opened: Store | undefined;
  try {
    const config = configuration({
      HM_DATA_DIR: directory,
      HM_DISK_HEADROOM_MB: "0",
      HM_SPAN_BURST_SECONDS: "10",
      HM_ACTOR_KEY: "a".repeat(64),
      ...env,
    });
    const store = fixtureStore(opened = new Store(config)),
      scope = { app: "restaurant", environment: "test" };
    store.register({
      ...scope,
      service: "api",
      type: "api",
      displayName: "Orders",
      metricNames: [
        "http.requests",
        "http.errors",
        "http.duration",
        "http.active",
        "http.timeouts",
      ],
      labels: { route: ["/orders/:id", "/health"] },
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const ingest = store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [scope],
      service: "api",
    });
    const read = store.issue({ role: "read", owner: "tests", scopes: [scope] });
    return {
      directory,
      config,
      store,
      scope,
      ingest,
      read,
      credential: store.authenticate("Bearer " + ingest.token),
      destroy: () => {
        try {
          if (store.db.open) store.close();
        } finally {
          allocation.cleanup();
        }
      },
    };
  } catch (error) {
    try {
      if (opened?.db.open) opened.close();
    } finally {
      allocation.cleanup();
    }
    throw error;
  }
}
export function metricBatch(now = Date.now()): MetricsBatch {
  const end = now - 100,
    start = Math.floor(end / 60000) * 60000;
  return {
    version: 1,
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "node-1",
    boot: randomUUID(),
    sequence: 1,
    start,
    end,
    metrics: [
      { name: "http.requests", value: 10, labels: { route: "/orders/:id" } },
    ],
  };
}

// Synchronous seed helpers for simulated clocks. Route tests go through the
// real async gateway, including its retry and write acknowledgement path.
function fixtureStore(store: Store) {
  const memory = store.memoryTraces ?? new MemoryTraces(store.config,store);
  function seed(input: TraceInput) {
    store.currentCredential(input.credential,input.now);
    memory.gateway.refresh(gatewaySettings(store,input.now));
    const {rows,token,result} = memory.gateway.prepare(input);
    const duplicate = memory.tokens.has(token);
    if (!duplicate) {
      memory.rows.push(...rows);
      memory.tokens.add(token);
      store.recordTraces([result],input.now);
    }
    return {...result,duplicate,sequence:store.sequence()};
  }
  return Object.assign(store,{
    memoryTraces:memory,
    ingestTraces(packet:TracesPacket,credential:Credential,now=Date.now()) {
      return seed({body:Buffer.from(JSON.stringify(packet)),packet,credential,now});
    },
    ingestOtlpTraces(group:OtlpTraces,credential:Credential,_request:unknown,now=Date.now()) {
      const resource = {...group.resource.attributes,"service.name":group.service,"service.instance.id":group.instance};
      const spans = group.spans.map(s=>({
        traceId:s.traceId,spanId:s.spanId,parentSpanId:s.parentId,name:s.name,
        kind:["","internal","server","client","producer","consumer"].indexOf(s.kind),
        startTimeUnixNano:nanos(s.start),endTimeUnixNano:nanos(s.start+s.durationMs),
        attributes:attrs(s.attributes??{}),status:{code:["unset","ok","error"].indexOf(s.status?.code??"unset")},
      }));
      return seed({credential,now,encoding:"json",body:Buffer.from(JSON.stringify(otlpRequest([{resource,spans}])))});
    },
  });
}
