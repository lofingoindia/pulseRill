// Business load against the orders backend with an exact outcome ledger.
//   node load.mjs   env: BACKEND, REQUESTS (default 400), CONCURRENCY (8), PHASE,
//   RATE (requests per second; 0 = as fast as possible). Latency is measured
//   from when a request is sent; pacing waits are excluded.
// Every request has an expected status; any difference is a business failure.
// Prints one JSON line: per-route counts, mismatches, latency percentiles and
// the backend's own /stats (database truth) after the run.
import { randomUUID } from "node:crypto";
const backend = process.env.BACKEND ?? "http://127.0.0.1:3000";
const total = Number(process.env.REQUESTS ?? 400);
const concurrency = Number(process.env.CONCURRENCY ?? 8);
const rate = Number(process.env.RATE ?? 0);
const created = [];
const ledger = { routes: {}, mismatches: [], latencies: [], transportErrors: 0 };
const kinds = [
  ...Array(50).fill("create"), ...Array(25).fill("read"), ...Array(5).fill("duplicate"),
  ...Array(8).fill("missing"), ...Array(6).fill("invalid"), ...Array(4).fill("fail"), ...Array(2).fill("slow"),
];
let seed = Number(process.env.SEED ?? 1);
const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

async function one(index) {
  let kind = kinds[Math.floor(next() * kinds.length)];
  if ((kind === "read" || kind === "duplicate") && !created.length) kind = "create";
  let method = "GET", path, body, expect, route;
  if (kind === "create") {
    const id = randomUUID();
    method = "POST"; path = "/orders"; route = "/orders"; expect = 201;
    body = { id, item: "item-" + (index % 7), quantity: 1 + (index % 3) };
  } else if (kind === "duplicate") {
    method = "POST"; path = "/orders"; route = "/orders"; expect = 409;
    body = { id: created[Math.floor(next() * created.length)], item: "dup", quantity: 1 };
  } else if (kind === "invalid") {
    method = "POST"; path = "/orders"; route = "/orders"; expect = 422; body = { item: 3 };
  } else if (kind === "read") {
    path = "/orders/" + created[Math.floor(next() * created.length)]; route = "/orders/:id"; expect = 200;
  } else if (kind === "missing") {
    path = "/orders/" + randomUUID(); route = "/orders/:id"; expect = 404;
  } else if (kind === "fail") {
    path = "/fail"; route = "/fail"; expect = 500;
  } else {
    path = "/slow"; route = "/slow"; expect = 200;
  }
  const started = performance.now();
  let status = 0;
  try {
    const response = await fetch(backend + path, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    status = response.status;
    const payload = await response.json();
    if (kind === "create" && status === 201 && payload.id === body.id) created.push(body.id);
    if (kind === "read" && status === 200 && !path.endsWith(payload.id)) status = -1;
  } catch {
    ledger.transportErrors++;
  }
  const elapsed = performance.now() - started;
  if (kind !== "slow") ledger.latencies.push(elapsed);
  const entry = (ledger.routes[route] ??= { requests: 0, byStatus: {} });
  entry.requests++;
  entry.byStatus[status] = (entry.byStatus[status] ?? 0) + 1;
  if (status !== expect && ledger.mismatches.length < 20) ledger.mismatches.push({ kind, path, expect, status });
  if (status !== expect) ledger.mismatchCount = (ledger.mismatchCount ?? 0) + 1;
}

const startedAt = Date.now();
const started = performance.now();
let issued = 0;
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (issued < total) {
    const index = issued++;
    const due = started + (rate ? (index * 1000) / rate : 0);
    if (due > performance.now()) await new Promise((resolve) => setTimeout(resolve, due - performance.now()));
    await one(index);
  }
}));
const wallMs = performance.now() - started;
await new Promise((resolve) => setTimeout(resolve, 500)); // let background fulfilment finish
const stats = await (await fetch(backend + "/stats")).json();
const sorted = ledger.latencies.sort((a, b) => a - b);
const pct = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
console.log(JSON.stringify({
  phase: process.env.PHASE ?? "load",
  startedAt,
  finishedAt: Date.now(),
  requests: total,
  wallMs: Math.round(wallMs),
  rate,
  mismatchCount: ledger.mismatchCount ?? 0,
  mismatches: ledger.mismatches,
  transportErrors: ledger.transportErrors,
  createdOrders: created.length,
  routes: ledger.routes,
  latencyMs: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: sorted.at(-1) },
  stats,
}));
process.exit(ledger.mismatchCount || ledger.transportErrors ? 1 : 0);
