import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mysqlAdapter,
  postgresqlAdapter,
  clickhouseAdapter,
  redisAdapter,
  parseRedisInfo,
  type SqlReader,
} from "../sdk/adapters.js";
import { pinnedRequest, validateTarget } from "../src/network.js";
import { createServer } from "node:http";

test("MySQL native query contract collects safe bounded aggregate statistics", async () => {
  const queries: string[] = [];
  const read: SqlReader = async (sql) => {
    queries.push(sql);
    if (sql.startsWith("SHOW"))
      return [{ Variable_name: "Threads_connected", Value: "8" }];
    if (sql.includes("performance_schema"))
      return [
        { digest: "a".repeat(64), executions: "20", execution_ms: "100" },
      ];
    return [{ connected: 1 }];
  };
  const result = await mysqlAdapter(read, {
    serverStats: true,
    digests: true,
  })();
  assert.equal(result.status, "Healthy");
  assert.equal(
    result.capabilities.find((c) => c.name === "connections")?.value,
    8,
  );
  assert.equal(
    result.capabilities.find((c) => c.name === "digest_execution_ms_total")
      ?.value,
    100,
  );
  assert.ok(
    queries.every(
      (sql) => !/SELECT \*|DIGEST_TEXT|QUERY_SAMPLE_TEXT/.test(sql),
    ),
  );
});
test("PostgreSQL missing statements extension and permission denial do not fail connectivity", async () => {
  const result = await postgresqlAdapter(
    async (sql) => {
      if (sql.includes("pg_extension")) return [];
      if (sql.includes("pg_stat_activity"))
        throw Object.assign(new Error("private error"), { code: "42501" });
      if (sql.includes("pg_stat_database"))
        return [
          {
            numbackends: 3,
            xact_commit: "100",
            xact_rollback: "1",
            blks_read: "5",
            blks_hit: "90",
            deadlocks: "0",
          },
        ];
      return [{ connected: 1 }];
    },
    { statements: true },
  )();
  assert.equal(result.status, "Healthy");
  assert.equal(
    result.capabilities.find((c) => c.name === "query_digests")?.state,
    "not_configured",
  );
  assert.equal(
    result.capabilities.find((c) => c.name === "wait_statistics")?.state,
    "permission_denied",
  );
  assert.ok(!JSON.stringify(result).includes("private error"));
});

test("native optional database error codes preserve missing setup and unsupported tables", async () => {
  const postgresql = await postgresqlAdapter(
    async (sql) => {
      if (sql.includes("pg_extension")) return [{ installed: 1 }];
      if (sql.includes("pg_stat_statements"))
        throw Object.assign(Error("private provider detail"), {
          code: "55000",
        });
      return [];
    },
    { statements: true },
  )();
  assert.equal(postgresql.status, "Healthy");
  assert.equal(
    postgresql.capabilities.find((c) => c.name === "query_digests")?.state,
    "not_configured",
  );
  const clickhouse = await clickhouseAdapter(
    async (sql) => {
      if (sql.includes("system.query_log"))
        throw Object.assign(Error("private provider detail"), { code: "60" });
      return [];
    },
    { queryLog: true },
  )();
  assert.equal(clickhouse.status, "Healthy");
  assert.equal(
    clickhouse.capabilities.find((c) => c.name === "query_log")?.state,
    "unsupported",
  );
  assert.ok(
    !JSON.stringify([postgresql, clickhouse]).includes("private provider"),
  );
});
test("ClickHouse idle-sensitive collection issues no query; query log is opt-in and bounded", async () => {
  let calls = 0;
  const read: SqlReader = async (sql) => {
    calls++;
    assert.ok(!/SELECT \*|clusterAllReplicas|\bquery\b\s*,/.test(sql));
    return [];
  };
  const idle = await clickhouseAdapter(read, { idleSensitive: true })();
  assert.equal(idle.status, "Unknown");
  assert.equal(calls, 0);
  const result = await clickhouseAdapter(read)();
  assert.equal(
    result.capabilities.find((c) => c.name === "query_log")?.state,
    "not_configured",
  );
});
test("Redis transport-only sources have no invented cache hit percentage", async () => {
  const result = await redisAdapter(
    async (command, args) => {
      if (command === "PING") return "PONG";
      if (args.includes("commandstats"))
        return "cmdstat_publish:calls=10,usec=250,failed_calls=1\r\n";
      return "connected_clients:4\r\nused_memory:4096\r\nevicted_keys:0\r\nkeyspace_hits:0\r\nkeyspace_misses:0\r\n";
    },
    { info: true, commandStats: true },
  )();
  assert.equal(
    result.capabilities.find((c) => c.name === "cache_hit_rate")?.state,
    "unsupported",
  );
  assert.equal(
    result.capabilities.find((c) => c.name === "commands_total")?.value,
    10,
  );
  assert.equal(
    result.capabilities.find((c) => c.name === "subscriber_readiness")?.state,
    "unsupported",
  );
  assert.throws(() => parseRedisInfo("x".repeat(262145)));
});
test("database outage exposes unavailable capability and safe category", async () => {
  const result = await mysqlAdapter(async () => {
    throw new Error("secret DSN");
  })();
  assert.equal(result.status, "Down");
  assert.equal(result.reason, "probe_failed");
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("probe and alert pins reject every IPv6 spelling of denied ranges", () => {
  const rejected = (address: string, allowLoopback = false) =>
    assert.throws(
      () =>
        validateTarget({
          url: "https://example.com",
          addresses: [address],
          allowLoopback,
        }),
      /unsafe_network_target/,
      address,
    );
  const accepted = (address: string, allowLoopback = false) =>
    assert.doesNotThrow(
      () =>
        validateTarget({
          url: "https://example.com",
          addresses: [address],
          allowLoopback,
        }),
      address,
    );
  // Loopback in every spelling.
  for (const address of [
    "::1",
    "0:0:0:0:0:0:0:1",
    "0000:0000:0000:0000:0000:0000:0000:0001",
    "0::1",
    "127.0.0.1",
    "127.1.2.3",
  ])
    rejected(address);
  // Unspecified.
  for (const address of ["::", "0::0", "0:0:0:0:0:0:0:0", "0.0.0.0"])
    rejected(address);
  // Link-local fe80::/10, not only the literal "fe80:" prefix.
  for (const address of ["fe80::1", "FE80::1", "fe90::1", "fea0::1", "febf:ffff::1", "fe80::1%eth0"])
    rejected(address);
  // IPv4-mapped, translated, NAT64 and IPv4-compatible forms, even of
  // addresses that are fine in plain IPv4, and even with loopback allowed.
  for (const address of [
    "::ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f00:1",
    "::FFFF:7F00:1",
    "::ffff:169.254.169.254",
    "::ffff:93.184.216.34",
    "::ffff:0:93.184.216.34",
    "64:ff9b::5db8:d822",
    "::127.0.0.1",
    "::93.184.216.34",
    // 6to4 (2002::/16) of loopback and metadata, and Teredo (2001::/32).
    "2002:7f00:1::1",
    "2002:a9fe:a9fe::1",
    "2002:5db8:d822::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001::1",
  ]) {
    rejected(address);
    rejected(address, true);
  }
  // Cloud metadata hosts outside link-local, in every spelling, even with
  // loopback allowed (AWS IPv6 IMDS and Alibaba Cloud).
  for (const address of [
    "fd00:ec2::254",
    "FD00:EC2::254",
    "fd00:0ec2:0:0:0:0:0:0254",
    "fd00:ec2:0000:0000:0000:0000:0000:0254",
    "100.100.100.200",
  ]) {
    rejected(address);
    rejected(address, true);
  }
  // Only the exact metadata hosts: their private and shared neighbours stay
  // allowed so probes can reach internal services.
  for (const address of [
    "fd00:ec2::253",
    "fd00:ec2::255",
    "fd00::1",
    "100.100.100.199",
    "100.100.100.201",
    "100.64.0.1",
    "10.0.0.1",
    "192.168.1.1",
  ])
    accepted(address);
  // Multicast and deprecated site-local.
  for (const address of ["ff02::1", "FF05::2", "fec0::1"]) rejected(address);
  // Loopback is only accepted when explicitly enabled, in any spelling.
  for (const address of ["::1", "0:0:0:0:0:0:0:1", "127.0.0.1"])
    accepted(address, true);
  // Ordinary global unicast still passes.
  // Global unicast next to the 6to4 and Teredo prefixes passes too.
  for (const address of [
    "2001:db8::1",
    "2001:1::1",
    "2003::1",
    "2606:4700::1111",
    "93.184.216.34",
  ])
    accepted(address);
});
test("probe pins reject metadata, unapproved IPs, non-TLS remote and redirects are not followed", async () => {
  for (const address of [
    "169.254.169.254",
    "fd00:ec2::254",
    "100.100.100.200",
    "0.0.0.0",
    "224.0.0.1",
    "::ffff:127.0.0.1",
    "fe80::1",
  ])
    assert.throws(() =>
      validateTarget({ url: "https://example.com", addresses: [address] }),
    );
  assert.throws(() =>
    validateTarget({ url: "http://10.0.0.1", addresses: ["10.0.0.1"] }),
  );
  let calls = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(302, { location: "http://169.254.169.254/" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const response = await pinnedRequest({
      url: `http://127.0.0.1:${port}`,
      addresses: ["127.0.0.1"],
      allowLoopback: true,
    });
    assert.equal(response.status, 302);
    assert.equal(calls, 1);
    await assert.rejects(
      pinnedRequest({
        url: `http://127.0.0.1:${port}`,
        addresses: ["::1"],
        allowLoopback: true,
      }),
      /dns_address_denied/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("probe adapters return Down, not a rejection, when a driver throws null or undefined", async () => {
  for (const thrown of [null, undefined]) {
    for (const adapter of [mysqlAdapter, postgresqlAdapter, clickhouseAdapter]) {
      const result = await adapter(async () => {
        throw thrown;
      })();
      assert.equal(result.status, "Down");
      assert.equal(result.reason, "probe_failed");
    }
    // An optional section failing the same way keeps the probe Healthy.
    const optional = await postgresqlAdapter(async (sql) => {
      if (sql.includes("pg_stat_activity")) throw thrown;
      return [{ connected: 1 }];
    })();
    assert.equal(optional.status, "Healthy");
  }
});
test("digest totals sum every statement in SQL, not a top 10 whose membership changes", async () => {
  const queries: string[] = [];
  const read: SqlReader = async (sql) => {
    queries.push(sql);
    if (sql.includes("pg_extension")) return [{ installed: 1 }];
    if (sql.includes("pg_stat_statements"))
      return [{ calls: "1200", total_exec_time: "3400.5" }];
    if (sql.includes("performance_schema"))
      return [{ executions: "900", execution_ms: "120" }];
    return [{ connected: 1 }];
  };
  const mysql = await mysqlAdapter(read, { digests: true })();
  const postgresql = await postgresqlAdapter(read, { statements: true })();
  const value = (result: typeof mysql, name: string) =>
    result.capabilities.find((capability) => capability.name === name)?.value;
  assert.equal(value(mysql, "digest_executions_total"), 900);
  assert.equal(value(postgresql, "digest_executions_total"), 1200);
  assert.equal(value(postgresql, "digest_execution_ms_total"), 3400.5);
  const digestQueries = queries.filter((sql) =>
    /events_statements_summary_by_digest|FROM pg_stat_statements/.test(sql),
  );
  assert.equal(digestQueries.length, 2);
  for (const sql of digestQueries) {
    assert.doesNotMatch(sql, /LIMIT/);
    assert.match(sql, /SUM\(/);
  }
});
