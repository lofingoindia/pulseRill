import type { Configuration } from "./config.js";
import { clients, topology, writeShards } from "./trace-cluster.js";
import { TraceGateway } from "./trace-ingest.js";

export function createTraceGateway(config: Configuration) {
  const writers = clients("write");
  return new TraceGateway(config, (rows, token) => writeShards(writers, rows, token), topology().version);
}
