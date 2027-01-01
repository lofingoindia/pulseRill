import { partialTokens } from "./trace-admission.js";
import { topology } from "./trace-cluster.js";
import type { Store, Credential } from "./store.js";
import { samplingAcknowledgment } from "./diagnostics.js";
import type { GatewayKey } from "./trace-policy.js";

// Publish one immutable fraction per app and ten-second sender interval.
// Schedule two intervals ahead to allow a refresh before it takes effect.
// Only overloaded intervals need a row. A gateway or control restart can
// reconstruct the selection without retaining any trace or request IDs.
function samplingSchedule(store: Store, at: number) {
  const bucket = Math.floor(at / 10000);
  const from = bucket - Math.ceil(store.config.otlpMaxSpanAgeSeconds / 10) - 60;
  const ratios = store.demand.ratios(at);
  if (Object.keys(ratios).length)
    store.run("INSERT OR IGNORE INTO gateway_sampling(bucket,ratios) VALUES(?,?)",
      bucket + 2, JSON.stringify(ratios));
  // Buckets further ahead are left from before the clock was set back.
  store.run("DELETE FROM gateway_sampling WHERE bucket<? OR bucket>?", from, bucket + 2);
  const schedule: Record<string, Record<string, number>> = {};
  for (const row of store.all<{bucket:number; ratios:string}>(
    "SELECT bucket,ratios FROM gateway_sampling WHERE bucket BETWEEN ? AND ?", from, bucket + 2))
    schedule[row.bucket] = JSON.parse(row.ratios);
  return schedule;
}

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
    at, keys, sequence:store.sequence(), partial:partialTokens(store,at),
    maxSpansPerSecond:store.config.maxSpansPerSecond, gatewayCount:store.config.gatewayCount,
    blocked:store.diskStatus==="disk_full",
    ratios:samplingSchedule(store,at),
    sources:store.services().map(service => ({
      service,
      enabled:store.sourcePolicy(service).policy.enabled,
      days:store.policy(service).policy.traceHours / 24,
      sampling:samplingAcknowledgment(store, service, at),
    })),
  };
}
export type GatewaySettings = ReturnType<typeof gatewaySettings>;
