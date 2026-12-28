import { parentPort, workerData } from "node:worker_threads";
import { createTraceGateway } from "./trace-writer.js";
import type { TraceInput } from "./trace-ingest.js";
import type { GatewaySettings } from "./trace-settings.js";
import { MonitorError } from "./protocol.js";

const port = parentPort!;
const gateway = createTraceGateway(workerData);
port.on("message", async (message: { settings:GatewaySettings } | { id:number; input:TraceInput }) => {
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
