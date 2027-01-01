import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { MonitorClient } from "../sdk/dist/index.js";
import { postgresqlAdapter, clickhouseAdapter } from "../sdk/dist/adapters.js";
import { configuration } from "../dist/src/config.js";
import { Store } from "../dist/src/store.js";
import { createMonitor } from "../dist/src/server.js";
import { fileURLToPath } from "node:url";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

// Only this newly created Compose project may be mutated or removed. No source
// credentials, SQL text/parameters or provider response bodies enter the report.
const id = randomUUID().slice(0, 8);
const project = "hm-v2-native-" + id;
const owner = createHash("sha256")
  .update(process.env.PULSERILL_QA_TOKEN ?? "")
  .digest("hex");
const directory = qualificationDirectory("native-databases");
const execute = promisify(execFile);
const docker = async (args, timeout = 120000) => {
  const result = await execute("docker", args, {
    timeout,
    maxBuffer: 4 * 1024 ** 2,
    windowsHide: true,
  });
  return result.stdout.trim();
};
const compose = (...args) =>
  docker([
    "compose",
    "--project-name",
    project,
    "--project-directory",
    directory,
    "-f",
    join(directory, "compose.json"),
    ...args,
  ]);
const port = async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const number = server.address().port;
  await new Promise((accept) => server.close(accept));
  return number;
};
const pgPort = await port(),
  chPort = await port();
const secret = () => randomBytes(32).toString("hex");
const passwords = { operator: secret(), monitor: secret(), denied: secret() };
writeFileSync(
  join(directory, ".env"),
  `PG_PASSWORD=${passwords.operator}\nCH_PASSWORD=${passwords.operator}\n`,
  { mode: 0o600 },
);
const pgImage =
  "postgres:17.11-bookworm@sha256:3645570cccdfa447589da9f57dd740faa29b30938e861289a5574b6ca6b03826";
const chImage =
  "clickhouse/clickhouse-server:26.8.22.13@sha256:110d3d1f8e1ed7e451a6b5d85a16761e948ad43bc2d9ddf10b155964a8b2b40c";
const chConfig = join(directory, "qualification.xml");
const writeChConfig = (log) =>
  writeFileSync(
    chConfig,
    `<clickhouse><logger><level>error</level></logger><max_server_memory_usage>1073741824</max_server_memory_usage>${log ? "<query_log><flush_interval_milliseconds>1000</flush_interval_milliseconds></query_log>" : '<query_log remove="remove"/>'}</clickhouse>`,
  );
writeChConfig(false);
writeFileSync(
  join(directory, "compose.json"),
  JSON.stringify(
    {
      services: {
        postgresql: {
          labels: { "io.pulserill.qa.owner": owner },
          logging: {
            driver: "json-file",
            options: { "max-size": "1m", "max-file": "1" },
          },
          image: pgImage,
          cpus: 1,
          mem_limit: "512m",
          environment: {
            POSTGRES_USER: "operator",
            POSTGRES_PASSWORD: "${PG_PASSWORD}",
            POSTGRES_DB: "qualification",
          },
          command: [
            "postgres",
            "-c",
            "shared_preload_libraries=pg_stat_statements",
            "-c",
            "max_connections=30",
          ],
          ports: [`127.0.0.1:${pgPort}:5432`],
          volumes: ["postgres-data:/var/lib/postgresql/data"],
          healthcheck: {
            test: ["CMD-SHELL", "pg_isready -U operator -d qualification"],
            interval: "2s",
            timeout: "2s",
            retries: 30,
          },
        },
        clickhouse: {
          labels: { "io.pulserill.qa.owner": owner },
          logging: {
            driver: "json-file",
            options: { "max-size": "1m", "max-file": "1" },
          },
          image: chImage,
          cpus: 2,
          mem_limit: "1536m",
          environment: {
            CLICKHOUSE_USER: "operator",
            CLICKHOUSE_PASSWORD: "${CH_PASSWORD}",
            CLICKHOUSE_DB: "qualification",
            CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: "1",
          },
          ports: [`127.0.0.1:${chPort}:8123`],
          volumes: [
            "clickhouse-data:/var/lib/clickhouse",
            `${chConfig.replaceAll("\\", "/")}:/etc/clickhouse-server/config.d/qualification.xml:ro`,
          ],
          healthcheck: {
            test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:8123/ping"],
            interval: "2s",
            timeout: "2s",
            retries: 30,
          },
        },
      },
      volumes: {
        "postgres-data": { labels: { "io.pulserill.qa.owner": owner } },
        "clickhouse-data": { labels: { "io.pulserill.qa.owner": owner } },
      },
      networks: { default: { labels: { "io.pulserill.qa.owner": owner } } },
    },
    null,
    2,
  ),
  { mode: 0o600 },
);
writeFileSync(
  join(directory, "ownership.json"),
  JSON.stringify({
    project,
    owner,
    directory,
    disposableVolumes: true,
    createdAt: new Date().toISOString(),
  }),
);
const report = {
  version: 1,
  native: true,
  completed: false,
  productionQualified: false,
  startedAt: new Date().toISOString(),
  node: process.version,
  project,
  images: { postgresql: pgImage, clickhouse: chImage },
  driver: {
    pg: JSON.parse(
      readFileSync(new URL("../node_modules/pg/package.json", import.meta.url)),
    ).version,
    clickhouse: "Node fetch authenticated HTTP",
  },
  checks: [],
  snapshots: {},
  apiEvidence: {},
  resourceSamples: [],
  sourceSha256: {},
};
for (const file of [
  "sdk/adapters.ts",
  "sdk/dist/adapters.js",
  "sdk/dist/index.js",
  "scripts/qualify-native-databases.mjs",
])
  report.sourceSha256[file] = createHash("sha256")
    .update(readFileSync(file))
    .digest("hex");
const save = () =>
  writeFileSync(qualificationReport(), JSON.stringify(report, null, 2) + "\n");
const check = async (name, work) => {
  const start = performance.now();
  try {
    await work();
    report.checks.push({
      name,
      passed: true,
      durationMs: performance.now() - start,
    });
  } catch (error) {
    report.checks.push({
      name,
      passed: false,
      code: String(error.code ?? error.name),
      ...(typeof error.actual === "number" || typeof error.actual === "string"
        ? { actual: error.actual }
        : {}),
      ...(typeof error.expected === "number" ||
      typeof error.expected === "string"
        ? { expected: error.expected }
        : {}),
      location: error.stack
        ?.split("\n")
        .find((line) => line.includes("qualify-native-databases.mjs:"))
        ?.trim(),
      durationMs: performance.now() - start,
    });
    save();
    throw error;
  }
  save();
};
const pgRead = (user = "monitor", options = {}) => {
  const stats = { queries: 0, active: 0, peak: 0 };
  const read = async (
    sql,
    parameters = [],
    signal = AbortSignal.timeout(1800),
  ) => {
    stats.queries++;
    stats.active++;
    stats.peak = Math.max(stats.peak, stats.active);
    const client = new pg.Client({
      host: "127.0.0.1",
      port: pgPort,
      database: "qualification",
      user,
      password: passwords[user],
      connectionTimeoutMillis: 600,
      statement_timeout: 500,
      query_timeout: 800,
      application_name: "hm-v2-owned-native",
      ...options,
    });
    client.on("error", () => {});
    const abort = () => {
      void client.end().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      await client.connect();
      signal.throwIfAborted();
      return (await client.query(sql, [...parameters])).rows;
    } finally {
      signal.removeEventListener("abort", abort);
      await client.end().catch(() => {});
      stats.active--;
    }
  };
  return { read, stats };
};
const chRead = (user = "monitor", overrides = {}) => {
  const stats = { queries: 0, responseBytes: 0, active: 0 };
  const read = async (
    sql,
    parameters = [],
    signal = AbortSignal.timeout(1800),
  ) => {
    assert.equal(parameters.length, 0);
    stats.queries++;
    stats.active++;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, overrides.timeoutMs ?? 1500);
    try {
      signal.throwIfAborted();
      const url = new URL(overrides.endpoint ?? `http://127.0.0.1:${chPort}/`);
      url.searchParams.set("max_execution_time", "1");
      url.searchParams.set("max_result_rows", "100");
      url.searchParams.set("result_overflow_mode", "throw");
      url.searchParams.set("max_result_bytes", "1048576");
      const response = await fetch(url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          authorization:
            "Basic " +
            Buffer.from(`${user}:${passwords[user]}`).toString("base64"),
        },
        body: sql + (/^SELECT\b/.test(sql) ? " FORMAT JSON" : ""),
      });
      if (!response.ok) {
        const code =
          response.headers.get("x-clickhouse-exception-code") ?? "unavailable";
        await response.body?.cancel();
        throw Object.assign(Error("native_query_failed"), { code });
      }
      const reader = response.body.getReader();
      const chunks = [];
      let bytes = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.byteLength;
          if (bytes > (overrides.maxBytes ?? 1048576))
            throw Error("native_response_limit");
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      stats.responseBytes += bytes;
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim() && /^(?:CREATE|ALTER|GRANT|SYSTEM)\b/.test(sql))
        return [];
      const body = JSON.parse(text);
      if (!Array.isArray(body.data) || body.data.length > 100)
        throw Error("native_row_limit");
      return body.data;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      stats.active--;
    }
  };
  return { read, stats };
};
const capability = (snapshot, name) =>
  snapshot.capabilities.find((item) => item.name === name);
const ownedContainers = async () => {
  const ids = (await compose("ps", "--all", "--quiet"))
    .split(/\s+/)
    .filter(Boolean);
  for (const container of ids) {
    const metadata = JSON.parse(await docker(["inspect", container]))[0];
    assert.equal(metadata.Config.Labels["com.docker.compose.project"], project);
  }
  return ids;
};
let collector, store;
const clients = [];
try {
  save();
  // Toolchains must be provisioned separately; a qualification cannot create
  // an unaccounted multi-gigabyte image download outside its artifact budget.
  await docker(["image", "inspect", pgImage]);
  await docker(["image", "inspect", chImage]);
  await compose(
    "up",
    "-d",
    "--pull",
    "never",
    "--wait",
    "--wait-timeout",
    "90",
  );
  await ownedContainers();
  for (const [engine, image] of Object.entries({
    postgresql: pgImage,
    clickhouse: chImage,
  })) {
    const metadata = JSON.parse(await docker(["image", "inspect", image]))[0];
    report.images[engine] = {
      pinned: image,
      imageId: metadata.Id,
      repoDigests: metadata.RepoDigests,
    };
  }
  const pgAdmin = pgRead("operator", { statement_timeout: 2000 });
  const chAdmin = chRead("operator");
  await pgAdmin.read(
    `CREATE ROLE monitor LOGIN PASSWORD '${passwords.monitor}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
  );
  await pgAdmin.read(
    `CREATE ROLE denied LOGIN PASSWORD '${passwords.denied}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
  );
  await pgAdmin.read("GRANT pg_read_all_stats TO monitor");
  await pgAdmin.read("ALTER ROLE monitor SET default_transaction_read_only=on");
  for (const view of ["pg_stat_database", "pg_stat_activity", "pg_stat_io"]) {
    await pgAdmin.read(`REVOKE SELECT ON pg_catalog.${view} FROM PUBLIC`);
    await pgAdmin.read(`GRANT SELECT ON pg_catalog.${view} TO monitor`);
  }
  await chAdmin.read(
    `CREATE USER monitor IDENTIFIED WITH sha256_password BY '${passwords.monitor}'`,
  );
  await chAdmin.read(
    `CREATE USER denied IDENTIFIED WITH sha256_password BY '${passwords.denied}'`,
  );
  await chAdmin.read("GRANT SELECT ON system.metrics TO monitor");
  await chAdmin.read("GRANT SELECT ON system.asynchronous_metrics TO monitor");
  await chAdmin.read(
    "ALTER USER monitor SETTINGS readonly=1, max_execution_time=1 MAX 1 CHANGEABLE_IN_READONLY, max_result_rows=100 MAX 100 CHANGEABLE_IN_READONLY, max_result_bytes=1048576 MAX 1048576 CHANGEABLE_IN_READONLY, result_overflow_mode='throw' CHANGEABLE_IN_READONLY, max_rows_to_read=100000 MAX 100000 CHANGEABLE_IN_READONLY, max_bytes_to_read=16777216 MAX 16777216 CHANGEABLE_IN_READONLY",
  );
  const pgSource = pgRead(),
    chSource = chRead();
  report.versions = {
    postgresql: (await pgAdmin.read("SELECT version() AS version"))[0].version,
    clickhouse: (await chAdmin.read("SELECT version() AS version"))[0].version,
  };
  await check(
    "PostgreSQL restricted native aggregates, IO and absent statements extension",
    async () => {
      const result = await postgresqlAdapter(pgSource.read, {
        io: true,
        statements: true,
      })();
      assert.equal(result.status, "Healthy");
      assert.equal(capability(result, "connections").state, "available");
      assert.equal(
        capability(result, "server_io_reads_total").state,
        "available",
      );
      assert.equal(capability(result, "query_digests").state, "not_configured");
      report.snapshots.postgresqlAbsent = result;
    },
  );
  await check(
    "PostgreSQL denied statistics preserve connectivity and explicit permission states",
    async () => {
      const result = await postgresqlAdapter(pgRead("denied").read, {
        io: true,
      })();
      assert.equal(result.status, "Healthy");
      for (const name of [
        "database_statistics",
        "wait_statistics",
        "io_statistics",
      ])
        assert.equal(capability(result, name).state, "permission_denied");
      report.snapshots.postgresqlDenied = result;
    },
  );
  await check(
    "PostgreSQL read-only role rejects writes without business ownership",
    async () => {
      await assert.rejects(
        pgSource.read("CREATE TABLE private_native_write(value integer)"),
        (error) => ["25006", "42501"].includes(error.code),
      );
      assert.deepEqual(
        (await pgSource.read("SELECT $1::integer AS value", [17]))[0],
        { value: 17 },
      );
    },
  );
  await check(
    "PostgreSQL server timeout and source abort close native connections",
    async () => {
      await assert.rejects(
        pgSource.read("SELECT pg_sleep(3)"),
        (error) => error.code === "57014",
      );
      await assert.rejects(
        pgSource.read("SELECT pg_sleep(3)", [], AbortSignal.timeout(50)),
      );
      assert.equal(pgSource.stats.active, 0);
      const cleanupAt = performance.now();
      let rows;
      do {
        rows = await pgAdmin.read(
          "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE usename='monitor' AND application_name='hm-v2-owned-native'",
        );
        if (rows[0].count === 0) break;
        await pause(50);
      } while (performance.now() - cleanupAt < 2000);
      assert.equal(rows[0].count, 0);
      report.postgresqlServerCleanupMs = performance.now() - cleanupAt;
    },
  );
  await check(
    "PostgreSQL owned preload/extension setup yields numeric cumulative statement aggregates",
    async () => {
      await pgAdmin.read("CREATE EXTENSION pg_stat_statements");
      const first = await postgresqlAdapter(pgSource.read, {
        statements: true,
        io: true,
      })();
      await pgSource.read("SELECT $1::text AS value", [
        "PRIVATE-NATIVE-PARAMETER",
      ]);
      const second = await postgresqlAdapter(pgSource.read, {
        statements: true,
        io: true,
      })();
      assert.equal(first.status, "Healthy");
      assert.equal(second.status, "Healthy");
      assert.ok(
        capability(second, "digest_executions_total").value >=
          capability(first, "digest_executions_total").value,
      );
      assert.ok(!JSON.stringify(second).includes("PRIVATE-NATIVE"));
      report.snapshots.postgresql = second;
    },
  );
  await check(
    "ClickHouse restricted system metrics and disabled query log",
    async () => {
      const result = await clickhouseAdapter(chSource.read)();
      report.snapshots.clickhouse = result;
      assert.equal(result.status, "Healthy");
      assert.equal(capability(result, "active_queries").state, "available");
      assert.equal(capability(result, "resident_memory").state, "available");
      assert.equal(capability(result, "query_log").state, "not_configured");
      report.snapshots.clickhouse = result;
      await assert.rejects(
        chSource.read(
          "CREATE TABLE qualification.private_native_write(value UInt32) ENGINE=Memory",
        ),
      );
    },
  );
  await check(
    "ClickHouse denied reads preserve native connectivity and explicit permission states",
    async () => {
      const result = await clickhouseAdapter(chRead("denied").read)();
      assert.equal(result.status, "Healthy");
      assert.equal(
        capability(result, "server_metrics").state,
        "permission_denied",
      );
      assert.equal(
        capability(result, "asynchronous_metrics").state,
        "permission_denied",
      );
      report.snapshots.clickhouseDenied = result;
    },
  );
  await check(
    "ClickHouse idle-sensitive mode performs zero diagnostic requests",
    async () => {
      const before = chSource.stats.queries;
      const result = await clickhouseAdapter(chSource.read, {
        idleSensitive: true,
        queryLog: true,
      })();
      assert.equal(chSource.stats.queries, before);
      assert.equal(result.status, "Unknown");
      report.snapshots.clickhouseIdle = result;
    },
  );
  await check(
    "ClickHouse absent native query-log table is unsupported with explicit opt-in",
    async () => {
      const result = await clickhouseAdapter(chAdmin.read, {
        queryLog: true,
      })();
      assert.equal(capability(result, "query_log").state, "unsupported");
      report.snapshots.clickhouseLogAbsent = result;
    },
  );
  await check(
    "ClickHouse server query bounds, transport abort and response byte limit",
    async () => {
      await assert.rejects(chSource.read("SELECT sleep(3)"));
      await assert.rejects(
        chRead("monitor", { timeoutMs: 25 }).read("SELECT sleep(1)"),
      );
      await assert.rejects(
        chRead("monitor", { maxBytes: 16 }).read("SELECT 1"),
      );
      assert.equal(chSource.stats.active, 0);
    },
  );
  await check(
    "native server shutdown and restart recover both source adapters",
    async () => {
      await compose("stop", "--timeout", "5", "postgresql", "clickhouse");
      assert.equal((await postgresqlAdapter(pgSource.read)()).status, "Down");
      assert.equal((await clickhouseAdapter(chSource.read)()).status, "Down");
      writeChConfig(true);
      await compose("up", "-d", "--wait", "--wait-timeout", "90");
      assert.equal(
        (await postgresqlAdapter(pgSource.read)()).status,
        "Healthy",
      );
      assert.equal(
        (await clickhouseAdapter(chSource.read)()).status,
        "Healthy",
      );
    },
  );
  await check(
    "ClickHouse opt-in aggregate query log has bounded numeric evidence",
    async () => {
      await chAdmin.read("GRANT SELECT ON system.query_log TO monitor");
      await chSource.read("SELECT 7 AS value");
      await pause(1500);
      const result = await clickhouseAdapter(chSource.read, {
        queryLog: true,
      })();
      assert.equal(
        capability(result, "query_window_executions").state,
        "available",
      );
      assert.ok(capability(result, "query_window_executions").value > 0);
      report.snapshots.clickhouse = result;
      assert.ok(!JSON.stringify(result).includes("SELECT"));
    },
  );
  await check(
    "PostgreSQL and ClickHouse authenticated HTTP ingestion, metric history and scoped query APIs",
    async () => {
      // PulseRill keeps its history in the same disposable ClickHouse server.
      process.env.HM_CLICKHOUSE_URL = `http://127.0.0.1:${chPort}`;
      process.env.HM_CLICKHOUSE_DATABASE = "qualification";
      for (const access of ["READ", "WRITE", "MIGRATE"]) {
        process.env[`HM_CLICKHOUSE_${access}_USER`] = "operator";
        process.env[`HM_CLICKHOUSE_${access}_PASSWORD`] = passwords.operator;
      }
      const config = configuration({
        HM_DATA_DIR: join(directory, "collector"),
        HM_DISK_HEADROOM_MB: "0",
      });
      store = new Store(config);
      const scope = { app: "native-databases", environment: "test" };
      for (const engine of ["postgresql", "clickhouse"])
        store.register({
          ...scope,
          service: engine,
          type: engine,
          displayName: engine,
          metricNames: [
            "db.connections",
            "db.operations",
            "db.failures",
            "db.duration",
          ],
          labels: {},
          dependencies: [],
          expectedCadenceSeconds: 60,
        });
      store.register({
        app: "foreign",
        environment: "test",
        service: "api",
        type: "api",
        displayName: "Foreign authority fixture",
        metricNames: ["db.operations"],
        labels: {},
        dependencies: [],
        expectedCadenceSeconds: 60,
      });
      const read = store.issue({
        role: "read",
        owner: "qualification",
        scopes: [scope],
      });
      const foreign = store.issue({
        role: "read",
        owner: "qualification",
        scopes: [{ app: "foreign", environment: "test" }],
      });
      collector = await createMonitor({
        config,
        store,
        logger: false,
        timers: false,
      });
      await collector.app.listen({ host: "127.0.0.1", port: 0 });
      const endpoint = `http://127.0.0.1:${collector.app.server.address().port}`;
      const get = async (path, token = read.token) => {
        const response = await fetch(endpoint + path, {
          headers: { authorization: "Bearer " + token },
          signal: AbortSignal.timeout(2000),
        });
        return { status: response.status, body: await response.json() };
      };
      for (const engine of ["postgresql", "clickhouse"]) {
        const token = store.issue({
          role: "ingest",
          owner: "qualification",
          scopes: [scope],
          service: engine,
        });
        const client = new MonitorClient({
          ...scope,
          service: engine,
          instance: "native",
          endpoint,
          token: token.token,
          timers: false,
          sampleRate: 0,
        });
        clients.push(client);
        const snapshot = report.snapshots[engine];
        client.heartbeat(
          snapshot.status,
          snapshot.reason,
          snapshot.capabilities,
        );
        client.record(
          "db.connections",
          capability(snapshot, "connections").value,
        );
        await client.operation("db.query", "db", () =>
          engine === "postgresql"
            ? pgSource.read("SELECT $1::text AS value", [
                "PRIVATE-NATIVE-PARAMETER",
              ])
            : chSource.read("SELECT 17 AS value"),
        );
        await client.flush();
        assert.equal(client.stats().dropped, 0);
        assert.equal(client.stats().flushFailures, 0);
        const query = new URLSearchParams({ ...scope, service: engine });
        const current = await get(`/v1/services/${engine}?${query}`);
        // A packet is acknowledged first and reaches the history just after.
        const points = async (metric) => {
          for (const end = Date.now() + 10000; ; await pause(100)) {
            const answer = await get(`/v1/metrics?${query}&metric=${metric}`);
            if (answer.body.data?.points.length || Date.now() > end)
              return answer;
          }
        };
        const history = await points("db.connections");
        const operation = await points("db.operations");
        assert.equal(current.status, 200);
        assert.equal(history.status, 200);
        assert.equal(operation.status, 200);
        assert.ok(history.body.data.points.length > 0);
        assert.equal(operation.body.data.points[0].value, 1);
        assert.equal(
          (await get(`/v1/services/${engine}?${query}`, foreign.token)).status,
          403,
        );
        assert.equal(
          (
            await get(
              `/v1/metrics?${query}&metric=db.connections`,
              foreign.token,
            )
          ).status,
          403,
        );
        assert.ok(
          !JSON.stringify([current, history, operation]).includes(
            "PRIVATE-NATIVE",
          ),
        );
        report.apiEvidence[engine] = {
          current: current.body.data,
          history: history.body.data,
          operations: operation.body.data,
          foreignStatus: 403,
          drops: client.stats().dropped,
          flushFailures: client.stats().flushFailures,
        };
      }
    },
  );
  await check(
    "PostgreSQL installed extension without preload remains not configured",
    async () => {
      const filename = join(directory, "compose.json");
      const definition = JSON.parse(readFileSync(filename, "utf8"));
      const originalCommand = definition.services.postgresql.command;
      definition.services.postgresql.command = [
        "postgres",
        "-c",
        "max_connections=30",
      ];
      writeFileSync(filename, JSON.stringify(definition));
      await compose(
        "up",
        "-d",
        "--force-recreate",
        "--wait",
        "--wait-timeout",
        "90",
        "postgresql",
      );
      const result = await postgresqlAdapter(pgSource.read, {
        statements: true,
      })();
      assert.equal(result.status, "Healthy");
      assert.equal(capability(result, "query_digests").state, "not_configured");
      report.snapshots.postgresqlNotPreloaded = result;
      definition.services.postgresql.command = originalCommand;
      writeFileSync(filename, JSON.stringify(definition));
      await compose(
        "up",
        "-d",
        "--force-recreate",
        "--wait",
        "--wait-timeout",
        "90",
        "postgresql",
      );
      assert.equal(
        (await postgresqlAdapter(pgSource.read, { statements: true })()).status,
        "Healthy",
      );
    },
  );
  await check(
    "ClickHouse malformed native HTTP response fails closed through an owned fault bridge",
    async () => {
      let nativeResponses = 0;
      const bridge = createHttpServer(async (request, response) => {
        try {
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const result = await fetch(
            `http://127.0.0.1:${chPort}${request.url}`,
            {
              method: "POST",
              headers: { authorization: request.headers.authorization },
              body: Buffer.concat(chunks),
              signal: AbortSignal.timeout(2000),
            },
          );
          await result.arrayBuffer();
          assert.equal(result.status, 200);
          nativeResponses++;
          response.writeHead(200, { "content-type": "application/json" });
          response.end("{invalid-native-json");
        } catch {
          response.writeHead(503);
          response.end();
        }
      });
      bridge.listen(0, "127.0.0.1");
      await once(bridge, "listening");
      try {
        const result = await clickhouseAdapter(
          chRead("monitor", {
            endpoint: `http://127.0.0.1:${bridge.address().port}`,
          }).read,
        )();
        assert.equal(nativeResponses, 1);
        assert.equal(result.status, "Down");
        assert.equal(capability(result, "connectivity").state, "unavailable");
        report.snapshots.clickhouseMalformed = result;
      } finally {
        bridge.closeAllConnections();
        await new Promise((accept) => bridge.close(accept));
      }
    },
  );
  const finalContainerIds = await ownedContainers();
  report.resourceSamples.push(
    await docker([
      "stats",
      "--no-stream",
      "--format",
      "{{json .}}",
      ...finalContainerIds,
    ]),
  );
  report.executorStats = {
    postgresql: pgSource.stats,
    clickhouse: chSource.stats,
  };
  report.completed = true;
  save();
} catch (error) {
  report.failure = {
    code: String(error.code ?? error.name),
    message:
      error instanceof assert.AssertionError
        ? "native_assertion_failed"
        : "native_qualification_failed",
  };
  save();
  process.exitCode = 1;
} finally {
  for (const client of clients) await client.shutdown().catch(() => {});
  await collector?.close().catch(() => {});
  store?.close();
  try {
    await ownedContainers();
    const volumeOutput = await docker([
      "volume",
      "ls",
      "--filter",
      `label=com.docker.compose.project=${project}`,
      "--format",
      "{{json .}}",
    ]);
    const volumes = volumeOutput
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    for (const volume of volumes) {
      const metadata = JSON.parse(
        await docker(["volume", "inspect", volume.Name]),
      )[0];
      assert.equal(metadata.Labels["com.docker.compose.project"], project);
    }
    await compose("down", "--volumes");
    report.cleanup =
      "verified owned containers/network/disposable volumes removed";
  } catch {
    report.cleanup = "BLOCKED: verify owned resources using ownership.json";
    process.exitCode = 1;
  }
  report.finishedAt = new Date().toISOString();
  save();
  console.log(
    JSON.stringify({
      completed: report.completed,
      checks: report.checks.length,
      passed: report.checks.filter((item) => item.passed).length,
      directory,
      cleanup: report.cleanup,
    }),
  );
}
