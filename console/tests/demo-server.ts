// Local design/demo server: a disposable collector + Console with realistic,
// clearly synthetic fixture telemetry. Never point it at a real data directory.
//
//   npm run build && npx tsx tests/demo-server.ts [port]
// Serve another build with PULSERILL_TEST_STATIC_DIR=<dir>.
//
// Writes an authenticated session cookie to .local/demo-session-<port>.json so
// screenshot scripts can open the dashboard without an interactive MFA step.
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { harness } from "./harness.js";
import type { Registration } from "../src/api/types.js";

const port = Number(process.argv[2] ?? 4300);
const origin = `http://127.0.0.1:${port}`;
const monitor = await harness(undefined, { timers: true, origin });
const { store } = monitor;
const minute = 60000;
const durationBuckets = (count: number, centerIndex: number) => {
  const result = Array.from({ length: 13 }, () => 0);
  const center = Math.round(count * 0.6),
    below = Math.round(count * 0.25);
  result[centerIndex] += center;
  result[Math.max(0, centerIndex - 1)] += below;
  result[Math.min(12, centerIndex + 1)] += count - center - below;
  return result;
};

type Source = Partial<Registration> & {
  service: string;
  type: Registration["type"];
  app?: string;
};
const sources: Source[] = [
  {
    service: "web-api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests", "http.errors", "http.duration"],
    labels: {
      route: ["/orders", "/menu", "/checkout"],
      method: ["GET", "POST"],
    },
    dependencies: ["mysql-primary", "redis-cache"],
  },
  {
    service: "checkout-api",
    displayName: "Checkout API",
    type: "api",
    metricNames: ["http.requests", "http.errors", "http.duration"],
    labels: { route: ["/pay", "/refund"], method: ["POST"] },
    dependencies: ["mysql-primary", "order-worker"],
  },
  {
    service: "mysql-primary",
    displayName: "MySQL primary",
    type: "mysql",
    metricNames: ["db.duration", "db.operations", "db.connections"],
    labels: { operation: ["query", "transaction"] },
  },
  {
    service: "redis-cache",
    displayName: "Redis cache",
    type: "redis",
    metricNames: ["redis.commands", "redis.duration", "redis.clients"],
    labels: { operation: ["get", "set"] },
  },
  {
    service: "order-worker",
    displayName: "Order worker",
    type: "worker",
    metricNames: [
      "worker.processed",
      "worker.failed",
      "worker.duration",
      "queue.ready",
    ],
    labels: { engine: ["rabbitmq"], queue: ["orders"], operation: ["run"] },
    queues: [
      {
        engine: "rabbitmq",
        queue: "orders",
        displayName: "Orders queue",
        role: "observer",
        capabilities: ["ready", "oldest_message_age"],
        metrics: ["queue.ready"],
      },
    ],
  },
  {
    service: "menu-service",
    displayName: "Menu service",
    type: "api",
    app: "storefront",
    metricNames: ["http.requests", "http.duration"],
    labels: { route: ["/items"], method: ["GET"] },
  },
];

const credentials = new Map<
  string,
  {
    credential: ReturnType<typeof store.authenticate>;
    boot: string;
    seq: number;
  }
>();
// Register dependencies before their dependents.
const ordered = [...sources].sort(
  (a, b) => (a.dependencies?.length ?? 0) - (b.dependencies?.length ?? 0),
);
for (const source of ordered) {
  const app = source.app ?? "restaurant";
  store.register({
    environment: "production",
    displayName: source.service,
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
    ...source,
    app,
  });
  const { token } = store.issue({
    role: "ingest",
    owner: "demo-fixture",
    service: source.service,
    scopes: [{ app, environment: "production" }],
  });
  credentials.set(source.service, {
    credential: store.authenticate(`Bearer ${token}`),
    boot: randomUUID(),
    seq: 1,
  });
}
const identity = (service: string, start: number, end: number) => {
  const entry = credentials.get(service)!;
  const source = sources.find((value) => value.service === service)!;
  return {
    version: 1 as const,
    app: source.app ?? "restaurant",
    environment: "production",
    service,
    instance: `${service}-1`,
    boot: entry.boot,
    sequence: entry.seq++,
    start,
    end,
  };
};
// Deterministic daily-ish shape with a visible incident window.
const wave = (t: number, base: number, amplitude: number) =>
  Math.max(
    0,
    Math.round(
      base +
        amplitude * Math.sin(t / (47 * minute)) +
        (amplitude / 3) * Math.sin(t / (7 * minute)),
    ),
  );
function minuteMetrics(bucket: number, incident: boolean) {
  const start = bucket,
    end = bucket + minute - 1,
    now = end + 500;
  const send = (service: string, metrics: unknown[]) => {
    const entry = credentials.get(service)!;
    store.ingestMetrics(
      { ...identity(service, start, end), metrics } as never,
      entry.credential as never,
      now,
    );
  };
  const requests = wave(bucket, 220, 90);
  send("web-api", [
    {
      name: "http.requests",
      labels: { route: "/orders", method: "GET" },
      value: requests,
    },
    {
      name: "http.requests",
      labels: { route: "/checkout", method: "POST" },
      value: Math.round(requests / 4),
    },
    {
      name: "http.errors",
      labels: { route: "/orders", method: "GET" },
      value: incident ? Math.round(requests * 0.08) : wave(bucket, 2, 2),
    },
    {
      name: "http.duration",
      labels: { route: "/orders", method: "GET" },
      count: requests,
      sum: requests * (incident ? 310 : 64),
      buckets: durationBuckets(requests, incident ? 6 : 3),
    },
  ]);
  const payments = wave(bucket + 13 * minute, 60, 25);
  send("checkout-api", [
    {
      name: "http.requests",
      labels: { route: "/pay", method: "POST" },
      value: payments,
    },
    {
      name: "http.errors",
      labels: { route: "/pay", method: "POST" },
      value: wave(bucket, 1, 1),
    },
    {
      name: "http.duration",
      labels: { route: "/pay", method: "POST" },
      count: payments,
      sum: payments * 140,
      buckets: durationBuckets(payments, 5),
    },
  ]);
  const queries = wave(bucket, 900, 300);
  send("mysql-primary", [
    { name: "db.operations", labels: { operation: "query" }, value: queries },
    {
      name: "db.duration",
      labels: { operation: "query" },
      count: queries,
      sum: queries * (incident ? 40 : 6),
      buckets: durationBuckets(queries, incident ? 4 : 1),
    },
    { name: "db.connections", labels: {}, value: wave(bucket, 24, 8) },
  ]);
  const commands = wave(bucket, 1500, 500);
  send("redis-cache", [
    { name: "redis.commands", labels: { operation: "get" }, value: commands },
    {
      name: "redis.duration",
      labels: { operation: "get" },
      count: commands,
      sum: commands * 1.4,
      buckets: durationBuckets(commands, 0),
    },
    { name: "redis.clients", labels: {}, value: wave(bucket, 14, 3) },
  ]);
  const processed = wave(bucket, 45, 20);
  send("order-worker", [
    {
      name: "worker.processed",
      labels: { operation: "run" },
      value: processed,
    },
    {
      name: "worker.failed",
      labels: { operation: "run" },
      value: incident ? 6 : 0,
    },
    {
      name: "worker.duration",
      labels: { operation: "run" },
      count: processed,
      sum: processed * 820,
      buckets: durationBuckets(processed, 7),
    },
    {
      name: "queue.ready",
      labels: { engine: "rabbitmq", queue: "orders" },
      value: incident ? 140 : wave(bucket, 12, 8),
    },
  ]);
  const items = wave(bucket, 80, 30);
  send("menu-service", [
    {
      name: "http.requests",
      labels: { route: "/items", method: "GET" },
      value: items,
    },
    {
      name: "http.duration",
      labels: { route: "/items", method: "GET" },
      count: items,
      sum: items * 22,
      buckets: durationBuckets(items, 2),
    },
  ]);
}
function heartbeats(now: number, overrides: Record<string, string> = {}) {
  for (const source of sources) {
    const entry = credentials.get(source.service)!;
    const status = overrides[source.service] ?? "Healthy";
    const start = Math.floor((now - 1) / minute) * minute;
    store.ingestHeartbeat(
      {
        ...identity(source.service, start, now - 1),
        status,
        reason: status === "Healthy" ? "connected" : "unavailable",
        capabilities:
          source.type === "mysql"
            ? [
                {
                  name: "connections",
                  state: "available",
                  source: "server",
                  value: 24,
                  unit: "count",
                },
                {
                  name: "query_digests",
                  state: "permission_denied",
                  source: "server",
                },
              ]
            : [],
        dependencies: [],
      } as never,
      entry.credential as never,
      now,
    );
  }
}
const now = Date.now();
const first = Math.floor((now - 6 * 3600000) / minute) * minute;
const incidentFrom = now - 95 * minute,
  incidentTo = now - 70 * minute;
for (let bucket = first; bucket + minute < now; bucket += minute) {
  const incident = bucket >= incidentFrom && bucket <= incidentTo;
  minuteMetrics(bucket, incident);
  // Heartbeats every minute, as the SDK sends them; the incident window makes
  // checkout-api Down long enough to open (and later resolve) an incident.
  heartbeats(bucket + 30000, incident ? { "checkout-api": "Down" } : {});
  monitor.evaluate(bucket + 30500);
}
// A resolved historical incident and a currently degraded worker.
// Health transitions require consecutive observations (policy streaks).
const observe = (at: number, overrides: Record<string, string> = {}) => {
  for (let index = 0; index < 4; index++) {
    heartbeats(at + index * 15000, overrides);
    monitor.evaluate(at + index * 15000 + 500);
  }
};
observe(Date.now() - 70000, { "order-worker": "Degraded" });

const span = (
  traceId: string,
  spanId: string,
  parentId: string | undefined,
  name: string,
  kind: string,
  offset: number,
  durationMs: number,
  error?: string,
  attributes: Record<string, string> = { route: "/orders", method: "GET" },
) => ({
  traceId,
  spanId,
  ...(parentId ? { parentId } : {}),
  name,
  kind,
  start: Date.now() - 60000 + offset,
  durationMs,
  ...(error ? { error } : {}),
  attributes,
});
const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
store.ingestTraces(
  {
    ...identity(
      "web-api",
      Math.floor((Date.now() - 1) / minute) * minute,
      Date.now() - 1,
    ),
    spans: [
      span(
        trace,
        "00f067aa0ba902b7",
        undefined,
        "http.request",
        "http.request",
        0,
        182,
      ),
      span(
        trace,
        "00f067aa0ba902b8",
        "00f067aa0ba902b7",
        "db.query",
        "db.query",
        12,
        48,
      ),
      span(
        trace,
        "00f067aa0ba902b9",
        "00f067aa0ba902b7",
        "http.client",
        "http.client",
        70,
        96,
      ),
    ],
  } as never,
  credentials.get("web-api")!.credential as never,
);
store.ingestTraces(
  {
    ...identity(
      "order-worker",
      Math.floor((Date.now() - 1) / minute) * minute,
      Date.now() - 1,
    ),
    spans: [
      span(
        "a".repeat(32),
        "b".repeat(16),
        "c".repeat(16),
        "worker.run",
        "worker.run",
        0,
        830,
        "failed",
        {
          operation: "run",
        },
      ),
    ],
  } as never,
  credentials.get("order-worker")!.credential as never,
);
const queueSnapshot = () =>
  store.ingestQueues(
    {
      ...identity(
        "order-worker",
        Math.floor((Date.now() - 1) / minute) * minute,
        Date.now() - 1,
      ),
      queues: [
        {
          engine: "rabbitmq",
          queue: "orders",
          observedAt: Date.now() - 100,
          capabilities: [
            {
              name: "ready",
              state: "available",
              source: "queue",
              value: 18,
              unit: "count",
            },
            {
              name: "oldest_message_age",
              state: "unsupported",
              source: "queue",
            },
          ],
        },
      ],
    } as never,
    credentials.get("order-worker")!.credential as never,
  );
queueSnapshot();

await monitor.app.listen({ host: "127.0.0.1", port });
const { cookie } = await monitor.login();
mkdirSync(".local", { recursive: true });
writeFileSync(
  `.local/demo-session-${port}.json`,
  JSON.stringify({ origin, cookie }, null, 2),
);
console.log(
  `Demo console ready at ${origin} (session in .local/demo-session-${port}.json)`,
);
// Keep the current minute fresh so freshness/live indicators stay realistic.
setInterval(() => {
  try {
    const bucket = Math.floor(Date.now() / minute) * minute - minute;
    minuteMetrics(bucket, false);
  } catch {
    // Duplicate interval for the same minute: ignored.
  }
  heartbeats(Date.now(), { "order-worker": "Degraded" });
  queueSnapshot();
  monitor.evaluate();
  monitor.publish();
}, 30000);
const stop = async () => {
  await monitor.cleanup();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
