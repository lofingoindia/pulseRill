# Self-hosting PulseRill with Docker Compose

PulseRill runs the collector and Console behind Caddy. A private ClickHouse 26.8 service stores traces, metrics and events. Only Caddy publishes ports. SQLite holds accounts, credentials, incidents and settings on a separate local volume. **One server is the supported setup.** Shards, replicas and the S3 cold tier under `scale/` and `clickhouse-cold.yaml` are experimental.

## Requirements

- Linux on amd64, Docker Engine 25 or later with the Compose plugin, and `flock` and `setsid` (util-linux, present on every common distribution). The image also builds for arm64 (`scripts/build-image.sh --platform linux/arm64`), but arm64 has **not** been qualified.
- A DNS name pointing at the host, and ports 80 and 443 reachable from the internet (Caddy needs them to obtain its certificate). For a local trial use `localhost` instead.
- An accurate clock (`timedatectl` should show `System clock synchronized: yes`). MFA codes are time-based.
- A **local** disk for Docker volumes (SSD/NVMe or an ordinary cloud block volume). Never NFS/CIFS: SQLite WAL locking is not safe there. Disk flush latency must be p99 ≤ 30 ms; check it after installing with the command under [Troubleshooting](#troubleshooting).
- Free disk for the storage budget (`PULSERILL_STORAGE_HARD_MB`, 6 GiB by default) plus the same again for backups.
- At least 4 GB of RAM, and additional disk for ClickHouse data, merges and backups. Keep more than 15% of the disk free: below that PulseRill accepts no traces. See [Storage sizing](#storage-sizing).
- Run `./pulserill.sh` as one host user that owns this directory and is in the `docker` group (or as root), including from cron. Any uid works; the container itself always runs as uid 1000.

Firewall: allow inbound 22 (SSH), 80 and 443 only. For example with ufw: `ufw allow OpenSSH && ufw allow 80,443/tcp && ufw allow 443/udp && ufw enable`. Docker-published ports bypass ufw's INPUT rules, which is why only Caddy publishes any.

## Install

```sh
git clone https://github.com/lofingoindia/pulseRill.git && cd pulseRill/deploy
./pulserill.sh install monitor.example.com
```

No release is tagged yet, so this installs the current `main` branch. Once [Releases](https://github.com/lofingoindia/pulseRill/releases) lists a version, check it out before installing (`git checkout v<version>`): `install` uses the image of the checkout's version.

`install` writes `.env` (mode 600) for the domain, gets the release image (already loaded, pulled, or built from this checkout with `scripts/build-image.sh`), asks for the Owner's user name and password (never echoed or stored in plain text), creates three independent ClickHouse passwords, and starts ClickHouse, PulseRill and Caddy. The generated secrets and their digests stay in the private .env file. Keep an encrypted off-host copy of that file. Running it again on an installed system only makes sure it is running.

Then open `https://<PULSERILL_DOMAIN>`, sign in as the Owner and enroll MFA. Store the recovery codes offline. Review the storage sizing below in `.env` and run `./pulserill.sh install` again after changing it.

Finally, point an uptime check that runs on another host at `https://<PULSERILL_DOMAIN>/readyz` and let it notify you when the answer is not 200. PulseRill cannot report that its own host is down; this one check covers the host, the proxy, storage and health evaluation. It stays 200 when only ClickHouse stops, because heartbeats, metrics and events are still accepted. Set up [alerts](#alerts) to hear of that.

To use another image, data volume or Compose project name, set `PULSERILL_IMAGE`, `PULSERILL_DATA_VOLUME` or `COMPOSE_PROJECT_NAME` in the environment for the first `install`; they are written to `.env`. If you were given an image archive (`scripts/package-release.sh` makes one), load it with `sha256sum -c pulserill-<version>-linux-amd64.tar.gz.sha256 && docker load -i pulserill-<version>-linux-amd64.tar.gz`.

### Try it on your machine

`./pulserill.sh install localhost` runs the full setup on this machine; Caddy serves `https://localhost` with its own local certificate authority, so the browser warns about the certificate.

### Bring your own ClickHouse

Create a dedicated `pulserill` database with UTC timestamps. Set `HM_CLICKHOUSE_URL` before the first install to select `clickhouse-managed.yaml`. Use HTTPS with a publicly trusted certificate. For a single account, include percent-encoded credentials in the URL via a secret manager. For separate accounts, copy `.env.example` to a mode-600 `.env`, set the domain, image, endpoint, optional `HM_CLICKHOUSE_DATABASE` and the `HM_CLICKHOUSE_{READ,WRITE,MIGRATE}_{USER,PASSWORD}` values, then run `./pulserill.sh install`. Match the grants in `clickhouse-users.xml` to your database. Reserve this server for PulseRill. Its disk guard can drop old PulseRill partitions when space runs low.

## Connect a backend

Register the application in the Console (**Services → Add service**) and create an ingest credential for it, or offline with the operator commands below. Install the SDK in the backend: in this checkout run `npm ci --ignore-scripts && npm run build:sdk && npm pack ./sdk`, then in the backend `npm install /path/to/pulserill-sdk-<version>.tgz` (see [the SDK guide](../docs/typescript-sdk.md#install)) and point it at `https://<PULSERILL_DOMAIN>` with the ingest token. The [quickstart](../docs/quickstart.md) walks through this for an Express or Next.js app, and [Node.js monitoring](../docs/nodejs-monitoring.md) covers what to record. A backend that already uses OpenTelemetry needs no SDK: see [OpenTelemetry tracing](../docs/opentelemetry-tracing.md). Monitoring never becomes a dependency of the backend: if PulseRill is unreachable or rejects data, the SDK drops telemetry within fixed bounds and the backend's requests are unaffected.

## Alerts

Without a receiver, incidents appear only in the Console. To have them announced in Slack or Discord, create an incoming webhook for the channel there and put its format (`slack` or `discord`) and URL in `.env`:

```sh
HM_ALERT_FORMAT=slack
HM_ALERT_URL=https://hooks.slack.com/services/...
```

Then run `./pulserill.sh install`, which restarts PulseRill with the new settings, and send a test message the same way an alert is sent:

```sh
docker compose exec -T pulserill node /app/dist/src/operator.js test-alert
```

It prints `Test alert accepted by hooks.slack.com.` or why not: an `HTTP 4xx` other than 429 usually means that the webhook was removed or its URL is wrong. The URL is a secret: anyone who has it can post in the channel. A receiver of your own needs `HM_ALERT_URL`, `HM_ALERT_IPS` and `HM_ALERT_TOKEN` instead. See [alerts](../docs/incident-runbook.md#alerts) for what is sent and when.

## Storage sizing

ClickHouse holds traces, metrics and events; SQLite holds the accounts, settings and incidents ([which database holds what](../docs/storage-retention.md#which-database-holds-what)). The SQLite budget (`PULSERILL_STORAGE_SOFT_MB` and `PULSERILL_STORAGE_HARD_MB`) covers the control data, the metric rows of the last hours and the packets that wait during a ClickHouse outage, which may take a quarter of the soft budget. The defaults suit most installations. ClickHouse needs disk space of its own.

Metrics: each continuously reporting series (one metric × one label combination × one instance) writes 1,752 rows a day. They take a few bytes each in ClickHouse, so traces decide the size of the disk.

For traces, start with 100 bytes per span times the daily volume times the retention plus one day. Leave substantial free space for merges. Measure with your own traffic: 100 million spans a day need about 80 GB for seven days. What was tested, on which hardware, is in [the qualification record](../docs/qualification-record.md). The disk guard warns at 25% free and can discard the oldest day at 15%. It never discards today. If space is still critical, gateways return 503.

The default for new spans is seven days. Choose 1, 2, 3, 7, 14, 30, 60 or 90 days, within `PULSERILL_MAX_RETENTION_DAYS`. Changes affect new data. Failed and successful traces expire together.

## Operations: `./pulserill.sh`

| Command | What it does |
| --- | --- |
| `./pulserill.sh install [DOMAIN]` | First install (see above); on an installed system it only starts PulseRill |
| `./pulserill.sh status` | Configured image and its version, data volume, container state, running version, readiness |
| `./pulserill.sh backup [--clickhouse]` | Stops PulseRill, copies the database and keys, starts it again, then verifies the copy and names it `backups/pulserill-backup-<time>/`. `--clickhouse` also backs up traces, metrics and events. See [Backups](#backups) |
| `./pulserill.sh update IMAGE` | Backs up with the current release, checks the new release can read the backup, switches `.env` to `IMAGE`, waits for health. PulseRill is down from the backup until the new release is healthy. If the new release does not become healthy it prints the last log lines and restores the backup with the old release into a new volume automatically |
| `./pulserill.sh rollback` | Undoes the last update, also an interrupted one: restores its pre-update backup with the previous image into a new volume |
| `./pulserill.sh restore BACKUP [IMAGE] [--clickhouse]` | Verifies the backup, then restores it into a **new** volume and runs it. With `--clickhouse` also traces, metrics and events, into a new ClickHouse volume. The previous volumes are kept |

Settings come from `.env` only: `./pulserill.sh` ignores `PULSERILL_*` and Compose variables such as `COMPOSE_FILE` exported in the shell and says so. Plain `docker compose` commands prefer them over `.env`, so do not keep any exported. Add your own override files at the end of the colon-separated `COMPOSE_FILE` list, after `clickhouse.yaml`: the last file wins. An existing implicit override is included on upgrade.

Only one of the changing commands (all but `status`) runs at a time; a second one, for example a cron backup during an update, is refused.

`update` and `restore` keep the configuration they replaced in `.env.previous` (the newest change wins). A `restore` (including the one inside `update` and `rollback`) switches `.env` to the restored volume only for its health check: if the restored installation does not become healthy, it puts `.env` back and starts the previous installation again. PulseRill stays stopped instead when there is no working installation to go back to: after the automatic rollback of a failed update, after a `rollback` begun while PulseRill was not healthy, and after a `restore` on a host that does not have the data volume named in `.env` (disaster recovery).

### Backups

`./pulserill.sh backup` saves the accounts, settings, credentials and incidents. **Traces, metrics and events are only in the backup with `--clickhouse`** (or with [S3](#optional-clickhouse-backup-to-s3)), because they can be far larger.

PulseRill is stopped only while the files are copied, which takes longer the larger the database and the slower the disk: with a 1.4 GB database on a fast local disk it did not answer for about 5 seconds. Verifying the copy (a full SQLite integrity check and the checksums) takes several times as long, minutes for a database of several GB, and runs beside PulseRill, using CPU and disk. `update` keeps PulseRill stopped for the verification too, because it needs a verified backup of the exact state it replaces.

A backup is a directory with the SQLite database (a consistent copy, including committed WAL), the Console's private keys (`.console-private/`; without them the Owner's MFA and the Console credentials are unusable) and `manifest.json` with the release version, schema versions and SHA-256 checksums. Only a verified backup has the name `pulserill-backup-<time>`. Until then the copy is called `unverified-pulserill-backup-<time>` and has no manifest, so `restore` refuses it. If `backup` fails while verifying, it says so and exits 1, PulseRill keeps running and the copy keeps that name; damage found in the copy is probably in the live database too, so keep your earlier backups. Interrupting the verification does not stop its container, which still finishes the backup. Any other `unverified-` directory is left from a failed or interrupted backup. Each is as large as a backup and none is removed automatically, so delete them, above all when a scheduled backup keeps failing.

`--clickhouse` then writes `clickhouse-backups/pulserill-backup-<time>.tar`, with the same name as the SQLite backup, while PulseRill runs. It is a full copy of the ClickHouse data and about as large, so it is refused unless a quarter of the disk stays free after it: below that PulseRill warns, and below 15% it removes the oldest day of traces. Nothing deletes old archives. To keep them on another disk, mount that disk at `clickhouse-backups` before installing, or later followed by `docker compose up -d --force-recreate clickhouse`. The archive is written a little after the SQLite copy, so it can hold telemetry that arrived in between, and its tables one after another, so the newest seconds of the request statistics and of the trace list can differ a little from the spans.

If `backup` fails or is interrupted (Ctrl-C, a lost SSH session) while PulseRill is stopped, it starts PulseRill again, and prints an error if Docker cannot. When the script itself is killed with `kill -9` or the host goes down in those seconds, PulseRill stays stopped without one; `docker compose up -d` starts it.

**Backups contain secrets.** Backups belong to uid 1000 (the container user) and are readable only by it and root; the group of the `deploy/` directory may list `backups/` but not read inside a backup. Archives in `clickhouse-backups/` hold what your applications send as attributes. Copy each backup off the host encrypted, for example as root `sudo tar -C backups -czf - pulserill-backup-<time> | age -r <recipient> > backup.tar.gz.age`.

Schedule backups with cron, for example daily at 03:17: `17 3 * * * cd /path/to/pulseRill/deploy && ./pulserill.sh backup >> backup.log 2>&1`.

### Optional ClickHouse backup to S3

This replaces the local archive: with an S3 prefix set, every `backup` and `update` also writes ClickHouse there. It has been tested against an S3 emulator, not against AWS. Give the ClickHouse server an IAM role limited to a private, encrypted S3 prefix and allow server-side S3 authentication for its migration account. In `.env` set `PULSERILL_CLICKHOUSE_BACKUP_S3=https://my-bucket.s3.us-east-1.amazonaws.com/pulserill`. Never include a signed URL, key or token. Leave `PULSERILL_CLICKHOUSE_BACKUP_BASE` unset for the first full backup. Run `./pulserill.sh backup` and keep the verified SQLite directory. For incremental backups set the base to a successful directory name such as `pulserill-backup-20261228T031700Z`. Keep all referenced bases. An S3 failure exits nonzero and leaves the SQLite copy available.

### Restoring

`./pulserill.sh restore backups/pulserill-backup-<time> --clickhouse` restores both parts into new volumes, from `clickhouse-backups/` or else from S3. A managed ClickHouse needs a fresh, empty database with the original name instead.

Without `--clickhouse`, accounts, settings and incidents go back to the backup and ClickHouse keeps everything it has, also what is newer than the backup. Metric rows that were being filled when the backup was made (its current hour) can then lack what arrived between the backup and the restore.

For a sharded deployment take coordinated snapshots of every shard with the cluster operator.

### Updating

Use the updated `pulserill.sh`, `clickhouse*.yaml`, `clickhouse*.xml` and `clickhouse-backup.mjs` together. Keep your existing `compose.yaml`, `Caddyfile` and `.env`. The updater verifies the SQLite backup, preserves the previous configuration in `.env.rollback`, then adds a Compose override and switches images. The older installer cannot add ClickHouse and will roll back.

The first start copies the metric and event history into ClickHouse and verifies it ([how long that takes](../docs/clickhouse.md#the-copy-on-the-first-start)). **Traces are not copied**: the trace list starts empty, and the old traces stay in the pre-update backup. After a rollback the old release has everything from before the update and nothing from after it. Updating again later is safe.

```sh
# in deploy/
git fetch --tags && git checkout v<new version> && ../scripts/build-image.sh   # or docker load an image archive
./pulserill.sh update pulserill:<new version>
```

This needs a release tag, and none is published yet. Pulling a newer `main` is not an update: its image has the same name until the version changes, so the installed one stays in use. Do not rebuild it with `build-image.sh` either: that replaces the image under the same name, and the next start runs the new code without a backup.

Always update through `./pulserill.sh update`: changing `PULSERILL_IMAGE` by hand skips the pre-update backup. PulseRill then only keeps [its own copy of the database](../docs/upgrade-and-recovery.md#the-copy-made-before-an-upgrade) in the data volume if the schema changes, which needs as much free disk as the database; `update` does not make that second copy. The next `docker compose up -d` after an update recreates the container once, because that start's setting is no longer there. The pre-update backup is made by the release being replaced, and the backup command never migrates the database, so it is the exact pre-upgrade state. A newer release may migrate the schema on start; on a database of several GB this can take minutes, and `update` waits while the collector reports it in progress (see [start-up time](../docs/upgrade-and-recovery.md#start-up-time-on-a-large-database)). Older releases refuse a newer schema (`Database schema is newer than this collector`) and never modify it.

### Rolling back

To undo the last update, run `./pulserill.sh rollback`. It restores the pre-update backup with the previous image into a new volume. It also recovers an update that was interrupted after it switched images (a lost SSH session, a reboot); one interrupted earlier changed nothing, and `docker compose up -d` starts it again. A later `update` or `restore` replaces what `rollback` undoes. For an older backup use `./pulserill.sh restore backups/pulserill-backup-<time> pulserill:<its version>`. Changes made to SQLite after that backup remain in the newer volume, which is kept. Rollback preserves the ClickHouse volume. Remove old volumes with `docker volume rm` once you no longer need them; `docker volume ls` lists them.

### Disaster recovery

On a new host, without running `install`:

1. Get this directory (same release or newer) and copy the old host's `deploy/.env` into it (mode 600).
2. Make the image available: `docker load` an image archive, or run `../scripts/build-image.sh` in the checkout's `deploy/`. `restore` also pulls a registry image or builds this checkout's own release if it is missing.
3. Copy the backup directory into `deploy/backups/`, and its archive into `deploy/clickhouse-backups/` (ownership does not matter; `restore` hands them to the container users).
4. Run `./pulserill.sh restore backups/pulserill-backup-<time> pulserill:<version>`, naming the image you made available (it may be newer than the one in the copied `.env`). Add `--clickhouse` at the end to restore traces, metrics and events too.

The Owner signs in with the same password and MFA; no new Owner is created.

## Operator commands

The offline operator commands need the collector stopped. Only one process may own the data at a time, so they are refused while it runs. Pass input files on stdin:

```sh
docker compose stop pulserill
docker compose run --rm -T pulserill node /app/dist/src/operator.js register /dev/stdin < sources.json
docker compose run --rm -T pulserill node /app/dist/src/operator.js issue /dev/stdin < credential.json
docker compose run --rm -T pulserill node /app/dist/src/operator.js check
docker compose up -d
```

`issue` prints its token once. Store it in the source's secret manager. Day-to-day onboarding and credential changes use the Console and the online management API instead. `operator.js version` prints the release version, and `test-alert` sends a [test alert](#alerts), both also while PulseRill runs; `backup`, `complete`, `verify` and `restore` are what `pulserill.sh` uses (see [their description](../docs/upgrade-and-recovery.md#offline-operator-commands)).

To recover Owner access (lost password or MFA device), run the Console's `recover` command. It needs a terminal, so without `-T`:

```sh
docker compose stop pulserill
docker compose run --rm pulserill node dist-server/console/server/bootstrap/operator.js recover
docker compose up -d
```

The same command replaces lost Console keys when no backup has them; it says what that costs and asks first (see [When the secret file is lost](../console/docs/authentication.md#when-the-secret-file-is-lost)).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `pulserill` exits with `Console secrets unavailable` | Bootstrap has not run on this volume, or the volume was replaced without restoring a backup. If the volume has your data and only the keys are lost, restore a backup or use `recover` |
| `pulserill` exits with `The Console has no Owner yet` | The first bootstrap was cut short. Run it again: the `recover` commands [above](#operator-commands) with `bootstrap` instead |
| `Another collector owns this database` | A second container or operator command uses the volume. Stop the other one; only one owner is allowed |
| `update` logs `PulseRill is still starting (migrating)` or `(checking)` | A schema migration, or an integrity check after an unclean stop, on a large database. `docker compose logs -f pulserill` shows its progress; it is bounded by `PULSERILL_STORAGE_STARTUP_TIMEOUT_S` (default 3600 s) |
| `Database schema is newer than this collector` | An older release was started on data migrated by a newer one. Use the newer image, or restore a backup made before the update |
| Start refused: no disk space for the copy before a schema upgrade | Happens after changing `PULSERILL_IMAGE` by hand. Free the space it names, or set the old image again, start, and use `./pulserill.sh update`. If you have a verified backup, you can instead put `HM_PRE_MIGRATION_SNAPSHOT=0` in `.env` for this start; remove the line afterwards |
| `EACCES`/`EPERM` on `/data` | A bind mount instead of the named volume, not owned by uid 1000. `chown 1000:1000 <dir>` and `chmod 700 <dir>` |
| Caddy never gets a certificate | DNS does not point at the host, or ports 80/443 are blocked. `docker compose logs caddy` |
| Metrics stop for one app | Set the SDK's `onError` to see why its packets fail: the collector cannot be reached, or it refuses them (a wrong or revoked token, a disabled service, a quota; see [error codes](../docs/error-codes.md)) |
| `/readyz` answers 503 `unavailable`, and the log says `clickhouse_unavailable` | The `reason` in the log line says why: a network error, or `code_516` (wrong password), `code_497` (missing grant), `code_241` (not enough memory). `docker compose logs clickhouse` has the server's side. The Console, health and alerts go on, and metric and event packets wait in SQLite |
| Traces get 503 `clickhouse_unavailable` although ClickHouse is healthy | The log says `clickhouse_disk_pressure` with `disk_full`: less than 15% of the ClickHouse disk is free, also when other programs filled it. Free some space; traces are accepted again within a minute |
| `docker compose up -d` says `dependency failed to start` | ClickHouse is not healthy; see `docker compose logs clickhouse`. To have the Console and alerts meanwhile: `docker compose up -d --no-deps pulserill caddy` |
| Charts are older than the last minutes | Packets are waiting for ClickHouse: see "Waiting for ClickHouse" in the Console's storage settings |
| Slow ingestion or `storage_not_started` 503s | Disk flushes are too slow. Measure (should be p99 ≤ 30 ms): `docker compose run --rm --no-deps pulserill node -e "const fs=require('fs'),f='/data/.flush-probe';const d=fs.openSync(f,'w');const t=[];for(let i=0;i<200;i++){fs.writeSync(d,Buffer.alloc(4096));const a=performance.now();fs.fsyncSync(d);t.push(performance.now()-a)}fs.closeSync(d);fs.unlinkSync(f);t.sort((a,b)=>a-b);console.log('flush p50',t[100].toFixed(1),'ms p99',t[197].toFixed(1),'ms')"` |
| Login always fails with 429 | Ten failed attempts lock the account or client IP for 15 minutes; wait, or use `recover` |

Logs: `docker compose logs pulserill` (JSON, no credentials); Docker keeps the last 50 MB of each container. The first line after start reports `pulserill_started` with the version and the address and port it listens on inside the container (`0.0.0.0` and 4187; only Caddy publishes ports); a failed shutdown is logged on stderr.

## Notes

- **Stop and restart**: `docker compose down` then `docker compose up -d` keeps all data. PulseRill stops within 9 seconds; Compose allows 15. `docker compose down -v` **deletes the data**.
- **Storage**: use separate named volumes for SQLite and ClickHouse. A bind mount must be a local disk owned by uid 1000 (mode 700).
- **Client IPs**: PulseRill trusts `X-Forwarded-For` only from Caddy's fixed address (`HM_TRUSTED_PROXIES`). If you change the network subnet in `compose.yaml`, change that address too. With rootless Docker, or for connections from the Docker host itself, Docker's port proxy can hide the client address, so all such clients share one rate limit and login throttle.
- **PulseRill container hardening**: read-only root filesystem, all capabilities dropped, `no-new-privileges`, non-root uid 1000.
