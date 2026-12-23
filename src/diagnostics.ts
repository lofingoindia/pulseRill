import {
  diagnosticMutationSchema,
  MonitorError,
  type Scope,
  type Heartbeat,
} from "./protocol.js";
import type { Store } from "./store.js";

type Source = Scope & { service: string };
type Row = Source & {
  revision: number;
  rate: number | null;
  duration_seconds: number;
  started: number | null;
  expires: number | null;
  changed: number;
  actor: string;
  reason: string;
};
function policy(store: Store, source: Source) {
  if (!store.service(source)) throw new MonitorError(404, "service_not_found");
  const row = store.one<Row>(
    "SELECT * FROM diagnostic_policies WHERE app=? AND environment=? AND service=?",
    source.app,
    source.environment,
    source.service,
  );
  return {
    app: source.app,
    environment: source.environment,
    service: source.service,
    revision: row?.revision ?? 0,
    rate: row?.rate ?? null,
    durationSeconds: row?.duration_seconds ?? 0,
    startedAt: row?.started ?? null,
    expiresAt: row?.expires ?? null,
    changed: row?.changed ?? null,
    actor: row?.actor ?? null,
    reason: row?.reason ?? null,
  };
}
/** Policy delivery on an existing source acknowledgment, never a synchronous business dependency. */
export function samplingAcknowledgment(
  store: Store,
  source: Source,
  now = Date.now(),
) {
  const desired = policy(store, source),
    ordinaryRate = Math.min(
      store.policy(source).policy.sampleRate,
      store.config.maxSampleRate,
    );
  const expiresAt =
    desired.expiresAt === null || desired.startedAt === null
      ? null
      : Math.min(
          desired.expiresAt,
          desired.startedAt + store.config.maxDiagnosticSeconds * 1000,
        );
  const active =
    desired.rate !== null &&
    expiresAt !== null &&
    expiresAt > now &&
    desired.startedAt !== null &&
    desired.startedAt <= now + 5000;
  return {
    revision: desired.revision,
    ordinaryRate,
    diagnosticRate: active
      ? Math.min(
          Math.max(desired.rate!, ordinaryRate),
          store.config.maxDiagnosticSampleRate,
        )
      : null,
    expiresAt: active ? expiresAt : null,
    serverTime: now,
    maxDurationSeconds: store.config.maxDiagnosticSeconds,
  };
}
export function recordSampling(store: Store, batch: Heartbeat, now: number) {
  const value = batch.sampling;
  if (!value) return;
  if (
    value.diagnosticCeiling < value.ordinaryCeiling ||
    value.ordinaryRate > value.ordinaryCeiling ||
    value.appliedRate >
      (value.expiresAt === null
        ? value.ordinaryCeiling
        : value.diagnosticCeiling) ||
    (value.expiresAt !== null &&
      (value.expiresAt < batch.end ||
        value.expiresAt > batch.end + value.maxDiagnosticSeconds * 1000 + 5000))
  )
    throw new MonitorError(422, "invalid_sampling_report");
  store.run(
    "INSERT INTO source_sampling VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(app,environment,service,instance,boot) DO UPDATE SET measured=excluded.measured,received=excluded.received,sampling=excluded.sampling WHERE excluded.measured>=source_sampling.measured",
    batch.app,
    batch.environment,
    batch.service,
    batch.instance,
    batch.boot,
    batch.end,
    now,
    JSON.stringify(value),
  );
}
export function diagnosticView(store: Store, source: Source, now = Date.now()) {
  const desired = policy(store, source),
    control = samplingAcknowledgment(store, source, now),
    service = store.service(source)!,
    freshness =
      Math.max(
        store.policy(source).policy.staleSeconds,
        service.expectedCadenceSeconds * 2,
      ) * 1000;
  const rows = store.all<{
    instance: string;
    boot: string;
    measured: number;
    received: number;
    sampling: string;
  }>(
    "SELECT * FROM source_sampling WHERE app=? AND environment=? AND service=? ORDER BY measured DESC,received DESC LIMIT ?",
    source.app,
    source.environment,
    source.service,
    store.config.maxInstances,
  );
  const applied = rows.map((row) => {
    const sampling = JSON.parse(row.sampling) as NonNullable<
      Heartbeat["sampling"]
    >;
    const stale = now - row.measured > freshness;
    const diagnostic = sampling.expiresAt !== null && sampling.expiresAt > now;
    const target =
      control.diagnosticRate === null
        ? control.ordinaryRate
        : control.diagnosticRate;
    const state = stale
      ? "stale"
      : sampling.revision !== desired.revision
        ? "pending"
        : control.diagnosticRate !== null && !diagnostic
          ? "expired"
          : control.diagnosticRate === null && diagnostic
            ? "pending"
            : sampling.appliedRate < target
              ? "limited"
              : sampling.appliedRate > target
                ? "pending"
                : "applied";
    return {
      instance: row.instance,
      boot: row.boot,
      measuredAt: row.measured,
      receivedAt: row.received,
      state,
      evidence: "source_reported",
      ...sampling,
    };
  });
  const remainingSeconds =
    control.expiresAt === null
      ? 0
      : Math.max(0, Math.ceil((control.expiresAt - now) / 1000));
  // Stored trace payload is bounded by what ingest admits in the window: app
  // packets per minute times the trace body limit (the span quota is no bound:
  // it counts v2 spans only), and the storage headroom (trace packets are
  // refused at soft pressure, so at most one admitted packet crosses it). The old estimate multiplied traces per minute
  // by spans per trace by 2 KiB and ignored both the request budget and
  // storage, so it exceeded the volume by orders of magnitude.
  const storage = store.storage();
  const remainingMinutes = Math.ceil(remainingSeconds / 60);
  const payloadBytesUpperEstimate = remainingSeconds
    ? Math.min(
        remainingMinutes *
          store.ingestionBudget().appBatchesPerMinute *
          store.config.traceBodyBytes,
        Math.max(0, store.config.softBytes - storage.bytes) +
          store.config.traceBodyBytes,
      )
    : 0;
  const rejects = store.all<{ reason: string; spans: number }>(
    "SELECT reason,SUM(spans) AS spans FROM span_rejects WHERE app=? AND environment=? AND service=? AND bucket>=? GROUP BY reason ORDER BY reason",
    source.app,
    source.environment,
    source.service,
    Math.floor((now - 86400000) / 3600000) * 3600000,
  );
  return {
    ...source,
    desired: {
      ...desired,
      ordinaryRate: control.ordinaryRate,
      active: control.diagnosticRate !== null,
      effectiveRate: control.diagnosticRate ?? control.ordinaryRate,
      effectiveExpiresAt: control.expiresAt,
    },
    applied,
    appliedCoverage: applied.length ? "reported" : "unobserved",
    bounds: {
      maxOrdinaryRate: store.config.maxSampleRate,
      maxDiagnosticRate: store.config.maxDiagnosticSampleRate,
      maxDurationSeconds: store.config.maxDiagnosticSeconds,
      maxTracesPerMinute: store.config.maxTracesPerMinute,
      maxSpansPerTrace: store.config.maxSpans,
      maxSpansPerSecond: store.config.maxSpansPerSecond,
    },
    budget: {
      sharedEnvironmentTracesPerMinute: store.config.maxTracesPerMinute,
      remainingTraceCeiling:
        Math.ceil(remainingSeconds / 60) * store.config.maxTracesPerMinute,
      estimatedAdditionalTraces: null,
      estimateReason: "workload_unknown",
      payloadBytesUpperEstimate,
      estimateBasis: "shared_environment_payload_bound_excludes_indexes_wal",
      storagePressure: storage.pressure,
    },
    // Protocol v2 spans this source sent that were dropped one by one, by
    // reason, over the last 24 hours (whole hours).
    spanRejects: {
      windowHours: 24,
      total: rejects.reduce((total, row) => total + row.spans, 0),
      reasons: Object.fromEntries(rejects.map((row) => [row.reason, row.spans])),
    },
  };
}
export function changeDiagnostics(
  store: Store,
  input: unknown,
  actor: { actor: string; nonce: string },
  now = Date.now(),
) {
  const body = diagnosticMutationSchema.parse(input);
  const ordinary = Math.min(
    store.policy(body).policy.sampleRate,
    store.config.maxSampleRate,
  );
  if (
    body.action === "start" &&
    (body.rate > store.config.maxDiagnosticSampleRate ||
      body.rate < ordinary ||
      body.durationSeconds > store.config.maxDiagnosticSeconds)
  )
    throw new MonitorError(422, "diagnostic_bound");
  store.ensureStorage(body.action === "start", 65536);
  return store.transaction(() => {
    const before = policy(store, body);
    if (body.revision !== before.revision)
      throw new MonitorError(409, "revision_conflict");
    if (store.one("SELECT nonce FROM actor_nonces WHERE nonce=?", actor.nonce))
      throw new MonitorError(409, "assertion_replayed");
    const rate = body.action === "start" ? body.rate : null,
      seconds = body.action === "start" ? body.durationSeconds : 0;
    store.run(
      "INSERT INTO actor_nonces VALUES(?,?)",
      actor.nonce,
      now + 120000,
    );
    store.run(
      "INSERT INTO diagnostic_policies(app,environment,service,revision,rate,duration_seconds,started,expires,changed,actor,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(app,environment,service) DO UPDATE SET revision=excluded.revision,rate=excluded.rate,duration_seconds=excluded.duration_seconds,started=excluded.started,expires=excluded.expires,changed=excluded.changed,actor=excluded.actor,reason=excluded.reason,notified=0",
      body.app,
      body.environment,
      body.service,
      before.revision + 1,
      rate,
      seconds,
      rate === null ? null : now,
      rate === null ? null : now + seconds * 1000,
      now,
      actor.actor,
      body.reason,
    );
    const after = policy(store, body);
    store.run(
      "INSERT INTO audit(app,environment,at,actor,reason,before,after,revision,kind) VALUES(?,?,?,?,?,?,?,?,?)",
      body.app,
      body.environment,
      now,
      actor.actor,
      body.reason,
      JSON.stringify(before),
      JSON.stringify(after),
      after.revision,
      "diagnostic",
    );
    store.bump();
    return diagnosticView(store, body, now);
  });
}
/** Existing collector cadence signals expiry once, including when every affected source is offline. */
export function expireDiagnostics(store: Store, now = Date.now()) {
  const due = store.all<Source & { revision: number }>(
    "SELECT app,environment,service,revision FROM diagnostic_policies WHERE rate IS NOT NULL AND notified<revision AND (expires<=? OR started<=?) ORDER BY expires LIMIT 100",
    now,
    now - store.config.maxDiagnosticSeconds * 1000,
  );
  if (!due.length) return;
  store.transaction(() => {
    for (const row of due)
      store.run(
        "UPDATE diagnostic_policies SET notified=revision WHERE app=? AND environment=? AND service=? AND revision=?",
        row.app,
        row.environment,
        row.service,
        row.revision,
      );
    store.bump();
  });
}
