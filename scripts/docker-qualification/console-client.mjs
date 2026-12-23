// Drives the real Console API through Caddy over HTTPS, as a browser would.
//   node console-client.mjs enroll|check   env: BASE, PW, STATE, APP, ENVIRONMENT
// Prints one JSON line. Never prints the password, TOTP secret or cookies.
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const { BASE: base, PW: password, STATE: state, APP: app, ENVIRONMENT: environment } = process.env;
const mode = process.argv[2];
const b32 = (s) => {
  let bits = "";
  for (const c of s) bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0");
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
};
const totp = (secret, step) => {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(step));
  const m = createHmac("sha1", b32(secret)).update(c).digest();
  const o = m.at(-1) & 15;
  return ((m.readUInt32BE(o) & 0x7fffffff) % 1e6).toString().padStart(6, "0");
};
const call = async (method, path, cookie, csrf, body) => {
  const r = await fetch(base + path, {
    method,
    headers: {
      origin: base,
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { "x-csrf-token": csrf } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = r.headers.get("set-cookie");
  const text = await r.text();
  return { status: r.status, cookie: set ? set.split(";")[0] : cookie, json: text.startsWith("{") ? JSON.parse(text) : null };
};
const out = {};
const login = await call("POST", "/console/auth/login", null, null, { username: "owner", password });
out.password = login.status;
const denied = await call("GET", "/console/api/catalog", login.cookie);
out.beforeMfa = denied.status;
let verified;
if (mode === "enroll") {
  const e = await call("POST", "/console/auth/enrollment", login.cookie, login.json?.csrf, {});
  writeFileSync(state, e.json.secret, { mode: 0o600 });
  const step = Math.floor(Date.now() / 30000);
  verified = await call("POST", "/console/auth/verify", login.cookie, login.json?.csrf, { code: totp(e.json.secret, step) });
  writeFileSync(state + ".step", String(step));
  out.recoveryCodes = verified.json?.recoveryCodes?.length ?? 0;
} else {
  // A TOTP code is accepted once; wait for a time step not used before.
  const secret = readFileSync(state, "utf8");
  let last = -1;
  try { last = Number(readFileSync(state + ".step", "utf8")); } catch {}
  while (Math.floor(Date.now() / 30000) <= last) await new Promise((r) => setTimeout(r, 1000));
  const step = Math.floor(Date.now() / 30000);
  verified = await call("POST", "/console/auth/verify", login.cookie, login.json?.csrf, { code: totp(secret, step) });
  writeFileSync(state + ".step", String(step));
}
out.mfa = verified.status;
if (mode === "telemetry") {
  // What an operator sees: per-route request metrics, operations, traces with
  // their span tree, and service status, all through the Console API.
  // Metric buckets are keyed by their minute start and ranges are [from, to):
  // align SINCE down to its minute so the run's first bucket is included.
  const since = Math.floor(Number(process.env.SINCE ?? Date.now() - 3600000) / 60000) * 60000;
  const range = { from: String(since), to: String(Date.now()) };
  const service = process.env.SERVICE ?? "api";
  const scope = process.env.INSTANCE ? { instance: process.env.INSTANCE } : {};
  const metric = async (name, aggregate) => {
    const q = new URLSearchParams({ app, environment, service, metric: name, ...scope, ...(aggregate ? { aggregate } : {}), ...range });
    const r = await call("GET", "/console/api/metrics?" + q, verified.cookie);
    return { status: r.status, error: r.json?.error, data: r.json?.data };
  };
  out.metrics = {};
  for (const name of ["http.requests", "http.errors", "http.duration", "db.operations", "worker.processed", "worker.failed"])
    out.metrics[name] = { total: await metric(name, "1"), byRoute: await metric(name, "route") };
  out.metrics["process.rss"] = { series: await metric("process.rss") }; // gauges are not aggregated
  const list = await call("GET", "/console/api/traces?" + new URLSearchParams({ app, environment, service, limit: "100", ...scope, ...range }), verified.cookie);
  out.traces = { status: list.status, error: list.json?.error, items: list.json?.data ?? [] };
  out.traceDetails = [];
  for (const item of out.traces.items.slice(0, 20)) {
    const detail = await call("GET", `/console/api/traces/${item.id}?` + new URLSearchParams({ app, environment }), verified.cookie);
    out.traceDetails.push({ status: detail.status, data: detail.json?.data });
  }
  const services = await call("GET", "/console/api/services?" + new URLSearchParams({ app, environment }), verified.cookie);
  out.services = { status: services.status, data: services.json?.data };
  console.log(JSON.stringify(out));
  process.exit(0);
}
const catalog = await call("GET", "/console/api/catalog", verified.cookie);
out.catalog = catalog.status;
out.apps = (catalog.json?.data?.apps ?? catalog.json?.data ?? []).map?.((a) => a.app ?? a.id ?? a.name).filter(Boolean);
const q = new URLSearchParams({ app, environment, service: "api", metric: "http.requests", aggregate: "1", from: String(Date.now() - 6 * 3600000), to: String(Date.now()) });
const metrics = await call("GET", "/console/api/metrics?" + q, verified.cookie);
out.metrics = metrics.status;
out.requestsTotal = (metrics.json?.data?.points ?? []).reduce((sum, p) => sum + (p.value ?? 0), 0);
const ac = new AbortController();
const t0 = Date.now();
const sse = await fetch(base + `/console/stream?app=${app}&environment=${environment}`, { headers: { origin: base, cookie: verified.cookie }, signal: ac.signal });
const reader = sse.body.getReader();
const first = new TextDecoder().decode((await reader.read()).value);
out.sse = sse.status;
out.sseFirstEventMs = Date.now() - t0;
out.sseFirstEvent = first.split("\n")[0];
ac.abort();
console.log(JSON.stringify(out));
