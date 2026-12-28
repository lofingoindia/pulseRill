import type { Admission, Exclusions } from "./trace-admission.js";
import type { Operations } from "./trace-operations.js";
import { parentPort, workerData } from "node:worker_threads";
import { createTraceGateway } from "./trace-writer.js";
import type { TraceInput } from "./trace-ingest.js";
import type { GatewaySettings } from "./trace-settings.js";
import { MonitorError } from "./protocol.js";

const port = parentPort!;
let next = 0;
const claims = new Map<number, (value?:unknown) => void>();
function lookup<T>(request: {operations:Operations} | {admission:Admission}) {
  return new Promise<T>((resolve, reject) => {
    const claim = ++next;
    const timer = setTimeout(() => {
      claims.delete(claim);
      reject(Error("gateway_lookup_timeout"));
    }, 250);
    claims.set(claim, value => {
      clearTimeout(timer);
      claims.delete(claim);
      if (value !== undefined) resolve(value as T);
      else reject(Error("gateway_lookup_unavailable"));
    });
    port.postMessage({claim,...request});
  });
}
const gateway = createTraceGateway(workerData,
  operations => lookup<string[]>({operations}),
  admission => lookup<Exclusions | null>({admission}),
);
port.on("message", async (message: { claim:number; value?:unknown } | { settings:GatewaySettings } | { id:number; input:TraceInput }) => {
  if ("claim" in message) return claims.get(message.claim)?.(message.value);
  if ("settings" in message) {
    port.postMessage({overflow:gateway.takeOverflow()});
    return gateway.refresh(message.settings);
  }
  const {id,input} = message;
  try {
    port.postMessage({id,result:await gateway.send(input)});
  } catch (error) {
    const safe = error instanceof MonitorError ? error : new MonitorError(503,"clickhouse_unavailable");
    port.postMessage({id,error:{status:safe.statusCode,code:safe.code,retryAfter:safe.retryAfter}});
  }
});
