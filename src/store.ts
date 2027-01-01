import { enqueueHistory } from "./history.js";
import { TraceDemand } from "./trace-policy.js";
import { MemoryTraces } from "./memory-traces.js";
import type { TraceResult } from "./trace-ingest.js";
import Database from "better-sqlite3";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  statSync,
  statfsSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import {
  copyBeforeMigration,
  expirePreMigrationCopy,
  preMigrationDirectory,
} from "./pre-migration.js";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { migrations } from "./migrations.js";
import { ExpectedError } from "./expected-error.js";
import { recordSampling } from "./diagnostics.js";
import { recordQueueBatch } from "./queues.js";
import {
  indexedMetricBytes,
  bucketTextBytes,
  recordMetricStorage,
  storageCapacity,
  backfillMetricStorage,
  releaseMetricStorage,
  evictMetricStorage,
  evictionFloorMs,
  type MetricStorageDelta,
} from "./storage-capacity.js";
import { buckets, type MetricName } from "../sdk/metrics.js";
import type { Labels } from "../sdk/types.js";
import {
  bucketProfiles,
  type CustomDefinition,
  type MetricKind,
} from "../sdk/custom.js";
import {
  databaseShare,
  defaultPolicy,
  retentionHours,
  type Configuration,
  type Policy,
} from "./config.js";
import {
  catalog,
  labelKeys,
  canonicalLabels,
  credentialSchema,
  mayIngest,
  registrationSchema,
  defaultDiagnostics,
  MonitorError,
  unregisteredCustomLabel,
  validateMetric,
  validateQueueRegistration,
  percentile,
  customMutationSchema,
  validateCustomDefinition,
  sourcePolicySchema,
  type CredentialSpec,
  type IngestKind,
  type Scope,
  type Registration,
  type Identity,
  type Metric,
  type MetricsBatch,
  type Heartbeat,
  type QueueBatch,
  type TracesBatchV2,
  type HealthStatus,
} from "./protocol.js";

type Param = string | number | null;
export type Credential = {
  id: string;
  spec: CredentialSpec;
  revoked_at: number | null;
};
export type Rollup = {
  app: string;
  environment: string;
  service: string;
  instance: string;
  metric: string;
  labels: string;
  resolution: number;
  bucket: number;
  value: number;
  count: number;
  sum: number;
  buckets: string;
  measured: number;
  received: number;
  estimated_bytes: number;
};
/** A rollup of a read; instance null: summed over every instance. */
type MergedRollup = Omit<Rollup, "instance"> & { instance: string | null };
/** A row of an aggregated read; service null: summed over every service. */
type AggregateRow = Omit<Rollup, "service" | "estimated_bytes"> & {
  service: string | null;
};
export type State = {
  app: string;
  environment: string;
  service: string;
  status: HealthStatus;
  candidate: HealthStatus;
  streak: number;
  reason: string;
  changed: number;
  evaluated: number;
};
export type Incident = {
  id: number;
  app: string;
  environment: string;
  service: string;
  status: HealthStatus;
  reason: string;
  opened: number;
  updated: number;
  resolved: number | null;
  acknowledged: number | null;
  actor: string | null;
};
/** The oldest bucket of a resolution, Infinity without rows. */
export type HistoryStart = (resolution: number) => number;
export type Query = Scope &
  Labels & {
    service?: string;
    instance?: string;
    metric?: string;
    from: number;
    to: number;
    resolution: number;
    limit: number;
    cursor?: number;
    aggregate?: string;
    downsample?: string;
  };
/** An instance counts as active while it sent within this window. */
const activeInstanceMs = 300000;
/** The newest boots (restarts) of an instance that are kept. */
const bootsPerInstance = 8;
/** Seconds until an instance last seen at `lastSeen` stops being active. */
const idleAfter = (lastSeen: number, now: number) =>
  Math.max(1, Math.ceil((lastSeen + activeInstanceMs - now) / 1000));
/**
 * A series counts toward the series ceilings while it was written within
 * this window (#180). It equals the eviction floor, so the history that is
 * never evicted holds at most the ceiling's series per instance.
 */
const activeSeriesMs = evictionFloorMs;
/** How far a packet's end (a v2 trace packet's aside) may be ahead of the collector's clock. */
export const packetClockSkewMs = 5000;
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function permits(credential: Credential, scope: Scope) {
  if (
    credential.spec.authority === "installation" &&
    (credential.spec.role === "read" ||
      (credential.spec.role === "admin" && credential.spec.provisioning))
  )
    return true;
  return credential.spec.scopes.some(
    (s) => s.app === scope.app && s.environment === scope.environment,
  );
}

/**
 * Takes exclusive ownership of a data directory for the caller's lifetime.
 * An exclusive OS lock makes ownership exact: the kernel drops it however the
 * process ends, and every process or container using this directory on the
 * host sees it. A recorded PID cannot do this, because containers reuse PID 1
 * across restarts. Close the returned handle to release ownership.
 */
export function ownDataDirectory(dataDir: string): Database.Database {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dataDir, 0o700);
  const lock = new Database(join(dataDir, "monitor.lock"), { timeout: 0 });
  try {
    if (process.platform !== "win32")
      chmodSync(join(dataDir, "monitor.lock"), 0o600);
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY")
      throw new ExpectedError(
        `Another collector owns this database: one is already running on ${dataDir}; stop it first`,
      );
    throw error;
  }
  return lock;
}
type SourcePolicy = ReturnType<Store["sourcePolicy"]>["policy"];
/** One OTLP resource group: a protocol v2 packet without its receipt fields. */
export type OtlpTraces = Omit<
  TracesBatchV2,
  "version" | "boot" | "sequence" | "start" | "end"
>;
export const traceBoot = "traces";
/**
 * Startup work that may take minutes on a large database, reported by the
 * Store constructor as it begins; "done" follows the last of them.
 */
export type StartupWork =
  | { phase: "copying"; from: number; to: number }
  | { phase: "migrating"; from: number; to: number }
  | { phase: "history" }
  | { phase: "checking" }
  | { phase: "done" };
export function rejectNewerSchema(version: number) {
  if (version > migrations.at(-1)!.version)
    throw new ExpectedError(
      `Database schema is newer than this collector: schema ${version}, this release supports up to ${migrations.at(-1)!.version}. Run the newer release or restore a backup made by this one; the database was not changed`,
    );
}
/** Disk use of the data directory against the configured budgets. */
export function storageUse(config: Configuration) {
  // Include owned backup/staging, WAL, SHM and all other regular files
  // recursively; not the copy made before an upgrade, as large as the database
  // itself, which would stop ingest right after one.
  let bytes = 0;
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (path !== join(config.dataDir, preMigrationDirectory)) visit(path);
      } else if (entry.isFile()) bytes += statSync(path).size;
    }
  };
  visit(config.dataDir);
  const fs = statfsSync(config.dataDir);
  const freeBytes = fs.bavail * fs.bsize;
  const pressure =
    freeBytes < config.diskHeadroomBytes || bytes >= config.hardBytes
      ? "hard"
      : bytes >= config.softBytes
        ? "soft"
        : "normal";
  return {
    bytes,
    freeBytes,
    pressure,
    softBytes: config.softBytes,
    hardBytes: config.hardBytes,
  };
}
export class Store {
  readonly memoryTraces?: MemoryTraces;
  /**
   * ClickHouse was seen to hold every metric and event of this database, so
   * only the recent rows must stay here (see history.ts).
   */
  historyCopied = false;
  readonly demand: TraceDemand;
  diskStatus: "normal" | "low_disk" | "disk_full" = "normal";
  clickhouseUnavailable = false;
  /** False until ClickHouse has the tables: reads may work, traces are refused. */
  tracesReady = true;
  /** When traces were last missing: ClickHouse was down or refused writes. */
  tracesLostAt = -Infinity;
  get clickhouseStatus() {
    return this.clickhouseUnavailable || !this.tracesReady ? "unavailable" as const : this.diskStatus;
  }
  recordTraces(results: TraceResult[], now = Date.now()) {
    this.transaction(() => {
      this.withTransaction(()=>this.demand.observe(results,now));
      for (const id of new Set(results.map(r=>r.credential)))
        this.run("UPDATE credentials SET last_used=? WHERE id=?", now, id);
      for (const result of results) for (const d of result.drops) {
        this.run("INSERT INTO span_rejects(app,environment,service,bucket,reason,spans,traces) VALUES(?,?,?,?,?,?,?) ON CONFLICT(app,environment,service,bucket,reason) DO UPDATE SET spans=spans+excluded.spans,traces=traces+excluded.traces",
          d.app,d.environment,d.service,Math.floor(now/3600000)*3600000,d.reason,d.spans,d.traces);
        if (d.reason === "span_quota") this.withTransaction(()=>this.quotaDropped(d,d.reason,d.spans,d.traces,now));
      }
      this.bump();
    });
  }
  readonly db: Database.Database;
  readonly pageBytes: number;
  readonly filename: string;
  private readonly statements = new Map<string, Database.Statement>();
  /** Marks this owner's collector_owner row; the directory lock excludes others. */
  readonly boot = "lock:" + randomUUID();
  private readonly lock: Database.Database;
  failure: string | null = null;
  lastWriteMs = 0;
  /**
   * Per open transaction, outermost first: what undoes its in-memory changes
   * if it rolls back, and what runs once the outermost one commits.
   */
  private readonly transactionMemory: {
    undo: (() => void)[];
    committed: (() => void)[];
  }[] = [];
  /** Quota drops not yet logged, per app, environment and reason. */
  private readonly dropWarnings = new Map<
    string,
    { at: number; spans: number; traces: number }
  >();
  /** Receives the rate-limited quota drop warning (the server's logger). */
  warn: (fields: object, message: string) => void = () => {};
  private maintenanceCursor = 0;
  private nextCheckpointAt = 0;
  lastCheckpoint: { at: number; busy: number; log: number; checkpointed: number } | null = null;
  private nextReclaimAt = 0;
  /** Free pages the next maintenance pass returns to the disk under pressure. */
  private reclaimPages = 16;
  private nextCopyCheckAt = 0;
  private readonly auditCleanupCursors = new Map<string, number>();
  lastMaintenance = {
    totalMs: 0,
    filesystemMs: 0,
    transactionMs: 0,
    checkpointMs: 0,
    vacuumMs: 0,
    deletedRows: 0,
    pending: false,
    pressure: false,
    exceededBudget: false,
  };
  constructor(
    readonly config: Configuration,
    startupWork?: (work: StartupWork) => void,
  ) {
    this.demand = new TraceDemand(config.maxSpansPerSecond, config.spanBurstSeconds/10);
    if (process.env.NODE_TEST_CONTEXT) this.memoryTraces = new MemoryTraces(config,this);
    this.lock = ownDataDirectory(config.dataDir);
    this.filename = join(config.dataDir, "monitor.sqlite");
    let copied = false;
    try {
      const latest = migrations.at(-1)!.version;
      if (config.preMigrationSnapshot)
        copied = copyBeforeMigration(
          this.filename,
          config.dataDir,
          latest,
          config.diskHeadroomBytes,
          (from) => startupWork?.({ phase: "copying", from, to: latest }),
        );
      this.db = new Database(this.filename, { timeout: 100 });
      this.db.pragma("trusted_schema = OFF");
    } catch (error) {
      this.lock.close();
      throw error;
    }
    let claimed = false;
    const schemaVersion = () =>
      this.db.pragma("user_version", { simple: true }) as number;
    try {
      // Refused before any persistent PRAGMA or schema change.
      rejectNewerSchema(schemaVersion());
      this.pageBytes = this.db.pragma("page_size", { simple: true }) as number;
      this.db.pragma("foreign_keys = ON");
      if (!schemaVersion()) this.db.pragma("auto_vacuum = INCREMENTAL");
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = FULL");
      this.db.pragma("wal_autocheckpoint = 256");
      this.db.pragma("journal_size_limit = 4194304");
      // Keep historical DDL intact for rollback. Reserve space for the schema
      // 13 index without querying any retired trace tables.
      const spanParentIndexBytes = () => 131072 + Number(this.db.pragma("page_count", { simple: true })) * Number(this.db.pragma("page_size", { simple: true }));
      const migrate = () => {
        const version = schemaVersion();
        for (const migration of migrations.filter((m) => m.version > version)) {
          if (migration.version === 11 && version > 0) {
            // The event read index is optional growth on an existing database.
            // Reserve for its B-tree and WAL before any DDL in this transaction;
            // retain v10 intact if physical headroom is insufficient.
            const events = this.one<{ count: number }>(
              "SELECT COUNT(*) AS count FROM events",
            )!.count;
            this.ensureStorage(true, 131072 + events * 1024);
          }
          if (migration.version === 13 && version > 0)
            this.migrationSpace(13, "span parent index", spanParentIndexBytes());
          this.db.exec(migration.sql);
          this.db.pragma(`user_version = ${migration.version}`);
        }
      };
      this.transaction(() => {
        // Recheck under the writer lock: concurrent startups may have raced
        // the first read. The owner claim commits with the migrations run
        // here; the directory lock keeps other collectors out after it.
        const version = schemaVersion();
        rejectNewerSchema(version);
        // close() deletes the owner row, so a row left here means the last
        // owner stopped without closing (crash, kill, power loss).
        const unclean =
          version > 0 &&
          this.one("SELECT 1 FROM collector_owner WHERE id=1") !== undefined;
        // A full check reads the whole file (minutes on a large database with
        // a cold cache), so it runs only when the last owner did not close.
        // It precedes every write: a damaged file fails start-up before
        // anything is committed to it. The copy before a migration was
        // checked just now, and nothing has written since.
        if (unclean && !copied) {
          startupWork?.({ phase: "checking" });
          if (this.db.pragma("quick_check", { simple: true }) !== "ok")
            throw new ExpectedError(
              "SQLite integrity check failed; preserve files and restore a verified backup",
            );
        }
        if (version > 0 && version < migrations.at(-1)!.version)
          startupWork?.({
            phase: "migrating",
            from: version,
            to: migrations.at(-1)!.version,
          });
        migrate();
        this.run(
          "INSERT OR REPLACE INTO collector_owner VALUES(1,?,?)",
          process.pid,
          this.boot,
        );
      });
      claimed = true;
      this.transaction(() => {
        // Estimates are derived data. Refresh older coefficients/configurations without
        // rewriting operator definitions, revisions or audit records at restart.
        for (const row of this.all<{ definition: string }>(
          "SELECT definition FROM custom_definitions",
        )) {
          const definition = JSON.parse(row.definition) as CustomDefinition;
          const estimate = this.customEstimate(definition);
          this.run(
            "UPDATE custom_definitions SET daily_bytes=?,retained_bytes=? WHERE app=? AND environment=? AND service=? AND name=?",
            estimate.dailyBytes,
            estimate.retainedBytes,
            definition.app,
            definition.environment,
            definition.service,
            definition.name,
          );
        }
      });
      startupWork?.({ phase: "done" });
      this.db.pragma(
        `max_page_count = ${Math.floor((config.hardBytes * databaseShare) / this.pageBytes)}`,
      );
      backfillMetricStorage(this);
      if (process.platform !== "win32")
        for (const suffix of ["", "-wal", "-shm"]) {
          if (existsSync(this.filename + suffix))
            chmodSync(this.filename + suffix, 0o600);
        }
    } catch (error) {
      if (claimed) {
        try {
          this.run("DELETE FROM collector_owner WHERE boot=?", this.boot);
        } catch {
          // Preserve the original startup failure if storage also fails cleanup.
        }
      }
      this.statements.clear();
      this.db.close();
      this.lock.close();
      throw error;
    }
  }
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (statement) this.statements.delete(sql);
    else {
      statement = this.db.prepare(sql);
      // Read-filter combinations cannot make statement retention unbounded.
      if (this.statements.size >= 128)
        this.statements.delete(this.statements.keys().next().value!);
    }
    this.statements.set(sql, statement);
    return statement;
  }
  all<T>(sql: string, ...params: Param[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }
  one<T>(sql: string, ...params: Param[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined;
  }
  run(sql: string, ...params: Param[]) {
    return this.statement(sql).run(...params);
  }
  transaction<T>(work: () => T): T {
    const start = performance.now();
    const memory: (typeof this.transactionMemory)[number] = {
      undo: [],
      committed: [],
    };
    this.transactionMemory.push(memory);
    let result: T;
    try {
      result = this.db.transaction(work).immediate();
    } catch (error) {
      this.transactionMemory.pop();
      for (const step of memory.undo.reverse()) step();
      const code = (error as { code?: string }).code;
      if (code?.startsWith("SQLITE_")) this.failure = code;
      throw error;
    } finally {
      this.lastWriteMs = performance.now() - start;
    }
    this.transactionMemory.pop();
    this.failure = null;
    // A savepoint's changes commit or roll back with its outer transaction.
    const outer = this.transactionMemory.at(-1);
    if (outer) {
      outer.undo.push(...memory.undo);
      outer.committed.push(...memory.committed);
    } else
      for (const step of memory.committed)
        try {
          step();
        } catch (error) {
          // Committed is committed: a failing step must not fail the
          // transaction (in a group commit, every packet in it) or skip the
          // steps after it.
          try {
            this.warn(
              { code: "post_commit_step_failed", error: String(error) },
              "an in-memory step after a committed transaction failed",
            );
          } catch {
            // The logger itself failed; nothing left to report it to.
          }
        }
    return result;
  }
  /**
   * Work tied to the current transaction: `committed` runs after the
   * outermost transaction commits; `undo` restores in-memory state changed
   * meanwhile if the transaction rolls back.
   */
  private withTransaction(committed: () => void, undo?: () => void) {
    const memory = this.transactionMemory.at(-1);
    if (!memory) throw new Error("withTransaction outside a transaction");
    memory.committed.push(committed);
    if (undo) memory.undo.push(undo);
  }
  bump() {
    this.run("UPDATE metadata SET value=value+1 WHERE key='sequence'");
  }
  sequence() {
    return this.one<{ value: number }>(
      "SELECT value FROM metadata WHERE key='sequence'",
    )!.value;
  }
  register(input: unknown, now = Date.now()) {
    const service = registrationSchema.parse(input);
    validateQueueRegistration(service);
    this.transaction(() => {
      if (!this.one("SELECT id FROM apps WHERE id=?", service.app)) {
        if (
          this.one<{ count: number }>("SELECT COUNT(*) AS count FROM apps")!
            .count >= this.config.maxApps
        )
          throw new MonitorError(409, "app_limit");
        this.run(
          "INSERT INTO apps(id,created_at,display_name,changed) VALUES(?,?,?,?)",
          service.app,
          now,
          service.app,
          now,
        );
      }
      if (
        !this.one(
          "SELECT id FROM environments WHERE app=? AND id=?",
          service.app,
          service.environment,
        )
      ) {
        if (
          this.one<{ count: number }>(
            "SELECT COUNT(*) AS count FROM environments WHERE app=?",
            service.app,
          )!.count >= this.config.maxEnvironments
        )
          throw new MonitorError(409, "environment_limit");
        if (
          this.one<{ count: number }>(
            "SELECT COUNT(*) AS count FROM environments",
          )!.count >= this.config.maxServices
        )
          throw new MonitorError(409, "environment_limit");
        this.run(
          "INSERT INTO environments VALUES(?,?,?,0,?,?)",
          service.app,
          service.environment,
          service.environment,
          now,
          now,
        );
      }
      if (!this.service(service)) {
        if (
          this.one<{ count: number }>("SELECT COUNT(*) AS count FROM services")!
            .count >= this.config.maxServices
        )
          throw new MonitorError(409, "service_limit");
        for (const dependency of service.dependencies)
          if (!this.service({ ...service, service: dependency }))
            throw new MonitorError(422, "unknown_dependency");
        if (service.dependencies.includes(service.service))
          throw new MonitorError(422, "self_dependency");
        this.run(
          "INSERT INTO services(app,environment,id,config,created,changed) VALUES(?,?,?,?,?,?)",
          service.app,
          service.environment,
          service.service,
          JSON.stringify(service),
          now,
          now,
        );
      } else {
        // Registry identities are immutable; changed allowlists require explicit operator reprovisioning.
        if (JSON.stringify(this.service(service)) !== JSON.stringify(service))
          throw new MonitorError(409, "registration_conflict");
      }
      this.bump();
    });
    return service;
  }
  service(scope: Scope & { service: string }) {
    const row = this.one<{ config: string }>(
      "SELECT config FROM services WHERE app=? AND environment=? AND id=?",
      scope.app,
      scope.environment,
      scope.service,
    );
    return row ? (JSON.parse(row.config) as Registration) : undefined;
  }
  sourcePolicy(scope: Scope & { service: string }) {
    const row = this.one<{ policy: string; revision: number }>(
      "SELECT policy,revision FROM services WHERE app=? AND environment=? AND id=?",
      scope.app,
      scope.environment,
      scope.service,
    );
    const defaults = {
      enabled: true,
      maxSeries: this.config.maxSeries,
      maxInstances: this.config.maxInstances,
      maxBatchesPerMinute: this.config.requestsPerMinute,
      maxPointsPerMinute: Math.min(50000,this.config.maxAppPointsPerMinute),
    };
    const policy = sourcePolicySchema.parse({
      ...defaults,
      ...(row ? JSON.parse(row.policy) : {}),
    });
    // A saved policy never exceeds the current environment ceilings, so a
    // restart with lower limits tightens admission (and matches health).
    for (const key of [
      "maxSeries",
      "maxInstances",
      "maxBatchesPerMinute",
      "maxPointsPerMinute",
    ] as const)
      policy[key] = Math.min(policy[key], defaults[key]);
    return { revision: row?.revision ?? 0, policy };
  }
  services(scope?: Scope) {
    return this.all<{ config: string }>(
      "SELECT config FROM services" +
        (scope ? " WHERE app=? AND environment=?" : "") +
        " ORDER BY app,environment,id",
      ...(scope ? [scope.app, scope.environment] : []),
    ).map((r) => JSON.parse(r.config) as Registration);
  }
  customDefinitions(scope: Scope, service?: string) {
    return this.all<{
      definition: string;
      actor: string;
      reason: string;
      created: number;
      changed: number;
      daily_bytes: number;
      retained_bytes: number;
    }>(
      "SELECT * FROM custom_definitions WHERE app=? AND environment=?" +
        (service ? " AND service=?" : "") +
        " ORDER BY service,name",
      scope.app,
      scope.environment,
      ...(service ? [service] : []),
    ).map((row) => ({
      definition: JSON.parse(row.definition) as CustomDefinition,
      actor: row.actor,
      reason: row.reason,
      created: row.created,
      changed: row.changed,
      dailyBytes: row.daily_bytes,
      retainedBytes: row.retained_bytes,
    }));
  }
  customDefinition(scope: Scope & { service: string }, name: string) {
    const row = this.one<{ definition: string }>(
      "SELECT definition FROM custom_definitions WHERE app=? AND environment=? AND service=? AND name=?",
      scope.app,
      scope.environment,
      scope.service,
      name,
    );
    return row ? (JSON.parse(row.definition) as CustomDefinition) : undefined;
  }
  /**
   * Series written within activeSeriesMs, in one service or, without one, in
   * the whole app; `builtin` leaves custom series out. The series ceilings
   * count only these, so a series that stopped being written frees its place
   * an hour later whatever history it still has.
   */
  private activeSeries(
    app: string,
    now: number,
    service?: { environment: string; service: string },
    builtin = false,
  ) {
    const kind = builtin ? " AND s.metric NOT LIKE 'custom.%'" : "";
    // The app count goes service by service (CROSS JOIN fixes that order),
    // so each count is a range of the series_active index rather than a scan
    // of every stored series.
    return service
      ? this.one<{ count: number }>(
          `SELECT COUNT(*) AS count FROM series s WHERE s.app=? AND s.environment=? AND s.service=? AND s.last_seen>?${kind}`,
          app,
          service.environment,
          service.service,
          now - activeSeriesMs,
        )!.count
      : this.one<{ count: number }>(
          `SELECT COUNT(*) AS count FROM services v CROSS JOIN series s ON s.app=v.app AND s.environment=v.environment AND s.service=v.id AND s.last_seen>? WHERE v.app=?${kind}`,
          now - activeSeriesMs,
          app,
        )!.count;
  }
  /**
   * Deletes a scope's series rows that have no rollup row left, at most
   * `limit`, so a series whose history was evicted or expired is gone. A
   * series' rows are in buckets at most packetClockSkewMs after its
   * last_seen (its latest write's time), and rollups are deleted oldest bucket first in each
   * resolution, so a series last seen before every resolution's oldest
   * remaining bucket has no row left.
   */
  private releaseSeries(scope: Scope, now: number, limit: number) {
    const oldest = Math.min(
      ...[60000, 300000, 3600000].map(
        (resolution) =>
          this.one<{ bucket: number }>(
            "SELECT bucket FROM rollups WHERE app=? AND environment=? AND resolution=? ORDER BY bucket LIMIT 1",
            scope.app,
            scope.environment,
            resolution,
          )?.bucket ?? Infinity,
      ),
    );
    const before = Math.min(oldest - packetClockSkewMs, now - activeSeriesMs);
    let deleted = 0;
    for (const { id } of this.all<{ id: string }>(
      "SELECT id FROM services WHERE app=? AND environment=?",
      scope.app,
      scope.environment,
    )) {
      if (deleted >= limit) break;
      deleted += this.run(
        "DELETE FROM series WHERE rowid IN (SELECT rowid FROM series WHERE app=? AND environment=? AND service=? AND last_seen<? LIMIT ?)",
        scope.app,
        scope.environment,
        id,
        before,
        limit - deleted,
      ).changes;
    }
    return deleted;
  }
  /**
   * A definition's estimated growth at the service's active instances (seen
   * within activeInstanceMs, at least one): an instance that stops sending
   * stops counting five minutes later (#189). Trace identities (boot
   * traceBoot) write no metrics and are not counted.
   */
  customEstimate(definition: CustomDefinition, now = Date.now()) {
    const policy = this.policy(definition).policy;
    const count = this.one<{ count: number }>(
      "SELECT COUNT(DISTINCT instance) AS count FROM instances WHERE app=? AND environment=? AND service=? AND boot<>? AND last_seen>?",
      definition.app,
      definition.environment,
      definition.service,
      traceBoot,
      now - activeInstanceMs,
    )!.count;
    const instances = Math.max(1, count);
    const labelBytes = Object.entries(definition.labels).reduce(
      (bytes, [key, values]) =>
        bytes +
        Buffer.byteLength(key) +
        Math.max(...values.map((value) => Buffer.byteLength(value))) +
        8,
      2,
    );
    const pageBytes = this.pageBytes;
    // Sized from this definition's name, label keys and longest label values
    // and a maximum-length stable instance (96 bytes): the instances to come
    // are not known. Full-retention measurements stay below it.
    const rowBytes = indexedMetricBytes(
      definition,
      definition.name,
      labelBytes,
      96,
      bucketTextBytes(
        definition.bucketProfile
          ? bucketProfiles[definition.bucketProfile].length + 1
          : 0,
        definition.maxSamplesPerMinute,
      ),
      pageBytes,
    );
    // Reserve every minute even for a declared slower source. A source cannot understate frequency to bypass admission.
    const dailyBytes =
      definition.maxSeries * instances * rowBytes * (1440 + 288 + 24);
    const retainedBytes =
      definition.maxSeries *
      instances *
      rowBytes *
      (1440 * policy.minuteDays +
        288 * policy.fiveMinuteDays +
        24 * policy.hourlyDays);
    return { dailyBytes, retainedBytes, instances, rowBytes };
  }
  /**
   * Custom history follows the app's size-based retention like built-in
   * history, so admission bounds only a definition's estimated daily growth
   * at the service's active instances (HM_MAX_CUSTOM_DAILY_MB).
   */
  private customAdmission(definition: CustomDefinition, now: number) {
    const estimate = this.customEstimate(definition, now);
    if (estimate.dailyBytes > this.config.maxCustomDailyBytes) {
      // The daily estimate is linear in maxSeries, so the answer can say how
      // many series of this shape would fit.
      const seriesDailyBytes = estimate.dailyBytes / definition.maxSeries;
      throw new MonitorError(409, "custom_storage_reservation", {
        capacity: {
          dailyLimitBytes: this.config.maxCustomDailyBytes,
          requestedDailyBytes: estimate.dailyBytes,
          seriesDailyBytes,
          instances: estimate.instances,
          seriesFit: Math.floor(
            this.config.maxCustomDailyBytes / seriesDailyBytes,
          ),
        },
      });
    }
    return estimate;
  }
  changeCustomDefinition(
    input: unknown,
    actor: string,
    nonce: string,
    now = Date.now(),
  ) {
    const mutation = customMutationSchema.parse(input);
    const definition = validateCustomDefinition({
      ...mutation.definition,
      revision: mutation.revision + 1,
    } as CustomDefinition);
    this.ensureStorage(false, 65536);
    return this.transaction(() => {
      if (!this.service(definition))
        throw new MonitorError(404, "unknown_source");
      const before = this.customDefinition(definition, definition.name);
      this.ensureStorage(!before || definition.enabled, 65536);
      if ((before?.revision ?? 0) !== mutation.revision)
        throw new MonitorError(409, "revision_conflict");
      if (
        definition.maxSeries >
          Math.min(this.config.maxCustomSeries, this.config.maxSeries) ||
        definition.maxSamplesPerMinute > this.config.maxCustomSamplesPerMinute
      )
        throw new MonitorError(422, "custom_definition_bound");
      if (before) {
        const immutable = [
          "kind",
          "unit",
          "bucketProfile",
          "updateBehavior",
          "signed",
          "maxSeries",
          "maxSamplesPerMinute",
          "expectedCadenceSeconds",
        ] as const;
        if (
          immutable.some((key) => before[key] !== definition[key]) ||
          JSON.stringify(Object.keys(before.labels).sort()) !==
            JSON.stringify(Object.keys(definition.labels).sort()) ||
          Object.entries(before.labels).some(([key, values]) =>
            values.some((value) => !definition.labels[key].includes(value)),
          )
        )
          throw new MonitorError(409, "custom_semantics_immutable");
      } else {
        const counts = this.one<{ service_count: number; app_count: number }>(
          "SELECT COUNT(*) AS app_count,SUM(CASE WHEN environment=? AND service=? THEN 1 ELSE 0 END) AS service_count FROM custom_definitions WHERE app=?",
          definition.environment,
          definition.service,
          definition.app,
        )!;
        if (
          counts.app_count >= this.config.maxAppCustomDefinitions ||
          counts.service_count >= this.config.maxCustomDefinitions
        )
          throw new MonitorError(409, "custom_definition_limit");
        const reservedSeries = this.customDefinitions(
          definition,
          definition.service,
        ).reduce((total, row) => total + row.definition.maxSeries, 0);
        const appReservedSeries = this.all<{ definition: string }>(
          "SELECT definition FROM custom_definitions WHERE app=?",
          definition.app,
        ).reduce(
          (total, row) =>
            total + (JSON.parse(row.definition) as CustomDefinition).maxSeries,
          0,
        );
        const builtinServiceSeries = this.activeSeries(
          definition.app,
          now,
          definition,
          true,
        );
        const builtinAppSeries = this.activeSeries(
          definition.app,
          now,
          undefined,
          true,
        );
        if (
          builtinServiceSeries + reservedSeries + definition.maxSeries >
            this.config.maxSeries ||
          builtinAppSeries + appReservedSeries + definition.maxSeries >
            this.config.maxAppSeries
        )
          throw new MonitorError(409, "series_reservation");
      }
      const estimate = definition.enabled
        ? this.customAdmission(definition, now)
        : this.customEstimate(definition, now);
      if (this.one("SELECT nonce FROM actor_nonces WHERE nonce=?", nonce))
        throw new MonitorError(409, "assertion_replayed");
      this.run("INSERT INTO actor_nonces VALUES(?,?)", nonce, now + 120000);
      this.run(
        "INSERT INTO custom_definitions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(app,environment,service,name) DO UPDATE SET definition=excluded.definition,revision=excluded.revision,enabled=excluded.enabled,actor=excluded.actor,reason=excluded.reason,changed=excluded.changed,daily_bytes=excluded.daily_bytes,retained_bytes=excluded.retained_bytes",
        definition.app,
        definition.environment,
        definition.service,
        definition.name,
        JSON.stringify(definition),
        definition.revision,
        Number(definition.enabled),
        actor,
        mutation.reason,
        now,
        now,
        estimate.dailyBytes,
        estimate.retainedBytes,
      );
      this.run(
        "INSERT INTO audit(app,environment,at,actor,reason,before,after,revision,kind) VALUES(?,?,?,?,?,?,?,?,?)",
        definition.app,
        definition.environment,
        now,
        actor,
        mutation.reason,
        JSON.stringify(before ?? null),
        JSON.stringify(definition),
        definition.revision,
        "custom_metric",
      );
      this.bump();
      return this.customDefinitions(definition, definition.service).find(
        (row) => row.definition.name === definition.name,
      )!;
    });
  }
  metricKind(
    scope: Scope & { service: string },
    name: string,
  ): MetricKind | undefined {
    return Object.hasOwn(catalog, name)
      ? catalog[name as MetricName]
      : this.customDefinition(scope, name)?.kind;
  }
  metricBuckets(
    scope: Scope & { service: string },
    name: string,
  ): readonly number[] {
    const profile = name.startsWith("custom.")
      ? this.customDefinition(scope, name)?.bucketProfile
      : undefined;
    return profile ? bucketProfiles[profile] : buckets;
  }
  issue(input: unknown, now = Date.now()) {
    const spec = credentialSchema.parse(input);
    if (spec.provisioning && (spec.role !== "admin" || spec.service))
      throw new MonitorError(422, "provisioning_authority_invalid");
    if (
      spec.authority &&
      (spec.role === "ingest" ||
        spec.service ||
        (spec.role === "admin" && !spec.provisioning))
    )
      throw new MonitorError(422, "installation_authority_invalid");
    // A service list is an ingest scope; it replaces `service`.
    if (spec.services && (spec.role !== "ingest" || spec.service))
      throw new MonitorError(422, "credential_services_invalid");
    if (
      this.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM credentials WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)",
        now,
      )!.count >=
      this.config.maxServices * 4 + this.config.maxApps * 4
    )
      throw new MonitorError(409, "credential_limit");
    if (
      spec.role === "ingest" &&
      (spec.scopes.length !== 1 || (!spec.service && !spec.services))
    )
      throw new MonitorError(422, "ingest_scope_required");
    for (const scope of spec.scopes) {
      if (spec.authority === "installation") continue;
      if (spec.role === "admin" && spec.provisioning) continue;
      if (
        !this.services(scope).length ||
        [
          ...(spec.service ? [spec.service] : []),
          ...(Array.isArray(spec.services) ? spec.services : []),
        ].some((service) => !this.service({ ...scope, service }))
      )
        throw new MonitorError(422, "unknown_scope");
    }
    const id = randomBytes(12).toString("hex"),
      token = `hm_${id}.${randomBytes(32).toString("base64url")}`;
    this.transaction(() =>
      this.run(
        "INSERT INTO credentials(id,verifier,spec,created_at) VALUES(?,?,?,?)",
        id,
        hash(token),
        JSON.stringify(spec),
        now,
      ),
    );
    return { id, token };
  }
  /** Whether the credential exists. */
  revoke(id: string, now = Date.now()) {
    return this.transaction(
      () =>
        this.run("UPDATE credentials SET revoked_at=? WHERE id=?", now, id)
          .changes > 0,
    );
  }
  authenticate(
    authorization: string | undefined,
    now = Date.now(),
  ): Credential {
    const token = /^Bearer (hm_[a-f0-9]{24}\.[A-Za-z0-9_-]{43})$/.exec(
      authorization ?? "",
    )?.[1];
    if (!token) throw new MonitorError(401, "unauthorized");
    const id = token.slice(3, 27),
      row = this.one<{
        id: string;
        verifier: string;
        spec: string;
        revoked_at: number | null;
        expires_at: number | null;
        disabled_at: number | null;
        hidden_at: number | null;
      }>("SELECT * FROM credentials WHERE id=?", id);
    const actual = Buffer.from(hash(token), "hex"),
      expected = Buffer.from(row?.verifier ?? "0".repeat(64), "hex");
    if (
      !timingSafeEqual(actual, expected) ||
      !row ||
      row.revoked_at !== null ||
      row.disabled_at !== null ||
      row.hidden_at !== null ||
      (row.expires_at !== null && row.expires_at <= now)
    )
      throw new MonitorError(401, "unauthorized");
    return {
      id,
      spec: JSON.parse(row.spec) as CredentialSpec,
      revoked_at: row.revoked_at,
    };
  }
  currentCredential(credential: Credential, now = Date.now()) {
    const row = this.one<{
      revoked_at: number | null;
      expires_at: number | null;
      disabled_at: number | null;
      hidden_at: number | null;
    }>(
      "SELECT revoked_at,expires_at,disabled_at,hidden_at FROM credentials WHERE id=?",
      credential.id,
    );
    if (
      !row ||
      row.revoked_at !== null ||
      row.disabled_at !== null ||
      row.hidden_at !== null ||
      (row.expires_at !== null && row.expires_at <= now)
    )
      throw new MonitorError(401, "unauthorized");
  }
  authorized(credential: Credential, scope: Scope) {
    this.currentCredential(credential);
    if (!permits(credential, scope))
      throw new MonitorError(403, "scope_denied");
  }
  policy(scope: Scope) {
    const row = this.one<{
      policy: string;
      revision: number;
      actor: string;
      changed: number;
    }>(
      "SELECT * FROM settings WHERE app=? AND environment=?",
      scope.app,
      scope.environment,
    );
    const policy = row
      ? (JSON.parse(row.policy) as Policy)
      : defaultPolicy(this.config);
    // A saved policy never keeps history past the current environment
    // bounds, so a restart with a lower HM_MAX_RETENTION_DAYS shortens it for
    // maintenance and reservations too. Clamping each field keeps the
    // minute <= five-minute <= hourly order.
    for (const key of [
      "minuteDays",
      "fiveMinuteDays",
      "hourlyDays",
      "eventDays",
      "incidentDays",
    ] as const)
      policy[key] = Math.min(
        this.config.maxRetentionDays,
        Math.max(this.config.minRetentionDays, policy[key]),
      );
    policy.traceHours = retentionHours(policy.traceHours, this.config.maxRetentionDays);
    return {
      policy,
      revision: row?.revision ?? 0,
      actor: row?.actor ?? null,
      changed: row?.changed ?? null,
    };
  }
  settings(scope: Scope) {
    return {
      ...this.policy(scope),
      defaults: defaultPolicy(this.config),
      bounds: {
        minRetentionDays: this.config.minRetentionDays,
        maxRetentionDays: this.config.maxRetentionDays,
        maxSampleRate: this.config.maxSampleRate,
        minProbeSeconds: this.config.minProbeSeconds,
        auditMinimumDays: 365,
        hardBytes: this.config.hardBytes,
      },
      storage: this.storage(),
      ingestionBudget: this.ingestionBudget(),
      capacity: storageCapacity(this, scope),
      cleanup: "bounded_periodic",
    };
  }
  changeSettings(
    scope: Scope,
    revision: number,
    policy: Policy,
    reason: string,
    actor: string,
    nonce: string,
    now = Date.now(),
  ) {
    for (const key of [
      "minuteDays",
      "fiveMinuteDays",
      "hourlyDays",
      "eventDays",
      "incidentDays",
    ] as const) {
      if (
        policy[key] < this.config.minRetentionDays ||
        policy[key] > this.config.maxRetentionDays
      )
        throw new MonitorError(422, "retention_bound");
    }
    if (
      policy.minuteDays > policy.fiveMinuteDays ||
      policy.fiveMinuteDays > policy.hourlyDays ||
      policy.traceHours !== retentionHours(policy.traceHours, this.config.maxRetentionDays) ||
      policy.sampleRate > this.config.maxSampleRate ||
      policy.probeSeconds < this.config.minProbeSeconds
    )
      throw new MonitorError(422, "policy_bound");
    return this.transaction(() => {
      const before = this.policy(scope);
      if (before.revision !== revision)
        throw new MonitorError(409, "revision_conflict");
      if (this.one("SELECT nonce FROM actor_nonces WHERE nonce=?", nonce))
        throw new MonitorError(409, "assertion_replayed");
      this.run("INSERT INTO actor_nonces VALUES(?,?)", nonce, now + 120000);
      this.run(
        "INSERT INTO settings VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment) DO UPDATE SET revision=excluded.revision,policy=excluded.policy,actor=excluded.actor,changed=excluded.changed",
        scope.app,
        scope.environment,
        revision + 1,
        JSON.stringify(policy),
        actor,
        now,
      );
      // Refresh estimates for every policy; they roll back with the actor
      // nonce on rejection.
      const definitions = this.customDefinitions(scope);
      for (const { definition } of definitions) {
        const estimate = this.customEstimate(definition, now);
        this.run(
          "UPDATE custom_definitions SET daily_bytes=?,retained_bytes=? WHERE app=? AND environment=? AND service=? AND name=?",
          estimate.dailyBytes,
          estimate.retainedBytes,
          definition.app,
          definition.environment,
          definition.service,
          definition.name,
        );
      }
      const retentionIncreased = (
        ["minuteDays", "fiveMinuteDays", "hourlyDays"] as const
      ).some((key) => policy[key] > before.policy[key]);
      // Reducing history schedules bounded cleanup; it does not refund
      // retained rows early. An increase must fit observed growth.
      const capacity = storageCapacity(this, scope, now);
      if (
        retentionIncreased &&
        capacity.projection.state === "observed" &&
        capacity.projection.estimatedCoverageFraction !== null &&
        capacity.projection.estimatedCoverageFraction < 1
      )
        throw new MonitorError(409, "metric_retention_capacity");
      this.run(
        "INSERT INTO audit(app,environment,at,actor,reason,before,after,revision) VALUES(?,?,?,?,?,?,?,?)",
        scope.app,
        scope.environment,
        now,
        actor,
        reason,
        JSON.stringify(before.policy),
        JSON.stringify(policy),
        revision + 1,
      );
      this.bump();
      return this.policy(scope);
    });
  }
  storage() {
    return {
      ...storageUse(this.config),
      failure: this.failure,
      writeMs: this.lastWriteMs,
    };
  }
  // A required index on an existing database checks only physical disk: the
  // soft and hard budgets are steady-state ingest limits, and refusing here
  // would keep an install that has filled its share from starting at all.
  private migrationSpace(version: number, what: string, reserveBytes: number) {
    const state = this.storage();
    if (state.freeBytes - reserveBytes < this.config.diskHeadroomBytes)
      throw new ExpectedError(
        `Schema migration ${version} needs about ${Math.ceil(reserveBytes / 1048576)} MiB of free disk for the ${what}, keeping HM_DISK_HEADROOM_MB (${Math.ceil(this.config.diskHeadroomBytes / 1048576)} MiB) free; free at least ${Math.ceil((reserveBytes + this.config.diskHeadroomBytes - state.freeBytes) / 1048576)} MiB and start again (this migration wrote nothing)`,
      );
  }
  ensureStorage(optional = false, reserveBytes = 1048576) {
    const state = this.storage();
    if (
      state.pressure === "hard" ||
      state.freeBytes - reserveBytes < this.config.diskHeadroomBytes ||
      state.bytes + reserveBytes >= this.config.hardBytes ||
      (optional && state.pressure === "soft")
    )
      throw new MonitorError(503, "storage_pressure");
  }
  ingestionBudget() {
    // Registry cardinality is bounded (at most 100 apps), unlike historical metric tables.
    const registeredApps = Math.max(
      1,
      this.one<{ count: number }>("SELECT COUNT(*) AS count FROM apps")!.count,
    );
    return {
      registeredApps,
      appBatchesPerMinute: Math.min(
        this.config.maxAppBatchesPerMinute,
        Math.floor(this.config.maxIngestBatchesPerMinute / registeredApps),
      ),
      appPointsPerMinute: Math.min(
        this.config.maxAppPointsPerMinute,
        Math.floor(this.config.maxIngestPointsPerMinute / registeredApps),
      ),
      globalBatchesPerMinute: this.config.maxIngestBatchesPerMinute,
      globalPointsPerMinute: this.config.maxIngestPointsPerMinute,
      allocation: "equal_registered_app_ceiling" as const,
    };
  }
  /**
   * The one source admission of every ingest route: protocol v1 and v2
   * packets (receipt) and OTLP resource groups (otlpAdmission). The
   * credential is current and its scope covers the app and environment, it
   * may send this kind for this service (see mayIngest: a services credential
   * sends traces only), and the service is registered and enabled.
   */
  private admitSource(
    identity: Scope & { service: string },
    credential: Credential,
    kind: IngestKind,
  ) {
    this.authorized(credential, identity);
    if (!mayIngest(credential.spec, identity.service, kind))
      throw new MonitorError(403, "source_denied");
    const service = this.service(identity);
    if (!service) throw new MonitorError(404, "unknown_source");
    const sourcePolicy = this.sourcePolicy(identity).policy;
    if (!sourcePolicy.enabled) throw new MonitorError(403, "source_disabled");
    return { service, sourcePolicy };
  }
  /** One batch and its points against the global and per-app per-minute budgets. */
  private chargeIngest(app: string, points: number, now: number) {
    const bucket = Math.floor(now / 60000) * 60000;
    const budget = this.ingestionBudget();
    for (const [key, batchLimit, pointLimit] of [
      [
        "*",
        this.config.maxIngestBatchesPerMinute,
        this.config.maxIngestPointsPerMinute,
      ],
      [app, budget.appBatchesPerMinute, budget.appPointsPerMinute],
    ] as const) {
      // A batch with more points than the minute holds never fits: terminal.
      if (points > pointLimit) throw new MonitorError(413, "batch_limit");
      const quota = this.one<{ batches: number; points: number }>(
        "SELECT batches,points FROM ingest_quota WHERE app=? AND bucket=?",
        key,
        bucket,
      );
      if (
        (quota?.batches ?? 0) >= batchLimit ||
        (quota?.points ?? 0) + points > pointLimit
      )
        throw new MonitorError(429, "ingest_quota");
      this.run(
        "INSERT INTO ingest_quota VALUES(?,?,1,?) ON CONFLICT(app,bucket) DO UPDATE SET batches=batches+1,points=points+excluded.points",
        key,
        bucket,
        points,
      );
    }
  }
  /** One batch and its points against the source's own per-minute policy. */
  private chargeSource(
    source: Scope & { service: string },
    sourcePolicy: SourcePolicy,
    points: number,
    now: number,
  ) {
    if (points > sourcePolicy.maxPointsPerMinute)
      throw new MonitorError(413, "batch_limit");
    const bucket = Math.floor(now / 60000) * 60000;
    const quota = this.one<{ batches: number; points: number }>(
      "SELECT batches,points FROM source_ingest_quota WHERE app=? AND environment=? AND service=? AND bucket=?",
      source.app,
      source.environment,
      source.service,
      bucket,
    );
    if (
      (quota?.batches ?? 0) >= sourcePolicy.maxBatchesPerMinute ||
      (quota?.points ?? 0) + points > sourcePolicy.maxPointsPerMinute
    )
      throw new MonitorError(429, "source_ingest_quota");
    this.run(
      "INSERT INTO source_ingest_quota VALUES(?,?,?,?,1,?) ON CONFLICT(app,environment,service,bucket) DO UPDATE SET batches=batches+1,points=points+excluded.points",
      source.app,
      source.environment,
      source.service,
      bucket,
      points,
    );
  }
  /**
   * Instance admission of health signals (HM_MAX_INSTANCES and the source's
   * maxInstances): an identity that is not active is refused while the
   * source has maxInstances active identities (instance_identity_limit); then
   * the instance and boot are recorded as seen now. Active means seen within
   * activeInstanceMs, so an identity that stops sending frees its slot five
   * minutes later and rolling deploys with new instance ids keep working.
   * Retry-After is when the oldest active identity goes idle. A restart is
   * never refused (a crash loop is when telemetry matters most): the instance
   * keeps its newest bootsPerInstance boots instead. Trace identities are not
   * counted here.
   */
  private admitInstance(
    identity: Scope & { service: string; instance: string; boot: string },
    sourcePolicy: SourcePolicy,
    now: number,
  ) {
    // An idle boot is admitted again like a new one, so identities that
    // went idle cannot all come back at once past the limit.
    if (
      !this.one(
        "SELECT boot FROM instances WHERE app=? AND environment=? AND service=? AND instance=? AND boot=? AND last_seen>?",
        identity.app,
        identity.environment,
        identity.service,
        identity.instance,
        identity.boot,
        now - activeInstanceMs,
      )
    ) {
      const known = this.one(
        "SELECT instance FROM instances WHERE app=? AND environment=? AND service=? AND instance=? AND boot<>? AND last_seen>? LIMIT 1",
        identity.app,
        identity.environment,
        identity.service,
        identity.instance,
        traceBoot,
        now - activeInstanceMs,
      );
      if (!known) {
        const identities = this.one<{ count: number; oldest: number }>(
          "SELECT COUNT(*) AS count,MIN(seen) AS oldest FROM (SELECT MAX(last_seen) AS seen FROM instances WHERE app=? AND environment=? AND service=? AND boot<>? AND last_seen>? GROUP BY instance)",
          identity.app,
          identity.environment,
          identity.service,
          traceBoot,
          now - activeInstanceMs,
        )!;
        if (identities.count >= sourcePolicy.maxInstances)
          throw new MonitorError(
            429,
            "instance_identity_limit",
            undefined,
            idleAfter(identities.oldest, now),
          );
      }
      this.run(
        "DELETE FROM instances WHERE rowid IN (SELECT rowid FROM instances WHERE app=? AND environment=? AND service=? AND instance=? AND last_seen<? ORDER BY last_seen LIMIT 32)",
        identity.app,
        identity.environment,
        identity.service,
        identity.instance,
        now - 600000,
      );
      this.run(
        "DELETE FROM instances WHERE rowid IN (SELECT rowid FROM instances WHERE app=? AND environment=? AND service=? AND instance=? AND boot NOT IN (?,?) ORDER BY last_seen DESC LIMIT -1 OFFSET ?)",
        identity.app,
        identity.environment,
        identity.service,
        identity.instance,
        identity.boot,
        traceBoot,
        bootsPerInstance - 1,
      );
    }
    this.run(
      "INSERT INTO instances VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,service,instance,boot) DO UPDATE SET last_seen=excluded.last_seen",
      identity.app,
      identity.environment,
      identity.service,
      identity.instance,
      identity.boot,
      now,
    );
  }
  private receipt(
    identity: Omit<Identity, "version">,
    kind: IngestKind,
    payload: unknown,
    credential: Credential,
    now: number,
  ) {
    const { service, sourcePolicy } = this.admitSource(
      identity,
      credential,
      kind,
    );
    const keys = [
      identity.app,
      identity.environment,
      identity.service,
      identity.instance,
      identity.boot,
      kind,
      identity.sequence,
    ];
    const digest = hash(JSON.stringify(payload));
    const existing = this.one<{ digest: string; result: string | null }>(
      "SELECT digest,result FROM receipts WHERE app=? AND environment=? AND service=? AND instance=? AND boot=? AND kind=? AND sequence=?",
      ...keys,
    );
    if (existing) {
      if (existing.digest !== digest)
        throw new MonitorError(409, "batch_conflict");
      // Receipt replay is read-only, including under storage pressure. Fresh
      // authorized ingestion updates credential activity in the same commit.
      // A partially accepted packet replays its recorded result.
      return {
        duplicate: true,
        service,
        sourcePolicy,
        result: existing.result,
      };
    }
    const points =
      kind === "metrics"
        ? (payload as MetricsBatch).metrics.length
          : kind === "events"
            ? (payload as { events: unknown[] }).events.length
            : kind === "queues"
              ? (payload as QueueBatch).queues.reduce(
                  (total, queue) => total + 1 + queue.capabilities.length,
                  0,
                )
              : 1;
    this.chargeIngest(identity.app, points, now);
    this.chargeSource(identity, sourcePolicy, points, now);
    if (
      identity.end < identity.start ||
      identity.end - identity.start > 60000 ||
      identity.end >
        now + packetClockSkewMs ||
      identity.start < now - 300000 ||
      Math.floor(identity.start / 60000) !==
        Math.floor(Math.max(identity.start, identity.end - 1) / 60000)
    )
      throw new MonitorError(422, "timestamp_window");
    this.admitInstance(identity, sourcePolicy, now);
    if (
      kind === "metrics" &&
      this.one(
        "SELECT sequence FROM receipts WHERE app=? AND environment=? AND service=? AND instance=? AND boot=? AND kind='metrics' AND start<? AND end>? LIMIT 1",
        identity.app,
        identity.environment,
        identity.service,
        identity.instance,
        identity.boot,
        identity.end,
        identity.start,
      )
    )
      throw new MonitorError(409, "interval_overlap");
    this.run(
      "INSERT INTO receipts(app,environment,service,instance,boot,kind,sequence,digest,start,end,received) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      ...keys,
      digest,
      identity.start,
      identity.end,
      now,
    );
    this.run(
      "UPDATE credentials SET last_used=? WHERE id=?",
      now,
      credential.id,
    );
    return {
      duplicate: false,
      service,
      sourcePolicy,
      result: null,
    };
  }
  ingestMetrics(
    batch: MetricsBatch,
    credential: Credential,
    now = Date.now(),
  ) {
    if (batch.metrics.length > this.config.maxBatchMetrics)
      throw new MonitorError(413, "batch_limit");
    return this.transaction(() => {
      const receipt =
        this.receipt(batch, "metrics", batch, credential, now);
      // Entries dropped one by one (see below) are reported in the ack.
      const rejected = {
        rejectedMetrics: 0,
        rejectedSamples: 0,
        rejectReasons: {} as Record<string, number>,
        rejectedMetricNames: [] as string[],
        rejectedLabels: [] as {
          metric: string;
          label: string;
          value: string | null;
        }[],
      };
      if (receipt.duplicate)
        return { duplicate: true, sequence: this.sequence(), ...rejected };
      this.ensureStorage();
      const seen = new Set<string>();
      const snapshots: Omit<Rollup, "estimated_bytes">[] = [];
      const storageChanges = new Map<string, MetricStorageDelta>();
      const pageBytes = this.pageBytes;
      // A packet can dirty substantially more than the fixed metadata reserve,
      // especially while readers pin WAL. Reserve indexed payload plus page work
      // for all three resolutions before modifying historical rows. Small packets
      // retain the existing 1MiB floor; duplicate receipts avoid this extra reserve.
      const packetReserve = batch.metrics.reduce(
        (bytes, metric) =>
          bytes +
          3 *
            Math.max(
              indexedMetricBytes(
                batch,
                metric.name,
                Buffer.byteLength(canonicalLabels(metric.labels)),
                Buffer.byteLength(batch.instance),
                bucketTextBytes(metric.buckets?.length ?? 0),
                pageBytes,
              ),
              pageBytes * 4,
            ),
        65536,
      );
      if (packetReserve > 1048576) this.ensureStorage(false, packetReserve);
      // A built-in entry needs no registration: any catalog name with
      // schema-valid labels is stored, so a new route, a CORS preflight's
      // `*` or a new worker stage never costs data (#180). The series
      // ceiling bounds its cardinality instead: an entry that would add a
      // series past the service or app ceiling is dropped on its own
      // (series_limit), and the rest of the packet is stored.
      // A custom entry is dropped on its own when a label is not declared
      // by its definition, when the definition's estimated daily growth at
      // the service's active instances is over HM_MAX_CUSTOM_DAILY_MB (an
      // extra instance, or tightened deployment limits; only that
      // definition, and it fits again once instances go away, #189), when
      // it would add a series past the definition's maxSeries or the
      // series ceiling, or past its per-minute sample quota.
      const customFits = new Map<string, boolean>();
      const drop = (name: string, samples: number, reason: string) => {
        rejected.rejectedMetrics++;
        rejected.rejectedSamples += samples;
        rejected.rejectReasons[reason] =
          (rejected.rejectReasons[reason] ?? 0) + 1;
        if (!rejected.rejectedMetricNames.includes(name))
          rejected.rejectedMetricNames.push(name);
      };
      const seriesFull = () =>
        this.activeSeries(batch.app, now, batch) >=
          receipt.sourcePolicy.maxSeries ||
        this.activeSeries(batch.app, now) >= this.config.maxAppSeries;
      for (const metric of batch.metrics) {
        const custom = metric.name.startsWith("custom.")
          ? this.customDefinition(batch, metric.name)
          : undefined;
        // A name only a newer SDK knows costs its own entry, not the packet.
        if (
          !metric.name.startsWith("custom.") &&
          !Object.hasOwn(catalog, metric.name)
        ) {
          drop(metric.name, metric.count ?? 1, "unknown_metric");
          continue;
        }
        validateMetric(metric, custom);
        // Samples in the entry: a counter's delta, a histogram's count, one
        // gauge observation.
        const samples =
          metric.count ??
          ((custom?.kind ?? catalog[metric.name as MetricName]) === "counter"
            ? metric.value!
            : 1);
        const unregistered = custom && unregisteredCustomLabel(metric, custom);
        if (unregistered) {
          drop(metric.name, samples, "label_not_registered");
          const entry = { metric: metric.name, ...unregistered };
          if (
            rejected.rejectedLabels.length < 16 &&
            !rejected.rejectedLabels.some(
              (seen) =>
                seen.metric === entry.metric &&
                seen.label === entry.label &&
                seen.value === entry.value,
            )
          )
            rejected.rejectedLabels.push(entry);
          continue;
        }
        const labels = canonicalLabels(metric.labels),
          key = metric.name + labels;
        if (seen.has(key)) throw new MonitorError(422, "duplicate_series");
        seen.add(key);
        // A series not written within activeSeriesMs takes a place again,
        // even if its row (and history) is still stored.
        const newSeries = !this.one(
          "SELECT metric FROM series WHERE app=? AND environment=? AND service=? AND metric=? AND labels=? AND last_seen>?",
          batch.app,
          batch.environment,
          batch.service,
          metric.name,
          labels,
          now - activeSeriesMs,
        );
        if (custom) {
          let fits = customFits.get(custom.name);
          if (fits === undefined) {
            fits =
              this.customEstimate(custom, now).dailyBytes <=
              this.config.maxCustomDailyBytes;
            customFits.set(custom.name, fits);
          }
          if (!fits) {
            drop(metric.name, samples, "custom_storage_reservation");
            continue;
          }
          if (
            newSeries &&
            this.one<{ count: number }>(
              "SELECT COUNT(*) AS count FROM series WHERE app=? AND environment=? AND service=? AND metric=? AND last_seen>?",
              batch.app,
              batch.environment,
              batch.service,
              metric.name,
              now - activeSeriesMs,
            )!.count >= custom.maxSeries
          ) {
            drop(metric.name, samples, "custom_series_limit");
            continue;
          }
          if (newSeries && seriesFull()) {
            drop(metric.name, samples, "series_limit");
            continue;
          }
          const bucket = Math.floor(now / 60000) * 60000;
          const quota = this.one<{ samples: number }>(
            "SELECT samples FROM custom_quota WHERE app=? AND environment=? AND service=? AND metric=? AND bucket=?",
            batch.app,
            batch.environment,
            batch.service,
            metric.name,
            bucket,
          );
          if ((quota?.samples ?? 0) + samples > custom.maxSamplesPerMinute) {
            drop(metric.name, samples, "custom_sample_limit");
            continue;
          }
          this.run(
            "INSERT INTO custom_quota VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,service,metric,bucket) DO UPDATE SET samples=samples+excluded.samples",
            batch.app,
            batch.environment,
            batch.service,
            metric.name,
            bucket,
            samples,
          );
        }
        if (!custom && newSeries && seriesFull()) {
          drop(metric.name, samples, "series_limit");
          continue;
        }
        this.run(
          "INSERT INTO series VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,service,metric,labels) DO UPDATE SET last_seen=MAX(last_seen,excluded.last_seen)",
          batch.app,
          batch.environment,
          batch.service,
          metric.name,
          labels,
          now,
        );
        const estimatedBytes = indexedMetricBytes(
          batch,
          metric.name,
          Buffer.byteLength(labels),
          Buffer.byteLength(batch.instance),
          bucketTextBytes(
            metric.buckets?.length ?? 0,
            custom?.maxSamplesPerMinute,
          ),
          pageBytes,
        );
        for (const resolution of [60000, 300000, 3600000]) {
          const change = this.mergeMetric(
            batch,
            metric,
            labels,
            resolution,
            now,
            custom?.kind,
            estimatedBytes,
          );
          if (!this.memoryTraces) snapshots.push(change.snapshot);
          const kind = custom ? "custom" : "builtin",
            key = resolution + kind;
          const current = storageChanges.get(key) ?? {
            resolution,
            kind,
            bytes: 0,
            rows: 0,
            newBytes: 0,
            newRows: 0,
          };
          current.bytes += change.bytes;
          current.rows += change.rows;
          current.newBytes += change.newBytes;
          current.newRows += change.newRows;
          storageChanges.set(key, current);
        }
      }
      // receipt() charged every entry to the point budgets; a dropped entry
      // stores nothing, so it is refunded in the same transaction.
      if (rejected.rejectedMetrics) {
        const bucket = Math.floor(now / 60000) * 60000;
        this.run(
          "UPDATE ingest_quota SET points=points-? WHERE app IN ('*',?) AND bucket=?",
          rejected.rejectedMetrics,
          batch.app,
          bucket,
        );
        this.run(
          "UPDATE source_ingest_quota SET points=points-? WHERE app=? AND environment=? AND service=? AND bucket=?",
          rejected.rejectedMetrics,
          batch.app,
          batch.environment,
          batch.service,
          bucket,
        );
      }
      // The app's share is kept by maintenance evicting its oldest rows
      // (size-based retention, #190), never by refusing new metrics.
      enqueueHistory(this,"metric_rollups",batch,snapshots,now);
      recordMetricStorage(this, batch, storageChanges.values(), now);
      this.bump();
      return {
        duplicate: false,
        sequence: this.sequence(),
        ...rejected,
      };
    });
  }
  private mergeMetric(
    batch: MetricsBatch,
    metric: Metric,
    labels: string,
    resolution: number,
    now: number,
    customKind?: MetricKind,
    estimatedBytes = 0,
  ) {
    const bucket = Math.floor(batch.start / resolution) * resolution;
    const keys = [
      batch.app,
      batch.environment,
      batch.service,
      batch.instance,
      metric.name,
      labels,
      resolution,
      bucket,
    ];
    const previous = this.one<Rollup>(
      "SELECT * FROM rollups WHERE app=? AND environment=? AND service=? AND instance=? AND metric=? AND labels=? AND resolution=? AND bucket=?",
      ...keys,
    );
    const type = customKind ?? catalog[metric.name as MetricName];
    const previousBuckets =
      previous && metric.buckets
        ? (JSON.parse(previous.buckets) as number[])
        : [];
    const mergedBuckets =
      metric.buckets?.map((n, i) => n + (previousBuckets[i] ?? 0)) ?? [];
    const value =
      type === "gauge"
        ? previous && previous.measured > batch.end
          ? previous.value
          : metric.value!
        : (metric.value ?? 0) + (previous?.value ?? 0);
    const values = [
      value,
      (metric.count ?? 0) + (previous?.count ?? 0),
      (metric.sum ?? 0) + (previous?.sum ?? 0),
      JSON.stringify(mergedBuckets),
      Math.max(batch.end, previous?.measured ?? 0),
      now,
      previous?.estimated_bytes || estimatedBytes,
    ];
    // Preserve the stable row/key and avoid rewriting three unchanged indexes on
    // every interval update. Legacy rows still acquire exactly one ledger charge.
    if (previous)
      this.run(
        "UPDATE rollups SET value=?,count=?,sum=?,buckets=?,measured=?,received=?,estimated_bytes=? WHERE app=? AND environment=? AND service=? AND instance=? AND metric=? AND labels=? AND resolution=? AND bucket=?",
        ...values,
        ...keys,
      );
    else
      this.run(
        "INSERT INTO rollups(app,environment,service,instance,metric,labels,resolution,bucket,value,count,sum,buckets,measured,received,estimated_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ...keys,
        ...values,
      );
    const charged = previous?.estimated_bytes ? 0 : estimatedBytes;
    return {
      snapshot: {
        app:batch.app,environment:batch.environment,service:batch.service,instance:batch.instance,
        metric:metric.name,labels,resolution,bucket,value,
        count:values[1] as number,sum:values[2] as number,buckets:values[3] as string,
        measured:values[4] as number,received:now,
      },
      bytes: charged,
      rows: charged ? 1 : 0,
      newBytes: previous ? 0 : estimatedBytes,
      newRows: previous ? 0 : 1,
    };
  }
  ingestHeartbeat(batch: Heartbeat, credential: Credential, now = Date.now()) {
    return this.transaction(() => {
      const receipt = this.receipt(batch, "heartbeat", batch, credential, now);
      const diagnostics = receipt.service.diagnostics ?? defaultDiagnostics;
      if (
        !diagnostics.reasons.includes(batch.reason) ||
        batch.capabilities.some(
          (c) => !diagnostics.capabilities.includes(c.name),
        )
      )
        throw new MonitorError(422, "diagnostic_not_registered");
      if (
        batch.dependencies.some(
          (d) => !receipt.service.dependencies.includes(d),
        )
      )
        throw new MonitorError(422, "dependency_not_registered");
      if (!receipt.duplicate) {
        this.ensureStorage(false, 65536);
        this.run(
          "INSERT INTO observations(app,environment,service,instance,boot,measured,received,status,reason,capabilities) VALUES(?,?,?,?,?,?,?,?,?,?)",
          batch.app,
          batch.environment,
          batch.service,
          batch.instance,
          batch.boot,
          batch.end,
          now,
          batch.status,
          batch.reason,
          JSON.stringify(batch.capabilities),
        );
        this.dropOlderHeartbeats(batch, now);
        recordSampling(this, batch, now);
        this.bump();
      }
      return {
        duplicate: receipt.duplicate,
        sequence: this.sequence(),
      };
    });
  }
  /**
   * Health reads only the newest heartbeat of an instance: the last measured
   * one, but none from before the clock was turned back. The others go, a few
   * per heartbeat: a database from before this rule holds a week of them,
   * which leave within a day at the default retention (or by retention, if
   * the instance is gone).
   */
  private dropOlderHeartbeats(
    { app, environment, service, instance }: Heartbeat,
    now: number,
  ) {
    const newest = this.one<{ id: number }>(
      "SELECT id FROM observations WHERE app=? AND environment=? AND service=? AND instance=? AND measured<=? ORDER BY measured DESC,id DESC LIMIT 1",
      app,
      environment,
      service,
      instance,
      now + packetClockSkewMs,
    )!;
    this.run(
      "DELETE FROM observations WHERE id IN (SELECT id FROM observations WHERE app=? AND environment=? AND service=? AND instance=? AND id<>? LIMIT 10)",
      app,
      environment,
      service,
      instance,
      newest.id,
    );
  }
  ingestQueues(batch: QueueBatch, credential: Credential, now = Date.now()) {
    return this.transaction(() => {
      const receipt = this.receipt(batch, "queues", batch, credential, now);
      if (!receipt.duplicate) {
        this.ensureStorage(false, 65536);
        recordQueueBatch(this, batch, receipt.service, now);
        this.bump();
      }
      return {
        duplicate: receipt.duplicate,
        sequence: this.sequence(),
      };
    });
  }
  ingestEvents(
    batch: Identity & {
      events: { code: string; severity: string; durationMs?: number }[];
    },
    credential: Credential,
    now = Date.now(),
  ) {
    return this.transaction(() => {
      const receipt = this.receipt(batch, "events", batch, credential, now);
      const diagnostics = receipt.service.diagnostics ?? defaultDiagnostics;
      if (
        batch.events.some((event) => !diagnostics.events.includes(event.code))
      )
        throw new MonitorError(422, "diagnostic_not_registered");
      if (!receipt.duplicate) {
        this.ensureStorage(false, 65536);
        // Only the id comes from SQLite: it goes on from the imported events.
        const last = this.one<{ seq: number }>(
          "UPDATE sqlite_sequence SET seq=seq+? WHERE name='events' RETURNING seq",
          batch.events.length,
        )!.seq;
        const events = batch.events.map((event, i) => ({
          id: last - batch.events.length + 1 + i,
          app: batch.app,
          environment: batch.environment,
          service: batch.service,
          received: now,
          measured: batch.end,
          code: event.code,
          severity: event.severity,
          duration: event.durationMs ?? null,
        }));
        enqueueHistory(this, "events", batch, events, now);
        if (this.memoryTraces)
          for (const event of events)
            this.run(
              `INSERT INTO events(${Object.keys(event).join(",")}) VALUES(?,?,?,?,?,?,?,?,?)`,
              ...Object.values(event),
            );
        this.bump();
      }
      return {
        duplicate: receipt.duplicate,
        sequence: this.sequence(),
      };
    });
  }
  /**
   * Spans and whole traces a trace quota dropped (#224): a warning at most
   * once a minute per app, environment and reason, with the drops since the
   * last one.
   */
  private quotaDropped(
    scope: Scope,
    reason: string,
    spans: number,
    traces: number,
    now: number,
  ) {
    const key = JSON.stringify([scope.app, scope.environment, reason]);
    const pending = this.dropWarnings.get(key) ?? {
      at: -Infinity,
      spans: 0,
      traces: 0,
    };
    pending.spans += spans;
    pending.traces += traces;
    this.dropWarnings.set(key, pending);
    if (now - pending.at < 60000) return;
    this.warn(
      {
        code: "trace_quota_drops",
        app: scope.app,
        environment: scope.environment,
        reason,
        spans: pending.spans,
        traces: pending.traces,
      },
      `dropped ${pending.spans} spans (${pending.traces} whole traces) of ${scope.app}/${scope.environment} over HM_MAX_SPANS_PER_SECOND; sample fewer traces or raise the quota`,
    );
    pending.at = now;
    pending.spans = pending.traces = 0;
  }
  /** The kind of the one metric a query names, unless it is not known. */
  queriedKind(query: Query) {
    return query.metric &&
      (query.service || Object.hasOwn(catalog, query.metric))
      ? this.metricKind({ ...query, service: query.service ?? "" }, query.metric)
      : undefined;
  }
  /** The rollups a query selects, whatever their time and resolution. */
  private rollupFilter(query: Query) {
    const where = ["app=?", "environment=?"];
    const params: Param[] = [query.app, query.environment];
    for (const key of ["service", "instance", "metric"] as const)
      if (query[key]) {
        where.push(`${key}=?`);
        params.push(query[key]!);
      }
    for (const key of labelKeys)
      if (query[key] !== undefined) {
        if (key === "vhost" && query[key] === "")
          where.push("json_extract(labels,'$.vhost') IS NULL");
        else {
          where.push(`json_extract(labels,'$.${key}')=?`);
          params.push(query[key]!);
        }
      }
    return { where, params };
  }
  /** A row merged over instances and labels, as a point of the answer. */
  mergedPoint(
    query: Query,
    row: AggregateRow,
    boundaries: readonly number[],
  ) {
    const counts = JSON.parse(row.buckets) as number[];
    const selectedLabels = Object.fromEntries(
      labelKeys
        .filter(
          (key) =>
            query[key] !== undefined && !(key === "vhost" && query[key] === ""),
        )
        .map((key) => [key, query[key]]),
    );
    return {
      ...row,
      instance: query.instance ?? null,
      labels: {
        ...selectedLabels,
        ...(JSON.parse(row.labels) as Metric["labels"]),
      },
      buckets: counts,
      p50: percentile(counts, 0.5, boundaries),
      p95: percentile(counts, 0.95, boundaries),
      p99: percentile(counts, 0.99, boundaries),
      lowSample: row.count < 100,
      overflow: counts.at(-1) ?? 0,
    };
  }
  metrics(query: Query) {
    const metricKind = this.queriedKind(query);
    if (
      query.resolution > 3600000 &&
      !query.aggregate &&
      !(query.downsample && metricKind)
    )
      throw new MonitorError(422, "long_range_requires_aggregate");
    const { where, params } = this.rollupFilter(query);
    // A chart starts with the slot that holds `from`, or a short range over
    // hourly rows would be empty. Other reads take only the buckets that start
    // in the range, so consecutive ranges never count one twice.
    const stored = Math.min(query.resolution, 3600000),
      from = query.downsample
        ? Math.floor(query.from / stored) * stored
        : query.from;
    where.push("resolution=?", "bucket>=?", "bucket<?");
    params.push(stored, from, query.to);
    if (query.aggregate) {
      if (metricKind !== "counter" && metricKind !== "histogram")
        throw new MonitorError(
          422,
          "aggregation_requires_counter_or_histogram",
        );
      const slot = `bucket/${query.resolution}`,
        // One series of all services, unless the query names one.
        merged = query.aggregate === "all" && !query.service,
        series = merged ? slot : `service,${slot}`;
      // Counted first, from the index alone: a chart tries resolutions until
      // its points fit, and the sums below read every row.
      const { points } = this.one<{ points: number }>(
        `SELECT COUNT(*) AS points FROM (SELECT DISTINCT ${series} FROM rollups WHERE ${where.join(" AND ")} LIMIT ?)`,
        ...params,
        query.limit + 1,
      )!;
      if (points > query.limit)
        throw new MonitorError(413, "query_series_too_large");
      const boundaries = this.metricBuckets(
        { ...query, service: query.service ?? "" },
        query.metric!,
      );
      // A counter's buckets are always zero, and adding them up is a third of the read.
      const bucketSums = Array.from(
        { length: boundaries.length + 1 },
        (_, i) =>
          metricKind === "counter"
            ? "0"
            : `SUM(COALESCE(json_extract(buckets,'$[${i}]'),0))`,
      ).join(",");
      const rows = this.all<AggregateRow>(
        `SELECT app,environment,${merged ? "NULL AS service" : "service"},'' AS instance,metric,'{}' AS labels,${query.resolution} AS resolution,(${slot})*${query.resolution} AS bucket,SUM(value) AS value,SUM(count) AS count,SUM(sum) AS sum,json_array(${bucketSums}) AS buckets,MAX(measured) AS measured,MAX(received) AS received FROM rollups WHERE ${where.join(" AND ")} GROUP BY app,environment,metric,${series} ORDER BY bucket,service`,
        ...params,
      );
      return rows.map((row) => this.mergedPoint(query, row, boundaries));
    }
    // GROUP BY reduces instance cardinality before returning bounded points.
    let select = `SELECT * FROM rollups WHERE ${where.join(" AND ")}`;
    if (query.resolution > 3600000) {
      const bucket = `(bucket/${query.resolution})*${query.resolution}`;
      if (metricKind === "gauge")
        select = `SELECT app,environment,service,instance,metric,labels,${query.resolution} AS resolution,${bucket} AS bucket,value,count,sum,buckets,measured,received,estimated_bytes FROM (SELECT *,ROW_NUMBER() OVER (PARTITION BY service,instance,metric,labels,(bucket/${query.resolution}) ORDER BY measured DESC,received DESC,bucket DESC) AS latest FROM rollups WHERE ${where.join(" AND ")}) WHERE latest=1`;
      else {
        const sums = Array.from(
          {
            length:
              this.metricBuckets(
                { ...query, service: query.service ?? "" },
                query.metric!,
              ).length + 1,
          },
          (_, i) => `SUM(COALESCE(json_extract(buckets,'$[${i}]'),0))`,
        ).join(",");
        select = `SELECT app,environment,service,'' AS instance,metric,labels,${query.resolution} AS resolution,${bucket} AS bucket,SUM(value) AS value,SUM(count) AS count,SUM(sum) AS sum,${metricKind === "counter" ? "'[]'" : `json_array(${sums})`} AS buckets,MAX(measured) AS measured,MAX(received) AS received,0 AS estimated_bytes FROM rollups WHERE ${where.join(" AND ")} GROUP BY app,environment,service,metric,labels,(bucket/${query.resolution})`;
      }
    }
    const rows = this.all<Rollup>(
      select + " ORDER BY bucket,service,metric,labels,instance LIMIT ?",
      ...params,
      this.config.maxQueryPoints * this.config.maxInstances + 1,
    );
    if (rows.length > this.config.maxQueryPoints * this.config.maxInstances)
      throw new MonitorError(413, "query_series_too_large");
    return this.mergePoints(query,rows);
  }
  mergePoints(query: Query, rows: Rollup[]) {
    const grouped = new Map<string, MergedRollup>();
    for (const row of rows) {
      const key = [row.bucket, row.service, row.metric, row.labels].join("|");
      const existing = grouped.get(key);
      if (!existing)
        grouped.set(key, {
          ...row,
          instance:
            this.metricKind(row, row.metric) === "gauge"
              ? row.instance
              : (query.instance ?? null),
        });
      else if (this.metricKind(row, row.metric) === "gauge") {
        // Per-instance gauges stay distinct; summing utilization or last-success timestamps would be misleading.
        grouped.set(key + "|" + row.instance, { ...row });
      } else {
        existing.value += row.value;
        existing.count += row.count;
        existing.sum += row.sum;
        const counts = JSON.parse(existing.buckets) as number[],
          added = JSON.parse(row.buckets) as number[];
        existing.buckets = JSON.stringify(counts.map((n, i) => n + added[i]));
        existing.measured = Math.max(existing.measured, row.measured);
        existing.received = Math.max(existing.received, row.received);
      }
    }
    if (grouped.size > query.limit)
      throw new MonitorError(413, "query_series_too_large");
    return [...grouped.values()].map((row) => {
      const counts = JSON.parse(row.buckets) as number[];
      const boundaries = this.metricBuckets(row, row.metric);
      const { estimated_bytes: estimatedBytes, ...point } = row;
      void estimatedBytes;
      return {
        ...point,
        labels: JSON.parse(row.labels) as Metric["labels"],
        buckets: counts,
        p50: percentile(counts, 0.5, boundaries),
        p95: percentile(counts, 0.95, boundaries),
        p99: percentile(counts, 0.99, boundaries),
        lowSample: row.count < 100,
        overflow: counts.at(-1) ?? 0,
      };
    });
  }
  /**
   * Where a resolution's history starts: at its oldest bucket, or at the next
   * one when size-based eviction (#190), which can stop after any row, may
   * have left that bucket incomplete. Infinity without rows.
   */
  historyStart(scope: Scope, resolution: number) {
    const oldest =
      this.one<{ bucket: number }>(
        "SELECT bucket FROM rollups WHERE app=? AND environment=? AND resolution=? ORDER BY bucket LIMIT 1",
        scope.app,
        scope.environment,
        resolution,
      )?.bucket ?? Infinity;
    const evicted =
      this.one<{ last_evicted: number | null }>(
        "SELECT last_evicted FROM metric_storage_status WHERE app=? AND environment=?",
        scope.app,
        scope.environment,
      )?.last_evicted ?? 0;
    return oldest < evicted - evictionFloorMs ? oldest + resolution : oldest;
  }
  /**
   * The finest resolution, `resolution` or coarser, that still reaches back
   * to `from`, give or take one slot: a full share evicts the finest rows
   * first. When none does, the one that reaches back furthest.
   */
  retainedResolution(
    scope: Scope,
    from: number,
    resolution: number,
    startOf: HistoryStart = (step) => this.historyStart(scope, step),
  ) {
    for (const coarser of [300000, 3600000]) {
      if (coarser <= resolution) continue;
      const start = startOf(resolution);
      if (start <= from + resolution) break;
      // In whole coarser slots, so a new installation stays at one minute.
      if (startOf(coarser) < Math.floor(start / coarser) * coarser)
        resolution = coarser;
    }
    return resolution;
  }
  /**
   * What a total of the range is summed from, so that it does not depend on
   * the resolution of the points: hourly rows for its whole hours and finer
   * ones at both ends. Range and window agree to the minute while minute rows
   * are kept; `from` and `to` say what the rows really cover.
   */
  rangeSums(
    query: Query,
    kind: MetricKind,
    finest?: number,
    startOf: HistoryStart = (step) => this.historyStart(query, step),
  ) {
    finest ??= this.retainedResolution(query, query.from, 60000, startOf);
    const now = Date.now(),
      from = Math.max(
        Math.floor(query.from / finest) * finest,
        startOf(finest),
      ),
      end = Math.ceil(query.to / finest) * finest;
    // [resolution, from, to) spans; the last one is the middle of the range.
    // A range up to now holds all there is of the hour being filled, and its one
    // hourly row saves reading the finer ones. Not when the clock was turned back
    // since: that row then holds what was dated later than now, too.
    const whole =
      end > now &&
      !this.one(
        "SELECT 1 FROM rollups WHERE app=? AND environment=? AND resolution=? AND bucket>=? LIMIT 1",
        query.app,
        query.environment,
        finest,
        end,
      );
    const spans = [
      [finest, from, whole ? Math.ceil(now / 3600000) * 3600000 : end],
    ];
    for (const coarser of [300000, 3600000]) {
      if (coarser <= finest) continue;
      const [resolution, start, stop] = spans.pop()!,
        first = Math.min(
          stop,
          Math.ceil(Math.max(start, startOf(coarser)) / coarser) * coarser,
        ),
        last = Math.max(first, Math.floor(stop / coarser) * coarser);
      spans.push(
        [resolution, start, first],
        [resolution, last, stop],
        [coarser, first, last],
      );
    }
    const boundaries = this.metricBuckets(
      { ...query, service: query.service ?? "" },
      query.metric!,
    );
    const { where, params } = this.rollupFilter(query);
    const counts = Array.from({ length: boundaries.length + 1 }, (_, i) =>
      kind === "counter"
        ? "0"
        : `SUM(COALESCE(json_extract(buckets,'$[${i}]'),0))`,
    ).join(",");
    return {
      from,
      to: Math.min(end, now),
      boundaries,
      spans,
      columns: `SUM(value) AS value,SUM(count) AS count,SUM(sum) AS sum,json_array(${counts}) AS buckets`,
      // CROSS JOIN: one index range per span.
      rows: `(VALUES ${spans.map(() => "(?,?,?)").join(",")}) CROSS JOIN rollups WHERE resolution=column1 AND bucket>=column2 AND bucket<column3 AND ${where.join(" AND ")}`,
      params: [...spans.flat(), ...params],
    };
  }
  /**
   * A counter or histogram summed over the whole range and the window that
   * covers. Undefined for other queries and when nothing was recorded.
   */
  metricTotal(query: Query, finest?: number) {
    const kind = this.queriedKind(query);
    if (kind !== "counter" && kind !== "histogram") return undefined;
    const { from, to, columns, rows, params } = this.rangeSums(
      query,
      kind,
      finest,
    );
    const total = this.one<{
      value: number | null;
      count: number;
      sum: number;
      buckets: string;
    }>(`SELECT ${columns} FROM ${rows}`, ...params)!;
    return total.value === null
      ? undefined
      : {
          from,
          to,
          value: total.value,
          count: total.count,
          sum: total.sum,
          buckets: JSON.parse(total.buckets) as number[],
        };
  }
  /**
   * Two periods of equal length, one after the other, that end with the last
   * whole slot of the range. The slot being filled would read as a fall, and
   * so would one whose last reports, sent every 15 seconds, are still on
   * their way. Uses the finest slot whose history reaches back to the start of
   * both; undefined when none does.
   */
  comparedPeriods(
    query: Query,
    startOf: HistoryStart = (step) => this.historyStart(query, step),
  ) {
    const reported = Math.min(query.to, Date.now() - 20000);
    for (const slot of [60000, 300000, 3600000]) {
      const length = Math.floor((query.to - query.from) / slot) * slot,
        to = Math.floor(reported / slot) * slot,
        from = to - length;
      if (length && startOf(slot) <= from - length)
        return { slot, from, to, length };
    }
    return undefined;
  }
  /** The totals of both; undefined when either recorded nothing. */
  metricComparison(query: Query) {
    const periods = this.comparedPeriods(query);
    if (!periods) return undefined;
    const { slot, from, to, length } = periods,
      current = this.metricTotal({ ...query, from, to }, slot),
      previous = this.metricTotal(
        { ...query, from: from - length, to: from },
        slot,
      );
    return current && previous && { current, previous };
  }
  /**
   * The same per service and route: the `limit` busiest, and how many there
   * are.
   */
  routeTotals(query: Query) {
    const kind = this.queriedKind(query);
    if (kind !== "counter" && kind !== "histogram")
      throw new MonitorError(422, "aggregation_requires_counter_or_histogram");
    const { from, to, boundaries, columns, rows, params } = this.rangeSums(
      query,
      kind,
    );
    const busiest = this.all<
      Omit<Rollup, "estimated_bytes"> & { routes: number }
    >(
      `SELECT app,environment,service,'' AS instance,metric,json_object('route',COALESCE(json_extract(labels,'$.route'),'')) AS labels,${columns},MAX(measured) AS measured,MAX(received) AS received,COUNT(*) OVER () AS routes FROM ${rows} GROUP BY app,environment,service,metric,json_extract(labels,'$.route') ORDER BY ${kind === "counter" ? "value" : "count"} DESC,service,labels LIMIT ?`,
      ...params,
      query.limit,
    );
    return {
      routes: busiest[0]?.routes ?? 0,
      points: busiest.map(({ routes, ...row }) => {
        void routes;
        return this.mergedPoint(
          query,
          { ...row, bucket: from, resolution: to - from },
          boundaries,
        );
      }),
    };
  }
  /**
   * How long metric rows stay here once ClickHouse has them. Packets still add
   * to a row until five minutes after its slot ends. Health reads the minutes
   * of the freshness limit, and an hour back whether a service counts its own
   * requests.
   */
  private recentMetricMs(scope: Scope, resolution: number, staleSeconds: number) {
    const recent = evictionFloorMs + 2 * resolution;
    if (resolution !== 60000) return recent;
    const cadence = this.one<{ seconds: number | null }>(
      "SELECT MAX(json_extract(config,'$.expectedCadenceSeconds')) AS seconds FROM services WHERE app=? AND environment=?",
      scope.app,
      scope.environment,
    )!.seconds;
    return Math.max(
      recent,
      Math.max(staleSeconds, 2 * (cadence ?? 0)) * 1000 + 600000,
    );
  }
  async backup(name = `backup-${Date.now()}.sqlite`) {
    if (!/^backup-[0-9]+\.sqlite$/.test(name))
      throw new MonitorError(422, "invalid_backup_name");
    const size = statSync(this.filename).size;
    this.ensureStorage(false, size + 1048576);
    const destination = join(this.config.dataDir, name);
    if (existsSync(destination)) throw new MonitorError(409, "backup_exists");
    await this.db.backup(destination, {
      progress: () => {
        this.ensureStorage(false, 65536);
        return 64;
      },
    });
    if (process.platform !== "win32") chmodSync(destination, 0o600);
    return destination;
  }
  checkpoint() {
    const result = this.db.pragma("wal_checkpoint(PASSIVE)") as { busy: number; log: number; checkpointed: number }[];
    if (result[0]) this.lastCheckpoint = { at: Date.now(), ...result[0] };
    return result;
  }
  cleanup(now = Date.now()) {
    // Bound the entire write volume, rather than multiplying a per-table limit by
    // every scope. FULL commits and checkpoint I/O are included in the measurement.
    const started = performance.now();
    // Further off than its interval: set before the clock was turned back.
    const due = (at: number, interval: number) =>
      now >= at || at - now > interval;
    const report = {
      totalMs: 0,
      filesystemMs: 0,
      transactionMs: 0,
      checkpointMs: 0,
      vacuumMs: 0,
      deletedRows: 0,
      pending: false,
      pressure: false,
      exceededBudget: false,
    };
    try {
      if (due(this.nextCopyCheckAt, 3600000)) {
        this.nextCopyCheckAt = now + 3600000;
        if (this.memoryTraces || this.historyCopied)
          expirePreMigrationCopy(this.config.dataDir, now);
      }
      const pressure = (report.pressure =
        this.storage().pressure !== "normal");
      report.filesystemMs = performance.now() - started;
      const scopes = this.all<Scope>(
        "SELECT DISTINCT app,environment FROM services ORDER BY app,environment",
      );
      const scopedSteps = 11;
      // Traces from before ClickHouse: nothing reads or writes them any more.
      // They go with the copy made before the upgrade, which also has them.
      const legacyTraces = now - 7 * 86400000;
      const legacySpans = this.one("SELECT 1 FROM spans LIMIT 1");
      const global: [string, string, number][] = [
        ["receipts", "received", now - 600000],
        ["actor_nonces", "expires", now],
        [
          "instances",
          "last_seen",
          now - this.config.maxRetentionDays * 86400000,
        ],
        ["source_sampling", "received", now - 86400000],
        ["queue_latest", "received", now - 86400000],
        ["spans", "received", legacyTraces],
        // Without an index on age alone: they go once no span needs them.
        ["trace_summaries", "rowid", legacySpans ? 0 : Number.MAX_SAFE_INTEGER],
        ["span_resources", "rowid", legacySpans ? 0 : Number.MAX_SAFE_INTEGER],
        ["ingest_quota", "bucket", now - 120000],
        ["custom_quota", "bucket", now - 120000],
        ["metric_growth", "bucket", now - 25 * 3600000],
        ["source_ingest_quota", "bucket", now - 120000],
        ["span_rejects", "bucket", now - 25 * 3600000],
        [
          "audit",
          "at",
          now - Math.max(365, this.config.maxRetentionDays) * 86400000,
        ],
      ];
      // Console forensic records use the same minimum one-year retention. Its
      // optional table is checked here so the standalone collector stays usable.
      if (
        this.one(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='console_audit'",
        )
      )
        global.push([
          "console_audit",
          "at",
          now - Math.max(365, this.config.maxRetentionDays) * 86400000,
        ]);
      const totalSteps =
        scopes.length * scopedSteps + global.length;
      const policies = new Map<string, ReturnType<Store["policy"]>["policy"]>();
      let remaining = 500;
      const at = performance.now();
      this.transaction(() => {
        const bodyStarted = performance.now();
        // After a pinned reader releases, the preceding passive checkpoint can
        // free WAL frames. A tiny metadata write lets SQLite reuse/shrink
        // that WAL before admission checks, even when nothing has expired or a
        // packet reservation is denied before the soft threshold is reached.
        this.run(
          "INSERT INTO metadata VALUES('maintenance_pass',1) ON CONFLICT(key) DO UPDATE SET value=value+1",
        );
        for (
          let visited = 0;
          visited < totalSteps && remaining > 0;
          visited++
        ) {
          // Preflight filesystem/BEGIN latency cannot consume the deletion
          // allowance. Make at least one rotating step of progress, then yield
          // between bounded units; native calls and FULL commit remain measured.
          if (visited > 0 && performance.now() - bodyStarted >= 20) {
            report.pending = true;
            break;
          }
          const index = this.maintenanceCursor % totalSteps;
          this.maintenanceCursor = (index + 1) % totalSteps;
          const scope = scopes[Math.floor(index / scopedSteps)];
          const step = index % scopedSteps;
          let deleted = 0;
          if (index < scopes.length * scopedSteps) {
            const key = JSON.stringify([scope.app, scope.environment]);
            let policy = policies.get(key);
            if (!policy) {
              policy = this.policy(scope).policy;
              policies.set(key, policy);
            }
            const durations = [
              policy.minuteDays,
              policy.fiveMinuteDays,
              policy.hourlyDays,
            ];
            const resolutions = [60000, 300000, 3600000];
            // Until ClickHouse is known to hold the history, all of it stays.
            const recent = !this.memoryTraces && this.historyCopied;
            const metricMs = (i: number) =>
              recent
                ? this.recentMetricMs(scope, resolutions[i], policy.staleSeconds)
                : durations[i] * 86400000;
            if (step < 3) {
              deleted = releaseMetricStorage(
                this,
                scope,
                resolutions[step],
                now - metricMs(step),
                remaining,
              );
              const pending = resolutions.some(
                (resolution, i) =>
                  !!this.one(
                    "SELECT 1 FROM rollups WHERE app=? AND environment=? AND resolution=? AND bucket<? LIMIT 1",
                    scope.app,
                    scope.environment,
                    resolution,
                    now - metricMs(i),
                  ),
              );
              this.run(
                "INSERT INTO metric_storage_status(app,environment,cleanup_pending,last_cleanup) VALUES(?,?,?,?) ON CONFLICT(app,environment) DO UPDATE SET cleanup_pending=excluded.cleanup_pending,last_cleanup=excluded.last_cleanup WHERE cleanup_pending<>excluded.cleanup_pending OR last_cleanup<?",
                scope.app,
                scope.environment,
                Number(pending),
                now,
                now - 60000,
              );
              report.pending ||= pending;
            } else if (step < 6) {
              const i = step - 3;
              deleted = this.run(
                "DELETE FROM availability WHERE rowid IN (SELECT rowid FROM availability WHERE app=? AND environment=? AND resolution=? AND bucket<? LIMIT ?)",
                scope.app,
                scope.environment,
                resolutions[i],
                now - durations[i] * 86400000,
                remaining,
              ).changes;
            } else if (step === 9) {
              if (!this.memoryTraces && !this.historyCopied) continue;
              // Size-based retention for the whole app (#190).
              const evicted = evictMetricStorage(
                this,
                scopes.filter((other) => other.app === scope.app),
                now,
                remaining,
              );
              deleted = evicted.deleted;
              report.pending ||= evicted.pending;
            } else if (step === 10) {
              deleted = this.releaseSeries(scope, now, remaining);
            } else {
              const spec = [
                ["events", "received", recent ? 0 : policy.eventDays * 86400000],
                ["observations", "received", policy.minuteDays * 86400000],
                ["incidents", "resolved", policy.incidentDays * 86400000],
              ] as const;
              const [table, column, duration] = spec[step - 6];
              deleted = this.run(
                `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE app=? AND environment=? AND ${column}<? LIMIT ?)`,
                scope.app,
                scope.environment,
                now - duration,
                remaining,
              ).changes;
            }
          } else {
            const globalIndex = index - scopes.length * scopedSteps;
            if (globalIndex < global.length) {
              const [table, column, before] = global[globalIndex];
              if (table === "audit" || table === "console_audit") {
                // Existing installations need no new index/migration at pressure.
                // Scan a bounded primary-key page, including non-monotonic clocks,
                // and cycle through every page without touching recent evidence.
                const page = this.all<{ id: number; at: number }>(
                  `SELECT id,at FROM ${table} WHERE id>? ORDER BY id LIMIT ?`,
                  this.auditCleanupCursors.get(table) ?? 0,
                  remaining,
                );
                this.auditCleanupCursors.set(table, page.at(-1)?.id ?? 0);
                const expired = page
                  .filter((row) => row.at < before)
                  .map((row) => row.id);
                if (expired.length)
                  deleted = this.run(
                    `DELETE FROM ${table} WHERE id IN (${expired.map(() => "?").join(",")})`,
                    ...expired,
                  ).changes;
                report.pending ||= page.length === remaining;
              } else
                deleted = this.run(
                  `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column}<? LIMIT ?)`,
                  before,
                  remaining,
                ).changes;
            }
          }
          remaining -= deleted;
          report.deletedRows += deleted;
          report.pending ||= remaining <= 0;
        }
      });
      report.transactionMs = performance.now() - at;
      // No full VACUUM. Keep post-work small and include every stage in totalMs.
      const checkpointAt = performance.now();
      if (due(this.nextCheckpointAt, 1000) || pressure) {
        this.checkpoint();
        this.nextCheckpointAt = now + 1000;
      }
      report.checkpointMs = performance.now() - checkpointAt;
      const vacuumAt = performance.now();
      // Reusable pages are useful capacity. Reclaim physically only when enough
      // space is free or pressure requires it; never delete unexpired telemetry.
      if (due(this.nextReclaimAt, 30000) || pressure) {
        const free = () =>
          this.db.pragma("freelist_count", { simple: true }) as number;
        const freePages = free();
        // Under pressure free pages keep new spans out, so they go quickly:
        // up to 1 MiB a pass, one pass after the other until none is left.
        // Not while a reader holds the WAL back: moving pages would only grow
        // it. On a slow disk every pass keeps requests waiting, so one that
        // took a quarter of a second halves the next one's share.
        const fast =
          pressure &&
          this.lastCheckpoint?.log === this.lastCheckpoint?.checkpointed;
        this.reclaimPages =
          fast && this.lastMaintenance.totalMs < 250
            ? Math.min(256, this.reclaimPages * 2)
            : Math.max(16, this.reclaimPages / 2);
        if (freePages >= 256 || (pressure && freePages > 0)) {
          this.db.pragma(`incremental_vacuum(${fast ? this.reclaimPages : 16})`);
          const left = free();
          report.pending ||= fast && left > 0 && left < freePages;
        }
        this.nextReclaimAt = now + 30000;
      }
      report.vacuumMs = performance.now() - vacuumAt;
    } finally {
      report.totalMs = performance.now() - started;
      // Retained for diagnostic/backward compatibility, not an acceptance gate.
      report.exceededBudget = report.totalMs > 100;
      this.lastMaintenance = report;
    }
    return report;
  }
  close() {
    if (!this.db.open) {
      this.statements.clear();
      this.lock.close();
      return;
    }
    try {
      this.transaction(() =>
        this.run("DELETE FROM collector_owner WHERE boot=?", this.boot),
      );
      this.checkpoint();
    } finally {
      this.statements.clear();
      this.db.close();
      this.lock.close();
    }
  }
}
