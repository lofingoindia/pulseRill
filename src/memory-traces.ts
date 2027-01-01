import { checkAdmission } from "./trace-admission.js";
import type { Store } from "./store.js";
import { TraceGateway } from "./trace-ingest.js";
import type { Configuration } from "./config.js";
import type { TraceRow } from "./trace-row.js";

// Used by node:test fixtures. Never used as a fallback after a failed insert.
export class MemoryTraces {
  readonly rows: TraceRow[];
  readonly tokens: Set<string>;
  readonly gateway: TraceGateway;
  constructor(config:Configuration, store:Store, previous?:MemoryTraces) {
    this.rows = previous?.rows ?? [];
    this.tokens = previous?.tokens ?? new Set<string>();
    this.gateway = new TraceGateway(config, (rows,token)=>this.insert(rows,token),
      async input => checkAdmission(store,input));
  }
  async insert(rows:TraceRow[],token:string) {
    if (this.tokens.has(token)) return;
    this.tokens.add(token);
    this.rows.push(...rows);
  }
}
