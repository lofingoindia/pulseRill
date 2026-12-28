import { topology } from "./trace-cluster.js";
import type { Store, Credential } from "./store.js";
import { samplingAcknowledgment } from "./diagnostics.js";
import type { GatewayKey } from "./trace-policy.js";

export function gatewaySettings(store: Store, at = Date.now(), includeKeys = true) {
  const keys: GatewayKey[] = [];
  if (includeKeys) for (const row of store.all<{id:string; verifier:string; spec:string; expires_at:number|null}>(
    "SELECT id,verifier,spec,expires_at FROM credentials WHERE revoked_at IS NULL AND disabled_at IS NULL AND hidden_at IS NULL AND (expires_at IS NULL OR expires_at>?) AND json_extract(spec,'$.role')='ingest'", at)) {
    const spec: Credential["spec"] = JSON.parse(row.spec);
    keys.push({ id:row.id, verifier:row.verifier, spec, expires:row.expires_at, revoked_at:null });
  }
  const layout = topology();
  return {
    replicas:layout.replicated ? layout.shards as string[][] : [],
    at, keys, sequence:store.sequence(),
    maxSpansPerSecond:store.config.maxSpansPerSecond, gatewayCount:store.config.gatewayCount,
    blocked:store.diskStatus==="disk_full",
    ratios:store.demand.ratios(store.config.maxSpansPerSecond,at),
    sources:store.services().map(service => ({
      service,
      enabled:store.sourcePolicy(service).policy.enabled,
      days:store.policy(service).policy.traceHours / 24,
      sampling:samplingAcknowledgment(store, service, at),
    })),
  };
}
export type GatewaySettings = ReturnType<typeof gatewaySettings>;
