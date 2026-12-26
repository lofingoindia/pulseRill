// A small orders API: node:http, node:sqlite and an in-process fulfilment job.
// Monitoring is optional: without MONITOR_URL it runs with no SDK at all, which
// is the baseline for overhead measurements. Monitoring must never change a
// response: every SDK call below only wraps business work it does not own.
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const port = Number(process.env.PORT ?? 3000);
const db = new DatabaseSync(process.env.ORDERS_DB ?? ":memory:");
db.exec(`PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, item TEXT NOT NULL,
    quantity INTEGER NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL)`);
const insert = db.prepare("INSERT INTO orders VALUES (?, ?, ?, 'pending', ?)");
const select = db.prepare("SELECT id, item, quantity, status FROM orders WHERE id = ?");
const fulfil = db.prepare("UPDATE orders SET status = 'fulfilled' WHERE id = ? AND status = 'pending'");
const counts = db.prepare("SELECT status, COUNT(*) AS n FROM orders GROUP BY status");

let monitor;
if (process.env.MONITOR_URL) {
  const { MonitorClient } = await import("@pulserill/sdk");
  monitor = new MonitorClient({
    endpoint: process.env.MONITOR_URL,
    token: process.env.MONITOR_INGEST_TOKEN,
    app: process.env.MONITOR_APP ?? "shop",
    environment: process.env.MONITOR_ENVIRONMENT ?? "production",
    service: "orders-api",
    instance: process.env.INSTANCE ?? "orders-1",
    sampleRate: Number(process.env.MONITOR_SAMPLE_RATE ?? 0.1),
    runtimeMetrics: process.env.MONITOR_RUNTIME_METRICS !== "0",
    ...(process.env.MONITOR_MAX_PENDING ? { maxPending: Number(process.env.MONITOR_MAX_PENDING) } : {}),
  });
  const report = () => monitor.heartbeat("Healthy", "process_alive");
  report();
  setInterval(report, 60000).unref();
}

// Business operations, optionally observed.
const query = (name, work) => (monitor ? monitor.operation("db.query", "db", async () => work(), { operation: name }) : Promise.resolve().then(work));
const job = (name, work) => (monitor ? monitor.operation("worker.run", "worker", work, { operation: name }) : work());
const route = (name, handler) => (monitor ? monitor.request(name, handler) : handler);

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let jobsFailed = 0;
function scheduleFulfilment(id) {
  // Background work after the response, like a queue consumer.
  setTimeout(() => {
    job("orders.fulfil", async () => {
      await sleep(5);
      fulfil.run(id);
    }).catch(() => jobsFailed++);
  }, 10);
}

const routes = [
  ["POST", /^\/orders$/, route("/orders", async (request) => {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.item !== "string" || !Number.isInteger(body.quantity) || body.quantity < 1)
      return json(422, { error: "invalid_order" });
    if (body.id !== undefined && !(typeof body.id === "string" && /^[0-9a-f-]{36}$/.test(body.id)))
      return json(422, { error: "invalid_order" });
    const id = body.id ?? randomUUID();
    try {
      await query("orders.insert", () => insert.run(id, body.item, body.quantity, Date.now()));
    } catch (error) {
      if (String(error?.message).includes("UNIQUE")) return json(409, { error: "duplicate_order", id });
      throw error;
    }
    scheduleFulfilment(id);
    return json(201, { id, status: "pending" });
  })],
  ["GET", /^\/orders\/([0-9a-f-]{36})$/, route("/orders/:id", async (request) => {
    const id = new URL(request.url).pathname.split("/").pop();
    const order = await query("orders.select", () => select.get(id));
    return order ? json(200, order) : json(404, { error: "not_found" });
  })],
  ["GET", /^\/slow$/, route("/slow", async () => {
    await sleep(200);
    return json(200, { ok: true });
  })],
  ["GET", /^\/fail$/, route("/fail", async () => {
    throw new Error("simulated business failure");
  })],
  ["GET", /^\/stats$/, async () => json(200, {
    orders: Object.fromEntries(counts.all().map((row) => [row.status, row.n])),
    jobsFailed,
    monitoring: monitor ? monitor.stats() : null,
  })],
];

const server = createServer(async (req, res) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) {
      res.writeHead(413, { "content-type": "application/json", connection: "close" });
      res.end('{"error":"body_too_large"}');
      req.destroy();
      return;
    }
    chunks.push(chunk);
  }
  const url = `http://${req.headers.host ?? "localhost"}${req.url}`;
  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
  });
  let response;
  try {
    const path = new URL(url).pathname;
    const match = routes.find(([method, pattern]) => method === req.method && pattern.test(path));
    response = match ? await match[2](request) : json(404, { error: "not_found" });
  } catch {
    response = json(500, { error: "internal_error" });
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
});
server.keepAliveTimeout = 5000;
server.listen(port, () => process.stdout.write(`orders-backend listening on ${port} (monitoring ${monitor ? "on" : "off"})\n`));

let stopping;
async function shutdown() {
  stopping ??= (async () => {
    await new Promise((resolve) => server.close(resolve));
    if (monitor) {
      await monitor.shutdown();
      const { shutdown, dropped, flushFailures, quotaThrottledPackets } = monitor.stats();
      process.stdout.write(`monitoring shutdown ${JSON.stringify({ ...shutdown, dropped, flushFailures, quotaThrottledPackets })}\n`);
    }
    db.close();
  })();
  await stopping;
}
process.once("SIGTERM", () => shutdown().finally(() => process.exit(0)));
process.once("SIGINT", () => shutdown().finally(() => process.exit(0)));
