# ClickHouse qualification

All commands on this page require a separate disposable Linux lab. This page says how to run the checks. [The qualification record](qualification-record.md) says which of them ran, on which commit and hardware, and with what result. What is not in that record has not been run.

Use the repository's locked dependencies, Node 24 and ClickHouse 26.8 on UTC hosts. Build from the candidate commit with `npm run build:sdk && npm run build`. Run one job at a time. Each npm qualification job uses `scripts/run-qualification.sh` and saves a JSON report under `.local/qualification/`. Use a separate evidence directory for each run. Check exit status, completed flags, counts, timings and orphan count.

## Storage, durability and health

For the benchmark and standalone database jobs, set `HM_CLICKHOUSE_URL` to the private QA HTTP endpoint over HTTPS. Export `HM_CLICKHOUSE_{READ,WRITE,MIGRATE}_{USER,PASSWORD}` through a secret environment file. Leave shard and cold-tier overrides unset. Use a dedicated benchmark account allowed to create and drop temporary databases. For a real-data run supply up to 32 MiB of sanitized JSONEachRow span objects in the gateway format. The benchmark substitutes generated identities and times.

```sh
HM_CLICKHOUSE_DATABASE=default HM_BENCH_SPANS=415000000 npm run bench:traces
HM_CLICKHOUSE_DATABASE=default HM_BENCH_SPANS=415000000 HM_BENCH_ROWS=/private/sanitized.jsonl PULSERILL_QA_EVIDENCE=.local/qualification/real npm run bench:traces
PULSERILL_QA_DISPOSABLE=1 PULSERILL_QA_CLICKHOUSE_BIN=/usr/bin/clickhouse npm run qualify:clickhouse
```

Compare storage per span, write throughput, indexed and unindexed search, list, detail, chart, health and drop times with the reference hardware. The list and detail times are those of the server's own queries over one day, with its limits; the chart, health and attribute searches are single queries of the benchmark. `shortPages` counts lists that ran out of time before they had 50 traces, the first read included, which is not timed. The crash test owns local processes and credentials. It tests lost responses, repeated requests, process SIGKILL, the three table totals, incident stability during an outage and acknowledgement p99 below one second. A process kill does not simulate a power cut. Physical power loss and cold OS cache measurements require separate hardware procedures.

Prepare three new empty databases named as below. For the cold test configure the [dedicated S3 policy](cold-tier.md) with an empty prefix before starting the database. The retention test applies TTL and real partition deletion with injected disk pressure. The fleet test writes SDK history for 1,000 services and 5,000 instances and verifies it after restart.

```sh
PULSERILL_QA_DISPOSABLE=1 HM_CLICKHOUSE_DATABASE=qa_retention npm run qualify:clickhouse-retention
PULSERILL_QA_DISPOSABLE=1 HM_CLICKHOUSE_DATABASE=qa_services npm run qualify:clickhouse-services
PULSERILL_QA_DISPOSABLE=1 HM_CLICKHOUSE_DATABASE=qa_cold npm run qualify:clickhouse-cold
```

`npm run qualify:metric-history` holds the metric and event history to SQLite as the reference: it copies a generated database, loses and alters rows on purpose, and compares thousands of random reads. It starts its own ClickHouse.

## A day on one server

One container runs PulseRill, ClickHouse with the configuration of `deploy/` and the memory limits of a 4 GB host, and the load: 100 million spans over OTLP in 24 hours (the busiest ten minutes of each hour at 1.5 times the average, 1,736 spans a second), and metrics and events of 20 instances every 15 seconds. Meanwhile it kills, hangs and stops both servers in seven faults, sends one packet in a hundred twice, and reads lists, details, attribute searches and charts as the Console does. At the end it compares every acknowledged span, metric and event with what is stored.

```sh
docker build -f scripts/qualification-day/Dockerfile -t pulserill:day .
docker run -d --name pulserill-day --restart unless-stopped --memory 4g --stop-timeout 120 -v pulserill-day:/qa -p 127.0.0.1:8080:8080 pulserill:day
curl http://127.0.0.1:8080/
```

The answer is the report so far, and the log has it every ten minutes. `completed` is true only when the whole run ended without a difference, a refused packet, an unexpected exit, a failed read outside a fault or a false incident. The run goes on after a restart of the container. It uses at most two CPUs at a low priority and about 20 GB of disk; `PULSERILL_QA_DAY_CPUS`, `PULSERILL_QA_DAY_SPANS` and `PULSERILL_QA_DAY_HOURS` change that. A shorter run such as a million spans in 0.24 hours checks the procedure, not the day.

## Upgrade and restore

On a separate Docker host prepare local images for the previous release and the candidate. Keep commit `5b03317` available to Git. Use an isolated S3 prefix with a role granted to ClickHouse. Omitting the S3 prefix skips the full and incremental S3 backup and fresh-volume restore tests.

```sh
PULSERILL_QA_DISPOSABLE=1 PULSERILL_QA_OLD_IMAGE=pulserill:previous PULSERILL_QA_NEW_IMAGE=pulserill:candidate PULSERILL_QA_S3_PREFIX=https://my-bucket.s3.us-east-1.amazonaws.com/qa npm run qualify:clickhouse-upgrade
```

## Concurrent HTTP reads, ingest and failover

Use a fresh deployment and database for each run. Register service `api` in app `qa-scale`, environment `qualification`. Export these variables privately on the load generator.

| Variable | Value |
| --- | --- |
| PULSERILL_QA_GATEWAYS | One origin for single mode or at least three comma-separated gateway origins for cluster mode |
| PULSERILL_QA_CONTROL | Control plane origin for reads |
| PULSERILL_QA_INGEST_TOKEN, PULSERILL_QA_READ_TOKEN | Different scoped credentials |
| PULSERILL_QA_CH_URL, PULSERILL_QA_CH_DATABASE | Verifier origin and empty QA database with a lowercase `qa_` prefix, or `pulserill` in the dedicated cluster lab |
| PULSERILL_QA_CH_USER, PULSERILL_QA_CH_PASSWORD | Read-only account with permission to run the verification scans |

Use HTTPS origins without paths, embedded credentials or trailing slashes. Loopback HTTP is supported. Configure the single server with `HM_MAX_SPANS_PER_SECOND=100000` and enough headroom for the billion-span run. The single run sends 42 million spans per hour for about 24 hours. It checks list and detail p95 below one second under ingest, acknowledgement p99 and indexed attribute search.

```sh
PULSERILL_QA_DISPOSABLE=1 PULSERILL_QA_SCALE_MODE=single npm run qualify:clickhouse-scale
```

For the cluster gate, follow the [fault lab instructions](scale-out.md#disposable-fault-lab) first. They require eight replica hosts, three Keeper hosts and three gateways. Use pinned SSH host keys and an isolated control host. The runner deliberately stops services and changes the writer layout. Verify at least 175,000 spans/s for one hour, retry after replica change, recovery of a stopped gateway and replica, online shard expansion and all three table totals. Monitor Keeper memory, disk, merge pressure and recovery lag independently throughout.

```sh
chmod +x deploy/scale/lab-fault.sh
PULSERILL_QA_DISPOSABLE=1 PULSERILL_QA_SCALE_MODE=cluster PULSERILL_QA_DEDICATED_LAB=1 PULSERILL_QA_FAULT_HOOK="$PWD/deploy/scale/lab-fault.sh" PULSERILL_QA_EVIDENCE=.local/qualification/cluster npm run qualify:clickhouse-scale
```

## Contract, integrations and tail sampling

The contract check uses an in-memory fixture. The browser and interop commands need the repository's integration prerequisites and Docker. Check attribute search, the direction and partial coverage of the service map, and the [Collector policy](tail-sampling.md) against known trace IDs.

```sh
npm run export:contract && git diff --exit-code -- docs/openapi.json
npm run test:interop
bash scripts/with-test-clickhouse.sh npm --prefix console run test:e2e
otelcol-contrib validate --config=deploy/tail-sampling.yaml
otelcol-contrib --config=deploy/tail-sampling.yaml
```
