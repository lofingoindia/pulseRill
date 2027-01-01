import { ExpectedError } from "./expected-error.js";

type Params = Record<string, string | number>;
export type Access = "read" | "write" | "migrate";
export class ClickHouseError extends Error {
  readonly invalid: boolean;
  /** The query itself was too expensive; the server is available. */
  readonly limit: boolean;
  /** For the log: a ClickHouse error code, an HTTP status or a network error. */
  readonly reason: string;
  constructor(invalid = false, limit = false, reason = "unexpected_answer") {
    super(invalid ? "invalid_row" : limit ? "query_limit" : "clickhouse_unavailable");
    this.invalid = invalid;
    this.limit = limit;
    this.reason = reason;
  }
}

// HTTP parameters use ClickHouse's Escaped format before percent encoding.
function escaped(value: string | number) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("\t", "\\t")
    .replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\0", "\\0");
}

// JSON.stringify writes a lone surrogate as an escape. ClickHouse refuses it,
// and with it every other row of the batch.
const wellFormed = (json: string) => json.includes("\\ud")
  ? json.replace(/\\(?:\\|ud[89a-f][0-9a-f]{2})/g, escape => escape === "\\\\" ? escape : "\ufffd") : json;

export function clickHouse(access: Access, env = process.env, timeoutMs = access === "migrate" ? 120000 : 4000) {
  const raw = env.HM_CLICKHOUSE_URL;
  if (!raw) throw new ExpectedError("ClickHouse is required. Download the new pulserill.sh and run update first (HM_CLICKHOUSE_URL missing).");
  let endpoint: URL, username: string, password: string;
  try {
    endpoint = new URL(raw);
    const local = ["localhost", "127.0.0.1", "[::1]", "clickhouse"].includes(endpoint.hostname);
    if (endpoint.search || endpoint.hash || !(endpoint.protocol === "https:" || (local && endpoint.protocol === "http:"))) throw Error();
    const prefix = "HM_CLICKHOUSE_" + access.toUpperCase();
    username = env[prefix + "_USER"] || decodeURIComponent(endpoint.username) || "default";
    password = env[prefix + "_PASSWORD"] || decodeURIComponent(endpoint.password);
    endpoint.username = endpoint.password = "";
  } catch {
    throw new ExpectedError("Invalid HM_CLICKHOUSE_URL. Remote connections require HTTPS.");
  }
  const database = env.HM_CLICKHOUSE_DATABASE || "pulserill";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) throw new ExpectedError("Invalid HM_CLICKHOUSE_DATABASE");
  const authorization = "Basic " + Buffer.from(username + ":" + password).toString("base64");
  async function send(sql: string, params: Params, settings: Params, body?: string, timeout = timeoutMs) {
    const url = new URL(endpoint);
    url.searchParams.set("database", database);
    url.searchParams.set("wait_end_of_query", "1");
    for (const [name, value] of Object.entries(settings)) url.searchParams.set(name, String(value));
    for (const [name, value] of Object.entries(params)) url.searchParams.set("param_" + name, escaped(value));
    if (body !== undefined) url.searchParams.set("query", sql);
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(Math.ceil(timeout)),
        headers: { authorization }, body: body ?? sql,
      });
      const code = Number(response.headers.get("X-ClickHouse-Exception-Code"));
      if (response.status !== 200 || code) {
        await response.body?.cancel().catch(() => {});
        // Never expose the response text, URL, credentials or the offending row.
        throw new ClickHouseError(body !== undefined && code > 0 &&
          ![159, 202, 203, 209, 241, 242, 252, 285, 319, 429, 439, 999].includes(code) &&
          (response.status === 400 || [6, 7, 26, 27, 32, 33, 38, 41, 53, 69, 72, 117, 131, 321, 368, 467].includes(code)),
          // TOO_MANY_ROWS, TIMEOUT_EXCEEDED, TOO_SLOW, MEMORY_LIMIT_EXCEEDED,
          // TOO_MANY_BYTES, TOO_MANY_ROWS_OR_BYTES
          body === undefined && [158, 159, 160, 241, 307, 396].includes(code),
          code ? "code_" + code : "http_" + response.status);
      }
      return await response.text();
    } catch (error) {
      if (error instanceof ClickHouseError) throw error;
      const { name, cause } = error as { name?: string; cause?: { code?: unknown } };
      throw new ClickHouseError(false, false, typeof cause?.code === "string" ? cause.code : name);
    }
  }
  return {
    host: endpoint.host,
    async query<T>(sql: string, params: Params = {}, limitMs = access === "migrate" ? 110000 : 3000, settings: Params = {}): Promise<T[]> {
      const result = await send(sql + " FORMAT JSONEachRow", params, {
        max_execution_time: limitMs / 1000,
        max_memory_usage: access === "migrate" ? 4294967296 : 536870912,
        max_rows_to_read: access === "migrate" ? 10000000000 : 300000000,
        max_result_rows: 100000, max_result_bytes: 67108864,
        result_overflow_mode: "throw", read_overflow_mode: "throw",
        output_format_json_quote_64bit_integers: 0, use_query_cache: 0, ...settings,
      }, undefined, limitMs + 1000);
      try {
        return result.trim() ? result.trimEnd().split("\n").map(line => JSON.parse(line) as T) : [];
      } catch { throw new ClickHouseError(); }
    },
    async command(sql: string, params: Params = {}, settings: Params = {}) {
      const result = await send(sql, params, settings);
      if (result.trim()) throw new ClickHouseError();
    },
    async insert(table: "spans" | "metric_rollups" | "events", rows: object[], token: string) {
      const columns = Object.keys(rows[0] ?? {});
      if (!columns.length || columns.some(key => !/^[a-z_][a-z0-9_]*$/.test(key)) || !/^[a-f0-9]{64}$/.test(token))
        throw new ClickHouseError(true);
      const result = await send("INSERT INTO " + table + " (" + columns.join(",") + ") FORMAT JSONEachRow", {}, {
        ...(env.HM_CLICKHOUSE_SHARDS ? { insert_quorum: Number(env.HM_CLICKHOUSE_QUORUM || 1) } : {}),
        async_insert: 1, wait_for_async_insert: 1, async_insert_deduplicate: 1,
        insert_deduplicate: 1, insert_deduplication_token: token,
        // A retry after a failed view must still fill that view.
        deduplicate_blocks_in_dependent_materialized_views: 1,
        input_format_skip_unknown_fields: 0, date_time_input_format: "best_effort",
      }, rows.map(row => wellFormed(JSON.stringify(row))).join("\n") + "\n");
      // Even HTTP 200 can carry an exception after the headers were sent.
      if (result.trim()) throw new ClickHouseError();
    },
  };
}
export type ClickHouse = ReturnType<typeof clickHouse>;
