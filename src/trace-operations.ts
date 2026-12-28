import { createHash } from "node:crypto";
import type { Store } from "./store.js";
import type { TraceRow } from "./trace-row.js";

type Source = Pick<TraceRow, "app" | "environment" | "service">;
export type Operations = Source & { hashes: string[] };
export type ClaimOperations = (request: Operations) => Promise<string[]>;
const key = (s: Source) => [s.app, s.environment, s.service].join("/");
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

// Only one owner can admit new names. Store hashes, never trace data. Return
// the bounded registry on a miss so a restarted gateway can refill its cache.
export function claimOperations(store: Store, request: Operations) {
  const { app, environment, service, hashes } = request;
  if (!store.service(request)) return [];
  return store.transaction(() => {
    const row = store.one<{ names: string }>(
      "SELECT names FROM gateway_operations WHERE app=? AND environment=? AND service=?",
      app, environment, service,
    );
    const known = new Set<string>(row ? JSON.parse(row.names) : []);
    const size = known.size;
    for (const digest of hashes) {
      if (known.size >= 1000) break;
      known.add(digest);
    }
    const names = [...known];
    if (names.length !== size)
      store.run("INSERT OR REPLACE INTO gateway_operations VALUES(?,?,?,?)",
        app, environment, service, JSON.stringify(names));
    return names;
  });
}

export class OperationNames {
  private known = new Map<string, Set<string>>();
  private retryAfter = 0;
  constructor(private claim: ClaimOperations) {}

  prune(sources: Set<string>) {
    for (const id of this.known.keys()) if (!sources.has(id)) this.known.delete(id);
  }

  async apply(rows: TraceRow[]) {
    const missing = new Map<string, { source: Source; hashes: Set<string> }>();
    const hashes = new Map<string, string>();
    for (const row of rows) {
      if (!row.request_outcome) continue;
      const id = key(row);
      let digest = hashes.get(row.operation);
      if (!digest) hashes.set(row.operation, digest = hash(row.operation));
      const known = this.known.get(id);
      if (known?.has(digest) || known?.size === 1000) continue;
      let group = missing.get(id);
      if (!group) {
        const { app, environment, service } = row;
        missing.set(id, group = { source: { app, environment, service }, hashes: new Set() });
      }
      if (group.hashes.size < 1000) group.hashes.add(digest);
    }
    // A control outage never stalls known operations or prevents ingest.
    // Bound concurrent registry misses even for multi-resource exports.
    if (missing.size && Date.now() >= this.retryAfter) {
      const entries = missing.entries();
      const fill = async () => {
        for (const [id, {source, hashes}] of entries) {
          if (Date.now() < this.retryAfter) break;
          try {
            const names = await this.claim({ ...source, hashes: [...hashes] });
            let known = this.known.get(id);
            if (!known) this.known.set(id, known = new Set());
            for (const digest of names) if (known.size < 1000) known.add(digest);
          } catch {
            this.retryAfter = Date.now() + 5000;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, missing.size) }, fill));
    }
    for (const row of rows)
      if (row.request_outcome && !this.known.get(key(row))?.has(hashes.get(row.operation)!))
        row.operation = "(other)";
  }
}
