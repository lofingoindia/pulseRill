// Sends metrics, events and traces without pause and keeps a ledger of what was
// acknowledged, then compares it with what ClickHouse holds.
//   node ledger.mjs send    until SIGTERM; env: ENDPOINT, TOKEN, APP, ENVIRONMENT
//   node ledger.mjs verify  in the PulseRill container's environment
// A packet is sent again, byte for byte, until it is acknowledged. One answer in
// ten is thrown away, or never waited for, and its packet sent again.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const file = "/state/ledger.json";
if (process.argv[2] === "send") {
  const { ENDPOINT: endpoint, TOKEN: token, APP: app, ENVIRONMENT: environment } = process.env;
  const ledger = { metrics: { sent: 0, acked: 0 }, events: { sent: 0, acked: [] }, spans: { sent: 0, acked: [], ms: 0 }, answers: {}, repeated: 0, refused: [] };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const boot = randomUUID();
  let stopped = false, sequence = 0, event = 0;
  process.on("SIGTERM", () => { stopped = true; });

  async function once(path, body, timeout = 10000) {
    let status = "no answer", text = "", wait = 1;
    try {
      const response = await fetch(endpoint + path, { method: "POST", body, signal: AbortSignal.timeout(timeout),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" } });
      text = await response.text();
      status = response.status;
      wait = Number(response.headers.get("retry-after") ?? 1);
    } catch { /* the connection ended, or the answer came too late */ }
    const key = `${path} ${status}`;
    ledger.answers[key] = (ledger.answers[key] ?? 0) + 1;
    return { status, text, wait };
  }
  // True once stored. Anything but a temporary error is a failure of the test.
  async function deliver(path, packet) {
    const body = JSON.stringify(packet), luck = Math.random();
    if (luck < 0.1) {
      ledger.repeated++;
      await once(path, body, luck < 0.05 ? undefined : 1 + luck * 400);
    }
    for (;;) {
      const { status, text, wait } = await once(path, body);
      if (status === 200 || status === 202) {
        const rejected = Number(JSON.parse(text || "{}").partialSuccess?.rejectedSpans ?? 0);
        if (!rejected) return true;
        ledger.refused.push([path, text.slice(0, 300)]);
        return false;
      }
      if (![429, 502, 503, 504, "no answer"].includes(status)) {
        ledger.refused.push([path, status, text.slice(0, 300)]);
        return false;
      }
      await sleep(Math.min(wait, 5) * 1000);
    }
  }
  const identity = () => {
    const end = Date.now() - 20;
    return { version: 1, app, environment, service: "api", instance: "ledger", boot, sequence: ++sequence,
      start: Math.max(end - 5, Math.floor(end / 60000) * 60000), end };
  };
  const lane = async (pause, next) => { while (!stopped) { await next(); await sleep(pause); } };
  await Promise.all([
    lane(1200, async () => {
      ledger.metrics.sent += 7;
      if (await deliver("/v1/ingest/metrics", { ...identity(), metrics: [{ name: "http.requests", value: 7, labels: { route: "/ledger" } }] }))
        ledger.metrics.acked += 7;
    }),
    lane(1200, async () => {
      const ids = Array.from({ length: 10 }, () => ++event); // told apart by their duration
      ledger.events.sent += ids.length;
      if (await deliver("/v1/ingest/events", { ...identity(), events: ids.map((durationMs) => ({ code: "timeout", severity: "warning", durationMs })) }))
        ledger.events.acked.push(...ids);
    }),
    ...Array.from({ length: 6 }, () => lane(500, async () => {
      const now = Date.now();
      const spans = Array.from({ length: 100 }, (_, ms) => ({ traceId: randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex"),
        name: "GET /ledger", kind: 2, startTimeUnixNano: now - 10 - ms + "000000", endTimeUnixNano: now - 10 + "000000", attributes: [], status: {} }));
      ledger.spans.sent += spans.length;
      if (await deliver("/v1/traces", { resourceSpans: [{ scopeSpans: [{ spans }], resource: { attributes: [
        { key: "service.name", value: { stringValue: "api" } }, { key: "service.instance.id", value: { stringValue: "ledger" } }] } }] }))
        ledger.spans.acked.push(...spans.map((span) => span.traceId)), ledger.spans.ms += 99 * 50;
    })),
  ]);
  writeFileSync(file, JSON.stringify(ledger));
} else {
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  const db = (await import("/app/dist/src/clickhouse.js")).clickHouse("read");
  const limits = { max_result_rows: 0, max_result_bytes: 0, max_rows_to_read: 0 };
  const many = (rows) => new Map(rows.map(({ id, n }) => [String(id).toLowerCase(), Number(n)]));
  const spans = many(await db.query("SELECT hex(trace_id) AS id, count() AS n FROM spans WHERE instance = 'ledger' GROUP BY trace_id", {}, 60000, limits));
  // What the spans say, and what the views made of them.
  const [derived] = await db.query(`SELECT
    (SELECT (countIf(name = 'GET /ledger' AND kind = 'server' AND status = 'unset'), sum(duration_us) / 1000) FROM spans WHERE instance = 'ledger') AS spans,
    (SELECT sum(spans) FROM trace_index WHERE trace_id IN (SELECT trace_id FROM spans WHERE instance = 'ledger')) AS trace_index,
    (SELECT (sum(requests), sum(duration_us) / 1000) FROM service_minute WHERE instance = 'ledger') AS service_minute`, {}, 60000, limits);
  const read = async () => ({
    metrics: (await db.query("SELECT sum(value) AS n FROM metric_rollups FINAL WHERE instance = 'ledger' AND metric = 'http.requests' GROUP BY resolution")).map(({ n }) => Number(n)),
    events: many(await db.query("SELECT toUInt64(duration) AS id, count() AS n FROM events FINAL WHERE code = 'timeout' AND severity = 'warning' GROUP BY id", {}, 60000, limits)),
  });
  let stored = await read();
  // SQLite may still be delivering the last packets.
  for (let i = 0; i < 60 && Math.min(...stored.metrics) < ledger.metrics.acked; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    stored = await read();
  }
  const compare = (sent, acked, held) => ({ sent, acknowledged: acked.length, stored: [...held.values()].reduce((a, b) => a + b, 0),
    missing: acked.filter((id) => !held.has(String(id))).length, double: [...held.values()].filter((n) => n > 1).length });
  // A minute, five minutes and an hour have the same sum.
  const result = {
    metrics: { sent: ledger.metrics.sent, acknowledged: ledger.metrics.acked, stored: new Set(stored.metrics).size === 1 && stored.metrics.length === 3 ? stored.metrics[0] : stored.metrics },
    events: compare(ledger.events.sent, ledger.events.acked, stored.events),
    spans: compare(ledger.spans.sent, ledger.spans.acked, spans),
    derived,
    answers: ledger.answers, repeated: ledger.repeated, refused: ledger.refused.slice(0, 5),
  };
  console.log(JSON.stringify(result));
  // The sender stops only once its last packets are acknowledged, so all three are equal.
  const exact = ({ sent, acknowledged, stored: held, missing = 0, double = 0 }) =>
    sent > 0 && sent === acknowledged && acknowledged === held && !missing && !double;
  const whole = JSON.stringify([ledger.spans.sent, ledger.spans.ms]);
  const views = JSON.stringify(derived.spans) === whole && JSON.stringify(derived.service_minute) === whole && derived.trace_index === ledger.spans.sent;
  process.exit(exact(result.metrics) && exact(result.events) && exact(result.spans) && views ? 0 : 1);
}
