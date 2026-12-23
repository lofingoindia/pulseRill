import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
import { metricsSchema, type Metric } from "../src/protocol.js";
import { bucketProfiles, type CustomDefinition } from "../sdk/custom.js";
import { buckets } from "../sdk/metrics.js";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";

// Offline calibration against real Store transactions. Logical timestamps are accelerated;
// these measurements prove disk occupancy for this fixture, not sustained throughput.
const minutes = Number(process.env.STORAGE_CALIBRATION_MINUTES ?? 360);
assert.ok(Number.isInteger(minutes) && minutes >= 120 && minutes <= 2880);
const directory = qualificationDirectory("storage-calibration");
type Shape = {
  kind: "counter" | "gauge" | "histogram";
  profile?: keyof typeof bucketProfiles;
  builtin?: boolean;
};
const shapes: Shape[] = [
  { kind: "counter" },
  { kind: "gauge" },
  ...Object.keys(bucketProfiles).map((profile) => ({
    kind: "histogram" as const,
    profile: profile as keyof typeof bucketProfiles,
  })),
  { kind: "counter", builtin: true },
  { kind: "histogram", builtin: true },
];
function snapshot(store: Store) {
  const trees = store.all<{
    name: string;
    pages: number;
    bytes: number;
    payload: number;
    unused: number;
  }>(
    "SELECT name,pageno AS pages,pgsize AS bytes,payload,unused FROM dbstat WHERE aggregate=TRUE AND name IN (SELECT name FROM sqlite_schema WHERE tbl_name='rollups') ORDER BY name",
  );
  const pageSize = store.db.pragma("page_size", { simple: true }) as number;
  return {
    rollups: store.all<{ resolution: number; rows: number }>(
      "SELECT resolution,COUNT(*) AS rows FROM rollups GROUP BY resolution ORDER BY resolution",
    ),
    trees,
    rollupBytes: trees.reduce((sum, tree) => sum + tree.bytes, 0),
    databasePageBytes:
      pageSize * (store.db.pragma("page_count", { simple: true }) as number),
    freelistBytes:
      pageSize *
      (store.db.pragma("freelist_count", { simple: true }) as number),
    files: readdirSync(store.config.dataDir).map((name) => ({
      name,
      bytes: statSync(join(store.config.dataDir, name)).size,
    })),
    directoryBytes: store.storage().bytes,
  };
}
const report = {
  measuredAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  minutes,
  stableInstances: 2,
  bootsPerInstance: 2,
  method:
    "actual_store_transactions_accelerated_timestamps_dbstat_includes_all_rollup_indexes",
  limitations: [
    "Not a real-time soak or source/collector performance acceptance",
    "Btree bytes omit freelist/pointer-map/lock pages; full database and directory are reported separately",
    "No concurrent long-lived reader in these cases; WAL pinning is qualified separately",
  ],
  cases: [] as unknown[],
};
let open: Store | undefined;
try {
  for (const long of [false, true])
    for (const [index, shape] of shapes.entries()) {
      const alias = `${long ? "max-permitted" : "short"}-${shape.builtin ? "builtin" : "custom"}-${shape.profile ?? shape.kind}`;
      const config = configuration({
        HM_DATA_DIR: join(directory, alias),
        HM_DISK_HEADROOM_MB: "0",
        HM_MAX_APPS: "1",
        HM_MAX_RETENTION_DAYS: "1",
        HM_MAX_CUSTOM_DAILY_MB: "128",
        HM_MAX_CUSTOM_SAMPLES_PER_MINUTE: "100000",
      });
      const store = (open = new Store(config)),
        size = long ? 96 : 12;
      const scope = {
          app: "app".padEnd(size, "a"),
          environment: "test".padEnd(size, "e"),
        },
        service = "metrics".padEnd(size, "s");
      const name = shape.builtin
        ? shape.kind === "histogram"
          ? "http.duration"
          : "http.requests"
        : (`custom.${long ? "m".repeat(56) : "measured"}` as const);
      const labels: Record<string, string> = shape.builtin
        ? long
          ? {
              route: "/reviewed/".padEnd(160, "r"),
              method: "GET",
              outcome: "success",
              operation: "operation".padEnd(96, "o"),
              stage: "stage".padEnd(96, "s"),
              dependency: "dependency".padEnd(96, "d"),
              queue: "queue".padEnd(96, "q"),
              vhost: "vhost".padEnd(96, "v"),
              engine: "engine".padEnd(96, "e"),
            }
          : { route: "/reviewed/:id" }
        : long
          ? Object.fromEntries(
              Array.from({ length: 4 }, (_, i) => [
                `dimension${i}`.padEnd(32, "x"),
                "reviewed".padEnd(96, "v"),
              ]),
            )
          : { stage: "reviewed" };
      store.register({
        ...scope,
        service,
        type: "api",
        displayName: "Disposable storage calibration",
        metricNames: shape.builtin ? [name] : [],
        labels: shape.builtin
          ? Object.fromEntries(
              Object.entries(labels).map(([key, value]) => [key, [value]]),
            )
          : {},
        expectedCadenceSeconds: 60,
      });
      if (!shape.builtin) {
        const definition: Omit<CustomDefinition, "revision"> = {
          ...scope,
          service,
          name: name as CustomDefinition["name"],
          kind: shape.kind,
          unit:
            shape.profile === "duration-ms"
              ? "ms"
              : shape.profile === "duration-seconds"
                ? "seconds"
                : shape.profile === "bytes"
                  ? "bytes"
                  : shape.profile === "ratio"
                    ? "ratio"
                    : "count",
          description: "Reviewed disposable storage calibration",
          labels: Object.fromEntries(
            Object.entries(labels).map(([key, value]) => [key, [value]]),
          ),
          ...(shape.profile ? { bucketProfile: shape.profile } : {}),
          signed: shape.kind === "gauge",
          updateBehavior:
            shape.kind === "histogram"
              ? "samples"
              : shape.kind === "gauge"
                ? "latest"
                : "interval_delta",
          maxSeries: 1,
          maxSamplesPerMinute: 100000,
          expectedCadenceSeconds: 60,
          enabled: true,
        };
        store.changeCustomDefinition(
          {
            definition,
            revision: 0,
            reason: "Measure indexed SQLite occupancy",
          },
          "calibration",
          randomBytes(16).toString("hex"),
        );
      }
      const issued = store.issue({
          role: "ingest",
          owner: "calibration",
          scopes: [scope],
          service,
        }),
        credential = store.authenticate("Bearer " + issued.token);
      const boundaries = shape.profile
        ? bucketProfiles[shape.profile]
        : buckets;
      const perBucket = shape.builtin ? 999999999999 : 3000;
      const metric: Metric = {
        name,
        labels,
        ...(!shape.builtin ? { definitionRevision: 1 } : {}),
        ...(shape.kind === "histogram"
          ? {
              count: perBucket * (boundaries.length + 1),
              sum: 999999999999999,
              buckets: Array(boundaries.length + 1).fill(perBucket),
            }
          : {
              value:
                shape.kind === "gauge"
                  ? -999999999999999.5
                  : shape.builtin
                    ? 999999999999999
                    : 49999,
            }),
      } as Metric;
      const initial = snapshot(store),
        start = Math.floor((Date.now() - minutes * 60000) / 3600000) * 3600000;
      const boots = Array.from({ length: 2 }, () => [
        randomUUID(),
        randomUUID(),
      ]);
      let peakDirectoryBytes = initial.directoryBytes,
        peakWalBytes = 0;
      const at = performance.now();
      for (let minute = 0; minute < minutes; minute++) {
        for (let instance = 0; instance < 2; instance++) {
          const now = start + minute * 60000 + 1000,
            bootIndex = minute < minutes / 2 ? 0 : 1;
          const packet = metricsSchema.parse({
            version: 1,
            ...scope,
            service,
            instance: `instance${instance}`.padEnd(size, "i"),
            boot: boots[instance][bootIndex],
            sequence: minute + 1,
            start: now - 1000,
            end: now - 1,
            metrics: [metric],
          });
          store.ingestMetrics(packet, credential, now);
        }
        if (minute % 5 === 4) {
          const current = snapshot(store);
          peakDirectoryBytes = Math.max(
            peakDirectoryBytes,
            current.directoryBytes,
          );
          peakWalBytes = Math.max(
            peakWalBytes,
            current.files.find((file) => file.name.endsWith("-wal"))?.bytes ??
              0,
          );
          store.cleanup(start + minute * 60000 + 1000);
        }
      }
      const checkpoint = store.checkpoint(),
        measured = snapshot(store),
        rows = measured.rollups.reduce((sum, row) => sum + row.rows, 0);
      const expectedRows =
        2 * (minutes + Math.ceil(minutes / 5) + Math.ceil(minutes / 60));
      assert.equal(rows, expectedRows);
      assert.equal(
        store.one<{ count: number }>(
          "SELECT COUNT(DISTINCT instance) AS count FROM instances",
        )!.count,
        2,
      );
      const custom = store.customDefinitions(scope)[0] ?? null;
      const estimatedIndexedRowBytes = custom
        ? store.customEstimate(custom.definition).rowBytes
        : null;
      const chargedIndexedBytesPerRow =
        store.one<{ bytes: number }>(
          "SELECT SUM(estimated_bytes) AS bytes FROM rollups",
        )!.bytes / rows;
      assert.ok(
        chargedIndexedBytesPerRow >= measured.rollupBytes / rows,
        `${alias}: retained ledger underestimates measured indexed bytes`,
      );
      if (estimatedIndexedRowBytes !== null)
        assert.ok(
          estimatedIndexedRowBytes >= measured.rollupBytes / rows,
          `${alias}: custom row estimate underestimates measured indexed bytes`,
        );
      await store.backup(`backup-${index + 1}.sqlite`);
      const withBackup = snapshot(store);
      report.cases.push({
        alias,
        kind: shape.kind,
        bucketCount: shape.kind === "histogram" ? boundaries.length + 1 : 0,
        measuredRows: rows,
        expectedRows,
        measuredIndexedBytesPerRow: measured.rollupBytes / rows,
        estimatedIndexedRowBytes,
        chargedIndexedBytesPerRow,
        ledgerEstimateCoversMeasurement: true,
        estimateCoversMeasurement:
          estimatedIndexedRowBytes === null
            ? null
            : estimatedIndexedRowBytes >= measured.rollupBytes / rows,
        initial,
        measured,
        withBackup,
        peakDirectoryBytes: Math.max(
          peakDirectoryBytes,
          withBackup.directoryBytes,
        ),
        peakWalBytes,
        checkpoint,
        actualRunMs: performance.now() - at,
        sqlite: store.one<{ version: string }>(
          "SELECT sqlite_version() AS version",
        )!.version,
        schemaVersion: store.db.pragma("user_version", { simple: true }),
      });
      store.close();
      open = undefined;
      process.stderr.write(`Measured ${alias}: ${rows} indexed rows\n`);
    }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  writeFileSync(qualificationReport(), JSON.stringify(report));
} finally {
  open?.close();
  // Allocation cleanup belongs to the external owner.
}
