# Testing and reproduction

This page covers the unit, integration and Console suites and the separate native qualification runs. A build or a passing isolated test does not establish production qualification: responsiveness, durability, capacity, recovery and source-overhead gates are measured separately.

## Running the unit, integration and Console tests

The unit suites below use in-memory traces or loopback fakes. The separate release check uses Docker for disposable ClickHouse, browser integration, OpenTelemetry interoperability and image smoke tests. See [the ClickHouse qualification runs](clickhouse-qualification.md) for durability, failover and scale gates.

```sh
# Node 24.12–24.x. better-sqlite3 ships prebuilt binaries, so install scripts are not needed.
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix examples/messaging   # used by tests/business-acknowledgement
npm run build:sdk                                     # examples/messaging links ../../sdk (dist is not committed)
npm run typecheck
npm test                                              # builds, then runs dist/tests/*.test.js serially

cd console
npm ci
npm run lint
npm run typecheck
npm test
```

The native broker, database and soak qualifications below are separate and are not part of this run.

## Qualification runs

Use Node 24 on Linux. Install locked dependencies in the root and in `console/`, and build once before compiled root/native tests. Every qualification runs under `scripts/run-qualification.sh <script> <deadline-seconds> <evidence-name>`. The runner creates a fresh owned fixture directory, enforces a hard deadline, kills every process that carries the run token, removes the fixture directory and writes the child report to `${PULSERILL_QA_EVIDENCE:-.local/qualification}/<evidence-name>.json`. Borrowed Redis/RabbitMQ tools are read-only; all broker/SQL/test data belongs to fresh marked allocations.

```sh
npm run build
bash scripts/run-qualification.sh qualify-regressions.mjs 1500 regression
npm run test:rabbitmq          # RabbitMQ 4.3.6 in Docker
npm run test:bullmq            # BullMQ against a disposable Redis
npm run qualify:native-databases
npm run qualify:messaging
npm run qualify:http-storage
npm run qualify:retention
npm run measure:storage
npm run test:interop           # OpenTelemetry clients; needs python3 too
npm run qualify:metric-history # the copy of the history into ClickHouse, and its reads
npm run measure:otlp
npm run benchmark
npm run qualify:soak           # 60 measured minutes
```

`qualify:http-storage`, `qualify:retention`, `qualify:metric-history`, `qualify:soak` and `test:interop` start a disposable ClickHouse in Docker and remove it afterwards.

The npm scripts take no extra options: each passes a fixed script, deadline and evidence name to the runner. To change the evidence directory set `PULSERILL_QA_EVIDENCE`, for the fixture parent directory `PULSERILL_QA_PARENT_DIR`, and set `PULSERILL_QA_KEEP_FAILED=1` to keep a failed run's fixture directory for diagnosis.

The regression runner runs the root and Console unit suites, fresh Console type checks and assets, and the full Console browser suite; set `PULSERILL_REGRESSION_SET` to `root`, `console` or `browser` to run one part. The native PostgreSQL/ClickHouse and RabbitMQ coordinators need Docker with the pinned images and use fresh, labelled containers and volumes; BullMQ needs a `redis-server` 8.0.5 executable on `PATH` or named by `REDIS_SERVER_PATH`. `qualify:messaging` and the soak need both. None of them resets an existing development or production database.

Real-time soak remains fixed at 3,600 measured seconds, after the deterministic, integration and capacity runs pass. The runner stops the whole invocation, setup and final checks included, after 4,500 seconds; never overlap heavy builds/benchmarks/native campaigns with its measurement. Accelerated retention is a separate correctness/sizing experiment; logical time does not establish real-time durability or admitted throughput. Record interrupted, rejected and failed attempts individually. Size-triggered SDK draining is an implementation correction, not permission to weaken sampling or resource limits. Keep every final check even after an earlier failure.

The production HTTP path now uses the storage worker. Qualifiers must exercise it for responsiveness and attribute all worker CPU/RSS to the collector (workers share the process). Direct Store tests remain valid transaction/retention controls but do not qualify HTTP execution isolation. Public admission is finite: 128 queued/running requests, 8 MiB charged request bytes, eight dispatched operations (at most two of them OTLP exports and four native trace packets), a queued wait of 1.5 seconds for ingest and 250 ms for everything else, and a five-second dispatched response deadline. Request bodies still arriving share 16 MiB apart from these, not counting the first 64 KiB of each: past it the oldest unfinished one is refused with `503 storage_capacity`, never one that just received data. A request gives its slot back when its answer starts, so callers that read slowly hold none; answers still being read share 128 MiB, to which each counts for at most 12 MiB (so eight of any size can be read at once), and past it the oldest is cut off. Console password checks are admitted apart from these: at most 128 in flight, with a 12-second deadline (the password pool's 10-second wait and one derivation), no queue at the front (`503 auth_busy` past the bound) and an upstream socket each, so they never hold a slot, a queue place or a socket that ingest needs. A queued rejection states `storage_not_started`; a timed-out mutation states `storage_outcome_unknown` and retains its permit until settlement. Never infer rollback from the caller deadline. Original normal-workload API p95/p99 targets are unchanged; the five-second fault deadline is not a replacement latency target.

Artifact policy: one heavyweight invocation at a time. The soak refuses to write more than 4 MiB of compact JSON as its result, and the soak and `qualify:http-storage` fail when their collector's data directory passes 768 MiB. The runner keeps the partial report of a failed or stopped run, ends only processes that carry its token and removes only the fixture directory it made. These are qualification fixture limits, separate from the product's configured storage/admission limits.

## OTLP interoperability and measurements

`npm run test:interop` starts a collector on 127.0.0.1 with default limits and checks, through `GET /v1/traces/{id}` (parents, attributes, resources): the OpenTelemetry JS SDK's protobuf, gzip protobuf and JSON exporters behind a `BatchSpanProcessor` (a 1500-span trace in three exports); the Python SDK's protobuf (gzip) and JSON exporters configured only by `OTEL_*` variables; a real OpenTelemetry Collector (contrib 0.167.0, in Docker) between the JS SDK and PulseRill, with the configuration from [OTLP ingest](otlp.md#the-opentelemetry-collector); one trace across three services over HTTP, from the Python SDK (through the OpenTelemetry Collector) to the PulseRill SDK to the OpenTelemetry JS SDK; and an OpenTelemetry Collector-shaped batch of 8192 spans (eight resources, sixteen scopes, traces across four services) built by the official OTLP transformer and sent as gzip protobuf with a services credential. The same batch as JSON is over 4 MiB decoded and must get 413; a 4096-span JSON batch must be stored. It needs Docker and python3 with `venv`; the first run downloads the Collector image and installs the pinned Python packages into `.local/interop-python`. `PULSERILL_PYTHON` names a Python environment that already has them instead.

`npm run measure:otlp` reports decode CPU per span, the longest block of the trace worker per request (with traces in memory instead of ClickHouse), 512-span export throughput and latency through the network front for both content types (span rate raised so the collector, not the limits, is measured), `GET /v1/traces` latency during 8192-span exports, and peak RSS of a fresh process taking 4 MiB bodies. One run on a 4-vCPU 2.1 GHz Xeon (Node 24.24) with ClickHouse on the same machine: decode 5.1–5.5 µs per protobuf span and 7.9 µs per JSON span; longest block 3 ms with a 512-span protobuf export, 36 ms with the same as JSON and 540 ms with a 4 MiB body, and somewhat more with ClickHouse, which gets the rows as JSON. Only other trace packets wait for it, because reads run in another thread; 512-span exports at 4,200–4,300 spans/s with one client and 6,900 spans/s with two, p95 135–168 ms, which includes the flush of ClickHouse; reads p95 48 ms (max 63 ms) during 8192-span exports, against 30 ms idle; peak RSS 219 MiB after start, 391 MiB after a 4 MiB protobuf body, 519 MiB after a 4 MiB JSON body and 523 MiB with two at once. Numbers vary by host and run.

## Native database adapters

`npm run qualify:native-databases` starts owned PostgreSQL 17.11 and ClickHouse 26.8.22.13 containers on loopback ports and checks restricted reads, read-only enforcement, denied permissions, absent and enabled optional statistics, zero-query idle mode, bounded responses and abort, malformed transport, stop/recovery and authenticated persisted history. Every container, volume and network carries an `io.pulserill.qa.owner` label, and the run's fixture directory holds an `ownership.json` that identifies them if cleanup fails (keep it with `PULSERILL_QA_KEEP_FAILED=1`); never remove other projects or volumes. Repeat with restricted permissions and absent optional extensions/log tables when you change an adapter. Compilation is not native acceptance.

## Performance reproduction

`npm run benchmark` measures bounded source/SQLite fixtures and writes `.local/qualification/benchmark.json`. Compare matched p50/p95/p99, throughput, CPU, RSS, event-loop delay, collector CPU/RSS, flush failures/drops and disk growth. Shared host load can invalidate a comparison. Synthetic indexed single-counter storage is not maximum-cardinality capacity certification.

## SDK overhead gate (T6v2)

`npm run bench:overhead` is the release gate for what the SDK costs a host application: a pre-registered duet benchmark (baseline and SDK processes side by side on pinned CPUs) with an A/A calibration and CPU and latency budgets. It needs Linux, Node 24, Docker, `taskset` and at least 4 CPUs, takes about 17 to 18 minutes, and writes `raw.json` and `report.md`. See [bench/overhead/README.md](../bench/overhead/README.md) for the method and what counts as a decisive run. The gate is not met yet; the README states the current result.

`npm run bench:abba` is a quick check for developers: this build of the SDK against none or, with `--against`, another build, in one process. In a few minutes it finds a hot path that became slower; it cannot show that the budgets are met.
