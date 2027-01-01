# Older spans on S3 (experimental)

> **Experimental.** This has not been run against a real S3 bucket.

PulseRill can move whole span parts to S3 after a configurable number of days. The trace index, request aggregates, SDK metrics and events stay on local disks. Expiration still uses each span's retention class. Start with a threshold of three days and seven-day retention. Moves are asynchronous and depend on the newest row in a part. Retain space for merges, local metadata and recent data. The [disk guard](clickhouse.md#retention-and-capacity) can still drop old partitions under severe pressure.

## Enable

1. Use a dedicated private bucket with encryption and a unique prefix per installation. Grant the ClickHouse instance role access to list that prefix and read, write and delete its objects. Make the role available to the ClickHouse container. Never set credentials in endpoint URLs or object names. Exclude active data from object lifecycle deletions. Keep a separate backup. S3 disk metadata is on the local volume and must be protected too.
2. For a local installation use the current installer first. Add these lines to the private `deploy/.env`, replacing the existing `COMPOSE_FILE` line and preserving any additional overrides. Use a bucket hostname without a scheme, query, credentials or path. Use only letters, digits and hyphens in the installation prefix.

```dotenv
COMPOSE_FILE=compose.yaml:clickhouse.yaml:clickhouse-cold.yaml
PULSERILL_COLD_S3_HOST=example.s3.us-east-1.amazonaws.com
PULSERILL_COLD_PREFIX=pulserill-a
HM_CLICKHOUSE_COLD_AFTER_DAYS=3
```

3. Run `./pulserill.sh install` to apply the existing installation's settings. For [clusters](scale-out.md), set the host and prefix on replica hosts only. Append `-f cold.yaml` after the stage overlay on every replica. Use a unique `PULSERILL_NODE` per replica. Each replica owns a distinct object prefix. Zero-copy replication is disabled. Wait for all replicas to load the storage policy before enabling `HM_CLICKHOUSE_COLD_AFTER_DAYS` and restarting control. For a managed service, provision an equivalent `pulserill_tiered` policy with volumes `default` and `cold` before enabling it.
4. The control plane attaches the policy and modifies the TTL on an existing spans table. Initial application can materialize TTL for old parts. Schedule a maintenance window for large installations. Check movement with `SELECT disk_name, sum(rows) FROM system.parts WHERE active AND database=currentDatabase() AND table='spans' GROUP BY disk_name`. Measure old trace detail latency and object request costs before lowering the age.

Use 1–89 whole days. Set the value explicitly to 0 to stop future age-based moves. Keep the storage policy and its S3 prefix attached as long as cold parts exist. Leaving the setting unset skips TTL reconfiguration. Never reuse another deployment's active prefix on restore.

## Real qualification

Prepare an empty `qa_cold` database on an isolated ClickHouse 26.8 server with the policy already installed and a disposable S3 prefix. Give the migration account access to `system.tables` and `system.parts`. Supply role credentials via the environment and run from the repository root.

```sh
npm run build
PULSERILL_QA_DISPOSABLE=1 HM_CLICKHOUSE_URL=https://qa-db.internal:8443 HM_CLICKHOUSE_DATABASE=qa_cold bash scripts/run-qualification.sh qualify-clickhouse-cold.mjs 1800 clickhouse-cold
```

The gate writes two ages before the upgrade, waits for one cold and one local part, then disables future moves and verifies both spans remain readable. It leaves the database for inspection. This gate has not been run. See [MergeTree storage policies](https://clickhouse.com/docs/engines/table-engines/mergetree-family/mergetree) and [TTL changes](https://clickhouse.com/docs/sql-reference/statements/alter/ttl).
