// One arm of the T6v2 duet: a small HTTP API backed by an in-process SQLite
// database. The baseline arm runs the exact same handlers without the SDK;
// the treatment arm wraps routes with `request()`, every query with
// `beginOperation()` (the leaf-adapter path real integrations use) and the
// outbound call with `span()`. Started by run.mjs, pinned to one core.
//
// Profiles: `disabled` (no instrumentation), `metrics` and `tracing`
// (PulseRill), `otel-metrics` (the OpenTelemetry metrics SDK doing the same
// per-query and per-request recording; PulseRill is not constructed).
// With `dbPort` set (the real-I/O cases), every query first makes
// a loopback round trip to a database process through a 4-connection pool.
//
// Configuration comes as JSON in BENCH_ARM (see run.mjs). The service prints
// one JSON line `{ "port": ..., "effectiveSampleRate": ... }` when ready.
import { createServer, Agent, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import Database from "better-sqlite3";
import { MonitorClient } from "../../sdk/dist/index.js";

const config = JSON.parse(process.env.BENCH_ARM ?? "{}");
const workload = config.workload;

// ---- database: deterministic seed, prepared statements ----------------------
const db = new Database(":memory:");
db.pragma("journal_mode = MEMORY");
db.exec(`
  CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, name TEXT NOT NULL,
    price_cents INTEGER NOT NULL, stock INTEGER NOT NULL, category INTEGER NOT NULL);
  CREATE INDEX products_category ON products (category, id);
  CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INTEGER NOT NULL,
    total_cents INTEGER NOT NULL, status TEXT NOT NULL);
  CREATE TABLE order_items (order_id INTEGER NOT NULL, line INTEGER NOT NULL,
    product_id INTEGER NOT NULL, quantity INTEGER NOT NULL, price_cents INTEGER NOT NULL,
    PRIMARY KEY (order_id, line));
`);
const seed = db.prepare(
  "INSERT INTO products VALUES (?, ?, ?, ?, ?, ?)",
);
db.transaction(() => {
  for (let id = 1; id <= workload.seedRows; id++)
    seed.run(
      id,
      `SKU-${id.toString(36).padStart(6, "0")}`,
      `Product ${id}`,
      100 + ((id * 7919) % 90000),
      1000000,
      id % 50,
    );
})();
const statements = {
  productById: db.prepare("SELECT * FROM products WHERE id = ?"),
  productsByCategory: db.prepare(
    "SELECT id, name, price_cents FROM products WHERE category = ? AND id > ? ORDER BY id LIMIT 20",
  ),
  countCategory: db.prepare(
    "SELECT COUNT(*) AS n FROM products WHERE category = ?",
  ),
  insertOrder: db.prepare(
    "INSERT OR REPLACE INTO orders VALUES (?, ?, 0, 'pending')",
  ),
  insertItem: db.prepare(
    "INSERT OR REPLACE INTO order_items VALUES (?, ?, ?, ?, ?)",
  ),
  decrementStock: db.prepare(
    "UPDATE products SET stock = stock - ? WHERE id = ?",
  ),
  settleOrder: db.prepare(
    "UPDATE orders SET total_cents = ?, status = 'placed' WHERE id = ?",
  ),
};

// An async driver surface over the synchronous engine: each query settles a
// promise, like a pooled network driver's API (without the network).
let driver = {
  get: (statement, ...params) => Promise.resolve(statement.get(...params)),
  all: (statement, ...params) => Promise.resolve(statement.all(...params)),
  run: (statement, ...params) => Promise.resolve(statement.run(...params)),
};

// Real I/O (the diagnose-io.mjs design): each query first sends an
// 8-byte frame to the database process and waits for its echo, through a
// 4-connection pool with FIFO waiters and one outstanding query per
// connection, then runs its statement. Identical in both arms.
if (config.dbPort) {
  const idle = [];
  const waiters = [];
  const release = (connection) => {
    const next = waiters.shift();
    if (next) next(connection);
    else idle.push(connection);
  };
  for (let i = 0; i < config.dbConnections; i++) {
    const socket = connect(config.dbPort, "127.0.0.1");
    socket.setNoDelay(true);
    const connection = { socket, pending: null };
    socket.on("data", () => {
      const done = connection.pending;
      connection.pending = null;
      release(connection);
      done();
    });
    await once(socket, "connect");
    idle.push(connection);
  }
  const frame = Buffer.alloc(8);
  const roundTrip = async () => {
    const connection = idle.length
      ? idle.pop()
      : await new Promise((resolve) => waiters.push(resolve));
    await new Promise((resolve) => {
      connection.pending = resolve;
      connection.socket.write(frame);
    });
  };
  driver = {
    get: async (statement, ...params) => {
      await roundTrip();
      return statement.get(...params);
    },
    all: async (statement, ...params) => {
      await roundTrip();
      return statement.all(...params);
    },
    run: async (statement, ...params) => {
      await roundTrip();
      return statement.run(...params);
    },
  };
}

// ---- monitoring -------------------------------------------------------------
let monitor = null;
let effectiveSampleRate = null;
if (config.profile === "metrics" || config.profile === "tracing") {
  const options = {
    endpoint: config.endpoint,
    token: config.token,
    app: config.app,
    environment: config.environment,
    service: config.service,
    instance: config.instance,
    runtimeMetrics: config.runtimeMetrics,
    // prereg sdk.flushMs (60000): the periodic export never fires inside a
    // process pair, so the harness's /__bench/flush is its one export.
    flushMs: config.flushMs,
    // prereg sdk.maxTracesPerSecond (Infinity): the root cap stays off so
    // tracing cases measure every sampled root and tracing-stress's span
    // accounting has no capped roots to explain.
    maxTracesPerSecond: Infinity,
  };
  const wanted = config.profile === "tracing" ? config.tracingSampleRate : 0;
  // Pre-registered fallback: if the SDK refuses the wanted rate, use the
  // highest it accepts and record it.
  for (const rate of [wanted, 0.5, 0.25, 0.1, 0.05, 0.01].filter(
    (rate) => rate <= wanted,
  )) {
    try {
      monitor = new MonitorClient({ ...options, sampleRate: rate });
      effectiveSampleRate = rate;
      break;
    } catch (error) {
      if (!/sampl|diagnostic bound/i.test(String(error?.message))) throw error;
    }
  }
  if (!monitor) throw new Error("SDK accepted no sample rate");
} else if (config.profile !== "disabled" && config.profile !== "otel-metrics")
  throw new Error(`unknown profile ${config.profile}`);

// OpenTelemetry comparator: pure OTel metrics, PulseRill not constructed. The
// exporter discards in-process; pairs end before its 60 s interval, so it never
// exports in a measured round (PulseRill exports once per pair).
let otel = null;
if (config.profile === "otel-metrics") {
  const { AggregationTemporality, MeterProvider, PeriodicExportingMetricReader } =
    await import("@opentelemetry/sdk-metrics");
  const exporter = {
    export: (_metrics, done) => done({ code: 0 }),
    forceFlush: async () => {},
    shutdown: async () => {},
    selectAggregationTemporality: () => AggregationTemporality.DELTA,
  };
  const provider = new MeterProvider({
    readers: [
      new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: config.otelExportIntervalMillis,
      }),
    ],
  });
  const meter = provider.getMeter("t6v2-bench");
  otel = {
    provider,
    db: meter.createHistogram("db.client.operation.duration", { unit: "s" }),
    http: meter.createHistogram("http.server.request.duration", { unit: "s" }),
  };
}
const dbAttributes = { "db.system.name": "sqlite", "db.operation.name": "query" };
const failureType = (failure) => failure?.name ?? "Error";

/** The leaf adapter, exactly the documented `beginOperation` pattern. */
function observe(call) {
  if (otel)
    // The same leaf pattern with OpenTelemetry: start before the call, record
    // in the settled callbacks, error.type on failure.
    return (statement, ...params) => {
      const started = performance.now();
      try {
        const pending = call(statement, ...params);
        void pending.then(
          () => otel.db.record((performance.now() - started) / 1000, dbAttributes),
          (failure) =>
            otel.db.record((performance.now() - started) / 1000, {
              ...dbAttributes,
              "error.type": failureType(failure),
            }),
        );
        return pending;
      } catch (failure) {
        otel.db.record((performance.now() - started) / 1000, {
          ...dbAttributes,
          "error.type": failureType(failure),
        });
        throw failure;
      }
    };
  if (!monitor) return call;
  return (statement, ...params) => {
    const complete = monitor.beginOperation("db.query", "db");
    try {
      const pending = call(statement, ...params);
      void pending.then(
        () => complete("success"),
        (failure) => complete("failed", failure),
      );
      return pending;
    } catch (failure) {
      complete("failed", failure);
      throw failure;
    }
  };
}
const q = {
  get: observe(driver.get),
  all: observe(driver.all),
  run: observe(driver.run),
};

const dependencyAgent = new Agent({ keepAlive: true, maxSockets: 8 });
function callDependency(path) {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      `${config.dependencyUrl}${path}`,
      { agent: dependencyAgent },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          if (response.statusCode !== 200)
            reject(new Error(`dependency ${response.statusCode}`));
          else resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        });
        response.on("error", reject);
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}
const outbound = monitor
  ? (path) =>
      monitor.span("http.client", "client", () => callDependency(path))
  : callDependency;

// ---- handlers (Web API Request -> Response, identical in both arms) --------
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
const idFrom = (request) => {
  const id = Number(new URL(request.url).searchParams.get("id"));
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("bad id");
  return ((id - 1) % (workload.seedRows - 40)) + 1;
};

async function readHandler(request) {
  const id = idFrom(request);
  const products = [];
  const pointReads = workload.readQueries - 2;
  for (let i = 0; i < pointReads; i++)
    products.push(await q.get(statements.productById, id + i));
  const category = products[0].category;
  const related = await q.all(statements.productsByCategory, category, id);
  const { n } = await q.get(statements.countCategory, category);
  return json({ products, related, categorySize: n });
}

let nextOrder = 0;
async function writeHandler(request) {
  const body = await request.json();
  if (!Array.isArray(body.items) || body.items.length !== 20)
    return json({ error: "items" }, 400);
  // Bounded key space so the database does not grow during a run.
  const orderId = (nextOrder++ % 50000) + 1;
  await q.run(statements.insertOrder, orderId, body.customer);
  let total = 0;
  // 20 inserts + 20 updates + 8 reads + 2 order statements = 50 queries.
  for (let line = 0; line < body.items.length; line++) {
    const item = body.items[line];
    await q.run(
      statements.insertItem,
      orderId,
      line,
      item.product,
      item.quantity,
      item.price,
    );
    await q.run(statements.decrementStock, item.quantity, item.product);
    total += item.quantity * item.price;
  }
  const checked = [];
  for (let i = 0; i < workload.writeQueries - 42; i++)
    checked.push(await q.get(statements.productById, body.items[i].product));
  await q.run(statements.settleOrder, total, orderId);
  return json({ orderId, total, checked: checked.length }, 201);
}

async function outboundHandler(request) {
  const id = idFrom(request);
  const product = await q.get(statements.productById, id);
  const quote = await outbound(`/quote?sku=${product.sku}`);
  const { n } = await q.get(statements.countCategory, product.category);
  return json({ product, quote, categorySize: n });
}

const routes = {
  "/read": { name: "read", handler: readHandler },
  "/write": { name: "write", handler: writeHandler },
  "/outbound": { name: "outbound", handler: outboundHandler },
};
/** OpenTelemetry request wrapper: one http.server.request.duration record per request. */
function otelRequest(route, handler) {
  return async (request) => {
    const started = performance.now();
    const attributes = { "http.route": route, "http.request.method": request.method };
    try {
      const response = await handler(request);
      otel.http.record((performance.now() - started) / 1000, {
        ...attributes,
        "http.response.status_code": response.status,
      });
      return response;
    } catch (failure) {
      otel.http.record((performance.now() - started) / 1000, {
        ...attributes,
        "error.type": failureType(failure),
      });
      throw failure;
    }
  };
}
const served = Object.fromEntries(
  Object.entries(routes).map(([path, route]) => [
    path,
    monitor
      ? monitor.request(`/${route.name}`, route.handler)
      : otel
        ? otelRequest(`/${route.name}`, route.handler)
        : route.handler,
  ]),
);

// ---- diagnostics (off unless BENCH_LOOP_DELAY=1; must be equal in both arms)
const loopDelay =
  process.env.BENCH_LOOP_DELAY === "1"
    ? monitorEventLoopDelay({ resolution: 10 })
    : null;
loopDelay?.enable();

// ---- HTTP server --------------------------------------------------------------
const readBody = (incoming) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", () => resolve(Buffer.concat(chunks)));
    incoming.on("error", reject);
  });

const server = createServer(async (incoming, outgoing) => {
  try {
    const path = incoming.url.split("?", 1)[0];
    if (path === "/__bench/usage") {
      const cpu = process.cpuUsage();
      const usage = {
        cpuUs: cpu.user + cpu.system,
        rssBytes: process.memoryUsage().rss,
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
      };
      if (loopDelay) {
        usage.loopDelayP99Ms = loopDelay.percentile(99) / 1e6;
        usage.loopDelayMaxMs = loopDelay.max / 1e6;
        loopDelay.reset();
      }
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(JSON.stringify(usage));
      return;
    }
    if (path === "/__bench/flush") {
      // Not awaited: an export runs in the background, as the periodic one does.
      if (monitor) void monitor.flush().catch(() => {});
      outgoing.writeHead(204).end();
      return;
    }
    if (path === "/__bench/shutdown") {
      let sdk = null;
      let sampling = null;
      if (monitor) {
        await monitor.shutdown();
        sdk = monitor.stats();
        sampling = monitor.samplingSnapshot();
      }
      if (otel) await otel.provider.shutdown();
      // Peak resident memory of the whole process life (getrusage), shutdown included.
      const maxRssBytes = process.resourceUsage().maxRSS * 1024;
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ sdk, sampling, effectiveSampleRate, maxRssBytes }), () => {
        server.close();
        setImmediate(() => process.exit(0));
      });
      return;
    }
    const handler = served[path];
    if (!handler) {
      outgoing.writeHead(404).end();
      return;
    }
    const body =
      incoming.method === "POST" ? await readBody(incoming) : undefined;
    const request = new Request(`http://bench.local${incoming.url}`, {
      method: incoming.method,
      body,
      headers: body ? { "content-type": "application/json" } : undefined,
    });
    const response = await handler(request);
    const text = await response.text();
    outgoing.writeHead(response.status, {
      "content-type": "application/json",
    });
    outgoing.end(text);
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});
server.keepAliveTimeout = 60000;
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(
    JSON.stringify({ port: server.address().port, effectiveSampleRate }) +
      "\n",
  );
});
