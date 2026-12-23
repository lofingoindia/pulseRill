// Deterministic trace storage benchmark (schema 12).
//
//   npx tsx bench/data/trace-bench.ts list [spans] [--legacy]
//     Seeds `spans` (default 1000000) protocol v2 spans through
//     Store.ingestTraces in 1000-span packets, then runs 200 trace list
//     queries (fixed mix, fixed seed) directly and through GET /v1/traces.
//     --legacy also times the pre-schema-12 GROUP BY scan on the same data
//     (its index is created for the run and dropped again).
//   npx tsx bench/data/trace-bench.ts hold
//     Worst-case writer hold: 1000 stored traces of 1995 spans each, then a
//     1000-span v2 packet that adds one late span to every trace.
//
// The data directory is a new temporary directory, removed at the end. The
// seed, sizes and query mix are fixed, so runs on one machine compare.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { configuration } from "../../src/config.js";
import { Store } from "../../src/store.js";
import { createMonitor } from "../../src/server.js";
import {
  backfillTraceSummaries,
  traceList,
  type TraceListQuery,
} from "../../src/traces.js";
import {
  tracesPacketSchema,
  type SpanV2,
  type TracesBatchV2,
} from "../../src/protocol.js";

const scenario = process.argv[2] ?? "list";
const app = "bench",
  environment = "prod";
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)],
  };
}
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const ms = (value: number) => value.toFixed(1);
function stats(label: string, values: number[]) {
  console.log(
    `${label.padEnd(34)} n=${String(values.length).padStart(3)} p50=${ms(percentile(values, 50)).padStart(7)} ms  p95=${ms(percentile(values, 95)).padStart(7)} ms  max=${ms(Math.max(...values)).padStart(7)} ms`,
  );
}

function open() {
  const directory = mkdtempSync(join(tmpdir(), "pulserill-trace-bench-"));
  const config = configuration({
    NODE_ENV: "test",
    HM_DATA_DIR: directory,
    HM_DISK_HEADROOM_MB: "0",
    HM_ACTOR_KEY: "b".repeat(64),
    HM_STORAGE_SOFT_MB: "16384",
    HM_STORAGE_HARD_MB: "32768",
    HM_REQUESTS_PER_MINUTE: "1000",
    // Admission limits are not under test; packets in real time and seeded
    // packets may share a window.
    HM_MAX_SPANS_PER_SECOND: "100000",
  });
  const store = new Store(config);
  const services = ["api", "web", "jobs"];
  const credentials = new Map<string, ReturnType<Store["authenticate"]>>();
  for (const service of services) {
    store.register({
      app,
      environment,
      service,
      type: "api",
      displayName: service,
      metricNames: ["http.requests"],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const issued = store.issue({ role: "ingest", owner: "bench", scopes: [{ app, environment }], service });
    credentials.set(service, store.authenticate("Bearer " + issued.token));
  }
  const read = store.issue({ role: "read", owner: "bench", scopes: [{ app, environment }] });
  return {
    directory,
    config,
    store,
    services,
    credentials,
    read,
    close() {
      if (store.db.open) store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
type Bench = ReturnType<typeof open>;

function packet(
  service: string,
  instance: string,
  boot: string,
  sequence: number,
  now: number,
  spans: SpanV2[],
): TracesBatchV2 {
  const end = now - 100;
  return {
    version: 2,
    app,
    environment,
    service,
    instance,
    boot,
    sequence,
    start: Math.floor(end / 60000) * 60000,
    end,
    resource: {
      attributes: {
        "service.name": service,
        "service.version": "1.0.0",
        "host.name": instance,
      },
    },
    spans,
  };
}

const routes = Array.from({ length: 40 }, (_, i) => `GET /route/${i}`);

/** Seeds about `total` spans over the last 24 hours, 100 traces per slot. */
function seed(bench: Bench, total: number) {
  const rng = random(1211);
  const end = Date.now();
  const slots = Math.ceil(total / 1000);
  const step = 86400000 / slots;
  const boots = new Map<string, { boot: string; sequence: number }>();
  const packetMs: number[] = [];
  let spans = 0,
    traceNumber = 0;
  const started = performance.now();
  for (let slot = 0; slot < slots && spans < total; slot++) {
    const now = Math.round(end - 86400000 + (slot + 1) * step);
    const bySource = new Map<string, SpanV2[]>();
    const add = (service: string, instance: string, span: SpanV2) => {
      const key = service + "/" + instance;
      if (!bySource.has(key)) bySource.set(key, []);
      bySource.get(key)!.push(span);
    };
    let inSlot = 0;
    while (inSlot < 1000) {
      const traceId = hex(++traceNumber, 32);
      const service = rng.pick(bench.services);
      const instance = rng.pick(["node-1", "node-2", "node-3"]);
      const start = now - 60000 + rng.int(55000);
      const duration = Math.round(5 * Math.exp(rng.next() * 6)); // 5 ms to 2 s
      const error = rng.next() < 0.03;
      const children = Math.min(1 + rng.int(18), 999 - inSlot);
      const root = hex(traceNumber * 1000, 16);
      add(service, instance, {
        traceId,
        spanId: root,
        name: rng.pick(routes),
        kind: "server",
        start,
        durationMs: duration,
        ...(error ? { status: { code: "error" as const, message: "server_error" } } : {}),
        attributes: { "http.request.method": "GET", "http.response.status_code": error ? 500 : 200 },
      });
      // Downstream spans, some in another service (a separate packet).
      const downstream = rng.next() < 0.3 ? rng.pick(bench.services) : service;
      for (let c = 1; c <= children; c++) {
        const kind = rng.pick(["client", "internal", "producer", "consumer"] as const);
        const other = c > children / 2 && downstream !== service;
        add(other ? downstream : service, instance, {
          traceId,
          spanId: hex(traceNumber * 1000 + c, 16),
          parentId: c <= 2 ? root : hex(traceNumber * 1000 + 1 + rng.int(c - 1), 16),
          name: kind === "client" ? "SELECT orders" : `step ${c % 7}`,
          kind,
          start: start + rng.int(Math.max(1, duration - 1)),
          durationMs: 1 + rng.int(Math.max(1, Math.floor(duration / 2))),
          ...(kind === "client" ? { attributes: { "db.system.name": "postgresql" } } : {}),
        });
      }
      inSlot += children + 1;
    }
    for (const [key, items] of bySource) {
      const [service, instance] = key.split("/");
      if (!boots.has(key)) boots.set(key, { boot: randomUUID(), sequence: 0 });
      const source = boots.get(key)!;
      const batch = tracesPacketSchema.parse(
        packet(service, instance, source.boot, ++source.sequence, now, items),
      );
      const at = performance.now();
      const result = bench.store.ingestTraces(batch, bench.credentials.get(service)!, now);
      packetMs.push(performance.now() - at);
      if (result.rejectedSpans) throw new Error("seed span rejected: " + JSON.stringify(result.rejectReasons));
      spans += items.length;
    }
  }
  const seconds = (performance.now() - started) / 1000;
  console.log(
    `seeded ${spans} spans in ${traceNumber} traces with Store.ingestTraces: ${seconds.toFixed(1)} s, ${Math.round(spans / seconds)} spans/s, ${packetMs.length} packets`,
  );
  stats("ingest per packet (avg 333 spans)", packetMs);
  return { end, traces: traceNumber };
}

/**
 * Ingest time of full 1000-span v2 packets from one source: 100 new traces
 * of 10 spans, each span with 6 attributes and every root with an event.
 */
let throughputTrace = 1 << 30;
function packetThroughput(bench: Bench, label: string) {
  const boot = randomUUID(),
    values: number[] = [];
  for (let sequence = 1; sequence <= 20; sequence++) {
    const now = Date.now();
    const spans: SpanV2[] = [];
    for (let t = 0; t < 100; t++) {
      const trace = ++throughputTrace;
      for (let s = 0; s < 10; s++)
        spans.push({
          traceId: hex(trace, 32),
          spanId: hex(trace * 16 + s + 1, 16),
          ...(s ? { parentId: hex(trace * 16 + 1, 16) } : {}),
          name: s ? "SELECT orders" : "GET /orders/:id",
          kind: s ? "client" : "server",
          start: now - 2000 + s,
          durationMs: 10 - s / 2,
          attributes: {
            "http.request.method": "GET",
            "http.route": "/orders/:id",
            "db.system.name": "postgresql",
            "db.query.text": "SELECT * FROM orders WHERE id = ?",
            "app.tenant": "tenant-" + (t % 7),
            "app.attempt": s,
          },
          ...(s ? {} : { events: [{ name: "cache.miss", time: now - 1999, attributes: { key: "order" } }] }),
        });
    }
    const batch = tracesPacketSchema.parse(packet("api", "node-9", boot, sequence, now, spans));
    const at = performance.now();
    bench.store.ingestTraces(batch, bench.credentials.get("api")!, now);
    values.push(performance.now() - at);
  }
  stats(label, values);
  console.log(`  = ${Math.round(1000 / (percentile(values, 50) / 1000))} spans/s at p50`);
}

/** 200 trace list queries: a fixed mix of windows, filters and pages. */
function queries(end: number) {
  const rng = random(77);
  const hour = 3600000;
  const list: { kind: string; q: Omit<TraceListQuery, "app" | "environment">; pages?: number }[] = [];
  const add = (kind: string, count: number, make: () => Omit<TraceListQuery, "app" | "environment">, pages?: number) => {
    for (let i = 0; i < count; i++) list.push({ kind, q: make(), pages });
  };
  add("last hour, no filter", 40, () => ({ from: end - hour, to: end, limit: 50 }));
  add("last 24 h, no filter", 20, () => ({ from: end - 24 * hour, to: end, limit: 100 }));
  add("service, 6 h", 20, () => ({ from: end - 6 * hour, to: end, limit: 50, service: rng.pick(["api", "web", "jobs"]) }));
  add("instance, random 15 min", 20, () => {
    const to = end - rng.int(23 * hour);
    return { from: to - 900000, to, limit: 50, instance: rng.pick(["node-1", "node-2", "node-3"]) };
  });
  add("rootName, 24 h", 20, () => ({ from: end - 24 * hour, to: end, limit: 50, rootName: rng.pick(routes) }));
  add("minDurationMs 1000, 24 h", 20, () => ({ from: end - 24 * hour, to: end, limit: 50, minDurationMs: 1000 }));
  add("status=error, 24 h", 20, () => ({ from: end - 24 * hour, to: end, limit: 50, status: "error" }));
  add("service+spanKind (probe), 6 h", 20, () => ({
    from: end - 6 * hour,
    to: end,
    limit: 50,
    service: rng.pick(["api", "web", "jobs"]),
    spanKind: "producer",
  }));
  add("pages 2-5, 24 h", 20, () => ({ from: end - 24 * hour, to: end, limit: 50 }), 1 + rng.int(4));
  return list;
}

async function listScenario(total: number, legacy: boolean) {
  const bench = open();
  try {
    packetThroughput(bench, "1000-span packet, empty database");
    const { end } = seed(bench, total);
    packetThroughput(bench, "1000-span packet, after seeding");
    const { store } = bench;
    const scope = { app, environment };
    console.log(
      `database ${(store.storage().bytes / 1048576).toFixed(0)} MiB; summaries ${store.one<{ n: number }>("SELECT COUNT(*) AS n FROM trace_summaries")!.n}`,
    );
    const mix = queries(end);
    const page = (entry: (typeof mix)[number]) => {
      let cursor: number | undefined, cursorId: string | undefined;
      let result = traceList(store, { ...scope, ...entry.q });
      for (let p = 0; p < (entry.pages ?? 0) && result.nextCursor; p++) {
        const [at, id] = result.nextCursor.split(":");
        cursor = Number(at);
        cursorId = id;
        result = traceList(store, { ...scope, ...entry.q, cursor, cursorId });
      }
      return { cursor, cursorId, rows: result.data.length };
    };
    // Resolve every page's cursor first; then time single queries.
    const resolved = mix.map((entry) => ({ ...entry, ...page(entry) }));
    for (const entry of resolved.slice(0, 20)) traceList(store, { ...scope, ...entry.q }); // warm
    const byKind = new Map<string, number[]>();
    const all: number[] = [];
    let rows = 0;
    for (const entry of resolved) {
      const at = performance.now();
      rows += traceList(store, { ...scope, ...entry.q, cursor: entry.cursor, cursorId: entry.cursorId }).data.length;
      const elapsed = performance.now() - at;
      all.push(elapsed);
      byKind.set(entry.kind, [...(byKind.get(entry.kind) ?? []), elapsed]);
    }
    console.log(`\ntrace list over trace_summaries (${all.length} queries, ${rows} rows):`);
    for (const [kind, values] of byKind) stats("  " + kind, values);
    stats("  all", all);
    // Not in the mix: filters that match nothing over 24 hours, so the
    // query reads every summary row of the window (and, for the second,
    // probes the spans of every trace whose summary passes).
    const worst = (q: Omit<TraceListQuery, "app" | "environment">) => {
      const values: number[] = [];
      for (let i = 0; i < 10; i++) {
        const at = performance.now();
        traceList(store, { ...scope, ...q });
        values.push(performance.now() - at);
      }
      return values;
    };
    console.log("worst cases (no match in 24 h, not in the mix):");
    stats("  rootName absent", worst({ from: end - 86400000, to: end, limit: 50, rootName: "GET /absent" }));
    stats(
      "  service+spanKind+error probe",
      worst({ from: end - 86400000, to: end, limit: 50, service: "web", spanKind: "producer", error: "server_error" }),
    );

    if (legacy) {
      // The pre-schema-12 query, on its own index, for the queries it can
      // express (it has no rootName, minDurationMs, status or spanKind).
      let at = performance.now();
      store.db.exec("CREATE INDEX bench_spans_query ON spans(app,environment,start DESC,trace)");
      console.log(`\nlegacy index built in ${ms(performance.now() - at)} ms`);
      const legacyQuery = (q: TraceListQuery) =>
        store.all(
          "SELECT trace AS id,MIN(start) AS start,COUNT(*) AS spans,MAX(start+duration)-MIN(start) AS duration,SUM(error IS NOT NULL) AS errors FROM spans WHERE app=? AND environment=? AND start>=? AND start<?" +
            (q.service ? " AND service=?" : "") +
            (q.instance ? " AND instance=?" : "") +
            " GROUP BY trace HAVING (MIN(start)<? OR (MIN(start)=? AND trace>?)) ORDER BY start DESC,id LIMIT ?",
          q.app,
          q.environment,
          q.from,
          q.to,
          ...(q.service ? [q.service] : []),
          ...(q.instance ? [q.instance] : []),
          q.cursor ?? q.to,
          q.cursor ?? q.to,
          q.cursorId ?? "",
          q.limit + 1,
        );
      const legacyByKind = new Map<string, number[]>();
      const legacyAll: number[] = [];
      for (const entry of resolved) {
        if (entry.q.rootName || entry.q.minDurationMs || entry.q.status || entry.q.spanKind) continue;
        at = performance.now();
        legacyQuery({ ...scope, ...entry.q, cursor: entry.cursor, cursorId: entry.cursorId });
        const elapsed = performance.now() - at;
        legacyAll.push(elapsed);
        legacyByKind.set(entry.kind, [...(legacyByKind.get(entry.kind) ?? []), elapsed]);
      }
      console.log(`legacy GROUP BY scan (${legacyAll.length} expressible queries):`);
      for (const [kind, values] of legacyByKind) stats("  " + kind, values);
      stats("  all", legacyAll);
      store.db.exec("DROP INDEX bench_spans_query");
    }
    // Last: closing the monitor closes the store.
    const monitor = await createMonitor({ config: bench.config, store, timers: false, logger: false });
    try {
      const http: number[] = [];
      for (const entry of resolved) {
        const params: Record<string, string> = { ...scope };
        for (const [key, value] of Object.entries({ ...entry.q, cursor: entry.cursor === undefined ? undefined : `${entry.cursor}:${entry.cursorId}` }))
          if (value !== undefined) params[key] = String(value);
        const at = performance.now();
        const response = await monitor.app.inject({
          method: "GET",
          url: `/v1/traces?${new URLSearchParams(params)}`,
          headers: { authorization: "Bearer " + bench.read.token },
        });
        http.push(performance.now() - at);
        if (response.statusCode !== 200) throw new Error(response.body);
      }
      console.log("\nGET /v1/traces through the HTTP stack (same 200 queries):");
      stats("  all", http);
    } finally {
      await monitor.close();
    }

  } finally {
    bench.close();
  }
}

function holdScenario() {
  const bench = open();
  try {
    const { store } = bench;
    const traces = 1000,
      perTrace = 1995,
      now = Date.now();
    // Raw rows plus the same backfill the migration runs: the state ingest
    // would have built, in a fraction of the time.
    const insert = store.db.prepare(
      "INSERT INTO spans(app,environment,service,instance,trace,id,parent,link,name,kind,start,duration,error,attributes,received,boundary,capture_reason,producer,job) VALUES(?,?,'api','node-1',?,?,?,NULL,'work','internal',?,1,NULL,'{}',?,'legacy','legacy',NULL,NULL)",
    );
    let at = performance.now();
    store.db.transaction(() => {
      for (let t = 1; t <= traces; t++)
        for (let s = 1; s <= perTrace; s++)
          insert.run(
            app,
            environment,
            hex(t, 32),
            hex(t * 100000 + s, 16),
            s === 1 ? null : hex(t * 100000 + Math.floor((s - 2) / 4) + 1, 16), // 4-ary tree
            now - 60000,
            now - 60000,
          );
      backfillTraceSummaries(store);
    })();
    console.log(`seeded ${traces * perTrace} spans (${traces} traces) in ${ms((performance.now() - at) / 1000)} s`);
    const boot = randomUUID();
    const runs: number[] = [];
    for (let run = 0; run < 3; run++) {
      const batch = tracesPacketSchema.parse(
        packet(
          "api",
          "node-1",
          boot,
          run + 1,
          now,
          Array.from({ length: traces }, (_, i) => ({
            traceId: hex(i + 1, 32),
            spanId: hex((i + 1) * 100000 + perTrace + 1 + run, 16),
            parentId: hex((i + 1) * 100000 + 1, 16),
            name: "late",
            kind: "internal" as const,
            start: now - 1000,
            durationMs: 1,
          })),
        ),
      );
      at = performance.now();
      const result = store.ingestTraces(batch, bench.credentials.get("api")!, now);
      runs.push(performance.now() - at);
      if (result.rejectedSpans) throw new Error(JSON.stringify(result.rejectReasons));
    }
    console.log(
      `writer hold per 1000-span v2 packet (1000 traces x ${perTrace} stored): ${runs.map(ms).join(", ")} ms`,
    );
  } finally {
    bench.close();
  }
}

if (scenario === "list")
  await listScenario(
    Number(process.argv.find((arg) => /^\d+$/.test(arg)) ?? 1000000),
    process.argv.includes("--legacy"),
  );
else if (scenario === "hold") holdScenario();
else throw new Error("scenario: list or hold");
