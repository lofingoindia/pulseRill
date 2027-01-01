# T6v2: SDK overhead benchmark

This is the release gate for what the SDK costs a host application.

**Current status: the gate is not met.** Counted runs 1-5 (pre-registrations
v1-v4) all ended in FAIL on CPU. Judged by the v5 per-operation rule, their
metrics cases still FAIL (95 % lower bounds 1.57-2.05 µs per operation against
a 1.5 µs budget) and their tracing cases PASS (upper bounds 1.92-2.84 µs
against 3.0 µs). Those runs predate later SDK optimizations.

Counted run 6, the first under v5 and with the optimized SDK, ended
INCONCLUSIVE with two gates in FAIL. The A/A check needed its retry, so the run
hit the 1200 s deadline before the real-I/O and stress cases. Its metrics cases
in µs per operation: `metrics-healthy` 1.86 [1.49, 2.22] INCONCLUSIVE,
`metrics-down` 2.11 [1.88, 2.35] FAIL, `metrics-unresponsive` 2.56 [2.16, 2.96]
FAIL.

Counted run 7 (commit `dc42821`, January 2027) is the first with every case. Its
collector stores traces and metrics in ClickHouse, those of the runs before it in
SQLite. It ended in FAIL:

| Case                   | Verdict      | Added CPU µs per operation (95 % CI) | Budget |
| ---------------------- | ------------ | ------------------------------------ | ------ |
| `metrics-healthy`      | FAIL         | 1.75 [1.60, 1.90]                    | 1.5    |
| `metrics-down`         | FAIL         | 1.97 [1.79, 2.14]                    | 1.5    |
| `metrics-unresponsive` | INCONCLUSIVE | 1.72 [1.48, 1.95]                    | 1.5    |
| `tracing-healthy`      | PASS         | 2.52 [2.29, 2.75]                    | 3.0    |
| `tracing-down`         | PASS         | 1.48 [1.27, 1.69]                    | 3.0    |
| `tracing-unresponsive` | PASS         | 1.92 [1.71, 2.13]                    | 3.0    |

The latency with real I/O is INCONCLUSIVE by its gate, because the A/A check
resolved 0.25 ms on one of six routes only, but four routes got slower by more
than their interval:

| Case    | Route    | Added p95 ms (95 % CI) |
| ------- | -------- | ---------------------- |
| `io-10` | read     | 0.18 [0.04, 0.33]      |
| `io-10` | write    | 0.83 [0.52, 1.14]      |
| `io-10` | outbound | 0.20 [0.05, 0.35]      |
| `io-50` | write    | 2.10 [0.75, 3.45]      |

Comparing the baseline with itself gave ±3.1 ms for the writes of `io-50`, so that
row says little. The latency condition of the [GO reading](#how-a-verdict-is-reached)
is not met on `io-10` either. `tracing-stress` is INCONCLUSIVE: the collector's quotas
made the SDK drop spans, every one of them counted in `stats()`.

`bench:abba` saw no difference in CPU between this SDK and the one before the move
to ClickHouse (`5b03317`) in any of its cases.

**Do not read the rows as the cost of an outage.** The cases differ only in
the answer to one export per process pair. Measured on its own, an export takes
1 to 5 ms of CPU in all three (14 to 16 ms for the first of a process): at most
about 0.03 µs per operation when spread over a pair. `metrics-unresponsive` was
0.70 µs above `metrics-healthy` in run 6 and 0.03 µs below it in run 7, so that
was noise. `metrics-down` was 0.2 µs above it in both, within their intervals.

Against OpenTelemetry's metrics SDK (`pulserill-vs-otel`) the CPU ratio was
+0.37 % [-2.22, 3.03] in run 6 and +0.67 % [-1.52, 2.91] in run 7: INCONCLUSIVE,
level within noise.

```bash
npm run bench:overhead                                  # full, counted run (~17-18 min on 4 vCPUs, close to the 20 min deadline; the A/A-retry path exceeds it)
node bench/overhead/run.mjs --analyze <dir>/raw.json    # recompute the verdict from saved data
npm run test:bench                                      # unit tests of the decision rules and the quick check (needs the built SDK)
```

Output goes to `.local/bench/overhead-<time>/` (`raw.json`, `report.md`), or to
`PULSERILL_BENCH_OUT`. `raw.json` is written at the start and after every
case, so a run that breaks still leaves its data (with an `error` field).
Exit code: 0 PASS, 1 FAIL, 3 INCONCLUSIVE (including every run that is not
counted), 2 harness error, 124 if the script's deadline
(`BENCH_DEADLINE_SECONDS`, default 1200, the 20-minute budget) stopped it;
a run stopped by a signal records `stopped by SIGTERM` (or `SIGINT`) as its
error and removes the collector's data. `--analyze` only
re-analyses raw data from the same pre-registration version (v5); older runs
are re-analysed with the `analysis.mjs` of the commit recorded in them.

The rules below are pre-registration **v5** (`preregistration.json`; its
`changes` list gives the reasons for each version).

## Quick check while developing

`abba.mjs` answers a smaller question in a few minutes: did a change make the
SDK's hot path slower?

```bash
npm run build:sdk && npm run bench:abba                         # CPU per operation this build adds over no SDK
npm run bench:abba -- --against ../other-checkout/sdk/dist      # this build against another one, such as main's
npm run bench:abba -- --against ../other-checkout/sdk/dist --case labels --runs 10
```

Both arms run in one process, in rounds ordered A B B A, so drift hits both
alike. Every case runs in 5 fresh processes (`--runs`), and the interval is
over their means. Each case also compares this build with itself (A/A); with
`--against`, a case is called "slower" or "faster" only when its interval lies
beyond everything the A/A interval covers. Exit code: 1 when a case is slower,
2 on a harness error, else 0. Run it again before believing a small difference. As a check of the
check, against the SDK of v1.0.0 it reports `trace-ids` as 4 to 5 µs per operation
faster (past 10,000 traces, that SDK stepped over the ids it had already
forgotten for every new one) and no difference in the other cases.

| Case | What runs |
| --- | --- |
| `metrics` | `request()` around 25 unlabelled `beginOperation()` calls, sample rate 0 |
| `labels` | the same with `engine` and `operation` labels |
| `tracing` | the same as `metrics` at sample rate 0.1 |
| `trace-ids` | every request a new sampled trace with one operation, after 10,500 earlier traces: the SDK tracks 10,000 trace ids |

**What it does not prove.** It is not the release gate and says nothing about
the 1.5 µs and 3.0 µs budgets, whatever number it prints. It reads far lower
than the duet (about 0.45 µs for `metrics`, against 1.9): there is no database,
HTTP server or load around the calls, and that may not be all of the
difference. It leaves out the export, runtime metrics, latency and memory, and
both arms share one heap and JIT, so a cost that only shows in a process of its
own is hidden. Only the duet below judges those.

## What it measures

A small HTTP API (`service.mjs`) with three routes, backed by an in-process
SQLite database behind an async driver surface:

| Route | Work per request | Share of requests | Instrumented operations |
| --- | --- | --- | --- |
| `GET /read` | 10 queries, JSON response | 50 % | 11 |
| `POST /write` | parses a 20-item JSON order, 50 queries | 40 % | 51 |
| `GET /outbound` | 2 queries and one HTTP call to a local dependency | 10 % | 4 |

Two copies run at the same time (a *duet*): the **baseline** and the
**treatment**, which get the identical request sequence from one load
generator. With PulseRill, the treatment wraps each route with `request()`,
each query with `beginOperation()` (the leaf-adapter pattern real integrations
use) and the outbound call with `span()`, with runtime metrics on. That is
**26.3 instrumented operations per request** on average (1 request wrapper +
the route's queries + 1 span on the outbound route, weighted by the mix;
`operationsPerRequest()` computes it from `preregistration.json`). The arms
are pinned to one CPU each; the load generator, the collector and its ClickHouse
are pinned to the other CPUs. Docker's own port proxy is not pinned, which can add
a little noise to both arms. Nothing reserves those two CPUs, so the kernel and other
tenants can still run there. Running both at once means such host noise
(other tenants, frequency changes) hits both arms alike, which is the point of
the method (Bulej et al., *Duet Benchmarking*, ICPE 2020).

Profiles an arm can run: `disabled` (no instrumentation), PulseRill `metrics`
(sample rate 0) and `tracing`, and `otel-metrics`: the OpenTelemetry metrics
SDK (`@opentelemetry/sdk-metrics` 2.12.0, exact-pinned devDependency) with
PulseRill not constructed, recording one `db.client.operation.duration`
histogram value per query (started before the call, recorded in its settled
callbacks, `error.type` on failure) and one `http.server.request.duration`
per request (route, method, status), through a `MeterProvider` and a
`PeriodicExportingMetricReader` over an exporter that discards in process.
Fairness of the comparison: process pairs end before OTel's 60 s export
interval, so OTel never exports in a measured round while PulseRill exports
once per pair (the harness's `/__bench/flush`; the bench service sets the
SDK's own periodic export to `flushMs` 60000, the SDK's maximum, so that
timer never fires inside a pair); and OTel collects no runtime metrics
while PulseRill keeps them on. Both count against PulseRill.

**Real-I/O workload** (the `diagnose-io.mjs --mode open` design
moved into the duet): same routes, mix and queries, but every query first
makes a real loopback TCP round trip (an 8-byte frame echoed by a database
process) through a 4-connection pool, then runs its statement. Each service
core has its own database process on the load-generator CPUs. Measured
rounds are open loop: Poisson arrivals at a fixed rate, the same arrival
times and requests for both arms, latency measured from the actual send
(arrivals are quantised to the event-loop timer, about 1 ms; the send lag is
recorded), and every request's latency is saved in `raw.json`. Warm-up
rounds run closed loop like the in-memory cases: JIT and heap warm-up settle
per request (about 1000 requests here), and at 10 % an open-loop request costs
about 18 ms of wall time. The rate is calibrated on the baseline arm before
the first pair at each target utilisation: start at target / 1100 µs, send
open-loop arrivals for 1 s, set rate = target / measured CPU per request,
four times; the last rate is kept for every pair of every case at that
target. The calibration traffic goes to both arms of that pair (identical
arrivals, as in a measured round) and only the baseline arm's CPU sets the
rate, so neither arm starts its first round warmer than the other.

Cases, each its own duet (in run order):

| Case | Baseline arm | Treatment arm | Collector | Gated on |
| --- | --- | --- | --- | --- |
| `aa` | disabled | disabled | none | calibration (A/A) |
| `metrics-healthy` | disabled | metrics | real PulseRill collector | ≤ 1.5 µs CPU per operation; latency |
| `pulserill-vs-otel` | otel-metrics | metrics | real collector | CPU ratio PulseRill / OTel ≤ 1.00 |
| `metrics-down` | disabled | metrics | port refuses connections | ≤ 1.5 µs per operation; latency |
| `metrics-unresponsive` | disabled | metrics | accepts, never answers | ≤ 1.5 µs per operation; latency |
| `tracing-healthy` | disabled | tracing at 0.1 | real collector | ≤ 3.0 µs per operation; latency |
| `tracing-down` | disabled | tracing at 0.1 | refused | ≤ 3.0 µs per operation; latency |
| `tracing-unresponsive` | disabled | tracing at 0.1 | unresponsive | ≤ 3.0 µs per operation; latency |
| `aa-io-10` | disabled, real I/O | disabled, real I/O | none | A/A: resolves 0.25 ms (the gate), unbiased? |
| `io-10` | disabled, real I/O | metrics, real I/O | real collector | added p95 per route ≤ 0.25 ms or ×1.05; noise-floor leg 1.0 ms shown, informational; ~10 % of a core |
| `aa-io-50` | disabled, real I/O | disabled, real I/O | none | A/A: resolves 0.25 ms (the gate), unbiased? |
| `io-50` | disabled, real I/O | metrics, real I/O | real collector | added p95 per route ≤ 0.25 ms or ×1.05; no noise-floor leg up to 2.0 ms; ~50 % of a core |
| `tracing-stress` | disabled | tracing at 1.0 | real collector | correctness (no crash, no failed request, memory, no silent span loss) |

Tracing cases use sample rate 0.1 (the rate counted runs 1-5 actually ran at,
through the fallback rule); `tracing-stress` asks for 1.0. If the SDK refuses
a rate, the highest rate it accepts is used and shown as the effective sample
rate. Every case reports relative CPU (%), added CPU µs per request and per
operation, and per-route p95; the gate column says which of them decide.

## How a verdict is reached

All of this is pre-registered in `preregistration.json` and `analysis.mjs`,
committed before the first counted run. Changing them is a new
pre-registration, made in a commit before the run it applies to, never after
seeing a result.

- **Process pairs.** Each in-memory case runs 10 fresh baseline/treatment
  process pairs, alternating which core gets the SDK. Each pair discards 3
  warm-up rounds and measures 12 rounds of 1,500 requests (2 concurrent
  requests per arm). A single pair can carry a lasting bias of a few percent
  (JIT decisions, heap layout, core); fresh pairs turn that into measured
  variance. The new v5 cases have their own plans (below), sized for the time
  budget. In the real-I/O cases a pair's p95 per arm is the p95 of all its
  measured requests on that route (pooled), still one value per pair.
- **Metrics per round.** CPU time per request (`process.cpuUsage()`, user + system,
  all threads) and, per route, the p95 latency seen by the load generator.
  Hardware instruction counters would be steadier, but `perf` is usually not
  available in containers; the report says whether it was.
- **Statistics.** Per-round treatment/baseline ratios, averaged on the log
  scale per process pair; the reported ratio is the geometric mean over pairs
  with a 95 % Student t interval over the pair means (pairs − 1 degrees of
  freedom). The pair is the independent unit: rounds of one pair share its JIT,
  heap layout and core. Added CPU µs per request, added CPU µs per operation
  (added µs per request / 26.3, per round), added CPU µs per second
  (treatment minus baseline CPU over the round's wall time, the longer arm's;
  reported for every case, never gated; it isolates costs fixed per second
  in the open-loop real-I/O cases, while in the closed-loop in-memory cases,
  where each arm runs flat out, it mostly shows how much busier one core was)
  and added p95 ms use the same interval. There is no randomness in the analysis, so the verdict is exactly
  reproducible from `raw.json`. (Pre-registrations v1-v3 used a two-stage
  bootstrap; an independent review showed it covered only about 88-90 % in
  simulation when pairs differ, and a unit test now checks the t interval's
  coverage.)
- **A/A first.** Baseline against baseline. If its CPU CI half-width or its
  bias is above 2 %, the harness is too noisy: A/A reruns once with twice the
  pairs, and the six in-memory treatment cases carried over from v4 then use
  twice the pairs; the cases new in v5 keep their own plans
  (`scaleOnRetry: false`). If the A/A is still invalid, the run stops and is
  INCONCLUSIVE. The real-I/O cases have their own A/A cases (`aa-io-10`,
  `aa-io-50`); each decides only whether its case's latency gate can resolve
  the absolute leg and is unbiased; they never stop the run.
- **Per-operation CPU gate**, per profile whatever the collector's state:
  every metrics case (`metrics-healthy`, `-down`, `-unresponsive`) ≤ 1.5 µs,
  every tracing case at sample rate 0.1 (`tracing-healthy`, `-down`,
  `-unresponsive`) ≤ 3.0 µs (v4 gave tracing twice the metrics budget). A
  dead collector gets no extra budget: the SDK should cost no more when its
  exports fail. PASS if the CI upper bound of added CPU per
  instrumented operation ≤ budget, FAIL if the lower bound > budget,
  otherwise INCONCLUSIVE.
- **Comparator gate** (`pulserill-vs-otel`). CPU per request ratio
  PulseRill / OpenTelemetry: PASS if the CI upper bound ≤ 1.00, FAIL if the
  lower bound > 1.00, otherwise INCONCLUSIVE. Its latency is reported only.
- **Latency gate, in-memory cases, per route.** PASS if the p95 ratio CI upper
  bound ≤ 1.05 or the added-p95 CI upper bound ≤ 1 ms; FAIL if both lower
  bounds exceed those limits; otherwise INCONCLUSIVE. Latency is gated because
  CPU time cannot see waits, stalls or pool contention. Its limit: the load is
  a closed loop that keeps each arm's core busy and p95 here is well under
  1 ms, so the 1 ms leg passes unless the SDK more than doubles p95. Treat its
  PASS as "no queueing blow-up on this workload", not as a general latency
  bound; the real-I/O cases cover low utilisation.
- **Real-I/O latency gate, per route** (`io-10` and `io-50`). The same rule
  with ratio ≤ 1.05 or added p95 ≤ **0.25 ms**, for both loads (it is
  not loosened to make it pass), but only where the case's own A/A can resolve 0.25 ms and
  is unbiased: its added-p95 interval (truth 0) must lie within ±0.25 ms and
  contain 0. If it does not, that route's gate is
  INCONCLUSIVE, never PASS or FAIL: an A/A interval that excludes 0 means the
  two arms differ by more than chance, and that difference would be read as
  the SDK's. The report marks each A/A route "resolves" or "does NOT
  resolve", and "BIASED" where its interval excludes 0.
  p95 here is pooled: per pair and arm, the p95 of every measured request on
  the route; the pair gives one ratio and one difference, and the t interval
  is over the pairs (10 for `io-10`, 5 for `io-50`). The pooled sample must hold exactly one latency per
  request served on the route in the pair's measured rounds; if it does not,
  that pair's latency is missing and the route is INCONCLUSIVE. At this workload's p95s (about 3 ms read and
  outbound, 7 ms write at 10 %) 0.25 ms is about +4-8 %; a PASS means "the
  SDK adds less than 0.25 ms (or 5 %) to p95 at this utilisation", no more.
  The plan sizes and the closed-loop warm-up come from A/A runs. The pooled
  estimator was adopted after SDK-arm `io-10` and `io-50` data existed, so it
  cannot be shown that those numbers played no part in the choice; the A/A
  evidence supports it (as tight as the mean of per-round p95 at 10 %, 2-3×
  tighter on read and outbound at 50 %). At the registered sizes the A/A runs
  do not resolve 0.25 ms on every route, so the real-I/O latency gates are
  expected to be INCONCLUSIVE, and so the run: that is the honest result
  unless the harness's variance is reduced (more pairs or rounds, quieter
  pinning), chosen from A/A data only and committed before it is used.
  CPU is reported for both real-I/O cases, not gated. **Read their per-operation
  CPU with the per-second column next to it:** with runtime metrics on, the
  SDK's event-loop-delay monitor (`monitorEventLoopDelay`, 20 ms resolution)
  costs CPU every second whether or not requests arrive. An idle process
  (pinned, 10 s) used 58-70 µs/s without the SDK, 60-76 µs/s with the SDK and
  runtime metrics off, and 3188-3829 µs/s with runtime metrics on: about
  60-70 µs per request at `io-10`'s ~53 requests/s, or **about 2.5 µs per
  operation** of the 8.9-10.3 µs measured there (not counted). At `io-50`'s ~400-500 requests/s the same cost is a
  tenth of that per operation, and in the in-memory cases (thousands of
  requests per second) it is a few hundredths of a µs. No gate changes
  because of it.
- **Real-I/O noise-floor leg, informational, not a gate**
  (`budgets.ioLatency.calibrationRule`). For each load (`io-10`,
  `io-50`), at its case's registered plan (pairs, closed-loop warm-up and
  measured rounds, requests, pooled p95, the rate calibrated in the run),
  run K = 3 independent A/A calibration runs of its A/A case
  (`--cases aa-io-10`, `--cases aa-io-50`: baseline against baseline, the
  same harness, no size option; not counted). Per route, the **noise floor**
  is the largest 95 % half-width of added p95 across the K runs. The load's
  **noise-floor leg** is the smallest of 0.25, 0.5, 1.0 and 2.0 ms such that
  every route's noise floor ≤ 0.7 × leg (or none). This form (the candidates,
  the 0.7 margin and K = 3) was chosen after SDK-arm `io-10` runs existed;
  the data it was applied to is A/A data collected afterwards. The leg is
  evaluated the same way as the gate (with its own A/A resolvability and bias
  check) and shown beside it; it never decides a route, a case or the run.
  **Result** (three A/A runs per load; half-widths in
  `budgets.ioLatency.derived`): `io-10` 1.0 ms (noise floors read 0.270,
  write 0.457, outbound 0.450 ms, so 0.25 and 0.5 ms do not qualify);
  `io-50` none (write's noise floor, 3.335 ms, is above 0.7 × 2.0 ms).
  The report has a section "Real-I/O latency: the 0.25 ms gate and the
  noise-floor leg (informational)" with, per real-I/O case and route, the
  added p95 and ratio intervals, this run's A/A interval and half-width, the
  verdict at the 0.25 ms gate and, in a separate column, where the route
  falls against the noise-floor leg ("within noise-floor leg", "outside
  noise-floor leg" or "undecided at noise-floor leg": deliberately not
  verdict words, so they cannot be quoted as one); the A/A rows say whether they resolve 0.25 ms
  (the gate) and the noise-floor leg.
  `deriveIoLeg` in `analysis.mjs` is the rule as a pure function;
  `noise-floor.mjs` applies it:

  ```bash
  node bench/overhead/noise-floor.mjs io-10 <run1>/raw.json <run2>/raw.json <run3>/raw.json
  ```
- **Stress gate** (`tracing-stress`, sample rate 1.0, healthy collector),
  correctness only, any violation FAILs: an arm crashed; a request failed in
  either arm; in any pair, treatment peak RSS − baseline peak RSS > 64 MiB
  (peak = getrusage `maxRSS` at shutdown); spans are lost silently. At rate
  1.0 every request generates exactly one span per instrumented operation, so
  spans generated = requests served per route × 11 / 51 / 4 (checked: 789 of
  789 stored in a small smoke run). Per pair the identity is generated =
  stored by the collector (counted in its database for the treatment
  instance) + still buffered (`stats().spans`) + dropped for the per-trace
  budget (`stats().traceBudgetDropped`) + rejected one by one by the
  collector for an accounted reason (`trace_span_limit`, `clock_skew`,
  `too_old`, `trace_cycle_or_depth`; the SDK reports these in
  `stats().rejectedSpans` and never in `dropped`). The SDK exposes only
  the total, so the reasons are read from the collector's own counts (its
  `span_rejects` table, increase over the pair). `span_conflict` (a span id
  sent twice, or two spans with one id) is **not** accounted for: it may be
  an SDK bug, so it counts as unaccounted loss and cannot offset silent
  loss. Missing reasons, or a collector total that differs from the SDK's
  when the identity closes, are INCONCLUSIVE. More stored than generated is
  a FAIL; fewer is a FAIL when the SDK reports no dropped item and no
  pending packet.
  **Gap:** `stats().dropped` counts dropped *items* (one span, a packet of up
  to 2048 spans, or a metric packet) and `stats().pending` counts *packets*,
  so when the SDK does report drops or pending packets the missing spans
  cannot be proven accounted for, and the accounting gate is INCONCLUSIVE.
  It is also INCONCLUSIVE when the effective or collector-negotiated rate is
  not 1.0. The shutdown state is reported. Expected today: FAIL or
  INCONCLUSIVE. At the registered size the collector's quotas force SDK
  drops (the smoke runs logged `429 span_quota`, and on an earlier build
  `429 ingest_quota`; one pair's 10,500 traces stay under the 60,000 per
  minute trace quota), so the span accounting is **structurally
  INCONCLUSIVE at this size** and the report says so: such an INCONCLUSIVE is
  not a near-pass.
- **Errors and crashes.** Requests that fail only with the SDK on are a FAIL.
  Failures in both arms make a case INCONCLUSIVE (the harness or host broke),
  except in `tracing-stress`. A treatment arm that exits on its own FAILs its
  case (the case stops there; its shortened plan does not turn that FAIL
  into INCONCLUSIVE); a baseline crash makes it INCONCLUSIVE.
- **Plan check.** The number of pairs, warm-up and measured rounds, requests
  per round, each case's full configuration (the in-memory A/A's included)
  and the A/A retry are checked
  against `preregistration.json`, never taken from the raw data; raw data
  whose pre-registration differs from the committed file is INCONCLUSIVE.
- **Run verdict.** Worst case verdict (FAIL > INCONCLUSIVE > PASS). A run is
  counted only when no smoke or diagnostic option was given (`--segments`,
  `--rounds`, `--warmup`, `--requests`, `--cases`, `--cpu-prof`,
  `--loop-delay`, whatever their value), both arms were pinned and the code
  under test is a clean commit that `scripts/bench-overhead.sh` built (it
  writes the commit and a one-run token into `dist/.bench-build-commit`;
  `BENCH_SKIP_BUILD=1`
  reuses an old build, so it is not counted). "Pinned" is checked, not
  trusted: two distinct service CPUs (`BENCH_SERVICE_CORES`), a load set
  (`BENCH_LOAD_CORES`) that holds neither and equals the load generator's own
  affinity, and each arm's affinity read back from `/proc` after it starts
  (one CPU each, not shared). The run's effective deadline
  (`BENCH_DEADLINE_SECONDS`, default 1200 s) is recorded in `raw.json`; a
  run under any other deadline is not counted. A run that is not counted, or that departs from the
  plan in any case, is INCONCLUSIVE even if a case failed.
- **GO reading of an INCONCLUSIVE real-I/O latency gate**
  (`decision.goReadingIoLatency`, pre-registered before any counted v5 run).
  The rule: "GO accepts it only if the upper 95% bound of every io-10 route's
  p95 delta is below 1.0 ms and no route shows a significant regression at any
  bound; otherwise it's FAIL. The 0.25 ms gate stays the verdict-deciding
  gate and the report states INCONCLUSIVE plainly. Real-application numbers
  are supporting evidence only." The 1.0 ms bound was set after SDK-arm
  `io-10` data existed. Operationalised as follows. *Scope:*
  only the real-I/O latency gates (`latency.read` / `write` / `outbound` of
  `io-10` and `io-50`); the run verdict, every case verdict and the 0.25 ms
  gate are unchanged, and the report still states INCONCLUSIVE plainly.
  *GO reading:* computed only when the run verdict is INCONCLUSIVE and every
  gate that is not PASS is a real-I/O latency gate that is INCONCLUSIVE
  (nothing else making the run INCONCLUSIVE). It is **GO-accept** if both
  (1) for every `io-10` route the 95 % upper bound of added p95 (pooled, as
  registered) is < 1.0 ms and (2) no route of `io-10` or `io-50` shows a
  significant regression, i.e. its added-p95 95 % interval has lower bound
  > 0; otherwise **GO-fail**. A route without a usable added-p95 interval
  (missing data) cannot satisfy (1); on `io-50` it is treated as not showing
  a regression, and the report says so. *Other verdicts:* any FAIL gate
  anywhere reads GO-fail (the run is FAIL, or INCONCLUSIVE where a run-level reason also applies); any other INCONCLUSIVE gate or
  source (CPU, stress, A/A, a run-level reason) reads **none** (the run is
  simply INCONCLUSIVE); a PASS run reads GO-accept, trivially. *Wording:*
  GO-accept / GO-fail / none, never PASS / FAIL, so the reading cannot be
  mistaken for the run verdict. *Interpretation note:* "significant
  regression at any bound" was read as the 95 % interval lying entirely
  above 0, at any size. `goReadingIoLatency` in `analysis.mjs` is the
  rule as a pure function; the analysed run carries it as
  `goReadingIoLatency`, and the report's section "GO reading of real-I/O
  latency (pre-registered)" shows the per-route
  upper and lower bounds used and the reading.
- **Interval caveat.** The t interval assumes pair means are roughly normal on
  the log scale; with few pairs a few heavy outliers would widen it rather than
  shrink it, and the coverage test uses varied pair biases, not skewed ones.

Resident memory is recorded per round and gated only in `tracing-stress`.

### Why relative CPU % is reported and not gated

v1-v4 gated relative CPU (metrics ≤ 5 %, tracing and collector failure
≤ 10 %), and counted runs
1-5 all FAILed there (metrics-healthy +23.5 % to +28.7 %). Later measurements (not counted) show that a
relative budget measures the host application more than the SDK. On this
workload (~205 µs CPU and 25.2 queries per request):

| Same workload, metrics-healthy, 10 pairs | Added CPU / request | Relative |
| --- | --- | --- |
| Floor: SDK loaded, runtime metrics on, `beginOperation`/`request`/`span` no-ops | 6.3 µs | +3.2 % [0.7, 5.7] |
| PulseRill SDK | 44.4 µs [39.6, 49.2] (~1.7 µs per operation) | +21.6 % [19.6, 23.6] |
| OpenTelemetry metrics SDK 3.1.2, one histogram per query and per request | 48.2 µs | +25.2 % [23.6, 26.7] |

The OpenTelemetry row is the earlier diagnostic with an unpinned
`@opentelemetry/sdk-metrics` (it resolved to 3.1.2). The gated comparator,
`pulserill-vs-otel`, uses the exact-pinned 2.12.0 instead, because 3.x needs
`@opentelemetry/api` ≥ 1.10 and the repository's `sdk-trace-node` 2.12.0
requires < 1.10; the 3.1.2 numbers are not the
comparator's baseline.

5 % of this workload is about 10.25 µs per request (5 % of the 204.5 µs
baseline), about 0.39 µs per instrumented
operation (10.25 / 26.3). After the floor's 6.3 µs only about 0.16 µs per
query is left ((10.25 − 6.3) / 25.2), while one `performance.now()` pair
alone costs about 0.12 µs here. Over real loopback I/O, synchronous work between I/O events
costs 2-3× its own time (positive control: 2 µs of plain CPU per query adds
3.5-7 µs), and the SDK adds about 1.6-2.5 µs per query. Passing a 5 %
relative gate at ~1.6 µs per operation therefore needs at least 32 µs of
application CPU per query (1.6 / 0.05), which a lean in-memory query (a few
µs) never has and a networked driver often does. So v5 gates what the SDK
controls (µs per operation, and no worse than OpenTelemetry doing the same
job) and reports the relative numbers honestly next to them.

### Time budget and the real-I/O cases' power

The v4 in-memory part is unchanged and took 7.3-8.0 min in counted runs 3-5
and 16.1-16.3 min with the A/A retry (runs 1-2).
The new cases keep their own plans on both paths: `pulserill-vs-otel` 10
pairs of 3 warm-up + 4 measured rounds (~45 s), `tracing-stress` 3 pairs of
1 + 6 (~20 s), `aa-io-10` and `io-10` 10 pairs of 5 closed-loop warm-up + 4
measured rounds of 200 requests (at 40-55 requests/s, ~180-225 s each: the
A/A calibration runs at this plan took 166-224 s),
`aa-io-50` and `io-50` 5 pairs of 3 + 4 rounds of 500 (~30 s each), and two
~4 s rate calibrations. Estimate: up to about **17-18 min** without the
retry, close to the 1200 s deadline (the deadline is unchanged). With the
retry about 24-26 min, so the deadline stops such a run during the
real-I/O cases and it is INCONCLUSIVE (exit 124; every finished case stays in
`raw.json` and can be read with `--analyze`). The A/A was valid on the first
attempt in counted runs 3-5; making the retry path fit would mean dropping
the v4 doubling or the `io-10` gate, which this pre-registration does not do.

How the real-I/O sizes were chosen (from A/A calibration runs): per-round write-p95 differences between identical
arms have an SD of about 1.2-2 ms at 10 % (80 writes per round) and 2.5-10 ms
at 50 %, where one arm sometimes queues for tens of ms in a round. At 10 %,
10 pairs of 4 rounds gave A/A half-widths of 0.11 / 0.56 / 0.19 ms (read /
write / outbound); 0.5 ms would need about 11 rounds per pair (~5 min per
case). At 50 %, resolving 1.0 ms on write needs 12 or more rounds of 500 per
pair over 10 pairs (at least 4.5 min for the A/A and the case), which does
not fit beside `io-10`; at `io-50`'s registered size its write interval is
several ms wide.

## Reading the numbers

The workload is deliberately lean: an in-memory SQLite query costs a few
microseconds, where a networked database driver spends tens. So the relative
overhead here is close to a worst case for a database-heavy API. The report's
`Added CPU µs / operation` column is the number to carry over to another
application: multiply it by that application's instrumented operations per
request and divide by its own CPU per request.

## Requirements

Linux, Node 24, `taskset` and at least 4 CPUs in the process's affinity
list for a counted environment (`scripts/bench-overhead.sh` gives the first
two allowed CPUs to the arms and the rest to the load generator, the collector
and the two database processes of the real-I/O cases). Elsewhere it runs
unpinned, and that run is not counted. Docker is needed for the collector's
ClickHouse, which `npm run bench:overhead` starts and removes.

## Diagnostics

`diagnose-io.mjs` (closed and open loop over real loopback I/O) shows how
per-query CPU work turns into request latency in an I/O-bound service. Run
`npm run build:sdk` first.

`--cpu-prof` writes a V8 CPU profile per arm and pair to `<out>/profiles/`
(`summarise-profiles.mjs` sums them);
`--loop-delay` records event-loop delay per round in both arms. Use them with
`--cases` and fewer pairs to investigate; such runs are not counted. Smoke
runs that include `aa` with `--segments 2` always stop after the A/A (two
pairs cannot meet the 2 % calibration), so smoke the other cases without it.
