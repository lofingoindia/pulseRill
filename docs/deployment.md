# Deployment with Docker Compose or systemd

## Docker Compose (recommended)

The installer in `deploy/` starts PulseRill, private ClickHouse and Caddy with separate volumes for control and trace data. Use Linux with at least 4 GB RAM.

```sh
cd deploy && ./pulserill.sh install monitor.example.com
```

Requirements, storage sizing, operations and troubleshooting are in [deploy/README.md](../deploy/README.md). To go from this install to a first trace in the Console, follow the [quickstart](quickstart.md). Upgrades and recovery are in [upgrade and recovery](upgrade-and-recovery.md).

## Without Docker (Linux, advanced)

Provision [ClickHouse 26.8](clickhouse.md) on a private network before starting the process. A fresh installation and a restore both require a working database.

1. Install Node 24.12 or later 24.x. Build from a release checkout in its own directory (for example `/opt/pulserill-<version>`, with `/opt/pulserill` a symbolic link to the current release): `npm ci && npm run build && npm ci --prefix console && npm run build --prefix console`. Check the native SQLite binding loads: `node -e "new (require('better-sqlite3'))(':memory:')"`.
2. Create a service account and the private data directory `/var/lib/pulserill` on a local disk (never NFS/CIFS), mode 700, owned by that account. The unit below may write only there (`ReadWritePaths`).
3. Set `HM_CLICKHOUSE_URL`, `HM_CLICKHOUSE_DATABASE` and separate read, write and migration credentials in a private environment file. Use `HM_DATA_DIR=/var/lib/pulserill` (it must match `ReadWritePaths`), the storage budget (`HM_STORAGE_SOFT_MB`, `HM_STORAGE_HARD_MB`), `HM_CONSOLE_ORIGIN` (the public HTTPS origin). Binding to anything but loopback requires `HM_TLS_PROXY=1` and a TLS reverse proxy in front; set `HM_TRUSTED_PROXIES` to that proxy's address only. See [configuration](configuration.md).
4. Create the Owner with the service stopped, from an interactive terminal, as the service account and with its environment file, so the keys are created in its data directory and owned by it:
   `sudo -u pulserill bash -c 'set -a; . /etc/pulserill/pulserill.env; cd /opt/pulserill/console && node dist-server/console/server/bootstrap/operator.js bootstrap'`. Run the other operator commands the same way from `/opt/pulserill` (for example `node dist/src/operator.js backup /var/backups/pulserill`).
5. Run it under systemd:

```ini
[Unit]
Description=PulseRill
After=network-online.target
[Service]
User=pulserill
Group=pulserill
WorkingDirectory=/opt/pulserill/console
EnvironmentFile=/etc/pulserill/pulserill.env
ExecStart=/usr/bin/node dist-server/console/server/main.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/pulserill
[Install]
WantedBy=multi-user.target
```

The proxy must not buffer responses (the Console streams server-sent events) and should allow request bodies up to 4 MiB (the collector's largest limits, `HM_MAX_TRACE_BODY_BYTES` and `HM_MAX_OTLP_DECODED_BYTES`; PulseRill enforces its own limits with a 413) and compress text responses, as `deploy/Caddyfile` does. Stop incoming writes and use the offline operator for SQLite and Console keys. Back up ClickHouse separately at the same point in time. See [upgrade and recovery](upgrade-and-recovery.md).

### Upgrading and rolling back without Docker

Run the operator commands as the service account with its environment file, as in step 4. `/var/backups/pulserill` must exist and be writable only by that account.

1. Build the new release in its own directory (step 1), leaving the current one in place.
2. `systemctl stop pulserill`, then take the pre-upgrade backup with the **current** release: `cd /opt/pulserill && node dist/src/operator.js backup /var/backups/pulserill`. The backup command never migrates the database.
3. Point `/opt/pulserill` at the new release and `systemctl start pulserill`. A newer release may migrate the schema on start, which can take minutes on a large database; `/readyz` answers 503 with `"phase":"migrating"` and the journal logs its progress until it is ready (see [start-up time](upgrade-and-recovery.md#start-up-time-on-a-large-database)). The unit has no start timeout to raise: the collector bounds this work itself with `HM_STORAGE_STARTUP_TIMEOUT_S`.

To roll back, stop the service, point `/opt/pulserill` back at the previous release, move the migrated directory aside (`mv /var/lib/pulserill /var/lib/pulserill.migrated-<time>`), recreate an empty `/var/lib/pulserill` (mode 700, owned by the service account) and run `node dist/src/operator.js restore /var/backups/pulserill/pulserill-backup-<time>` from the previous release, then start the service. Restoring into `/var/lib/pulserill` keeps `HM_DATA_DIR` and the unit's `ReadWritePaths` valid; if you restore anywhere else, change both and run `systemctl daemon-reload`, or the service cannot write its data. Data received after the backup stays in the moved-aside directory.

## Operating notes

- Only one process may own the data directory. A second collector, or an operator command while the collector runs, is refused.
- SIGTERM stops PulseRill gracefully in at most 9 seconds, inside the 10 that `docker stop` waits by default: it refuses new requests, lets running ones finish for up to 5 seconds, ends streams, checkpoints SQLite and releases the data directory.
- Monitor `/healthz` (liveness) and `/readyz` (storage accepts writes and health evaluation has run in the last 2 minutes) from outside the host.
- Ordinary source registration and credential changes use the Console or the [audited online APIs](online-management.md); no restart is needed.
