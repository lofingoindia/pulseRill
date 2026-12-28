import type { OtlpEncoding } from "./otlp-wire.js";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Credential } from "./store.js";
import type { TracesPacket, Scope } from "./protocol.js";

export function traceToken(body: Uint8Array, scope: Scope, sdk?: TracesPacket, version = "1", services?: string | string[], encoding?: OtlpEncoding) {
  return createHash("sha256").update(JSON.stringify([
    version, scope.app, scope.environment,
    ...(sdk ? [sdk.service, sdk.instance, sdk.boot, sdk.sequence] : [services, encoding]),
    createHash("sha256").update(body).digest("hex"),
  ])).digest("hex");
}

// ClickHouse drops a repeated token whatever rows come with it. When part of a
// request is left out, the token therefore names the exact selection. A retry
// with another selection can store spans twice, but can never be acknowledged
// for a span that was not stored.
export function selectionToken(token: string, kept: number[]) {
  return createHash("sha256").update(token + ":" + kept.join()).digest("hex");
}

export type GatewayKey = Credential & { verifier: string; expires: number | null };

export class GatewayKeys {
  private keys = new Map<string, GatewayKey>();
  private until = 0;
  refresh(keys: GatewayKey[], at: number, ttlMs: number) {
    this.keys = new Map(keys.map(key => [key.id,key]));
    this.until = at + ttlMs;
  }
  lookup(header: string | undefined, now: number) {
    if (now >= this.until) return "expired";
    const token = /^Bearer (hm_([a-f0-9]{24})\.[A-Za-z0-9_-]{43})$/.exec(header ?? "");
    if (!token) return;
    const key = this.keys.get(token[2]);
    const valid = timingSafeEqual(createHash("sha256").update(token[1]).digest(),
      Buffer.from(key?.verifier ?? "0".repeat(64), "hex"));
    if (valid && key && key.revoked_at === null && key.spec.role === "ingest" &&
        (key.expires === null || key.expires > now)) return key;
  }
}

function score(trace:string) {
  return createHash("sha256").update(trace).digest().readUInt32BE() / 2 ** 32;
}
export function keepTrace(trace: string, fraction: number) {
  return fraction >= 1 || score(trace) < fraction;
}

export function samplingRatio(schedule: Record<string, Record<string, number>>, app: string, sent: number) {
  const ratios = schedule[Math.floor(sent / 10000)];
  return ratios && Object.hasOwn(ratios,app) ? ratios[app] : 1;
}

export class TraceQuota {
  private windows = new Map<string, { at:number; count:number }>();
  release(app:string, now:number, count:number) {
    const window = this.windows.get(app);
    if (window?.at === Math.floor(now/10000)) window.count = Math.max(0,window.count-count);
  }
  // Only the shared fraction decides whether a trace is sampled. A saturated
  // peer must ask for a retry instead of changing another peer's decision.
  reserve(app:string,now:number,limit:number,size:number) {
    const at = Math.floor(now/10000);
    const current = this.windows.get(app);
    const count = current?.at === at ? current.count : 0;
    // One export larger than this gateway's share still fits an empty window.
    if (count && count+size > limit) return false;
    this.windows.set(app,{at,count:count+size});
    return true;
  }
  admit(app: string, now: number, limit: number, traces: Map<string, number>, ratio: number) {
    // Decide the subset independently of the receiver clock and remaining
    // capacity. A lost response may be retried in a different burst window.
    const kept = new Set<string>();
    let size = 0;
    const ranked = [...traces].map(([id,count])=>({id,count,rank:score(id)}));
    if (ranked.reduce((n,r)=>n+r.count,0) > limit)
      ranked.sort((a,b)=>a.rank-b.rank || a.id.localeCompare(b.id));
    for (const row of ranked) {
      if (row.rank < ratio && size + row.count <= limit) {
        size += row.count;
        kept.add(row.id);
      }
    }
    if (!this.reserve(app,now,limit,size)) kept.clear();
    return kept;
  }
}

// Aggregate ten-second reports from all gateways. Publish a single, stable
// fraction for their next window, with a local burst ceiling on each gateway.
export class TraceDemand {
  private windows = new Map<string, {bucket:number; total:number}>();
  observe(results:{app:string;stored:number;rejectedSpans:number;duplicate?:boolean}[],now:number) {
    const bucket = Math.floor(now/10000);
    for (const result of results) {
      if (result.duplicate) continue;
      const last = this.windows.get(result.app);
      const total = last?.bucket === bucket ? last.total : 0;
      this.windows.set(result.app,{bucket,total:total+result.stored+result.rejectedSpans});
    }
  }
  ratios(limit:number,now:number):Record<string,number> {
    const ratios:Record<string,number> = Object.create(null);
    for (const [app,w] of this.windows) {
      if (w.bucket < Math.floor(now/10000)-1) this.windows.delete(app);
      else if (w.total > limit*10) ratios[app] = limit*10/w.total;
    }
    return ratios;
  }
}
