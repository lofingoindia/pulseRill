# Temporary diagnostic sampling

An authorized operator can temporarily increase one registered service's root sampling through the existing private API. A fresh install already samples every trace (`HM_MAX_SAMPLE_RATE` and SDK `sampleRate` default to 1), so diagnostics are useful once ordinary sampling has been lowered in Console settings. The collector and source impose independent hard limits. Business requests still only update bounded in-memory telemetry. No new source poll, transport, database write, queue or timer is added to request execution.

## Collector and source configuration

| Setting                         | Default                 | Constraint                                   |
| ------------------------------- | ----------------------- | -------------------------------------------- |
| `HM_MAX_SAMPLE_RATE`            | 1                       | Ordinary collector ceiling, 0–1              |
| `HM_MAX_DIAGNOSTIC_SAMPLE_RATE` | `HM_MAX_SAMPLE_RATE`    | At least ordinary ceiling, at most 1         |
| `HM_MAX_DIAGNOSTIC_SECONDS`     | 900                     | 60–3600 seconds                              |
| SDK `sampleRate`                | 1                       | Immutable ordinary source ceiling, 0–1       |
| SDK `diagnosticSampleRate`      | Source ordinary ceiling | At least source ordinary ceiling, at most 1  |
| SDK `maxDiagnosticSeconds`      | 900                     | 60–3600 seconds                              |

Diagnostic roots also count toward the SDK's `maxTracesPerSecond` (default 100 sampled new traces a second per process): a window can raise the share of traces kept, not the number past that cap, which protects the application and the collector during an investigation.

Configure a lower ordinary ceiling and an increased diagnostic ceiling explicitly in each participating source:

```ts
const monitor = new MonitorClient({
  app: "restaurant",
  environment: "production",
  service: "orders-api",
  instance: "api-1",
  endpoint: process.env.MONITOR_URL!,
  token: process.env.MONITOR_INGEST_TOKEN!,
  sampleRate: 0.01,
  diagnosticSampleRate: 0.03,
  maxDiagnosticSeconds: 300,
});
```

The constructor copies the three source bounds. Mutating `monitor.options` cannot raise them. Setting `monitor.sampleRate` remains bounded by ordinary authority. Public HTTP headers and job payloads cannot change the rate. Diagnostic and ordinary rates apply to roots only: a span with a continued parent follows the parent's sampled flag (see [distributed tracing](distributed-tracing.md)).

If your application reads these bounds from its own configuration, leave diagnostic sampling off unless it is explicitly configured, keep the ordinary sample rate as the maximum otherwise, and fail closed on invalid values without throwing into business code.

## Read desired and reported state

`GET /v1/diagnostics?app=restaurant&environment=production&service=orders-api` requires a **read** credential for the exact application/environment. Service is mandatory. It returns the standard `{data,sequence}` envelope with:

- `desired`: requested rate, duration, revision, actor/reason, original `startedAt`/`expiresAt`, ordinary rate, effective rate, active flag and `effectiveExpiresAt`.
- `applied`: bounded latest source reports per instance/boot, measured and received timestamps, immutable source ceilings, ordinary/applied rates, revision, source-local expiry and state.
- `appliedCoverage`: `unobserved` or `reported`. An acknowledgment establishes desired delivery; it does not prove that a source applied it.
- `bounds`: current collector sampling, duration, trace and span hard ceilings.
- `budget`: shared application/environment trace ceiling, remaining window ceiling and a payload upper estimate. `estimatedAdditionalTraces` is `null` with `workload_unknown`; no traffic forecast is invented.

Applied states are `pending`, `limited`, `applied`, `expired` or `stale`. `limited` means a fresh source reports a lower rate than desired. Freshness uses the larger of service staleness policy and twice expected heartbeat cadence. Evidence is explicitly `source_reported`; the collector cannot prove runtime instrumentation behavior from a heartbeat alone. Reports keep original measurement time, so a replayed/delayed receipt cannot make an old report fresh. An older measurement cannot overwrite a newer report for the same boot.

The current-report table has one row per admitted instance/boot and bounded response size; stale records expire after 24 hours using existing bounded cleanup. Configuration audit remains protected for at least 365 days. A late report can remain `pending` until the source sends fresh evidence of fallback; the API does not fabricate a new applied report at expiry.

## Start and stop

`PATCH /v1/diagnostics` requires an exact-scoped **admin** credential and the existing trusted actor assertion. The assertion binds credential ID, actor, timestamp, nonce, method `PATCH`, path `/v1/diagnostics` and exact canonical body. See [actor signing](api-reference.md). No browser-supplied actor identity is trusted directly.

```json
{
  "app": "restaurant",
  "environment": "production",
  "service": "orders-api",
  "action": "start",
  "revision": 0,
  "rate": 0.03,
  "durationSeconds": 300,
  "reason": "Investigate reviewed orders API latency"
}
```

The duration must fit the current collector limit; the rate must fit its diagnostic limit and be at least its effective ordinary policy. Service must already exist. Mutation commits policy, revision, nonce consumption, safe before/after audit and change sequence atomically. A request with an old revision cannot silently overwrite a concurrent investigation.

Stop uses the current revision and omits start-only fields:

```json
{
  "app": "restaurant",
  "environment": "production",
  "service": "orders-api",
  "action": "stop",
  "revision": 1,
  "reason": "Conclude the reviewed latency investigation"
}
```

Stop clears desired rate/deadline and increments revision. A disconnected source learns cancellation at its next successful acknowledgment; its independently enforced finite local deadline still expires without the collector. No remote control can synchronously interrupt business work. Renewing an investigation requires another authorized, reasoned revision.

Typical failures: 400 strict schema/extra keys; 403 wrong role/scope or invalid actor; 404 `service_not_found`; 409 `revision_conflict` or `assertion_replayed`; 422 `diagnostic_bound` or `diagnostic_service_required`; 503 storage admission/failure. Invalid policy leaves no committed nonce, revision or audit. Under storage pressure optional trace admission can reject start. Stop still needs space to persist its audit; a failed cancellation is not reported as committed.

Read audit through `GET /v1/settings/audit?app=restaurant&environment=production`, where `kind` is `diagnostic`. The response includes safe policy metadata and never source/admin secrets. Read and mutation responses are private/no-store.

An admin gateway in your own application can call `GET /v1/diagnostics` with a read credential and `PATCH /v1/diagnostics` with an admin credential and signed actor headers, as described in [online management](online-management.md). The gateway decides which of its users may start or stop an investigation.

## Acknowledgment and non-TypeScript integrations

Successful V2 ingestion acknowledgments preserve the V1 `sampleRate` ordinary scalar and add:

```json
{
  "sampling": {
    "revision": 1,
    "ordinaryRate": 0.01,
    "diagnosticRate": 0.03,
    "expiresAt": 1791558300000,
    "serverTime": 1791558000000,
    "maxDurationSeconds": 900
  }
}
```

Both diagnostic rate and expiry are `null` when inactive. They are collector-owned values from the authenticated ingestion connection, not incoming business request metadata. Ordinary policies remain separate from the diagnostic revision.

The SDK validates finite values, revision order and duration. It caps the rate locally, subtracts the full acknowledgment round-trip time from remaining lifetime, and uses `performance.now()` for its deadline. Repeating a revision can shorten its deadline, never extend or revive it. After expiry or cancellation the same revision cannot reactivate capture. An explicitly newer authorized revision can start a new window. The owner duration may be shorter than the collector's request. Source clocks may differ; elapsed lifetime does not depend on wall-clock corrections.

Another language can implement this small contract using its monotonic clock and immutable source ceilings. Its existing heartbeat may add a strict `sampling` object with `ordinaryCeiling`, `diagnosticCeiling`, `maxDiagnosticSeconds`, `ordinaryRate`, `appliedRate`, `revision` and nullable `expiresAt`. Values must fit its declared bounds; reported expiry must fit its source duration relative to measurement time. Preserve the version 1 batch identity/sequence/time rules. Report timestamps are diagnostic evidence, not collector sampling authority.

The V2 SDK sends this field only after receiving a valid V2 acknowledgment. A V1 collector therefore continues receiving its original strict heartbeat shape. Old SDKs ignore the additive acknowledgment and retain their ordinary ceiling; their applied diagnostic status stays unobserved.

## Expiry, storage and real-time delivery

SQLite migration 6 adds small per-service diagnostic policies and per-instance latest sampling reports. Collector expiry uses the existing one-second maintenance cadence and emits one durable sequence change per expired policy batch, including when sources are offline. Existing authenticated SSE signals start, stop and expiry; consumers refresh authorized snapshots. Stream credentials are rechecked before events and heartbeats.

Lowering environment sampling/duration ceilings at collector restart clamps existing effective policy. Original requested values stay auditable. Raising a duration ceiling never exceeds the original requested expiry. A source's same-revision monotonic deadline cannot be extended by a later response.

Existing trace quotas, maximum spans/depth, finite SDK buffers, short trace retention and storage pressure admission remain enforced. The returned payload estimate assumes up to 2048 encoded bytes per span and the shared environment trace ceiling for every started minute of remaining time. It excludes SQLite row/index/WAL overhead and is not a capacity reservation or a prediction of extra traces. Sustained physical capacity and performance qualification remain separate release gates.

Nine diagnostic checks cover CAS/audit/nonce, finite expiry, lower environment limits on restart, source-report rollback/freshness, immutable opt-in ceilings, offline expiry/clock changes, delayed/stale acknowledgments, real HTTP authority and real SSE expiry/revocation. One uses the actual collector maintenance timer to signal an expired persisted investigation without any source heartbeat or query polling. Run `npm run build` followed by `node --test --test-concurrency=1 dist/tests/diagnostics.test.js` from the repository root with Node 24.

Relevant primary references: [Node 24.21 process-relative performance clock](https://nodejs.org/download/release/v24.21.0/docs/api/perf_hooks.html#performancenow), [SQLite UPSERT](https://www.sqlite.org/lang_upsert.html) and [SQLite partial indexes](https://www.sqlite.org/partialindex.html). They informed local deadlines, newest-measurement replacement and bounded pending-expiry lookup.
