import { createHash, timingSafeEqual } from "node:crypto";
import type { Credential } from "./store.js";
import type { TracesPacket, Scope } from "./protocol.js";

export function traceToken(body: Uint8Array, scope: Scope, sdk?: TracesPacket, version = "1", services?: string | string[]) {
  return createHash("sha256").update(JSON.stringify([
    version, scope.app, scope.environment,
    ...(sdk ? [sdk.service, sdk.instance, sdk.boot, sdk.sequence] : [services]),
    createHash("sha256").update(body).digest("hex"),
  ])).digest("hex");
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

export function keepTrace(trace: string, fraction: number) {
  return fraction >= 1 || createHash("sha256").update(trace).digest().readUInt32BE() < fraction * 2 ** 32;
}

export class TraceQuota {
  private windows = new Map<string, { at:number; count:number }>();
  release(app:string, now:number, count:number) {
    const window = this.windows.get(app);
    if (window?.at === Math.floor(now/10000)) window.count = Math.max(0,window.count-count);
  }
  admit(app: string, now: number, limit: number, traces: Map<string, number>, ratio: number) {
    const at = Math.floor(now / 10000);
    let window = this.windows.get(app);
    if (window?.at !== at) {
      window = {at, count:0};
      this.windows.set(app, window);
    }
    const kept = new Set<string>();
    for (const [id, size] of traces) {
      if (keepTrace(id, ratio) && window.count + size <= limit) {
        window.count += size;
        kept.add(id);
      }
    }
    return kept;
  }
}
