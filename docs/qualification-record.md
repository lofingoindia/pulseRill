# Qualification record

What was run on which commit, with what result, and what was not run. The commands are explained in [testing and performance](testing-and-performance.md), [ClickHouse qualification](clickhouse-qualification.md) and [upgrade and recovery](upgrade-and-recovery.md#how-this-is-tested).

**State: the 24-hour run is open, so this release is not qualified yet.** See [what is open](#open).

## Where it ran

- Commit `b3cd9a3`, January 2027, in a fresh clone and as the image built from it. The commits after it change only checks and documents; a check that changed was run again.
- One virtual machine: 4 vCPU (Intel Xeon 2.1 GHz), 16 GB RAM, virtual disk, Linux 6.18, Docker 29.10, Compose 5.8, Node 24.24, ClickHouse 26.8.
- Every database, container and packet was made for the run. Nothing ran against a production system. There is no hosted CI.

## Results

| What | Command | Result |
| --- | --- | --- |
| Types, hygiene, collector, SDK and integration tests | `npm run typecheck`, `npm test` | 835 tests, 0 failed, 0 skipped |
| Packed SDK, install commands in the docs | `scripts/release-check.sh` | pass |
| OpenTelemetry SDKs (JS, Python) and Collector | `npm run test:interop` | pass |
| Console lint, types and unit tests | `scripts/release-check.sh` | 301 tests, 0 failed, 0 skipped |
| Console in a browser, with axe | `npm run test:e2e` in `console/` | 118 tests, 0 failed |
| Image: SQLite loads, store opens and migrates | `scripts/docker-qualification/smoke.sh` | pass |
| RabbitMQ 4.3.6 | `npm run test:rabbitmq` | 27 tests, 0 failed |
| BullMQ 6.3.12 with Redis 8.0.5 | `npm run test:bullmq` | 32 tests, 0 failed |
| Both queues through a real collector | `npm run qualify:messaging` | 28 checks passed |
| PostgreSQL 17.11 and ClickHouse adapters | `npm run qualify:native-databases` | pass |
| Copy of the metric and event history, with rows lost and altered on purpose | `npm run qualify:metric-history` | 66,764 metric rows and 1,270 events copied in 2.4 s; 2,540 random reads equal to SQLite |
| Retention, four logical days | `npm run qualify:retention` | 138,240 packets, pass |
| Crashes and lost answers of ClickHouse and the gateway | `npm run qualify:clickhouse` | 133,632 spans, none missing or double; acknowledgement p99 359 ms |
| Expiry and early deletion of traces | `npm run qualify:clickhouse-retention` | pass |
| 1,000 services with 5,000 instances | `npm run qualify:clickhouse-services` | 15,000 deliveries, p99 180 ms |
| Install, backup, restore, failed and broken updates, rollback | `scripts/docker-qualification/run.sh` | 94 passed, 0 failed |
| Upgrade from `main` at `5b03317` with its data, rollback, interrupted updates | `scripts/docker-qualification/upgrade-from.sh` | 56 passed, 0 failed |
| Upgrade with ClickHouse backup to the local disk | `npm run qualify:clickhouse-upgrade` | 33 passed, 0 failed; the S3 part did not run |
| Faults in the real deployment, all containers together in 4 GB | `MEMORY=4g scripts/docker-qualification/faults.sh` | 80 passed, 0 failed; at most 714 MiB in use |
| An application with the SDK while PulseRill fails | `scripts/docker-qualification/backend-e2e.sh` | 42 passed, 0 failed |
| The rate of 100 million spans a day for 14 minutes in 4 GB, with seven faults | `scripts/qualification-day` with `PULSERILL_QA_DAY_HOURS=0.24` | no difference, nothing refused; trace list p95 133 ms, acknowledgement p95 406 ms |
| Three minutes of applications with 20 people who look at charts, with an outage of 10 s | `npm run qualify:http-storage` | read p95 170 ms (limit 250), p99 222 ms (limit 500); ingest p95 7 ms; peak 207 MiB |
| OTLP decode, throughput and memory | `npm run measure:otlp` | 6,900 spans/s from two clients; [details](testing-and-performance.md#otlp-interoperability-and-measurements) |
| Size of metric rows in SQLite, SDK smoke benchmark and the tests of the benchmark | `npm run measure:storage`, `npm run benchmark`, `npm run test:bench` | pass |
| ClickHouse alone in 4 GB with 100 million small generated spans of one day | `HM_BENCH_SPANS=100000000 HM_BENCH_CONCURRENCY=64 npm run bench:traces` | 92,000 spans/s, none missing or double (script of commit `4fb02bf`). Slowest of ten reads of 50 traces after the load, one at a time: newest 138 ms, of a service 121 ms, failed ones of a service 985 ms, slow ones of a route 1,762 ms, by attribute 1,470 ms. One trace 54 ms, chart of the day 297 ms |
| One hour in real time | `npm run qualify:soak` | 3,600 orders and bookings through RabbitMQ and BullMQ, with an outage of 11 s and a backup: no error, and every one in the history. Chart reads p99 26 ms, orders done after p99 29 ms; PulseRill without ClickHouse used at most 198 MiB and 2.4% of one CPU |

### Sent, acknowledged and stored

| Run | Spans | Metric packets | Events |
| --- | --- | --- | --- |
| `faults.sh` | 44,300 / 44,300 / 44,300 | 952 / 952 / 952 | 1,360 / 1,360 / 1,360 |
| A day's rate for 14 minutes | 1,000,448 acknowledged and stored | 1,140 acknowledged and stored | 1,140 acknowledged and stored |
| `qualify:clickhouse` | 133,632 acknowledged and stored | – | – |

The numbers were equal in every run, and nothing was stored twice. A packet that got no answer was sent again until it got one.

## Attempts that failed

Attempts on the commit above and on earlier commits of this release, with their reasons.

- `qualify:retention` stopped at its restart step: it compared the fields of the live stream, which carries the state of ClickHouse now. The check was corrected and repeated.
- `upgrade-from.sh` ended with 7 failures: the script sent OpenTelemetry spans before the SDK's own request count, which the code before this release counted twice. The new release counts them once in either order. The script sends them afterwards now, and was repeated.
- `qualify:clickhouse-retention` and `qualify:clickhouse-services` could not start: the test account was missing in the disposable ClickHouse. Repeated with it.
- `bench:traces` with 100 million spans took up to 9.9 s for a list of traces. Those were queries of the benchmark that read the whole day at once, and not the server's. It times the server's queries now, and was repeated. The soak had started and was stopped after 25 s for that.
- `bench:overhead` stopped before its first case, because its collector had no ClickHouse. It gets one now. The run after that is the one under [open](#open).
- On earlier commits:
  - Three browser tests failed. One found a defect, a key that was lost when the calendar changed its month; it is fixed. Two were faults of the tests, which read the layout too early and added a style that the page's own security policy refuses.
  - `upgrade-from.sh` missed rows after the upgrade, because it looked for metrics and events in SQLite only. It compares both databases now.
  - `run.sh` failed three checks of backups as another user, who could not reach the temporary directory of that run, and one that did not wait for the restart after a failed backup. It waits now.
  - `faults.sh` expected `/readyz` to fail while only ClickHouse is away. It answers 200 by design, and an alert is sent instead.
  - `run.sh` failed three checks on a disk with less than 15% free, where PulseRill refuses traces. The scripts refuse to start there now.

## Open

| What | Why |
| --- | --- |
| The 24-hour run with 100 million spans | Needs a host that stays up for a day. Only the same rate for 14 minutes has run |
| Several servers: shards, replicas, Keeper, separate ingest gateways (`qualify:clickhouse-scale`, failover) | Needs separate hosts. Experimental |
| S3: cold tier, backups to S3 (`qualify:clickhouse-cold` and a part of `qualify:clickhouse-upgrade`) | Needs a bucket. Experimental |
| A billion spans a day | Nobody has run it. Experimental |
| Loss of power, a dying disk | Killing a process does not simulate them. [What can be lost](clickhouse.md#writes-limits-and-outages) |
| arm64, other Linux distributions, a network disk | Only the machine above was used |
| Alert delivery to the real Slack and Discord | Tested against local receivers |
| [The CPU budget of the SDK](../bench/overhead/README.md) | The release gate is not met: 1.72 to 1.97 µs of CPU per operation with metrics against a budget of 1.5; with traces within their budget of 3. The comparison with OpenTelemetry and the latency with real I/O are undecided; writes got 0.8 ms slower at p95. A direct comparison with the SDK before this release showed no difference in CPU |

Known and left as it is:

- A service with both the SDK and OpenTelemetry can show a request twice when it ends in the last minute before the first count in over an hour ([details](otlp.md#requests-errors-and-health)).
- A trace packet can be lost or stored twice in a few narrow cases, such as a kill of ClickHouse at the wrong fraction of a millisecond or a loss of power ([details](clickhouse.md#writes-limits-and-outages)).
- A chart over a long time with more than 3,000 separate periods in which services counted their requests is refused with 413.
- Traces from before the upgrade are not copied. They stay in the backup that the update makes.
- In the Console: a service known only from its traces says "No heartbeat" while ClickHouse is away, below the message that it is away; the fifth open tab of a session says "Disconnected"; the setup page explains the SDK only, not OpenTelemetry.

## Next step

Run [a day on one server](clickhouse-qualification.md#a-day-on-one-server) with the image of this commit, on a host that stays up for 24 hours, and write its report into this record. A difference, a refused packet or a failed read in it blocks the release. A change to the product after that means running it again.
