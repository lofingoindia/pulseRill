# Monitor MySQL, PostgreSQL, ClickHouse and Redis

Import reusable adapters through `@pulserill/sdk/adapters`. The executable optional native acceptance harness and commands are in [testing](testing-and-performance.md). Redis ACL denial and ClickHouse exception code 497 are categorized without exporting provider messages.

Adapters in `sdk/adapters.ts` run **inside the source integration**, using an injected existing driver. They do not add a database dependency to the collector or require business credentials there. Each executor receives `(sql, parameters, AbortSignal)` or Redis `(PING|INFO,args,signal)`. It must enforce driver/server deadlines and destroy/cancel timed-out work, including connection acquisition. The adapter itself has a two-second wall deadline and permits at most one abandoned driver operation; an executor that ignores cancellation cannot accumulate work, but its occupied connection still needs operator remediation.

Run a probe every 60 seconds, not more often by default, on a read-only source account, and report each result with `monitor.heartbeat(status, reason, capabilities)`: without a new heartbeat the service turns Unknown after about two minutes. `SELECT 1` establishes connectivity independently of optional privileges. Optional collection failure returns an explicit capability state while successful connectivity stays Healthy. Expose registered safe aggregate counters only, never query text, users, databases, keys, provider bodies or exception strings. Administrative setup is operator-owned.

| Engine                              | Source integration                                                         | Verification                                                                            |
| ----------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [MySQL](mysql-adapter.md)           | Connectivity, status, optional safe digests, owned client timing           | Native MySQL 8.4.11                                                                     |
| [PostgreSQL](postgresql-adapter.md) | Database/activity statistics, optional statements and version-aware I/O    | Native Docker PostgreSQL 17.11 (`npm run qualify:native-databases`) |
| [ClickHouse](clickhouse-adapter.md) | Bounded system metrics, opt-in query-log aggregates, zero-query idle mode  | Native Docker ClickHouse 26.8.22.13 (`npm run qualify:native-databases`) |
| [Redis](redis-adapter.md)           | PING/INFO, commands, transport readiness, optional actual cache statistics | Native Redis 8.0.5 and restricted ACL                                                   |

All engines distinguish measured/client/server/probe/queue sources and unsupported capability. PostgreSQL and ClickHouse require qualification against native databases; fixture success never substitutes for native qualification. See [architecture references](architecture.md) and [testing](testing-and-performance.md).
