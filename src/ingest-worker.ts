import { parentPort, workerData } from "node:worker_threads";
import { createTraceGateway } from "./trace-writer.js";
import type { TraceInput } from "./trace-ingest.js";
import type { GatewaySettings } from "./trace-settings.js";
import { MonitorError } from "./protocol.js";

const port = parentPort!;
let next = 0;
const claims = new Map<number, (names?: string[]) => void>();
const gateway = createTraceGateway(workerData, operations =>
  new Promise<string[]>((resolve, reject) => {
    const claim = ++next;
    const timer = setTimeout(() => {
      claims.delete(claim);
      reject(Error("operation_registry_timeout"));
    }, 250);
    claims.set(claim, names => {
      clearTimeout(timer);
      claims.delete(claim);
      if (names) resolve(names);
      else reject(Error("operation_registry_unavailable"));
    });
    port.postMessage({claim,operations});
  }));
port.on("message", async (message: { claim:number; names?:string[] } | { settings:GatewaySettings } | { id:number; input:TraceInput }) => {
  if ("claim" in message) return claims.get(message.claim)?.(message.names);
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
