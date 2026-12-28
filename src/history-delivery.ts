import { createHash } from "node:crypto";
import { ClickHouseError } from "./clickhouse.js";
import type { Identity } from "./protocol.js";

export type HistoryTarget = "metric_rollups" | "events";
export type Delivery = { version: number; packet: string; target: HistoryTarget; payload: string; invalid: number };
export type Deliver = (target: HistoryTarget, rows: object[], token: string) => Promise<void>;

const hash = (s:string) => createHash("sha256").update(s).digest("hex");
export function packetKey(kind: string, b: Identity) {
  return hash(JSON.stringify([kind,b.app,b.environment,b.service,b.instance,b.boot,b.sequence]));
}

// A saved snapshot never changes while the request is in flight, even if a
// newer packet modifies the same rollup. ReplacingMergeTree uses the version,
// not network completion order, to pick the final value.
export class HistoryDelivery {
  private inflight = new Map<number, Promise<void>>();
  constructor(private deliver: Deliver, private finish: (item: Delivery, invalid: boolean) => void) {}
  send(item: Delivery) {
    const old = this.inflight.get(item.version);
    if (old) return old;
    const task = this.write(item).finally(() => this.inflight.delete(item.version));
    this.inflight.set(item.version,task);
    return task;
  }
  private async write(item: Delivery) {
    if (item.invalid) throw new ClickHouseError(true);
    const rows = (JSON.parse(item.payload) as object[]).map(row => ({...row, version:item.version}));
    const token = hash(JSON.stringify([item.target,item.packet,item.version,hash(item.payload)]));
    try {
      await this.deliver(item.target,rows,token);
    } catch (error) {
      if (error instanceof ClickHouseError && error.invalid) this.finish(item,true);
      throw error;
    }
    this.finish(item,false);
  }
  async close() { await Promise.allSettled(this.inflight.values()); }
}
