import { TraceGateway } from "./trace-ingest.js";
import type { Configuration } from "./config.js";
import type { TraceRow } from "./trace-row.js";

// Used by node:test fixtures. Never used as a fallback after a failed insert.
export class MemoryTraces {
  readonly rows: TraceRow[] = [];
  readonly tokens = new Set<string>();
  readonly gateway: TraceGateway;
  constructor(config:Configuration) {
    this.gateway = new TraceGateway(config, (rows,token)=>this.insert(rows,token));
  }
  async insert(rows:TraceRow[],token:string) {
    if (this.tokens.has(token)) return;
    this.tokens.add(token);
    this.rows.push(...rows);
  }
}
