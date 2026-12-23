import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { once } from "node:events";
import { createHash, timingSafeEqual } from "node:crypto";
import { qualificationRoot } from "../../scripts/qualification-directory.mjs";
export { MonitorClient } from "@pulserill/sdk";

export const validId = (id) =>
  typeof id === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export function settings(options, kind, protocols) {
  if (!/^[a-f0-9]{8}$/.test(options.runId ?? ""))
    throw Error("An explicit eight-hex DEMO_RUN_ID is required");
  if (
    typeof options.apiKey !== "string" ||
    Buffer.byteLength(options.apiKey) < 32
  )
    throw Error("DEMO_API_KEY requires at least 32 bytes");
  if (
    !Number.isSafeInteger(options.port ?? 0) ||
    (options.port ?? 0) < 0 ||
    (options.port ?? 0) > 65535
  )
    throw Error("Invalid demo HTTP port");
  const broker = new URL(options.brokerUrl);
  if (
    !protocols.includes(broker.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(broker.hostname)
  )
    throw Error("Examples require a disposable loopback broker");
  const directory = resolve(
    process.env.PULSERILL_QA_ROOT
      ? qualificationRoot()
      : ".local/monitor-messaging",
    kind + "-" + options.runId,
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return {
    broker,
    directory,
    queueName: "hm-demo-" + kind + "-" + options.runId,
  };
}
export function applicationDatabase(directory) {
  const database = new DatabaseSync(join(directory, "business.sqlite"));
  try {
    const applicationId = database
      .prepare("PRAGMA application_id")
      .get().application_id;
    const tables = database
      .prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='table'")
      .get().count;
    if (applicationId !== 1213021508 && (applicationId !== 0 || tables !== 0))
      throw Error("This file is not owned by the messaging example");
    database.exec(
      "PRAGMA application_id=1213021508; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1500; CREATE TABLE IF NOT EXISTS completed_work(id TEXT PRIMARY KEY,completed_at INTEGER NOT NULL,delay_ms INTEGER NOT NULL)",
    );
    const insert = database.prepare(
      "INSERT OR IGNORE INTO completed_work VALUES(?,?,?)",
    );
    const read = database.prepare(
      "SELECT id,completed_at,delay_ms FROM completed_work WHERE id=?",
    );
    return {
      commit(id, delay = 0) {
        if (!validId(id)) throw Error("Invalid business identifier");
        insert.run(id, Date.now(), delay); // Source-owned idempotency, independent of trace IDs.
        return read.get(id);
      },
      read: (id) => read.get(id),
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
export const databaseOperation = (monitor, work) =>
  monitor
    ? monitor.operation("db.query", "db", async () => work())
    : Promise.resolve().then(work);
const json = (status, data) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error("invalid_input");
  let bytes = 0;
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4096) throw Error("body_bound");
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
export async function httpApplication({
  resource,
  apiKey,
  monitor,
  database,
  enqueue,
  healthy,
  port = 0,
}) {
  const verifier = createHash("sha256")
    .update("Bearer " + apiKey)
    .digest();
  let inFlight = 0;
  const handler = async (request) => {
    const supplied = createHash("sha256")
      .update(request.headers.get("authorization") ?? "")
      .digest();
    if (!timingSafeEqual(verifier, supplied))
      return json(401, { error: "unauthorized" });
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET")
      return json(healthy() ? 200 : 503, {
        accepting: healthy(),
        monitoringConfigured: !!monitor,
      });
    if (request.method === "GET" && url.pathname.startsWith(resource + "/")) {
      const id = url.pathname.slice(resource.length + 1);
      if (!validId(id)) return json(400, { error: "invalid_input" });
      const row = await databaseOperation(monitor, () => database.read(id));
      return json(
        row ? 200 : 404,
        row ? { state: "completed", ...row } : { state: "unobserved" },
      );
    }
    if (request.method !== "POST" || url.pathname !== resource)
      return json(404, { error: "not_found" });
    if (!healthy()) return json(503, { error: "dependency_unavailable" });
    if (inFlight >= 8) return json(503, { error: "source_capacity" });
    inFlight++;
    try {
      const input = await readBody(request);
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        !validId(input.id) ||
        Object.keys(input).some((key) => !["id", "delayMs"].includes(key)) ||
        !Number.isSafeInteger(input.delayMs ?? 0) ||
        (input.delayMs ?? 0) < 0 ||
        (input.delayMs ?? 0) > 10000 ||
        (resource === "/orders" && (input.delayMs ?? 0) !== 0)
      )
        return json(400, { error: "invalid_input" });
      await enqueue(input.id, input.delayMs ?? 0);
      return json(202, { id: input.id, state: "accepted" });
    } catch (error) {
      const code =
        error instanceof SyntaxError || error?.message === "invalid_input"
          ? 400
          : error?.message === "body_bound"
            ? 413
            : 503;
      return json(code, {
        error:
          code === 400
            ? "invalid_input"
            : code === 413
              ? "body_bound"
              : error?.message === "publish_uncertain"
                ? "publish_uncertain"
              : "dependency_unavailable",
      });
    } finally {
      inFlight--;
    }
  };
  const handlers = new Map(
    [resource, resource + "/:id", "/health", "/unmatched"].map((route) => [
      route,
      monitor ? monitor.request(route, handler) : handler,
    ]),
  );
  const server = createServer(
    { maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
    async (request, response) => {
      try {
        const path = new URL(request.url, "http://127.0.0.1").pathname;
        const route =
          path === resource || path === "/health"
            ? path
            : path.startsWith(resource + "/")
              ? resource + "/:id"
              : "/unmatched";
        const webRequest = new Request("http://127.0.0.1" + request.url, {
          method: request.method,
          headers: request.headers,
          ...(request.method === "POST"
            ? { body: Readable.toWeb(request), duplex: "half" }
            : {}),
        });
        const result = await handlers.get(route)(webRequest);
        response.writeHead(result.status, Object.fromEntries(result.headers));
        response.end(await result.text(), () => {
          if (!request.complete) request.destroy();
        });
      } catch {
        if (!response.headersSent)
          response.writeHead(503, { "content-type": "application/json" });
        response.end('{"error":"dependency_unavailable"}');
      }
    },
  );
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port,
    close: () =>
      new Promise((accept, reject) => {
        const timer = setTimeout(() => server.closeAllConnections(), 5000);
        server.close((error) => {
          clearTimeout(timer);
          error ? reject(error) : accept();
        });
        server.closeIdleConnections();
      }),
  };
}
