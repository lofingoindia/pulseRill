import type { Capability, Status } from "./types.js";

export type AdapterSnapshot = {
  status: Status;
  reason: string;
  capabilities: Capability[];
  durationMs: number;
};
export type Rows = Record<string, unknown>[];
/** The source supplies its driver. Its executor MUST enforce a server/driver timeout and cancel or destroy timed-out work. */
export type SqlReader = (
  sql: string,
  parameters: readonly unknown[],
  signal: AbortSignal,
) => Promise<Rows>;
export type RedisReader = (
  command: "PING" | "INFO",
  args: readonly string[],
  signal: AbortSignal,
) => Promise<string>;
const numeric = (value: unknown) => {
  if (value === null || value === undefined || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
};
// At most one abandoned driver operation per adapter, even if an executor ignores cancellation.
function guarded<T extends (...args: never[]) => Promise<unknown>>(read: T): T {
  let outstanding = false;
  return (async (...args: Parameters<T>) => {
    if (outstanding) throw new Error("probe_busy");
    const signal = args.at(-1) as unknown as AbortSignal;
    if (signal.aborted) throw new Error("probe_timeout");
    outstanding = true;
    try {
      return await read(...args);
    } finally {
      outstanding = false;
    }
  }) as T;
}
function stateFor(error: unknown): Capability["state"] {
  // Drivers can throw null or undefined; that is still a failed probe.
  const code = String((error as { code?: unknown } | null | undefined)?.code ?? "");
  // node-redis ErrorReply carries the protocol code at the start of its message.
  // Inspect only that fixed code; never export the provider message.
  if (error instanceof Error && /^(?:NOPERM|NOAUTH)\b/.test(error.message))
    return "permission_denied";
  if (code === "55000") return "not_configured";
  return [
    "ER_ACCESS_DENIED_ERROR",
    "ER_TABLEACCESS_DENIED_ERROR",
    "ER_SPECIFIC_ACCESS_DENIED_ERROR",
    "42501",
    "NOPERM",
    "497",
    "ACCESS_DENIED",
  ].includes(code)
    ? "permission_denied"
    : ["42P01", "42883", "ER_NO_SUCH_TABLE", "UNKNOWN_TABLE", "60"].includes(
          code,
        )
      ? "unsupported"
      : "unavailable";
}
const available = (
  name: string,
  value: unknown,
  unit: Capability["unit"] = "count",
  source: Capability["source"] = "server",
): Capability => {
  const number = numeric(value);
  return number === undefined
    ? { name, state: "unavailable", source }
    : { name, state: "available", source, value: number, unit };
};
async function snapshot(
  probe: (signal: AbortSignal, capabilities: Capability[]) => Promise<void>,
  timeoutMs: number,
): Promise<AdapterSnapshot> {
  const controller = new AbortController(),
    start = performance.now();
  const expired = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(new Error("probe_timeout")),
      { once: true },
    );
  });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const capabilities: Capability[] = [];
  try {
    await Promise.race([probe(controller.signal, capabilities), expired]);
    if (controller.signal.aborted)
      return {
        status: "Down",
        reason: "probe_timeout",
        capabilities: [
          { name: "connectivity", state: "unavailable", source: "probe" },
        ],
        durationMs: performance.now() - start,
      };
    return {
      status: "Healthy",
      reason: "connected",
      capabilities: [
        available("connectivity", 1, "count", "probe"),
        ...capabilities,
      ],
      durationMs: performance.now() - start,
    };
  } catch (error) {
    return {
      status: "Down",
      reason: controller.signal.aborted ? "probe_timeout" : "probe_failed",
      capabilities: [
        { name: "connectivity", state: stateFor(error), source: "probe" },
      ],
      durationMs: performance.now() - start,
    };
  } finally {
    clearTimeout(timer);
  }
}
async function optional(
  capabilities: Capability[],
  name: string,
  read: () => Promise<Capability[]>,
) {
  try {
    capabilities.push(...(await read()));
  } catch (error) {
    capabilities.push({ name, state: stateFor(error), source: "server" });
  }
}

export function mysqlAdapter(
  read: SqlReader,
  options: {
    serverStats?: boolean;
    digests?: boolean;
    timeoutMs?: number;
  } = {},
) {
  read = guarded(read);
  return () =>
    snapshot(async (signal, capabilities) => {
      await read("SELECT 1 AS connected", [], signal);
      if (options.serverStats)
        await optional(capabilities, "connections", async () => {
          const rows = await read(
            "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Questions','Slow_queries','Aborted_connects')",
            [],
            signal,
          );
          return rows.map((row) =>
            available(
              (
                {
                  Threads_connected: "connections",
                  Threads_running: "active_queries",
                  Questions: "server_queries_total",
                  Slow_queries: "slow_queries_total",
                  Aborted_connects: "connection_failures_total",
                } as Record<string, string>
              )[String(row.Variable_name)],
              row.Value,
            ),
          );
        });
      else
        capabilities.push({
          name: "connections",
          state: "not_configured",
          source: "server",
        });
      if (options.digests)
        await optional(capabilities, "query_digests", async () => {
          const rows = await read(
            "SELECT SUM(COUNT_STAR) AS executions,SUM(SUM_TIMER_WAIT)/1000000000 AS execution_ms FROM performance_schema.events_statements_summary_by_digest WHERE SCHEMA_NAME=DATABASE() AND DIGEST IS NOT NULL",
            [],
            signal,
          );
          // Native counters are lifetime aggregates, summed over every digest
          // (not a top-N whose membership changes), so the totals only fall
          // when the server evicts digests or resets statistics. No SQL text,
          // digest text or samples leave the source.
          return [
            available(
              "digest_executions_total",
              rows.reduce(
                (sum, row) => sum + (numeric(row.executions) ?? 0),
                0,
              ),
            ),
            available(
              "digest_execution_ms_total",
              rows.reduce(
                (sum, row) => sum + (numeric(row.execution_ms) ?? 0),
                0,
              ),
              "ms",
            ),
          ];
        });
      else
        capabilities.push({
          name: "query_digests",
          state: "not_configured",
          source: "server",
        });
    }, options.timeoutMs ?? 2000);
}
export function postgresqlAdapter(
  read: SqlReader,
  options: { statements?: boolean; io?: boolean; timeoutMs?: number } = {},
) {
  read = guarded(read);
  return () =>
    snapshot(async (signal, capabilities) => {
      await read("SELECT 1 AS connected", [], signal);
      await optional(capabilities, "database_statistics", async () => {
        const rows = await read(
          "SELECT numbackends,xact_commit,xact_rollback,blks_read,blks_hit,deadlocks FROM pg_stat_database WHERE datname=current_database()",
          [],
          signal,
        );
        const row = rows[0];
        return row
          ? [
              available("connections", row.numbackends),
              available("commits_total", row.xact_commit),
              available("rollbacks_total", row.xact_rollback),
              available("blocks_read_total", row.blks_read),
              available("blocks_hit_total", row.blks_hit),
              available("deadlocks_total", row.deadlocks),
            ]
          : [
              {
                name: "database_statistics",
                state: "unavailable",
                source: "server",
              },
            ];
      });
      await optional(capabilities, "wait_statistics", async () => {
        const rows = await read(
          "SELECT COUNT(*) FILTER (WHERE state='active') AS active,COUNT(*) FILTER (WHERE wait_event IS NOT NULL) AS waiting FROM pg_stat_activity WHERE datname=current_database()",
          [],
          signal,
        );
        return [
          available("active_queries", rows[0]?.active),
          available("waiting_connections", rows[0]?.waiting),
        ];
      });
      if (options.statements)
        await optional(capabilities, "query_digests", async () => {
          const extension = await read(
            "SELECT 1 AS installed FROM pg_extension WHERE extname='pg_stat_statements' LIMIT 1",
            [],
            signal,
          );
          if (!extension.length)
            return [
              {
                name: "query_digests",
                state: "not_configured",
                source: "server",
              },
            ];
          const rows = await read(
            "SELECT SUM(calls) AS calls,SUM(total_exec_time) AS total_exec_time FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())",
            [],
            signal,
          );
          return [
            available(
              "digest_executions_total",
              rows.reduce((sum, row) => sum + (numeric(row.calls) ?? 0), 0),
            ),
            available(
              "digest_execution_ms_total",
              rows.reduce(
                (sum, row) => sum + (numeric(row.total_exec_time) ?? 0),
                0,
              ),
              "ms",
            ),
          ];
        });
      else
        capabilities.push({
          name: "query_digests",
          state: "not_configured",
          source: "server",
        });
      if (options.io)
        await optional(capabilities, "io_statistics", async () => {
          const version = await read(
            "SELECT current_setting('server_version_num')::integer AS version",
            [],
            signal,
          );
          if ((numeric(version[0]?.version) ?? 0) < 160000)
            return [
              { name: "io_statistics", state: "unsupported", source: "server" },
            ];
          const rows = await read(
            "SELECT SUM(reads) AS reads,SUM(writes) AS writes FROM pg_stat_io WHERE backend_type='client backend'",
            [],
            signal,
          );
          return [
            available("server_io_reads_total", rows[0]?.reads),
            available("server_io_writes_total", rows[0]?.writes),
          ];
        });
      else
        capabilities.push({
          name: "io_statistics",
          state: "not_configured",
          source: "server",
        });
    }, options.timeoutMs ?? 2000);
}
export function clickhouseAdapter(
  read: SqlReader,
  options: {
    queryLog?: boolean;
    idleSensitive?: boolean;
    timeoutMs?: number;
  } = {},
) {
  read = guarded(read);
  return async (): Promise<AdapterSnapshot> => {
    if (options.idleSensitive)
      return {
        status: "Unknown",
        reason: "idle_sensitive_not_probed",
        capabilities: [
          { name: "connectivity", state: "not_configured", source: "probe" },
        ],
        durationMs: 0,
      };
    return snapshot(async (signal, capabilities) => {
      await read("SELECT 1 AS connected", [], signal);
      await optional(capabilities, "server_metrics", async () => {
        const rows = await read(
          "SELECT metric,value FROM system.metrics WHERE metric IN ('Query','Merge','TCPConnection','MemoryTracking') LIMIT 10",
          [],
          signal,
        );
        return rows.map((row) =>
          available(
            (
              {
                Query: "active_queries",
                Merge: "active_merges",
                TCPConnection: "connections",
                MemoryTracking: "tracked_memory",
              } as Record<string, string>
            )[String(row.metric)],
            row.value,
            row.metric === "MemoryTracking" ? "bytes" : "count",
          ),
        );
      });
      await optional(capabilities, "asynchronous_metrics", async () => {
        const rows = await read(
          "SELECT metric,value FROM system.asynchronous_metrics WHERE metric IN ('MemoryResident','Uptime','ReplicasMaxAbsoluteDelay') LIMIT 10",
          [],
          signal,
        );
        return rows.map((row) =>
          available(
            (
              {
                MemoryResident: "resident_memory",
                Uptime: "uptime",
                ReplicasMaxAbsoluteDelay: "replication_delay",
              } as Record<string, string>
            )[String(row.metric)],
            row.value,
            row.metric === "MemoryResident" ? "bytes" : "seconds",
          ),
        );
      });
      if (options.queryLog)
        await optional(capabilities, "query_log", async () => {
          const rows = await read(
            "SELECT count() AS executions,sum(query_duration_ms) AS execution_ms,sum(read_bytes) AS read_bytes,countIf(type IN ('ExceptionBeforeStart','ExceptionWhileProcessing')) AS failures FROM system.query_log WHERE event_date=today() AND event_time>=now()-INTERVAL 5 MINUTE AND type IN ('QueryFinish','ExceptionBeforeStart','ExceptionWhileProcessing') SETTINGS max_execution_time=1,max_rows_to_read=100000,max_bytes_to_read=16777216",
            [],
            signal,
          );
          return [
            available("query_window_executions", rows[0]?.executions),
            available("query_window_execution_ms", rows[0]?.execution_ms, "ms"),
            available("query_window_read_bytes", rows[0]?.read_bytes, "bytes"),
            available("query_window_failures", rows[0]?.failures),
          ];
        });
      else
        capabilities.push({
          name: "query_log",
          state: "not_configured",
          source: "server",
        });
    }, options.timeoutMs ?? 2000);
  };
}
export function parseRedisInfo(info: string) {
  const values: Record<string, string> = {};
  // INFO responses must be capped by the driver/probe transport before passing here.
  if (Buffer.byteLength(info) > 262144)
    throw new Error("Redis INFO response limit");
  for (const line of info.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0 && !line.startsWith("#"))
      values[line.slice(0, colon)] = line.slice(colon + 1);
  }
  return values;
}
export function redisAdapter(
  read: RedisReader,
  options: {
    info?: boolean;
    cache?: boolean;
    commandStats?: boolean;
    timeoutMs?: number;
  } = {},
) {
  read = guarded(read);
  return () =>
    snapshot(async (signal, capabilities) => {
      if ((await read("PING", [], signal)) !== "PONG")
        throw new Error("Invalid ping");
      if (options.info)
        await optional(capabilities, "server_statistics", async () => {
          const info = parseRedisInfo(
            await read("INFO", ["clients", "memory", "stats"], signal),
          );
          const output = [
            available("connected_clients", info.connected_clients),
            available("used_memory", info.used_memory, "bytes"),
            available("evictions_total", info.evicted_keys),
          ];
          if (options.cache)
            output.push(
              available("cache_hits_total", info.keyspace_hits),
              available("cache_misses_total", info.keyspace_misses),
            );
          else
            output.push({
              name: "cache_hit_rate",
              state: "unsupported",
              source: "server",
            });
          return output;
        });
      else
        capabilities.push(
          {
            name: "server_statistics",
            state: "not_configured",
            source: "server",
          },
          { name: "cache_hit_rate", state: "unsupported", source: "server" },
        );
      if (options.commandStats)
        await optional(capabilities, "command_statistics", async () => {
          const info = parseRedisInfo(
            await read("INFO", ["commandstats"], signal),
          );
          let calls = 0,
            cpuMs = 0,
            failed = 0;
          for (const value of Object.values(info)) {
            const fields = Object.fromEntries(
              value.split(",").map((item) => item.split("=")),
            );
            calls += numeric(fields.calls) ?? 0;
            cpuMs += (numeric(fields.usec) ?? 0) / 1000;
            failed += numeric(fields.failed_calls) ?? 0;
          }
          return [
            available("commands_total", calls),
            available("command_cpu_ms_total", cpuMs, "ms"),
            available("command_failures_total", failed),
          ];
        });
      else
        capabilities.push({
          name: "command_statistics",
          state: "not_configured",
          source: "server",
        });
      capabilities.push({
        name: "subscriber_readiness",
        state: "unsupported",
        source: "client",
      });
    }, options.timeoutMs ?? 2000);
}
