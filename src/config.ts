import { resolve } from "node:path";
import { isIP } from "node:net";
import { ExpectedError } from "./expected-error.js";

/**
 * Reads one environment setting. An empty (or blank) value, such as a bare
 * `KEY=` line in .env, is unset, so `??` defaults apply to it.
 */
export function setting(env: NodeJS.ProcessEnv, name: string) {
  return env[name]?.trim() ? env[name] : undefined;
}

/** How much of the hard storage budget the database file may take; the rest is for its WAL and backups. */
export const databaseShare = 0.7;

export function configuration(env: NodeJS.ProcessEnv = process.env) {
  const read = (name: string) => setting(env, name);
  // Plain decimal only: no hex, exponent, sign or surrounding whitespace.
  function parse(name: string, fallback: number, pattern: RegExp) {
    const raw = read(name);
    if (raw === undefined) return fallback;
    if (!pattern.test(raw)) throw new ExpectedError(`Invalid ${name}`);
    return Number(raw);
  }
  function check(name: string, value: number, min: number, max: number) {
    if (!Number.isFinite(value) || value < min || value > max)
      throw new ExpectedError(`Invalid ${name}`);
    return value;
  }
  function number(name: string, fallback: number, min: number, max: number) {
    const value = parse(name, fallback, /^(?:\d+(?:\.\d*)?|\.\d+)$/);
    return check(name, value, min, max);
  }
  function integer(name: string, fallback: number, min: number, max: number) {
    const value = check(name, parse(name, fallback, /^\d+$/), min, max);
    if (!Number.isSafeInteger(value)) throw new ExpectedError(`Invalid ${name}`);
    return value;
  }
  const host = read("HM_HOST") ?? "127.0.0.1";
  if (!isIP(host)) throw new ExpectedError("HM_HOST must be an IP address");
  if (!["127.0.0.1", "::1"].includes(host) && env.HM_TLS_PROXY !== "1")
    throw new ExpectedError("Non-loopback binding requires HM_TLS_PROXY=1");
  // Reverse proxies whose X-Forwarded-For is believed, as exact IPs or CIDRs.
  // Empty (the default) uses the socket peer and ignores forwarded headers.
  const trustedProxies = (read("HM_TRUSTED_PROXIES") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of trustedProxies) {
    const [address, prefix, extra] = entry.split("/");
    const family = isIP(address);
    if (
      !family ||
      extra !== undefined ||
      (prefix !== undefined &&
        !(
          /^\d{1,3}$/.test(prefix) &&
          Number(prefix) <= (family === 4 ? 32 : 128)
        ))
    )
      throw new ExpectedError("HM_TRUSTED_PROXIES must list IP addresses or CIDRs");
  }
  const softSetting = integer("HM_STORAGE_SOFT_MB", 512, 8, 65536) * 1048576;
  const hardBytes = integer("HM_STORAGE_HARD_MB", 768, 16, 65536) * 1048576;
  if (softSetting >= hardBytes)
    throw new ExpectedError("Soft storage budget must be below hard budget");
  // Eviction and soft pressure must begin before the database file is full,
  // which refuses every write, heartbeats too.
  const softBytes = Math.min(softSetting, Math.floor(hardBytes * databaseShare));
  const minRetentionDays = integer("HM_MIN_RETENTION_DAYS", 1, 1, 3650);
  const maxRetentionDays = integer("HM_MAX_RETENTION_DAYS", 365, 1, 3650);
  if (minRetentionDays > maxRetentionDays)
    throw new ExpectedError("Invalid retention bounds");
  const actorKey = read("HM_ACTOR_KEY");
  if (actorKey && Buffer.byteLength(actorKey) < 32)
    throw new ExpectedError("HM_ACTOR_KEY needs at least 32 bytes");
  // Root sampling ceiling; children always follow their parent's decision.
  const maxSampleRate = number("HM_MAX_SAMPLE_RATE", 1, 0, 1);
  const maxDiagnosticSampleRate = number(
    "HM_MAX_DIAGNOSTIC_SAMPLE_RATE",
    maxSampleRate,
    0,
    1,
  );
  if (maxDiagnosticSampleRate < maxSampleRate)
    throw new ExpectedError(
      "Diagnostic ceiling must not be below ordinary sampling ceiling",
    );
  const maxApps = integer("HM_MAX_APPS", 10, 1, 100);
  const bodyBytes = integer("HM_MAX_BODY_BYTES", 262144, 4096, 1048576);
  const maxIngestBatchesPerMinute = integer(
    "HM_MAX_INGEST_BATCHES_PER_MINUTE",
    1200,
    60,
    6000,
  );
  if (maxApps > maxIngestBatchesPerMinute)
    throw new ExpectedError("HM_MAX_APPS must fit the global per-minute batch budget");
  // POST /v1/ingest/traces and /v1/traces: a v2 packet carries up to 1000
  // spans. Never below the generic limit. The storage runtime's 8 MiB queue
  // bound still caps the bytes in flight to the storage owner.
  const traceBodyBytes = Math.max(
    bodyBytes,
    integer("HM_MAX_TRACE_BODY_BYTES", 1048576, 4096, 4194304),
  );
  const alertFormat = read("HM_ALERT_FORMAT") ?? "pulserill";
  if (
    alertFormat !== "pulserill" &&
    alertFormat !== "slack" &&
    alertFormat !== "discord"
  )
    throw new ExpectedError("HM_ALERT_FORMAT must be pulserill, slack or discord");
  // At least two: the installed Console's relayed streams keep a reserve of
  // at least one slot for direct readers (see `consoleStreamLimit`), so one
  // slot would leave the Console no live stream at all.
  const maxSseClients = integer("HM_MAX_SSE_CLIENTS", 50, 1, 200);
  if (maxSseClients < 2)
    throw new ExpectedError(
      "Invalid HM_MAX_SSE_CLIENTS: must be at least 2 (one slot is reserved for direct readers, so 1 leaves the Console no live stream)",
    );
  return Object.freeze({
    host,
    trustedProxies: Object.freeze(trustedProxies),
    port: integer("HM_PORT", 4187, 1, 65535),
    dataDir: resolve(read("HM_DATA_DIR") ?? "./data"),
    softBytes,
    /** The setting is above what the hard budget allows (see databaseShare). */
    softLimited: softBytes < softSetting,
    hardBytes,
    diskHeadroomBytes: integer("HM_DISK_HEADROOM_MB", 128, 0, 65536) * 1048576,
    // Upper bound for startup storage work: schema migration and the integrity
    // check after an unclean shutdown. Ordinary initialisation keeps 10 s.
    storageStartupTimeoutS: integer(
      "HM_STORAGE_STARTUP_TIMEOUT_S",
      3600,
      10,
      86400,
    ),
    maxApps,
    maxServices: integer("HM_MAX_SERVICES", 100, 1, 1000),
    maxEnvironments: integer("HM_MAX_ENVIRONMENTS_PER_APP", 10, 1, 50),
    maxInstances: integer("HM_MAX_INSTANCES", 8, 1, 100),
    maxSeries: integer("HM_MAX_SERIES", 200, 1, 1000),
    maxAppSeries: integer("HM_MAX_APP_SERIES", 2000, 1, 10000),
    maxCustomDefinitions: integer("HM_MAX_CUSTOM_DEFINITIONS", 32, 1, 32),
    maxAppCustomDefinitions: integer(
      "HM_MAX_APP_CUSTOM_DEFINITIONS",
      128,
      1,
      128,
    ),
    maxCustomSeries: integer("HM_MAX_CUSTOM_SERIES", 32, 1, 200),
    maxCustomSamplesPerMinute: integer(
      "HM_MAX_CUSTOM_SAMPLES_PER_MINUTE",
      10000,
      1,
      100000,
    ),
    maxCustomDailyBytes: integer("HM_MAX_CUSTOM_DAILY_MB", 8, 1, 128) * 1048576,
    bodyBytes,
    traceBodyBytes,
    // POST /v1/traces: the largest body, as sent and after gzip
    // decompression (inflation stops here). One limit for both, so a batch
    // is accepted or refused by its size whether or not it is compressed.
    // Never below HM_MAX_TRACE_BODY_BYTES, at most 4 MiB (the proxy's limit).
    otlpDecodedBytes: Math.max(
      traceBodyBytes,
      integer("HM_MAX_OTLP_DECODED_BYTES", 4194304, 4096, 4194304),
    ),
    maxBatchMetrics: integer("HM_MAX_BATCH_METRICS", 200, 1, 1000),
    requestsPerMinute: integer("HM_REQUESTS_PER_MINUTE", 120, 10, 1000),
    maxIngestBatchesPerMinute,
    maxIngestPointsPerMinute: integer(
      "HM_MAX_INGEST_POINTS_PER_MINUTE",
      30000,
      1000,
      100000,
    ),
    maxAppBatchesPerMinute: integer(
      "HM_MAX_APP_BATCHES_PER_MINUTE",
      600,
      30,
      3000,
    ),
    maxAppPointsPerMinute: integer(
      "HM_MAX_APP_POINTS_PER_MINUTE",
      10000,
      500,
      50000,
    ),
    maxConnections: integer("HM_MAX_CONNECTIONS", 256, 10, 1000),
    maxSseClients,
    maxQueryDays: integer("HM_MAX_QUERY_DAYS", 180, 1, 365),
    maxQueryPoints: integer("HM_MAX_QUERY_POINTS", 1000, 10, 2000),
    // New traces per app per minute (distinct trace ids, all environments).
    maxTracesPerMinute: integer("HM_MAX_TRACES_PER_MINUTE", 6000, 1, 60000),
    // Spans per trace, counted across all services of the trace.
    maxSpans: integer("HM_MAX_SPANS", 2000, 1, 10000),
    // Spans in one root-to-leaf chain (all services); a cycle guard. Ingest
    // walks up to this many stored ancestors per span (about 2.5 us each),
    // so a 1000-span packet that continues 1000 traces at the limit costs
    // about 0.4 s at 128 and 0.8 s at 256, well inside the 5 s storage
    // request deadline.
    maxTraceDepth: integer("HM_MAX_TRACE_DEPTH", 128, 1, 256),
    // Stored spans per app and environment per second (protocol v2 and OTLP;
    // v1 spans count as metric points), over 10-second windows; the minimum
    // fits a full v2 packet.
    maxSpansPerSecond: integer("HM_MAX_SPANS_PER_SECOND", 2000, 100, 10000000),
    gatewayCount: integer("HM_GATEWAY_COUNT", 1, 1, 1024),
    gatewayTtlMs: integer("HM_GATEWAY_SETTINGS_TTL_S", 3600, 5, 86400) * 1000,
    // How far in the future a protocol v2 span may end (sender clock ahead).
    traceClockSkewMs: integer("HM_TRACE_CLOCK_SKEW_MS", 60000, 5000, 300000),
    // How long ago an OTLP span may have ended. Collectors retry and queue
    // exports through outages, so this is longer than protocol v2's fixed
    // 5 minutes (the SDK expires its packets after 4). Retention counts from
    // arrival, so a late span is kept as long as any other.
    otlpMaxSpanAgeSeconds: integer(
      "HM_OTLP_MAX_SPAN_AGE_SECONDS",
      3600,
      300,
      86400,
    ),
    minRetentionDays,
    maxRetentionDays,
    maxSampleRate,
    maxDiagnosticSampleRate,
    maxDiagnosticSeconds: integer("HM_MAX_DIAGNOSTIC_SECONDS", 900, 60, 3600),
    minProbeSeconds: integer("HM_MIN_PROBE_SECONDS", 30, 15, 3600),
    actorKey,
    alertFormat,
    // For a chat webhook the URL itself is the secret.
    alertUrl: read("HM_ALERT_URL"),
    alertIps: (read("HM_ALERT_IPS") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    alertToken: read("HM_ALERT_TOKEN"),
    alertAllowLoopback: read("HM_ALERT_ALLOW_LOOPBACK") === "1",
    // As configured: the Console checks it, and alerts link to it.
    consoleOrigin: read("HM_CONSOLE_ORIGIN"),
    // Off only where a backup is taken before every upgrade.
    preMigrationSnapshot: read("HM_PRE_MIGRATION_SNAPSHOT") !== "0",
  });
}
export type Configuration = ReturnType<typeof configuration>;

export function defaultPolicy(config: Configuration) {
  const days = (value: number) =>
    Math.min(config.maxRetentionDays, Math.max(config.minRetentionDays, value));
  return {
    minuteDays: days(7),
    fiveMinuteDays: days(30),
    hourlyDays: days(180),
    traceHours: Math.min(168, config.maxRetentionDays * 24),
    eventDays: days(14),
    incidentDays: days(180),
    sampleRate: config.maxSampleRate,
    staleSeconds: 120,
    failureObservations: 3,
    recoveryObservations: 2,
    errorRate: 0.05,
    latencyMs: 1000,
    backlogAgeSeconds: 1800,
    probeSeconds: Math.max(60, config.minProbeSeconds),
    alertsEnabled: true,
  };
}
export type Policy = ReturnType<typeof defaultPolicy>;

/**
 * Collector stream slots the installed Console's relayed streams may hold
 * together: HM_MAX_SSE_CLIENTS minus a reserve of one fifth (at least one)
 * that only other stream holders can use, so Console users can never take
 * every slot from direct readers.
 */
export function consoleStreamLimit(maxSseClients: number) {
  return maxSseClients - Math.max(1, Math.ceil(maxSseClients / 5));
}
