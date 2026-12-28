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
import {
  addToSummary,
  backfillTraceSummaries,
  emptySummary,
  markBytesSql,
  otelView,
  parentsFirst,
  readSummary,
  requestMetrics,
  spanBytesSql,
  spanRequest,
  summarize,
  summaryBackfillEstimate,
  summaryBackfillNeed,
  summaryBytesSql,
  summaryIndexes,
  traceSpans,
  writeSummary,
  type Summary,
  type SummaryBackfillEstimate,
  type SpanRow,
} from "./traces.js";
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
  evictTraceStorage,
  backfillTraceStorage,
  chargeTraceStorage,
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
  type TracesPacket,
  type TracesBatchV2,
  type InternalSpan,
  type Span,
  type SpanV2,
  labelsFromAttributes,
  normalizeSpanV2,
  normalizeResource,
  storedJobFields,
  storedSpanFields,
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
/**
 * Stored spans, and cut marks of traces left empty, the trace cuts of one
 * write transaction may read or delete (#222, #225), as many as a v2 packet has spans; maintenance finishes the rest of
 * a cut. The budget is per transaction, not per packet, so the OTLP resource
 * groups of a request and the packets one group commit merges share it.
 * Deleting this many takes about 15 ms on the reference host.
 */
export const cutSpansPerPacket = 1000;
/** Spans deleted per statement batch when maintenance finishes a cut. */
const cutBatchSpans = 250;
/**
 * Trace ids a trace quota refused whole (#181) that the collector remembers
 * per app and environment, so their later spans are dropped too. Each id is
 * kept until the refusing path's maximum span age after its last refused
 * span (v2: 5 minutes, when a span is too_old; OTLP:
 * HM_OTLP_MAX_SPAN_AGE_SECONDS), so a span of the trace that had ended by
 * then is refused for as long as it could be accepted. A scope keeps at most
 * refusedTraceScopeLimit ids, so its refusals evict only its own oldest.
 * Registrations bound the scopes (HM_MAX_APPS × HM_MAX_ENVIRONMENTS_PER_APP,
 * up to 5000), too many to give each that limit, so all scopes together keep
 * at most refusedTraceLimit, shared equally by the scopes holding ids: one
 * scope's ids are cut by others only when more scopes hold ids, and never
 * below refusedTraceLimit / scopes. Ages only decide how long an id stays;
 * the counts bound memory: filling refusedTraceLimit through OTLP ingest grew
 * the heap by 27 MiB (143 bytes per id, after GC), plus at most one group
 * commit's refusals between trims (16 packets of at most 1000 spans).
 */
export const refusedTraceScopeLimit = 50000;
export const refusedTraceLimit = 200000;
/**
 * Where a cut continues (trace_cuts): every stored span more than `keep`
 * levels below `parent` is cut.
 */
type CutFrame = { parent: string; keep: number };
/**
 * Deletes a trace's rows in the given tables, each with one aggregate of
 * their estimated bytes (#213) instead of one per row. Returns the rows
 * deleted and their bytes.
 */
function deleteTraceRows(
  store: Store,
  scope: Scope,
  trace: string,
  tables: [table: string, estimate: string][],
) {
  let rows = 0,
    bytes = 0;
  for (const [table, estimate] of tables) {
    bytes += store.one<{ bytes: number }>(
      `SELECT COALESCE(SUM(${estimate}),0) AS bytes FROM ${table} WHERE app=? AND environment=? AND trace=?`,
      scope.app,
      scope.environment,
      trace,
    )!.bytes;
    rows += store.run(
      `DELETE FROM ${table} WHERE app=? AND environment=? AND trace=?`,
      scope.app,
      scope.environment,
      trace,
    ).changes;
  }
  return { rows, bytes };
}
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
/** Ingest result fields for a trace packet; replays return the recorded ones. */
function rejectResult(recorded: string | null) {
  return recorded
    ? (JSON.parse(recorded) as {
        rejectedSpans: number;
        rejectReasons: Record<string, number>;
      })
    : { rejectedSpans: 0, rejectReasons: {} as Record<string, number> };
}
type SourcePolicy = ReturnType<Store["sourcePolicy"]>["policy"];
/** One OTLP resource group: a protocol v2 packet without its receipt fields. */
export type OtlpTraces = Omit<
  TracesBatchV2,
  "version" | "boot" | "sequence" | "start" | "end"
>;
/** One OTLP export request across its groups and chunks (see otlp.ts). */
export type OtlpRequest = {
  /** The app and the sources already charged one batch for this request. */
  charged: Set<string>;
  /** Spans of this request stored so far. */
  stored: number;
  /**
   * The spans (trace/id) this request stored and no cut deleted since: a
   * later chunk's cut that deletes one reports it as rejected.
   */
  inserted: Set<string>;
};
const otlpAppKey = (scope: Scope) => "app:" + scope.app;
const otlpSourceKey = (source: Scope & { service: string }) =>
  "source:" + JSON.stringify([source.app, source.environment, source.service]);
/**
 * The boot under which `instances` keeps a trace identity (a real boot is a
 * UUID): trace instances are counted apart from the health instances and
 * never listed by health (see admitTraceInstance).
 */
export const traceBoot = "traces";
/**
 * The instance under which `rollups` keeps the requests counted from OTLP
 * server spans: one for the whole service, so they cost a few series however
 * many instances send spans. No sender has it, an instance id is not empty.
 */
export const spanInstance = "";
/** Stored columns of a v1 span: the v1 columns as before; v2 columns empty
 * (its OpenTelemetry view is derived on read with spanFromV1). */
function v1Columns(span: Span) {
  return {
    name: span.name,
    link: span.link ?? null,
    kind: span.kind as string,
    error: span.error ?? null,
    attributes: canonicalLabels(span.attributes),
    boundary: span.boundary ?? "legacy",
    captureReason: span.captureReason ?? "legacy",
    producer: span.producer ? JSON.stringify(span.producer) : null,
    job: span.job ? JSON.stringify(span.job) : null,
    otelKind: null,
    statusCode: null,
    statusMessage: null,
    traceState: null,
    otelAttributes: null,
    events: null,
    links: null,
    droppedAttributes: 0,
    droppedEvents: 0,
    droppedLinks: 0,
    resource: null,
  };
}
/** Stored columns of a normalized v2 span. The v1 columns hold the mapped v1
 * vocabulary (what the v1 filters, facets and reads see): the label column
 * holds the labels its attributes give (labelsFromAttributes), unregistered
 * like every v2 value, and the link, producer and job columns what its links
 * and job attributes give (storedJobFields). The OpenTelemetry columns keep
 * the span unchanged. */
function v2Columns(span: InternalSpan, resource: number) {
  const v1 = storedSpanFields(span),
    job = storedJobFields(span);
  return {
    // The stored name (see normalizeSpanV2: URL secrets redacted, fetch
    // client spans named like HTTP client spans).
    name: span.name,
    link: job.link ?? null,
    kind: v1.kind as string,
    error: v1.error,
    attributes: canonicalLabels(labelsFromAttributes(span.attributes)),
    boundary: v1.boundary,
    captureReason: v1.captureReason,
    producer: job.producer ? JSON.stringify(job.producer) : null,
    job: job.job ? JSON.stringify(job.job) : null,
    otelKind: span.kind,
    statusCode: span.status.code,
    statusMessage: span.status.message ?? null,
    traceState: span.traceState ?? null,
    otelAttributes: Object.keys(span.attributes).length
      ? JSON.stringify(span.attributes)
      : null,
    events: span.events.length ? JSON.stringify(span.events) : null,
    links: span.links.length ? JSON.stringify(span.links) : null,
    droppedAttributes: span.droppedAttributesCount,
    droppedEvents: span.droppedEventsCount,
    droppedLinks: span.droppedLinksCount,
    resource,
  };
}
/**
 * Startup work that may take minutes on a large database, reported by the
 * Store constructor as it begins; "done" follows the last of them.
 */
export type StartupWork =
  | { phase: "copying"; from: number; to: number }
  | { phase: "migrating"; from: number; to: number }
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
  readonly demand = new TraceDemand();
  clickhouseStatus: "normal"|"unavailable"|"low_disk"|"disk_full" = "normal";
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
   * What is left of the current write transaction's cutSpansPerPacket
   * budget (#222); reset when an outermost transaction starts.
   */
  private cutBudget = 0;
  /**
   * Refused trace ids by app and environment, then trace, least recently
   * refused first, with the quota that refused each (see refusedTraceLimit).
   * In memory only: a restart forgets them.
   */
  private readonly refusedTraces = new Map<
    string,
    Map<string, { reason: string; until: number }>
  >();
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
  /** When countRequests last warned, by service. */
  private readonly uncountedWarnings = new Map<string, number>();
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
    if (process.env.NODE_TEST_CONTEXT) this.memoryTraces = new MemoryTraces(config);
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
      const summariesPending = () =>
        this.one(
          "SELECT 1 FROM metadata WHERE key='trace_summary_backfill'",
        ) !== undefined;
      // Disk for the span parent index (schema 13), measured at about 63-72
      // bytes per span: the checkpoint after its commit copies it into the
      // file while the WAL still holds it (#127), so reserve 160.
      const spanParentIndexBytes = () =>
        131072 +
        this.one<{ count: number }>("SELECT COUNT(*) AS count FROM spans")!
          .count *
          160;
      let summaries: SummaryBackfillEstimate | undefined;
      // Runs the pending migrations in the current transaction. It stops
      // after schema 12 while stored spans still need their trace summaries:
      // that backfill commits in batches of its own (backfillTraceSummaries,
      // #127), and the later migrations run once it has finished.
      const migrate = () => {
        const version = schemaVersion();
        if (version === 12 && summariesPending()) return;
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
          // The trace storage ledger of stored traces (#213).
          if (migration.version === 15) backfillTraceStorage(this);
          this.db.pragma(`user_version = ${migration.version}`);
          if (
            migration.version === 12 &&
            this.one("SELECT 1 FROM spans LIMIT 1") !== undefined
          ) {
            for (const index of Object.keys(summaryIndexes))
              this.db.exec(`DROP INDEX ${index}`);
            // The whole backfill, and the schema 13 index after it, must fit
            // before schema 12 commits: short of disk, the database keeps
            // the schema it had and an older release still opens it (#127).
            const what = "trace summaries and the span parent index (schema 13)";
            try {
              summaries = summaryBackfillEstimate(this);
            } catch (error) {
              if ((error as { code?: string }).code !== "SQLITE_FULL") throw error;
              // Too full for the estimate's sample itself (it can spill tens
              // of MiB to the WAL, which still holds them now). What the
              // backfill needs is not known; the schema 13 reserve is the
              // least the check below would ask for.
              const free = this.storage().freeBytes,
                headroom = this.config.diskHeadroomBytes,
                least = spanParentIndexBytes() + headroom - free,
                mib = (bytes: number) => Math.ceil(bytes / 1048576);
              throw new ExpectedError(
                `Schema migration 12 could not estimate the free disk for the ${what}: the disk filled while it wrote a sample of the summaries, rolled back. ${
                  least > 0
                    ? `They need more than ${mib(spanParentIndexBytes())} MiB, keeping HM_DISK_HEADROOM_MB (${mib(headroom)} MiB) free; free at least ${mib(least)} MiB, likely more, and start again`
                    : `The volume reports ${mib(free)} MiB free; check for a disk quota or another process filling it, free more disk and start again`
                }; the next start estimates again (this migration wrote nothing)`,
                { cause: error },
              );
            }
            this.migrationSpace(
              12,
              what,
              summaryBackfillNeed(this, summaries, {
                after: spanParentIndexBytes(),
              }),
            );
            this.run("INSERT INTO metadata VALUES('trace_summary_backfill',1)");
            return;
          }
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
        // Claimed before an unfinished backfill continues, so a crash during
        // it also makes the next start check the file.
        this.run(
          "INSERT OR REPLACE INTO collector_owner VALUES(1,?,?)",
          process.pid,
          this.boot,
        );
      });
      claimed = true;
      if (summariesPending()) backfillTraceSummaries(this, summaries);
      this.transaction(() => {
        migrate();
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
    if (!this.db.inTransaction) this.cutBudget = cutSpansPerPacket;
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
      maxPointsPerMinute: this.config.maxAppPointsPerMinute,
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
  private metricKind(
    scope: Scope & { service: string },
    name: string,
  ): MetricKind | undefined {
    return Object.hasOwn(catalog, name)
      ? catalog[name as MetricName]
      : this.customDefinition(scope, name)?.kind;
  }
  private metricBuckets(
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
    policy.traceHours = Math.min(
      policy.traceHours,
      this.config.maxRetentionDays * 24,
    );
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
      policy.traceHours > this.config.maxRetentionDays * 24 ||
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
   * counted here (see admitTraceInstance).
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
  /**
   * Instance admission of trace identities (every trace route and
   * credential): the same bound as admitInstance (maxInstances identities
   * active within activeInstanceMs), counted apart in rows with boot
   * traceBoot. Traces never take a health instance slot or show in health, so
   * a services (Collector) credential cannot crowd out a source's heartbeats
   * (#167), and trace instance cardinality stays bounded (#166).
   */
  private admitTraceInstance(
    identity: Scope & { service: string; instance: string },
    sourcePolicy: SourcePolicy,
    now: number,
  ) {
    const source = [identity.app, identity.environment, identity.service];
    const seen = this.one<{ last_seen: number }>(
      "SELECT last_seen FROM instances WHERE app=? AND environment=? AND service=? AND instance=? AND boot=?",
      ...source,
      identity.instance,
      traceBoot,
    );
    if (!seen || seen.last_seen <= now - activeInstanceMs) {
      // Idle trace identities are kept for nothing else.
      this.run(
        "DELETE FROM instances WHERE app=? AND environment=? AND service=? AND boot=? AND last_seen<=?",
        ...source,
        traceBoot,
        now - activeInstanceMs,
      );
      const active = this.one<{ count: number; oldest: number }>(
        "SELECT COUNT(*) AS count,MIN(last_seen) AS oldest FROM instances WHERE app=? AND environment=? AND service=? AND boot=?",
        ...source,
        traceBoot,
      )!;
      if (active.count >= sourcePolicy.maxInstances)
        throw new MonitorError(
          429,
          "instance_identity_limit",
          undefined,
          idleAfter(active.oldest, now),
        );
    }
    this.run(
      "INSERT INTO instances VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,service,instance,boot) DO UPDATE SET last_seen=MAX(last_seen,excluded.last_seen)",
      ...source,
      identity.instance,
      traceBoot,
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
    const traceV2 =
      kind === "traces" && (payload as TracesPacket).version === 2;
    const points =
      kind === "metrics"
        ? (payload as MetricsBatch).metrics.length
        : kind === "traces"
          ? // v2 spans are budgeted by HM_MAX_SPANS_PER_SECOND, not as metric
            // points, so a full 1000-span packet fits any points setting. v1
            // keeps its accounting (at most 128 spans per packet).
            traceV2
            ? 0
            : (payload as TracesPacket).spans.length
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
        now + (traceV2 ? this.config.traceClockSkewMs : packetClockSkewMs) ||
      identity.start < now - 300000 ||
      Math.floor(identity.start / 60000) !==
        Math.floor(Math.max(identity.start, identity.end - 1) / 60000)
    )
      throw new MonitorError(422, "timestamp_window");
    if (kind === "traces") this.admitTraceInstance(identity, sourcePolicy, now);
    else this.admitInstance(identity, sourcePolicy, now);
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
  /**
   * The admission of one OTLP resource group (see ingestOtlpTraces): the
   * receipt's source, quota and instance checks, without a receipt (OTLP has
   * no boot or sequence). One request is one batch for the app and one for
   * each of its sources, whatever its size: spans are budgeted by
   * HM_MAX_SPANS_PER_SECOND and HM_MAX_TRACES_PER_MINUTE instead.
   */
  private otlpAdmission(
    group: TracesBatchV2,
    credential: Credential,
    request: OtlpRequest,
    now: number,
  ) {
    const { service, sourcePolicy } = this.admitSource(
      group,
      credential,
      "traces",
    );
    if (!request.charged.has(otlpAppKey(group)))
      this.chargeIngest(group.app, 0, now);
    if (!request.charged.has(otlpSourceKey(group)))
      this.chargeSource(group, sourcePolicy, 0, now);
    this.admitTraceInstance(group, sourcePolicy, now);
    this.run(
      "UPDATE credentials SET last_used=? WHERE id=?",
      now,
      credential.id,
    );
    return { duplicate: false, service, sourcePolicy, result: null };
  }
  /**
   * One metrics packet, or (with `admitted`) the requests counted from the
   * spans of an admitted trace packet: those have no receipt of their own and
   * cost no metric points, since the quotas of spans and traces bound them.
   */
  ingestMetrics(
    batch: MetricsBatch,
    credential: Credential,
    now = Date.now(),
    admitted?: ReturnType<Store["receipt"]>,
  ) {
    if (!admitted && batch.metrics.length > this.config.maxBatchMetrics)
      throw new MonitorError(413, "batch_limit");
    return this.transaction(() => {
      const receipt =
        admitted ?? this.receipt(batch, "metrics", batch, credential, now);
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
      if (!admitted && rejected.rejectedMetrics) {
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
        for (const event of batch.events)
          this.run(
            "INSERT INTO events(app,environment,service,received,measured,code,severity,duration) VALUES(?,?,?,?,?,?,?,?)",
            batch.app,
            batch.environment,
            batch.service,
            now,
            batch.end,
            event.code,
            event.severity,
            event.durationMs ?? null,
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
   * A protocol v1 or v2 trace packet, or (with `otlp`) one OTLP resource
   * group as a v2 packet without a receipt (see ingestOtlpTraces).
   */
  ingestTraces(
    batch: TracesPacket,
    credential: Credential,
    now = Date.now(),
    otlp?: { request: OtlpRequest; invalidSpans: number },
  ) {
    // HM_MAX_SPANS is a per-trace cap. v1 has always also applied it to the
    // packet; v2 enforces it per trace below, so a packet spanning many
    // traces is not rejected for its width.
    if (batch.version === 1 && batch.spans.length > this.config.maxSpans)
      throw new MonitorError(413, "span_limit");
    return this.transaction(() => {
      const receipt = otlp
        ? this.otlpAdmission(
            batch as TracesBatchV2,
            credential,
            otlp.request,
            now,
          )
        : this.receipt(batch, "traces", batch, credential, now);
      if (receipt.duplicate)
        return {
          duplicate: true,
          sequence: this.sequence(),
          ...rejectResult(receipt.result),
        };
      this.ensureStorage(true);
      // A packet wider than an entire minute can never succeed by waiting.
      // Check after receipt replay so a later policy change cannot revoke an
      // ACK. OTLP has no such refusal: traces past the minute's quota are
      // refused one by one (trace_quota below).
      if (
        !otlp &&
        new Set(batch.spans.map((span) => span.traceId)).size >
          this.config.maxTracesPerMinute
      )
        throw new MonitorError(413, "trace_packet_quota");
      if (batch.version === 2) {
        // The identity fields are authoritative; a resource may only repeat
        // them (#160). Read the raw values: normalization may drop a key past
        // 128 attributes. service.name keeps its own code.
        const attributes = batch.resource.attributes;
        const name = attributes["service.name"];
        if (name !== undefined && name !== batch.service)
          throw new MonitorError(422, "resource_service_mismatch");
        for (const [key, value] of [
          ["service.namespace", batch.app],
          ["deployment.environment.name", batch.environment],
          ["service.instance.id", batch.instance],
        ] as const)
          if (Object.hasOwn(attributes, key) && attributes[key] !== value)
            throw new MonitorError(422, "resource_identity_mismatch");
      }
      // v2 spans per app and environment, in 10-second windows, charged
      // with the spans this packet stores (#131): a dropped span costs
      // nothing. v1 packets (at most 128 spans, counted as metric points by
      // the ingest budget) are not counted, so v1 behaviour is unchanged and
      // one environment cannot starve another. v2 and OTLP judge both trace
      // quotas per trace, not per packet (#181, see below).
      const window = Math.floor(now / 10000) * 10000;
      let windowSpans: number | undefined,
        storedSpans = 0;
      // Spans this packet stored: a later cut in the packet that deletes one
      // takes back its quota charge.
      const inserted = new Set<string>();
      // OTLP: the requests of the server spans this packet stored.
      const requests: ReturnType<typeof spanRequest>[] = [];
      // OTLP: spans of this request (an earlier chunk included) that a cut
      // deleted. The request has not been answered yet, so they are reported
      // as trace_cycle_or_depth rejects instead of as stored.
      let requestCut = 0;
      const cutEarlier: string[] = [];
      const minute = Math.floor(now / 60000) * 60000;
      const scope = { app: batch.app, environment: batch.environment };
      let minuteTraces: number | undefined;
      const windowUsed = () =>
        (windowSpans ??=
          this.one<{ spans: number }>(
            "SELECT spans FROM span_quota WHERE app=? AND environment=? AND bucket=?",
            batch.app,
            batch.environment,
            window,
          )?.spans ?? 0);
      const minuteUsed = () =>
        (minuteTraces ??= this.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM trace_quota WHERE app=? AND bucket=?",
          batch.app,
          minute,
        )!.count);
      const traceCounted = (trace: string) =>
        !!this.one(
          "SELECT trace FROM trace_quota WHERE app=? AND environment=? AND bucket=? AND trace=?",
          batch.app,
          batch.environment,
          minute,
          trace,
        );
      // Per packet: each touched trace's summary row (with its cut-mark
      // count) is read once and written once. Every per-span check is a
      // bounded number of primary-key lookups: duplicate id, the span's
      // stored ancestors (at most HM_MAX_TRACE_DEPTH) and the chains already
      // waiting on its id (trace_gaps), so no check loads a whole stored
      // trace. A cut that deletes stored spans leaves the summary wider than
      // the spans; it is recomputed from them, reading at most HM_MAX_SPANS
      // stored spans per packet, and the rest by maintenance (#203).
      type TraceState = {
        summary: Summary;
        /** The stored summary row's estimated bytes (0 for a new trace). */
        summaryBytes: number;
        /** Cut marks (height-0 trace_gaps rows) of the trace. */
        marks: number;
        /** The marks count on the stored summary row. */
        storedMarks: number;
        /** The bytes the failed trace takes of the kept part (0: none). */
        kept: number;
        /** trace_quota was checked for this minute. */
        charged: boolean;
        /** This packet added the trace's trace_quota row. */
        quotaRow: boolean;
        /** Spans this packet stored and did not cut again. */
        stored: number;
        changed: boolean;
        /**
         * A cut deleted stored spans. The summary's span and error counts
         * stay exact; its times, services, flags and facets may be wider.
         */
        pruned: boolean;
      };
      const traces = new Map<string, TraceState>();
      // Estimated bytes and summary rows this packet adds to the scope's
      // trace storage ledger (#213); negative when a cut deletes more.
      let storageBytes = 0,
        storedTraces = 0,
        keptBytes = 0;
      const traceOf = (trace: string) => {
        let state = traces.get(trace);
        if (!state) {
          const stored = readSummary(this, scope, trace);
          // A trace with no summary has no stored span and so no cut mark.
          state = {
            summary: stored?.summary ?? emptySummary(),
            summaryBytes: stored?.bytes ?? 0,
            marks: stored?.marks ?? 0,
            storedMarks: stored?.marks ?? 0,
            kept: stored?.kept ?? 0,
            charged: false,
            quotaRow: false,
            stored: 0,
            changed: false,
            pruned: false,
          };
          traces.set(trace, state);
        }
        return state;
      };
      // v1 packets are atomic: the first failing span rejects the packet with
      // the same codes as before. v2 drops a failing span and counts it.
      // OTLP spans that failed the v2 span schema before storage: counted
      // with the source's other rejects (diagnostics).
      const rejects = new Map<string, number>(
        otlp?.invalidSpans ? [["invalid_span", otlp.invalidSpans]] : [],
      );
      const fail = (status: number, code: string, reason = code) => {
        if (batch.version === 1) throw new MonitorError(status, code);
        rejects.set(reason, (rejects.get(reason) ?? 0) + 1);
      };
      // v2 traces refused whole by a quota, this packet's and remembered
      // ones (refusedTraces), with the reason; and the traces this packet
      // refused, by reason (span_rejects.traces). A remembered refusal was
      // counted by the packet that made it: the memory changes only with
      // the transactions that commit, so a rolled-back refusal is judged and
      // counted again on the retry.
      const refused = new Map<string, string>();
      const refusedNow = new Map<string, number>();
      const scopeKey = JSON.stringify([batch.app, batch.environment]);
      const refusal = (trace: string) => {
        let reason = refused.get(trace);
        if (reason === undefined) {
          const remembered = this.refusedTraces.get(scopeKey)?.get(trace);
          if (remembered && remembered.until > now)
            refused.set(trace, (reason = remembered.reason));
        }
        return reason;
      };
      // How long ago a v2 or OTLP span may have ended (too_old).
      const maxSpanAge = otlp
        ? this.config.otlpMaxSpanAgeSeconds * 1000
        : 300000;
      const parentOf = (trace: string, id: string) =>
        this.one<{ parent: string | null }>(
          "SELECT parent FROM spans WHERE app=? AND environment=? AND trace=? AND id=?",
          batch.app,
          batch.environment,
          trace,
          id,
        );
      // Depth counts a span's chain from its highest stored ancestor, so a
      // trace keeps its first HM_MAX_TRACE_DEPTH levels whatever order its
      // spans arrive in (the SDK exports a child before its parent). A v2
      // span that is dropped for a cycle or depth, and every span below it,
      // is cut for the trace's lifetime: a trace_gaps row with height 0 (a
      // real missing-parent height is at least 1) refuses any later span
      // that has its id or hangs below it, in this packet or a later one.
      // Spans already stored below a cut span, or that end up deeper than
      // the limit when their late ancestors arrive, are deleted and counted
      // in span_rejects, so a stored trace never holds a fragment past the
      // cut. v1 packets reject instead and change nothing.
      const depth = this.config.maxTraceDepth;
      const gapOf = (trace: string, id: string) =>
        this.one<{ height: number }>(
          "SELECT height FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND parent=?",
          batch.app,
          batch.environment,
          trace,
          id,
        )?.height;
      // The cuts of one write transaction read or delete at most
      // cutSpansPerPacket stored spans (#222), plus the children of one
      // span: every packet and OTLP group in the transaction draws on
      // this.cutBudget, also a packet whose savepoint rolls back. A cut with
      // more below it records where it stopped in trace_cuts, and maintenance
      // finishes it (finishCuts).
      // Walks down from `frame`, depth first, while the budget lasts.
      const cutFrom = (
        trace: string,
        state: TraceState,
        frame: CutFrame,
        removed: Map<string, number>,
      ) => {
        const stack = [frame];
        while (stack.length && this.cutBudget > 0) {
          const step = this.cutStep(
            scope,
            trace,
            stack.at(-1)!,
            this.cutBudget,
            this.config.maxSpans - state.marks,
          );
          this.cutBudget -= step.read;
          if (step.done) stack.pop();
          stack.push(...step.below);
          const cut = step.cut;
          storageBytes += cut.bytes;
          // A deleted span hangs below the cut, so it is never the root.
          state.summary.spans -= cut.spans.length;
          state.summary.errors -= cut.failed;
          state.marks += cut.marks;
          // Emptying a trace deletes its marks below, up to HM_MAX_SPANS of
          // them: the budget pays for those too (#225).
          if (cut.spans.length && !state.summary.spans)
            this.cutBudget -= state.marks;
          for (const span of cut.spans) {
            const key = trace + "/" + span.id;
            if (inserted.delete(key)) {
              state.stored--;
              storedSpans--;
              if (otlp) requestCut++;
            } else if (otlp?.request.inserted.has(key)) {
              cutEarlier.push(key);
              requestCut++;
            }
            removed.set(span.service, (removed.get(span.service) ?? 0) + 1);
          }
        }
        for (const rest of stack) this.saveCut(scope, trace, rest);
      };
      // Cuts `top` (at level `level` of its stored chain) if level is past
      // the limit, and every stored span below it past the limit. The walk
      // goes down from `top` through the parent index, so it reads only the
      // spans below `top`, and none when no span waits on `top`.
      //
      // A trace keeps at most HM_MAX_SPANS cut marks. A trace with that many
      // stores no further span (trace_span_limit), and the count never drops
      // while the trace has a stored span, so a cut made then needs no
      // mark: nothing can be stored below it.
      const prune = (trace: string, top: string, level: number) => {
        const state = traceOf(trace);
        // The id's trace_gaps height: the spans that wait on it.
        const waiting = gapOf(trace, top);
        if (level > depth && waiting !== 0) {
          if (state.marks < this.config.maxSpans) {
            storageBytes += this.one<{ bytes: number }>(
              `INSERT INTO trace_gaps VALUES(?,?,?,?,0) ON CONFLICT(app,environment,trace,parent) DO UPDATE SET height=0 RETURNING ${markBytesSql} AS bytes`,
              batch.app,
              batch.environment,
              trace,
              top,
            )!.bytes;
            state.marks++;
          } else if (waiting !== undefined)
            // The cut deletes the spans that wait on the id.
            this.run(
              "DELETE FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND parent=?",
              batch.app,
              batch.environment,
              trace,
              top,
            );
        }
        if (!waiting) return;
        const removed = new Map<string, number>();
        // Spans down to the limit stay; every span below one at the limit is
        // cut. Stored spans are acyclic, so the walk down from `top` ends.
        cutFrom(
          trace,
          state,
          { parent: top, keep: Math.max(0, depth - level) },
          removed,
        );
        if (!removed.size) return;
        state.pruned = true;
        // A trace whose spans from this packet were all cut again is not
        // charged for this packet.
        if (state.quotaRow && !state.stored) {
          this.run(
            "DELETE FROM trace_quota WHERE app=? AND environment=? AND bucket=? AND trace=?",
            batch.app,
            batch.environment,
            minute,
            trace,
          );
          minuteTraces!--;
          state.quotaRow = state.charged = false;
        }
        for (const [service, count] of removed)
          this.run(
            "INSERT INTO span_rejects(app,environment,service,bucket,reason,spans) VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,service,bucket,reason) DO UPDATE SET spans=spans+excluded.spans",
            batch.app,
            batch.environment,
            service,
            Math.floor(now / 3600000) * 3600000,
            "trace_cycle_or_depth",
            count,
          );
      };
      let resource: number | undefined;
      // Per packet: the depth of each span stored in this packet or read on
      // the way whose chain reaches a root. Rows are never rewritten and a cut
      // only deletes spans past the limit, so an entry stays true for the
      // packet; a span's walk stops at the first entry it meets.
      const rooted = new Map<string, number>();
      for (const item of batch.version === 1
        ? batch.spans
        : parentsFirst(batch.spans)) {
        if (batch.version === 1) {
          const span = item as Span;
          if (
            !(receipt.service.diagnostics ?? defaultDiagnostics).spans.includes(
              span.name,
            )
          )
            throw new MonitorError(422, "diagnostic_not_registered");
          if (
            span.start < now - 300000 ||
            span.start > now + 5000 ||
            span.start + span.durationMs > now + 5000 ||
            span.parentId === span.spanId ||
            Buffer.byteLength(JSON.stringify(span.attributes)) > 1024
          )
            throw new MonitorError(422, "invalid_span");
          for (const [label, value] of Object.entries(span.attributes))
            if (
              !receipt.service.labels[
                label as keyof Registration["labels"]
              ]?.includes(value!)
            )
              throw new MonitorError(422, "attribute_not_registered");
          if (span.producer || span.job) {
            if (
              span.kind !== "worker" ||
              span.parentId ||
              !receipt.service.queues?.some(
                (queue) =>
                  queue.engine === span.attributes.engine &&
                  queue.queue === span.attributes.queue &&
                  (queue.vhost ?? "") === (span.attributes.vhost ?? ""),
              )
            )
              throw new MonitorError(422, "invalid_job_span");
            if (
              span.producer &&
              (span.boundary !== "internal" ||
                span.link !== span.producer.traceId ||
                span.traceId === span.producer.traceId ||
                !this.one(
                  "SELECT id FROM services WHERE app=? AND environment=? AND id=?",
                  batch.app,
                  batch.environment,
                  span.producer.service,
                ))
            )
              throw new MonitorError(422, "invalid_producer_link");
          }
        } else {
          // v2 span names and attributes are free-form (OpenTelemetry), so the
          // registered span-name and label allowlists apply to v1 only. A
          // span must end within the last 5 minutes and at most
          // HM_TRACE_CLOCK_SKEW_MS ahead; long spans are judged by their end.
          // Then a span of a trace refused whole is dropped, unread.
          const end = item.start + item.durationMs;
          if (end > now + this.config.traceClockSkewMs) {
            fail(422, "clock_skew");
            continue;
          }
          if (end < now - maxSpanAge) {
            fail(422, "too_old");
            continue;
          }
          const refusedFor = refusal(item.traceId);
          if (refusedFor) {
            fail(429, refusedFor);
            continue;
          }
          if (item.parentId === item.spanId) {
            // A stored span with this id is not cut by a bad duplicate.
            if (!parentOf(item.traceId, item.spanId))
              prune(item.traceId, item.spanId, depth + 1);
            fail(422, "trace_cycle_or_depth");
            continue;
          }
        }
        const span = item;
        const state = traceOf(span.traceId);
        const summary = state.summary;
        if (parentOf(span.traceId, span.spanId)) {
          // OTLP has no receipt, so an exporter that retries after a partial
          // failure repeats spans already stored. A span stored with exactly
          // this content is accepted again (a v2 receipt replay, per span):
          // neither stored twice nor reported as rejected.
          if (
            !otlp ||
            !this.storedAlike(
              batch as TracesBatchV2,
              span as SpanV2,
              (resource ??= this.spanResource(batch as TracesBatchV2, now)),
            )
          )
            fail(409, "span_conflict");
          continue;
        }
        if (
          summary.spans >= this.config.maxSpans ||
          state.marks >= this.config.maxSpans
        ) {
          fail(413, "trace_span_limit");
          continue;
        }
        // The span's chain: itself and its stored ancestors (spans accepted
        // earlier in this packet are stored), at most HM_MAX_TRACE_DEPTH
        // primary-key lookups, ended early at a span whose depth this packet
        // already knows. Stored traces have no cycles, so a new cycle passes
        // through this span and the walk finds it.
        const chain = new Set([span.spanId]);
        let parent = span.parentId ?? null,
          above = 0,
          missing: string | null = null,
          valid = true;
        while (parent !== null) {
          if (chain.has(parent)) {
            valid = false;
            break;
          }
          const known = rooted.get(span.traceId + "/" + parent);
          if (known !== undefined) {
            above = known;
            valid = chain.size + known <= depth;
            break;
          }
          const stored = parentOf(span.traceId, parent);
          if (!stored) {
            if (gapOf(span.traceId, parent) === 0) valid = false;
            else missing = parent;
            break;
          }
          if (chain.size >= depth) {
            valid = false;
            break;
          }
          chain.add(parent);
          parent = stored.parent;
        }
        const length = chain.size + above;
        if (valid && missing === null) {
          // The ancestors walked reach a root: remember their depths.
          let level = length;
          for (const id of chain) {
            if (id !== span.spanId) rooted.set(span.traceId + "/" + id, level);
            level--;
          }
        }
        // Spans stored before their parent wait on its id: they now hang
        // below this span, and their chains grow by this span's chain.
        // Height 0: this span id was cut.
        const waiting = gapOf(span.traceId, span.spanId);
        if (
          !valid ||
          waiting === 0 ||
          (batch.version === 1 &&
            waiting !== undefined &&
            length + waiting > depth)
        ) {
          fail(422, "trace_cycle_or_depth");
          prune(span.traceId, span.spanId, depth + 1);
          continue;
        }
        // v2 admits or refuses a trace whole, at its first span that passes
        // every other check (#181): a new trace (no stored span) past the
        // minute's traces or a full span window is refused with all its
        // spans, here and in later packets (refusedTraces), so it leaves no
        // fragment. An admitted trace (stored spans, also from an earlier
        // minute) is not charged again and keeps its later spans up to twice
        // the span window, the hard ceiling; a span dropped there is not
        // remembered, so a later span below it can be stored without it.
        // Judged before the span changes anything (the cut below); a cut
        // only frees quota, so the charges after it then succeed. The packet
        // is answered 200 with the drops, never a 429 that would replay the
        // same spans.
        if (batch.version === 2) {
          const limit = this.config.maxSpansPerSecond * 10,
            used = windowUsed() + storedSpans;
          if (state.charged || state.summaryBytes) {
            if (used >= 2 * limit) {
              fail(429, "span_quota");
              continue;
            }
          } else {
            const reason =
              used >= limit
                ? "span_quota"
                : !traceCounted(span.traceId) &&
                    minuteUsed() >= this.config.maxTracesPerMinute
                  ? "trace_quota"
                  : undefined;
            if (reason) {
              refused.set(span.traceId, reason);
              refusedNow.set(reason, (refusedNow.get(reason) ?? 0) + 1);
              fail(429, reason);
              continue;
            }
          }
        }
        if (waiting !== undefined && length + waiting > depth)
          prune(span.traceId, span.spanId, length);
        // Quotas are charged with the spans and traces stored, here, after
        // every check that can drop the span (#131). A v2 trace with stored
        // spans was charged when it was new.
        if (!state.charged) {
          state.charged = true;
          if (
            (batch.version === 1 || !state.summaryBytes) &&
            !traceCounted(span.traceId)
          ) {
            // v1 only: v2 was judged above.
            if (minuteUsed() >= this.config.maxTracesPerMinute)
              throw new MonitorError(429, "trace_quota");
            this.run(
              "INSERT INTO trace_quota VALUES(?,?,?,?)",
              batch.app,
              batch.environment,
              minute,
              span.traceId,
            );
            minuteTraces!++;
            state.quotaRow = true;
          }
        }
        if (batch.version === 2) {
          storedSpans++;
          inserted.add(span.traceId + "/" + span.spanId);
        }
        state.stored++;
        let stored: ReturnType<typeof v1Columns | typeof v2Columns>;
        if (batch.version === 1) stored = v1Columns(span as Span);
        else {
          const normalized = normalizeSpanV2(span as SpanV2);
          stored = v2Columns(
            normalized,
            (resource ??= this.spanResource(batch, now)),
          );
          if (otlp && normalized.kind === "server")
            requests.push(spanRequest(normalized, now));
        }
        storageBytes += this.one<{ bytes: number }>(
          `INSERT INTO spans(app,environment,service,instance,trace,id,parent,link,name,kind,start,duration,error,attributes,received,boundary,capture_reason,producer,job,otel_kind,status_code,status_message,trace_state,otel_attributes,events,links,dropped_attributes,dropped_events,dropped_links,resource) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${spanBytesSql} AS bytes`,
          batch.app,
          batch.environment,
          batch.service,
          batch.instance,
          span.traceId,
          span.spanId,
          span.parentId ?? null,
          stored.link,
          stored.name,
          stored.kind,
          span.start,
          span.durationMs,
          stored.error,
          stored.attributes,
          now,
          stored.boundary,
          stored.captureReason,
          stored.producer,
          stored.job,
          stored.otelKind,
          stored.statusCode,
          stored.statusMessage,
          stored.traceState,
          stored.otelAttributes,
          stored.events,
          stored.links,
          stored.droppedAttributes,
          stored.droppedEvents,
          stored.droppedLinks,
          stored.resource,
        )!.bytes;
        if (waiting !== undefined)
          this.run(
            "DELETE FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND parent=?",
            batch.app,
            batch.environment,
            span.traceId,
            span.spanId,
          );
        if (missing !== null)
          this.run(
            "INSERT INTO trace_gaps VALUES(?,?,?,?,?) ON CONFLICT(app,environment,trace,parent) DO UPDATE SET height=max(height,excluded.height)",
            batch.app,
            batch.environment,
            span.traceId,
            missing,
            length + Math.min(waiting ?? 0, depth - length),
          );
        else rooted.set(span.traceId + "/" + span.spanId, length);
        state.changed = true;
        addToSummary(summary, {
          id: span.spanId,
          parent: span.parentId ?? null,
          service: batch.service,
          instance: batch.instance,
          name: stored.name,
          kind: stored.kind,
          start: span.start,
          duration: span.durationMs,
          error: stored.error,
          attributes: stored.attributes,
          received: now,
          boundary: stored.boundary,
          capture_reason: stored.captureReason,
          otel_kind: stored.otelKind,
        });
      }
      // Stored spans read to recompute pruned summaries in this packet.
      let recomputed = 0;
      for (const [trace, state] of traces) {
        let summary = state.summary;
        if (state.pruned && summary.spans) {
          // Exact now while the packet stays within HM_MAX_SPANS spans read
          // (a trace holds at most that many, so the first one fits unless
          // the limit was lowered); otherwise maintenance recomputes it
          // (refreshSummaries).
          if (recomputed + summary.spans <= this.config.maxSpans) {
            recomputed += summary.spans;
            summary = summarize(traceSpans(this, scope, trace));
            this.run(
              "DELETE FROM trace_refresh WHERE app=? AND environment=? AND trace=?",
              batch.app,
              batch.environment,
              trace,
            );
          } else
            this.run(
              "INSERT OR IGNORE INTO trace_refresh VALUES(?,?,?)",
              batch.app,
              batch.environment,
              trace,
            );
        }
        if (summary.spans) {
          if (state.changed || state.pruned) {
            storageBytes +=
              writeSummary(this, scope, trace, summary) - state.summaryBytes;
            if (!state.summaryBytes) storedTraces++;
          }
          if (state.marks !== state.storedMarks)
            this.run(
              "UPDATE trace_summaries SET marks=? WHERE app=? AND environment=? AND trace=?",
              state.marks,
              batch.app,
              batch.environment,
              trace,
            );
        } else if (state.pruned && state.summaryBytes) {
          this.run(
            "DELETE FROM trace_summaries WHERE app=? AND environment=? AND trace=?",
            batch.app,
            batch.environment,
            trace,
          );
          this.run(
            "DELETE FROM trace_refresh WHERE app=? AND environment=? AND trace=?",
            batch.app,
            batch.environment,
            trace,
          );
          storageBytes -= state.summaryBytes;
          storedTraces--;
        }
        // A new span makes a kept failed trace recent: it is part of the
        // ordinary history again.
        if (state.kept && (state.changed || !summary.spans)) {
          this.run(
            "UPDATE trace_summaries SET kept=0 WHERE app=? AND environment=? AND trace=?",
            batch.app,
            batch.environment,
            trace,
          );
          keptBytes -= state.kept;
        }
        // Cut marks live and expire with their trace, so a trace left with
        // no stored span keeps none, also when its marks were at the cap
        // and the cut wrote none (#203), and no cut left to finish (#222).
        if (!summary.spans && (state.pruned || state.marks))
          storageBytes -= deleteTraceRows(this, scope, trace, [
            ["trace_gaps", markBytesSql],
            ["trace_cuts", "0"],
          ]).bytes;
      }
      if (storageBytes || storedTraces || keptBytes)
        chargeTraceStorage(this, scope, storageBytes, storedTraces, keptBytes);
      if (storedSpans)
        this.run(
          "INSERT INTO span_quota VALUES(?,?,?,?) ON CONFLICT(app,environment,bucket) DO UPDATE SET spans=spans+excluded.spans",
          batch.app,
          batch.environment,
          window,
          storedSpans,
        );
      const reported = new Map(rejects);
      if (requestCut)
        reported.set(
          "trace_cycle_or_depth",
          (reported.get("trace_cycle_or_depth") ?? 0) + requestCut,
        );
      const result = {
        rejectedSpans: [...reported.values()].reduce((a, b) => a + b, 0),
        rejectReasons: Object.fromEntries([...reported].sort()),
      };
      // requestCut spans were counted in span_rejects by the cut itself.
      if (rejects.size) {
        // Discards by reason, per source and hour (diagnostics and capacity
        // read 24 h), with the traces refused whole.
        for (const [reason, count] of rejects) {
          const traces = refusedNow.get(reason) ?? 0;
          this.run(
            "INSERT INTO span_rejects(app,environment,service,bucket,reason,spans,traces) VALUES(?,?,?,?,?,?,?) ON CONFLICT(app,environment,service,bucket,reason) DO UPDATE SET spans=spans+excluded.spans,traces=traces+excluded.traces",
            batch.app,
            batch.environment,
            batch.service,
            Math.floor(now / 3600000) * 3600000,
            reason,
            count,
            traces,
          );
          if (reason === "trace_quota" || reason === "span_quota")
            this.withTransaction(() =>
              this.quotaDropped(scope, reason, count, traces, now),
            );
        }
        // An identical replay returns this result instead of re-ingesting.
        if (!otlp)
          this.run(
            "UPDATE receipts SET result=? WHERE app=? AND environment=? AND service=? AND instance=? AND boot=? AND kind='traces' AND sequence=?",
            JSON.stringify(result),
            batch.app,
            batch.environment,
            batch.service,
            batch.instance,
            batch.boot,
            batch.sequence,
          );
      }
      if (refused.size)
        this.refuseTraces(scopeKey, refused, now + maxSpanAge, now);
      if (requests.length && !this.countsRequests(batch, now))
        this.countRequests(batch, requests, credential, receipt, now);
      // The request's own record changes only once nothing can roll back.
      if (otlp) {
        for (const key of inserted) otlp.request.inserted.add(key);
        for (const key of cutEarlier) otlp.request.inserted.delete(key);
        otlp.request.stored += storedSpans - cutEarlier.length;
      }
      this.bump();
      return {
        duplicate: false,
        sequence: this.sequence(),
        ...result,
      };
    });
  }
  /**
   * One resource group of an OTLP export request (POST /v1/traces, see
   * otlp.ts), stored through the protocol v2 path with the same admission,
   * checks and limits as a v2 packet, but no receipt: OTLP has no boot or
   * sequence, so a retried request is deduplicated span by span
   * (span_conflict). A group refusal (admission, or a retryable quota while
   * nothing of the request is stored) throws and changes nothing.
   * `invalidSpans` are the group's spans that failed the v2 span schema; they
   * are counted as invalid_span once the source is admitted.
   */
  ingestOtlpTraces(
    group: OtlpTraces,
    credential: Credential,
    request: OtlpRequest,
    now = Date.now(),
    invalidSpans = 0,
  ) {
    const result = this.ingestTraces(
      { version: 2, ...group, boot: traceBoot, sequence: 1, start: now, end: now },
      credential,
      now,
      { request, invalidSpans },
    );
    request.charged.add(otlpAppKey(group)).add(otlpSourceKey(group));
    return result;
  }
  /**
   * Whether the service sent http.requests of its own within activeSeriesMs,
   * as the PulseRill SDK does. Its spans are then the same requests again.
   */
  private countsRequests(source: Scope & { service: string }, now: number) {
    const hour = Math.floor(now / 3600000) * 3600000;
    return !!this.one(
      "SELECT 1 FROM rollups WHERE app=? AND environment=? AND service=? AND metric='http.requests' AND resolution=3600000 AND bucket IN (?,?) AND instance<>? AND received BETWEEN ? AND ? LIMIT 1",
      source.app,
      source.environment,
      source.service,
      hour,
      hour - 3600000,
      spanInstance,
      now - activeSeriesMs,
      now,
    );
  }
  /**
   * Adds the requests of stored server spans to the service's HTTP metrics,
   * within the same series ceilings as sent ones. The spans stay stored when a
   * ceiling refuses the numbers. Health may then miss errors, so it warns, at
   * most once an hour per service.
   */
  private countRequests(
    { app, environment, service }: Scope & { service: string },
    requests: ReturnType<typeof spanRequest>[],
    credential: Credential,
    receipt: ReturnType<Store["receipt"]>,
    now: number,
  ) {
    for (const minute of requestMetrics(requests)) {
      const { rejectedMetrics } = this.ingestMetrics(
        {
          version: 1,
          app,
          environment,
          service,
          instance: spanInstance,
          boot: traceBoot,
          sequence: 1,
          ...minute,
        },
        credential,
        now,
        receipt,
      );
      if (!rejectedMetrics) continue;
      const key = JSON.stringify([app, environment, service]);
      this.withTransaction(() => {
        if (now - (this.uncountedWarnings.get(key) ?? -Infinity) < 3600000)
          return;
        this.uncountedWarnings.set(key, now);
        this.warn(
          { code: "span_requests_uncounted", app, environment, service },
          `requests in the spans of ${app}/${environment}/${service} are missing from its metrics and health: the service or its app is at its series ceiling`,
        );
      });
    }
  }
  /**
   * Remembers the traces a quota refused whole in this packet, or refused
   * before and seen again, each until at least `until` (see
   * refusedTraceLimit), with the current transaction.
   */
  private refuseTraces(
    scopeKey: string,
    refused: Map<string, string>,
    until: number,
    now: number,
  ) {
    let ids = this.refusedTraces.get(scopeKey);
    if (!ids) this.refusedTraces.set(scopeKey, (ids = new Map()));
    const scopeIds = ids,
      before = new Map<string, { reason: string; until: number } | undefined>();
    for (const [trace, reason] of refused) {
      const entry = scopeIds.get(trace);
      before.set(trace, entry);
      // Least recently refused first: a refresh moves the id to the end.
      scopeIds.delete(trace);
      scopeIds.set(trace, {
        reason,
        until: Math.max(until, entry?.until ?? 0),
      });
    }
    this.withTransaction(
      () => this.trimRefusedTraces(now),
      () => {
        for (const [trace, entry] of before)
          if (entry) scopeIds.set(trace, entry);
          else scopeIds.delete(trace);
        // An empty scope would still take a share in trimRefusedTraces.
        if (!scopeIds.size && this.refusedTraces.get(scopeKey) === scopeIds)
          this.refusedTraces.delete(scopeKey);
      },
    );
  }
  /**
   * Forgets expired refused ids, least recently refused first, and the
   * oldest of any scope past its share of refusedTraceLimit (at most
   * refusedTraceScopeLimit). Runs after each commit that refused a trace, so
   * between trims the ids grow by at most one group commit's refusals.
   */
  private trimRefusedTraces(now: number) {
    const share = Math.min(
      refusedTraceScopeLimit,
      Math.floor(refusedTraceLimit / this.refusedTraces.size),
    );
    for (const [scope, ids] of this.refusedTraces) {
      for (const [trace, entry] of ids) {
        if (entry.until > now && ids.size <= share) break;
        ids.delete(trace);
      }
      if (!ids.size) this.refusedTraces.delete(scope);
    }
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
      `dropped ${pending.spans} spans (${pending.traces} whole traces) of ${scope.app}/${scope.environment} over ${reason === "trace_quota" ? "HM_MAX_TRACES_PER_MINUTE" : "HM_MAX_SPANS_PER_SECOND"}; sample fewer traces or raise the quota`,
    );
    pending.at = now;
    pending.spans = pending.traces = 0;
  }
  /** A stored span with exactly the content `span` would be stored with. */
  private storedAlike(batch: TracesBatchV2, span: SpanV2, resource: number) {
    const stored = v2Columns(normalizeSpanV2(span), resource);
    return !!this.one(
      "SELECT 1 FROM spans WHERE app=? AND environment=? AND trace=? AND id=? AND service=? AND instance=? AND parent IS ? AND link IS ? AND name=? AND kind=? AND start=? AND duration=? AND error IS ? AND attributes=? AND boundary=? AND capture_reason IS ? AND producer IS ? AND job IS ? AND otel_kind IS ? AND status_code IS ? AND status_message IS ? AND trace_state IS ? AND otel_attributes IS ? AND events IS ? AND links IS ? AND dropped_attributes IS ? AND dropped_events IS ? AND dropped_links IS ? AND resource IS ?",
      batch.app,
      batch.environment,
      span.traceId,
      span.spanId,
      batch.service,
      batch.instance,
      span.parentId ?? null,
      stored.link,
      stored.name,
      stored.kind,
      span.start,
      span.durationMs,
      stored.error,
      stored.attributes,
      stored.boundary,
      stored.captureReason,
      stored.producer,
      stored.job,
      stored.otelKind,
      stored.statusCode,
      stored.statusMessage,
      stored.traceState,
      stored.otelAttributes,
      stored.events,
      stored.links,
      stored.droppedAttributes,
      stored.droppedEvents,
      stored.droppedLinks,
      stored.resource,
    );
  }
  /** The packet's resource, stored once per distinct content per scope. */
  private spanResource(batch: TracesBatchV2, now: number) {
    const normalized = normalizeResource(batch.resource);
    const attributes = JSON.stringify(
      Object.fromEntries(
        Object.entries(normalized.attributes).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      ),
    );
    const digest = hash(
      JSON.stringify([attributes, normalized.droppedAttributesCount]),
    );
    const existing = this.one<{ id: number; last_used: number }>(
      "SELECT id,last_used FROM span_resources WHERE app=? AND environment=? AND digest=?",
      batch.app,
      batch.environment,
      digest,
    );
    if (existing) {
      // Coarse: retention only uses it to skip resources that are in use.
      if (existing.last_used < now - 60000)
        this.run(
          "UPDATE span_resources SET last_used=? WHERE id=?",
          now,
          existing.id,
        );
      return existing.id;
    }
    return Number(
      this.run(
        "INSERT INTO span_resources(app,environment,digest,attributes,dropped_attributes,last_used) VALUES(?,?,?,?,?,?)",
        batch.app,
        batch.environment,
        digest,
        attributes,
        normalized.droppedAttributesCount,
        now,
      ).lastInsertRowid,
    );
  }
  /** The kind of the one metric a query names, unless it is not known. */
  private queriedKind(query: Query) {
    return query.metric &&
      (query.service || Object.hasOwn(catalog, query.metric))
      ? this.metricKind({ ...query, service: query.service ?? "" }, query.metric)
      : undefined;
  }
  /** The rollups a query selects, whatever their time and resolution. */
  private rollupFilter(query: Query) {
    const where = ["app=?", "environment=?", "instance<>''"];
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
  private mergedPoint(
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
  private historyStart(scope: Scope, resolution: number) {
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
  retainedResolution(scope: Scope, from: number, resolution: number) {
    for (const coarser of [300000, 3600000]) {
      if (coarser <= resolution) continue;
      const start = this.historyStart(scope, resolution);
      if (start <= from + resolution) break;
      // In whole coarser slots, so a new installation stays at one minute.
      if (
        this.historyStart(scope, coarser) <
        Math.floor(start / coarser) * coarser
      )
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
  private rangeSums(
    query: Query,
    kind: MetricKind,
    finest = this.retainedResolution(query, query.from, 60000),
  ) {
    const now = Date.now(),
      from = Math.max(
        Math.floor(query.from / finest) * finest,
        this.historyStart(query, finest),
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
          Math.ceil(
            Math.max(start, this.historyStart(query, coarser)) / coarser,
          ) * coarser,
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
   * The totals of two periods of equal length, one after the other, that end
   * with the last whole slot of the range. The slot being filled would read as
   * a fall, and so would one whose last reports, sent every 15 seconds, are
   * still on their way. Uses the finest slot whose history reaches back to the
   * start of both; undefined when none does, or when either recorded nothing.
   */
  metricComparison(query: Query) {
    const reported = Math.min(query.to, Date.now() - 20000);
    for (const slot of [60000, 300000, 3600000]) {
      const length = Math.floor((query.to - query.from) / slot) * slot,
        to = Math.floor(reported / slot) * slot,
        from = to - length;
      if (!length || this.historyStart(query, slot) > from - length) continue;
      const current = this.metricTotal({ ...query, from, to }, slot),
        previous = this.metricTotal(
          { ...query, from: from - length, to: from },
          slot,
        );
      return current && previous && { current, previous };
    }
    return undefined;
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
  traces(scope: Scope, traceId: string) {
    const spans = this.all<SpanRow & { producerRetained: string | null }>(
      "SELECT s.app,s.environment,s.service,s.instance,s.trace,s.id,s.parent,s.link,s.name,s.kind,s.start,s.duration,s.error,s.attributes,s.received,s.boundary,s.capture_reason,s.producer,s.job,s.otel_kind,s.status_code,s.status_message,s.trace_state,s.otel_attributes,s.events,s.links,s.dropped_attributes,s.dropped_events,s.dropped_links,s.resource,p.id AS producerRetained FROM spans s LEFT JOIN spans p ON p.app=s.app AND p.environment=s.environment AND p.trace=json_extract(s.producer,'$.traceId') AND p.id=json_extract(s.producer,'$.spanId') AND p.service=json_extract(s.producer,'$.service') WHERE s.app=? AND s.environment=? AND s.trace=? ORDER BY s.start,s.id LIMIT ?",
      scope.app,
      scope.environment,
      traceId,
      this.config.maxSpans,
    );
    const known = new Set(spans.map((s) => s.id));
    // Resources are stored once and referenced; a trace lists the ones its
    // spans use (normally one per service instance).
    const resourceIds = [
      ...new Set(spans.flatMap((s) => (s.resource === null ? [] : [s.resource]))),
    ];
    const resources = resourceIds.length
      ? this.all<{ id: number; attributes: string; dropped_attributes: number }>(
          `SELECT id,attributes,dropped_attributes FROM span_resources WHERE id IN (${resourceIds.map(() => "?").join(",")}) ORDER BY id`,
          ...resourceIds,
        ).map((row) => ({
          id: row.id,
          attributes: JSON.parse(row.attributes) as Record<string, unknown>,
          droppedAttributesCount: row.dropped_attributes,
        }))
      : [];
    return {
      id: traceId,
      // Partial: a retained span's parent is missing, or spans were cut
      // from the trace for a cycle or depth (a height-0 trace_gaps row), or
      // are being cut (a trace_cuts row, #222).
      partial:
        spans.some((s) => s.parent && !known.has(s.parent)) ||
        !!this.one(
          "SELECT 1 FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND height=0 UNION ALL SELECT 1 FROM trace_cuts WHERE app=? AND environment=? AND trace=? LIMIT 1",
          ...[1, 2].flatMap(() => [scope.app, scope.environment, traceId]),
        ),
      coverage: "retained_only" as const,
      spans: spans.map((s) => ({
        app: s.app,
        environment: s.environment,
        service: s.service,
        instance: s.instance,
        trace: s.trace,
        id: s.id,
        parent: s.parent,
        link: s.link,
        name: s.name,
        kind: s.kind,
        start: s.start,
        duration: s.duration,
        error: s.error,
        attributes: JSON.parse(s.attributes),
        received: s.received,
        boundary: s.boundary,
        captureReason: s.capture_reason,
        job: s.job ? (JSON.parse(s.job) as NonNullable<Span["job"]>) : null,
        producerLink: s.producer
          ? {
              ...(JSON.parse(s.producer) as NonNullable<Span["producer"]>),
              evidence: "source_reported" as const,
              retained: !!s.producerRetained,
            }
          : null,
        linkState: s.producer
          ? ("source_reported" as const)
          : s.link
            ? ("legacy_unverified" as const)
            : ("none" as const),
        missingParent: !!s.parent && !known.has(s.parent),
        // The OpenTelemetry (protocol v2) view; additive.
        otel: otelView(s),
      })),
      resources,
    };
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
        expirePreMigrationCopy(this.config.dataDir, now);
      }
      const pressure = (report.pressure =
        this.storage().pressure !== "normal");
      report.filesystemMs = performance.now() - started;
      const scopes = this.all<Scope>(
        "SELECT DISTINCT app,environment FROM services ORDER BY app,environment",
      );
      const scopedSteps = 15;
      const global: [string, string, number][] = [
        ["receipts", "received", now - 600000],
        ["trace_quota", "bucket", now - 120000],
        ["actor_nonces", "expires", now],
        [
          "instances",
          "last_seen",
          now - this.config.maxRetentionDays * 86400000,
        ],
        ["source_sampling", "received", now - 86400000],
        ["queue_latest", "received", now - 86400000],
        ["ingest_quota", "bucket", now - 120000],
        ["custom_quota", "bucket", now - 120000],
        ["metric_growth", "bucket", now - 25 * 3600000],
        ["source_ingest_quota", "bucket", now - 120000],
        ["span_quota", "bucket", now - 120000],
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
            if (step < 3) {
              deleted = releaseMetricStorage(
                this,
                scope,
                resolutions[step],
                now - durations[step] * 86400000,
                remaining,
              );
              const pending = resolutions.some(
                (resolution, i) =>
                  !!this.one(
                    "SELECT 1 FROM rollups WHERE app=? AND environment=? AND resolution=? AND bucket<? LIMIT 1",
                    scope.app,
                    scope.environment,
                    resolution,
                    now - durations[i] * 86400000,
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
            } else if (step === 10) {
              // Size-based retention for the whole app (#190).
              const evicted = evictMetricStorage(
                this,
                scopes.filter((other) => other.app === scope.app),
                now,
                remaining,
              );
              deleted = evicted.deleted;
              report.pending ||= evicted.pending;
            } else if (step === 11) {
              deleted = this.releaseSeries(scope, now, remaining);
            } else if (step === 12) {
              // Size-based trace retention for the whole app (#213).
              const evicted = evictTraceStorage(
                this,
                scopes.filter((other) => other.app === scope.app),
                now,
                remaining,
              );
              deleted = evicted.deleted;
              report.pending ||= evicted.pending;
            } else if (step === 13) {
              const refreshed = this.refreshSummaries(scope, bodyStarted + 20);
              deleted = refreshed.rows;
              report.pending ||= refreshed.pending;
            } else if (step === 14) {
              const finished = this.finishCuts(scope, now, bodyStarted + 20);
              deleted = finished.rows;
              report.pending ||= finished.pending;
            } else if (step === 6) {
              deleted = this.expireTraces(
                scope,
                now - policy.traceHours * 3600000,
                remaining,
              );
            } else {
              const spec = [
                ["events", "received", policy.eventDays * 86400000],
                ["observations", "received", policy.minuteDays * 86400000],
                ["incidents", "resolved", policy.incidentDays * 86400000],
              ] as const;
              const [table, column, duration] = spec[step - 7];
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
          // A trace is deleted whole, so the last one may exceed the allowance.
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
  /**
   * One step of a cut (#184, #222) below `frame.parent`, whose children lie
   * `frame.keep` levels above the depth limit. With keep 0 they are cut: at
   * most `limit` of them are deleted, with a cut mark for each of the first
   * `room`, their estimated bytes and errors read as one aggregate each.
   * Otherwise they all stay. Returns the deletions (the spans, the change to
   * the trace's estimated bytes, errors, marks), the spans read, whether the
   * frame is finished, and the frames below it: its children that have
   * children, one level closer to the limit.
   */
  private cutStep(
    scope: Scope,
    trace: string,
    frame: CutFrame,
    limit: number,
    room: number,
  ) {
    const children = this.all<{ rowid: number; id: string; service: string }>(
      `SELECT rowid,id,service FROM spans WHERE app=? AND environment=? AND trace=? AND parent=?${frame.keep ? "" : " LIMIT ?"}`,
      scope.app,
      scope.environment,
      trace,
      frame.parent,
      ...(frame.keep ? [] : [limit]),
    );
    const ids = JSON.stringify(children.map((span) => span.id));
    const below = children.length
      ? this.all<{ parent: string }>(
          "SELECT DISTINCT parent FROM spans WHERE app=? AND environment=? AND trace=? AND parent IN (SELECT value FROM json_each(?))",
          scope.app,
          scope.environment,
          trace,
          ids,
        ).map((row) => ({
          parent: row.parent,
          keep: Math.max(0, frame.keep - 1),
        }))
      : [];
    const cut = {
      spans: frame.keep ? [] : children,
      bytes: 0,
      failed: 0,
      marks: 0,
    };
    if (cut.spans.length) {
      const rowids = JSON.stringify(children.map((span) => span.rowid));
      const gone = this.one<{ bytes: number; failed: number }>(
        `SELECT SUM(${spanBytesSql}) AS bytes,SUM(error IS NOT NULL) AS failed FROM spans WHERE rowid IN (SELECT value FROM json_each(?))`,
        rowids,
      )!;
      this.run(
        "DELETE FROM spans WHERE rowid IN (SELECT value FROM json_each(?))",
        rowids,
      );
      cut.bytes = -gone.bytes;
      cut.failed = gone.failed;
      if (room > 0) {
        const marked = JSON.stringify(
          children.slice(0, room).map((span) => span.id),
        );
        cut.marks = this.run(
          "INSERT INTO trace_gaps SELECT ?,?,?,value,0 FROM json_each(?) WHERE true ON CONFLICT(app,environment,trace,parent) DO UPDATE SET height=0",
          scope.app,
          scope.environment,
          trace,
          marked,
        ).changes;
        cut.bytes += this.one<{ bytes: number }>(
          `SELECT SUM(${markBytesSql}) AS bytes FROM trace_gaps WHERE app=? AND environment=? AND trace=? AND parent IN (SELECT value FROM json_each(?))`,
          scope.app,
          scope.environment,
          trace,
          marked,
        )!.bytes;
      }
    }
    return {
      cut,
      read: children.length,
      // A full batch of cut children may have left more.
      done: !!frame.keep || children.length < limit,
      below,
    };
  }
  /**
   * Records a cut frame for maintenance. A span reached again is kept at the
   * nearer of the two limits: levels only grow as ancestors arrive.
   */
  private saveCut(scope: Scope, trace: string, frame: CutFrame) {
    return this.run(
      "INSERT INTO trace_cuts VALUES(?,?,?,?,?) ON CONFLICT(app,environment,trace,parent) DO UPDATE SET keep=min(keep,excluded.keep)",
      scope.app,
      scope.environment,
      trace,
      frame.parent,
      frame.keep,
    ).changes;
  }
  /**
   * Finishes the cuts a packet left in trace_cuts (#222): deletes the stored
   * spans below each, a batch of at most cutBatchSpans at a time, at least
   * one batch, until `deadline` (performance.now()), with the marks, span
   * and error counts, rejected-span counts and ledger charges the packet's
   * own cut gives. A trace left with no span goes with its summary, marks
   * and rows; another keeps exact counts and its summary is recomputed by
   * refreshSummaries. Returns the rows deleted or written.
   */
  finishCuts(scope: Scope, now: number, deadline: number) {
    let rows = 0;
    for (;;) {
      if (rows && performance.now() >= deadline)
        return { rows, pending: true };
      const next = this.one<CutFrame & { trace: string }>(
        "SELECT trace,parent,keep FROM trace_cuts WHERE app=? AND environment=? LIMIT 1",
        scope.app,
        scope.environment,
      );
      if (!next) return { rows, pending: false };
      const { trace, ...frame } = next;
      const stored = readSummary(this, scope, trace);
      const step = stored
        ? this.cutStep(
            scope,
            trace,
            frame,
            cutBatchSpans,
            this.config.maxSpans - stored.marks,
          )
        : undefined;
      if (!step || step.done)
        rows += this.run(
          "DELETE FROM trace_cuts WHERE app=? AND environment=? AND trace=? AND parent=?",
          scope.app,
          scope.environment,
          trace,
          frame.parent,
        ).changes;
      for (const below of step?.below ?? [])
        rows += this.saveCut(scope, trace, below);
      const cut = step?.cut;
      if (!cut?.spans.length) continue;
      rows += cut.spans.length + cut.marks;
      const removed = new Map<string, number>();
      for (const span of cut.spans)
        removed.set(span.service, (removed.get(span.service) ?? 0) + 1);
      for (const [service, count] of removed)
        this.run(
          "INSERT INTO span_rejects(app,environment,service,bucket,reason,spans) VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,service,bucket,reason) DO UPDATE SET spans=spans+excluded.spans",
          scope.app,
          scope.environment,
          service,
          Math.floor(now / 3600000) * 3600000,
          "trace_cycle_or_depth",
          count,
        );
      if (cut.spans.length === stored!.summary.spans) {
        // The trace's last spans: nothing of it stays (#203).
        const rest = deleteTraceRows(this, scope, trace, [
          ["trace_gaps", markBytesSql],
          ["trace_summaries", summaryBytesSql],
          ["trace_refresh", "0"],
          ["trace_cuts", "0"],
        ]);
        rows += rest.rows;
        chargeTraceStorage(
          this,
          scope,
          cut.bytes - rest.bytes,
          -1,
          -stored!.kept,
        );
        continue;
      }
      this.run(
        "UPDATE trace_summaries SET spans=spans-?,errors=errors-?,marks=marks+? WHERE app=? AND environment=? AND trace=?",
        cut.spans.length,
        cut.failed,
        cut.marks,
        scope.app,
        scope.environment,
        trace,
      );
      this.run(
        "INSERT OR IGNORE INTO trace_refresh VALUES(?,?,?)",
        scope.app,
        scope.environment,
        trace,
      );
      chargeTraceStorage(this, scope, cut.bytes, 0);
    }
  }
  /**
   * Recomputes from their spans the summaries that ingest left wider than
   * their trace after a cut (#203), at least one, until `deadline`
   * (performance.now()). A trace holds at most HM_MAX_SPANS spans, so each
   * one is a bounded read. Returns the refresh rows deleted.
   */
  refreshSummaries(scope: Scope, deadline: number) {
    let rows = 0;
    const page = this.all<{ trace: string }>(
      "SELECT trace FROM trace_refresh WHERE app=? AND environment=? LIMIT 64",
      scope.app,
      scope.environment,
    );
    for (const { trace } of page) {
      if (rows && performance.now() >= deadline)
        return { rows, pending: true };
      const before = readSummary(this, scope, trace)!.bytes;
      const after = writeSummary(
        this,
        scope,
        trace,
        summarize(traceSpans(this, scope, trace)),
      );
      if (after !== before) chargeTraceStorage(this, scope, after - before, 0);
      rows += this.run(
        "DELETE FROM trace_refresh WHERE app=? AND environment=? AND trace=?",
        scope.app,
        scope.environment,
        trace,
      ).changes;
    }
    return { rows, pending: page.length === 64 };
  }
  /**
   * Trace retention is per trace: a trace expires when its newest span was
   * received before the cutoff, and its spans, summary and missing-parent rows
   * are deleted together, so a retained trace is never partial and no summary
   * outlives its spans. Resources no span references any more go with them.
   * Returns deleted rows; at least one whole trace per call.
   */
  expireTraces(scope: Scope, before: number, allowance: number) {
    // The kept failed traces are the oldest.
    const kept = this.deleteTraces(scope, before, allowance, allowance, true).rows;
    return kept >= allowance
      ? kept
      : kept +
          this.deleteTraces(scope, before, allowance - kept, allowance, false)
            .rows;
  }
  /**
   * Sets a failed trace aside from the ordinary history, with its estimated
   * bytes at this moment, which its deletion or its next span refunds.
   */
  private keepTrace(scope: Scope, trace: string) {
    const own = (table: string) =>
      `${table}.app=trace_summaries.app AND ${table}.environment=trace_summaries.environment AND ${table}.trace=trace_summaries.trace`;
    return this.one<{ kept: number; spans: number }>(
      `UPDATE trace_summaries SET kept=${summaryBytesSql}+(SELECT COALESCE(SUM(${spanBytesSql}),0) FROM spans WHERE ${own("spans")})+(SELECT COALESCE(SUM(${markBytesSql}),0) FROM trace_gaps WHERE ${own("trace_gaps")}) WHERE app=? AND environment=? AND trace=? RETURNING kept,spans`,
      scope.app,
      scope.environment,
      trace,
    )!;
  }
  /**
   * Deletes the scope's oldest traces received before `before`, whole and
   * oldest first, at most `limit` of them, until `allowance` rows are deleted
   * (at least one trace), and refunds their estimated bytes to the trace
   * storage ledger. Shared by retention and size-based eviction (#213). They
   * are the kept failed traces or, without `kept`, those of the ordinary
   * history; with `keepFailed` the failed ones of these are kept instead of
   * deleted, and the rows read for that count like deleted ones.
   */
  deleteTraces(
    scope: Scope,
    before: number,
    allowance: number,
    limit: number,
    kept: boolean,
    keepFailed = false,
  ) {
    let deleted = 0,
      traces = 0,
      bytes = 0,
      keptTraces = 0,
      keptBytes = 0;
    const expired = this.all<{ trace: string; errors: number; kept: number }>(
      "SELECT trace,errors,kept FROM trace_summaries WHERE app=? AND environment=? AND (kept>0)=? AND received<? ORDER BY received LIMIT ?",
      scope.app,
      scope.environment,
      Number(kept),
      before,
      Math.max(1, Math.min(limit, allowance)),
    );
    for (const { trace, errors, kept: bytesKept } of expired) {
      if (deleted && deleted >= allowance) break;
      if (keepFailed && errors) {
        const set = this.keepTrace(scope, trace);
        deleted += 1 + set.spans;
        keptBytes += set.kept;
        keptTraces++;
        continue;
      }
      const removed = deleteTraceRows(this, scope, trace, [
        ["spans", spanBytesSql],
        ["trace_gaps", markBytesSql],
        ["trace_summaries", summaryBytesSql],
        ["trace_refresh", "0"],
        ["trace_cuts", "0"],
      ]);
      deleted += removed.rows;
      bytes += removed.bytes;
      keptBytes -= bytesKept;
      traces++;
    }
    if (traces || keptTraces)
      chargeTraceStorage(this, scope, -bytes, -traces, keptBytes);
    // Not after keeping traces: those batches repeat until one frees enough,
    // and this reads every resource that is still in use.
    if (!keptTraces && deleted < allowance)
      deleted += this.run(
        "DELETE FROM span_resources WHERE id IN (SELECT r.id FROM span_resources r WHERE r.app=? AND r.environment=? AND r.last_used<? AND NOT EXISTS(SELECT 1 FROM spans s WHERE s.resource=r.id) LIMIT ?)",
        scope.app,
        scope.environment,
        before,
        allowance - deleted,
      ).changes;
    return { rows: deleted, traces, keptTraces };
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
