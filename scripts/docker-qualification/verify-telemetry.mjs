// Compares what the Console shows with what the backend actually did.
//   node verify-telemetry.mjs TELEMETRY_JSON LEDGER_JSON [LEDGER_JSON...] [--allow-loss]
// Exact by default. With --allow-loss (telemetry dropped by design during an
// outage), the last ledger is the minimum and the sum of all is the maximum.
// Exits non-zero on any mismatch; prints the checks it made.
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const allowLoss = args.includes("--allow-loss");
const [telemetryFile, ...ledgerFiles] = args.filter((arg) => arg !== "--allow-loss");
const t = JSON.parse(readFileSync(telemetryFile, "utf8"));
const ledgers = ledgerFiles.map((file) => JSON.parse(readFileSync(file, "utf8")));
const failures = [];
const expect = (name, ok, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " " + JSON.stringify(detail) : ""}`);
  if (!ok) failures.push(name);
};
const sum = (points = []) => points.reduce((total, point) => total + (point.value ?? point.count ?? 0), 0);
const byRoute = (metric) => {
  const out = {};
  for (const point of t.metrics?.[metric]?.byRoute?.data?.points ?? [])
    out[point.route ?? point.labels?.route ?? "?"] = (out[point.route ?? point.labels?.route ?? "?"] ?? 0) + (point.value ?? 0);
  return out;
};

const want = {}, wantErrors = {}, least = {};
let created = 0;
for (const [route, entry] of Object.entries(ledgers.at(-1).routes)) least[route] = entry.requests;
for (const ledger of ledgers) {
  created += ledger.createdOrders;
  for (const [route, entry] of Object.entries(ledger.routes)) {
    want[route] = (want[route] ?? 0) + entry.requests;
    wantErrors[route] = (wantErrors[route] ?? 0) + Object.entries(entry.byStatus).filter(([status]) => Number(status) >= 500).reduce((n, [, c]) => n + c, 0);
  }
}
expect("Console metrics readable", t.metrics?.["http.requests"]?.total?.status === 200, t.metrics?.["http.requests"]?.total?.status);
const requests = byRoute("http.requests");
const errors = byRoute("http.errors");
const processed = sum(t.metrics?.["worker.processed"]?.total?.data?.points);
if (!allowLoss) {
  expect("http.requests per route equals the business ledger", JSON.stringify(Object.fromEntries(Object.entries(want).sort())) === JSON.stringify(Object.fromEntries(Object.entries(requests).sort())), { want, shown: requests });
  for (const [route, count] of Object.entries(wantErrors))
    expect(`http.errors for ${route} equals 5xx responses`, (errors[route] ?? 0) === count, { want: count, shown: errors[route] ?? 0 });
  expect("worker.processed equals fulfilled orders", processed === created, { want: created, shown: processed });
} else {
  expect("http.requests per route between the recovered run and everything sent", Object.keys(want).every((route) => (requests[route] ?? 0) >= (least[route] ?? 0) && (requests[route] ?? 0) <= want[route]) && Object.keys(requests).every((route) => route in want), { least, most: want, shown: requests });
  const leastErrors = Object.entries(ledgers.at(-1).routes["/fail"]?.byStatus ?? {}).filter(([s]) => Number(s) >= 500).reduce((n, [, c]) => n + c, 0);
  expect("http.errors for /fail within bounds", (errors["/fail"] ?? 0) >= leastErrors && (errors["/fail"] ?? 0) <= (wantErrors["/fail"] ?? 0), { least: leastErrors, most: wantErrors["/fail"], shown: errors["/fail"] ?? 0 });
  expect("worker.processed within bounds", processed >= ledgers.at(-1).createdOrders && processed <= created, { least: ledgers.at(-1).createdOrders, most: created, shown: processed });
}
expect("db.operations recorded", sum(t.metrics?.["db.operations"]?.total?.data?.points) > 0, sum(t.metrics?.["db.operations"]?.total?.data?.points));
const rss = t.metrics?.["process.rss"]?.series?.data?.points ?? [];
expect("process.rss reported by runtime metrics", rss.length > 0 && rss.every((point) => point.value > 1048576), { points: rss.length, last: rss.at(-1)?.value });

expect("traces listed", t.traces?.status === 200 && t.traces.items.length > 0, { status: t.traces?.status, count: t.traces?.items?.length });
const spans = t.traceDetails.flatMap((detail) => detail.data?.spans ?? []);
const roots = spans.filter((span) => span.kind === "server" && !span.parent);
expect("server root spans present", roots.length > 0, roots.length);
const children = spans.filter((span) => span.kind === "database" && roots.some((root) => root.trace === span.trace && root.id === span.parent));
expect("database spans are children of their request span", children.length > 0, children.length);
const window = [Math.min(...ledgers.map((l) => l.startedAt)) - 60000, Math.max(...ledgers.map((l) => l.finishedAt)) + 60000];
expect("span timestamps fall inside the business run", spans.every((span) => span.start >= window[0] && span.start <= window[1]), window);
const failed = t.traces.items.filter((item) => item.errors > 0);
expect("failed requests appear as error traces", wantErrors["/fail"] ? failed.length > 0 : true, failed.length);
expect("spans attributed to the orders-api service", spans.every((span) => span.service === "orders-api"));
const service = (t.services?.data ?? []).find?.((s) => s.service === "orders-api");
expect("orders-api service evaluated Healthy from its heartbeat", service?.candidate === "Healthy" && service?.reason === "process_alive", { status: service?.status, candidate: service?.candidate, reason: service?.reason });
if (!allowLoss) {
  const sent = Object.values(want).reduce((n, c) => n + c, 0);
  expect("service request signal equals the ledger", service?.signals?.requests === sent, { want: sent, shown: service?.signals?.requests });
}

process.exit(failures.length ? 1 : 0);
