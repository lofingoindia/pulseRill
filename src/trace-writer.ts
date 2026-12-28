import type { CheckAdmission } from "./trace-admission.js";
import { OperationNames, type ClaimOperations } from "./trace-operations.js";
import type { Configuration } from "./config.js";
import { clients, topology, writeShards } from "./trace-cluster.js";
import { TraceGateway } from "./trace-ingest.js";

export function createTraceGateway(config: Configuration, claim: ClaimOperations, admission: CheckAdmission) {
  const writers = clients("write");
  return new TraceGateway(config, (rows, token) => writeShards(writers, rows, token), admission, topology().version, new OperationNames(claim));
}
