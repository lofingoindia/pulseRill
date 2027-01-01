import { createHash } from "node:crypto";
import { clickHouse, ClickHouseError, type ClickHouse } from "./clickhouse.js";
import { ExpectedError } from "./expected-error.js";

export function topology(env = process.env) {
  const raw = env.HM_CLICKHOUSE_SHARDS;
  const quorum = Number(env.HM_CLICKHOUSE_QUORUM || 1);
  if (!raw) {
    if (quorum !== 1) throw new ExpectedError("Quorum requires replicated shards");
    return { replicated: false, version: "1", shards: [[env.HM_CLICKHOUSE_URL]], quorum };
  }
  try {
    const input: unknown = JSON.parse(raw);
    if (!Array.isArray(input) || !input.length || input.length > 128 ||
        !Number.isSafeInteger(quorum) || quorum < 1) throw Error();
    const seen = new Set<string>();
    const shards = input.map((group: unknown) => {
      if (!Array.isArray(group) || group.length < Math.max(2, quorum) || group.length > 8) throw Error();
      return group.map((value: unknown) => {
        if (typeof value !== "string") throw Error();
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
            url.pathname !== "/" || seen.has(url.origin)) throw Error();
        seen.add(url.origin);
        return url.origin;
      });
    });
    // Reordering replicas for failover must not invalidate a retry.
    const groups = shards.map(group => [...group].sort());
    const version = createHash("sha256").update(JSON.stringify(groups)).digest("hex");
    return { replicated: true, version, shards, quorum };
  } catch { throw new ExpectedError("Invalid HM_CLICKHOUSE_SHARDS or quorum"); }
}

export function shardIndex(id: string, count: number) {
  return createHash("sha256").update(id).digest().readUInt32BE() % count;
}

export function clients(access: "read" | "write" | "migrate", env = process.env) {
  const layout = topology(env);
  return layout.shards.map(group => group.map(url =>
    clickHouse(access, { ...env, HM_CLICKHOUSE_URL: url })));
}

// A replica that just failed is tried last, so one that hangs costs its
// timeout once every ten seconds and not on every request.
const failed = new Map<string, number>();
export async function onReplica<T>(group: ClickHouse[], run: (client:ClickHouse)=>Promise<T>) {
  const now = Date.now(), down = (client:ClickHouse) => Number((failed.get(client.host) ?? 0) > now);
  let last = new ClickHouseError();
  for (const client of [...group].sort((a,b) => down(a)-down(b))) {
    try {
      const result = await run(client);
      failed.delete(client.host);
      return result;
    } catch (e) {
      // Another replica cannot answer what exceeds a query limit either.
      if (!(e instanceof ClickHouseError) || e.invalid || e.limit) throw e;
      failed.set(client.host, Date.now() + 10000);
      last = e;
    }
  }
  throw last;
}

export async function writeShards<T extends {t:string}>(groups: ClickHouse[][], rows: T[], token: string) {
  const parts = groups.map(() => [] as T[]);
  for (const row of rows) parts[groups.length === 1 ? 0 : shardIndex(row.t, groups.length)].push(row);
  const results = await Promise.allSettled(parts.map((part,i) => {
    return part.length ? onReplica(groups[i], db => db.insert("spans", part, token)) : Promise.resolve();
  }));
  // A permanent data error on any shard takes precedence over a concurrent outage.
  const errors = results.filter(result => result.status === "rejected");
  if (errors.length) throw (errors.find(e => e.reason instanceof ClickHouseError && e.reason.invalid) ?? errors[0]).reason;
}
