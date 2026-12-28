# Upgrade and recovery

PulseRill keeps everything in one SQLite database plus the Console's private keys (`.console-private/`) in its data directory. Schema migrations run on start, commit in transactional steps and are forward-only, and an older release refuses a database migrated by a newer one (`Database schema is newer than this collector`) without changing it. So every upgrade is made recoverable by a backup taken first, and rollback means restoring that backup with the old release into a new data directory, never editing the schema.

Console passwords are the one thing an older release may not read in a database with the same schema: a sign-in stores the password's verifier in the current format (`scrypt-v2`), and releases from before that format then refuse the right password. Going back by restoring the backup avoids it; otherwise set a new password with the old release's `recover` command.

## Upgrading to W3C-default tracing (SDK sample rates up to 1.0)

- **Upgrade the collector first.** Older collectors reject heartbeats and policies with a sample rate above 0.1, so a new SDK reporting rate 1.0 to an old collector loses its heartbeats.
- **The default sample rate changes.** `HM_MAX_SAMPLE_RATE` now defaults to 1 and accepts up to 1; before, it defaulted to 0.05 and accepted at most 0.1 (a higher value stopped the collector at startup). An app with no saved sampling setting follows it, so it records every trace after the upgrade. Set the rate you want in Console settings or `.env` before upgrading if you do not want 100%.
- Trace requests use the [span rate and trace-ID sampling](clickhouse.md). HTTP 200 reports dropped spans in rejectReasons or OTLP partial_success. Retry 429 and 503 with the same bytes after Retry-After.
- **Trust default.** An incoming W3C `traceparent` is now continued without an HMAC proof unless `traceTrust` has peers or the route is a `publicEndpoint`; see [trace trust](trace-trust.md).

## Disk for schema upgrades

Before any of the steps below, a start copies the whole database into the data directory (see [the copy made before an upgrade](#the-copy-made-before-an-upgrade)), so an upgrade needs free disk for the size of the database first, and for the steps below on top of it. Without that space the start is refused in the same way.

The schema steps that write in proportion to the stored data (the schema 13 parent index) check the free disk on the data volume before they write, and keep `HM_DISK_HEADROOM_MB` (default 128 MiB) free; the soft and hard storage budgets do not block an upgrade. Without the space, start-up stops with a message that says how much to free (`free at least N MiB and start again`). Free that much disk, or move the data directory to a larger volume, and start again. Do not lower `HM_DISK_HEADROOM_MB` instead: the headroom is what keeps a collector that is upgrading, or running, from filling the disk. With Docker Compose, `./pulserill.sh update` restores the previous release when the new one stops at start-up; free the space and run `update` again.

Historical trace schemas are kept for one rollback release without backfill. Check [ClickHouse setup](clickhouse.md) before upgrading.

## The copy made before an upgrade

A start that finds a database with an older schema first copies it to `pre-migration/schema-<old>-to-<new>.sqlite` in the data directory and checks the copy. If the database is damaged, or the disk has no room for the copy (the size of the database, keeping `HM_DISK_HEADROOM_MB` free), the start is refused and the database is not changed. The copy is a safety net for an upgrade without a backup; it is on the same disk, so it does not replace one. Only the copy of the last upgrade is kept (an older one is deleted once the new one is complete, or, without room for both, once the database has passed its check), it is deleted after seven days, and it does not count towards the soft and hard storage budgets. An upgrade that was interrupted keeps the copy of the original database. `HM_PRE_MIGRATION_SNAPSHOT=0` switches it off.

To go back to the old release with it, stop PulseRill and, as the service account in the data directory, move the upgraded database out and the copy into its place. With Docker Compose, use `./pulserill.sh rollback` after an `update` instead.

```sh
mkdir /var/backups/pulserill/migrated
mv monitor.sqlite* /var/backups/pulserill/migrated/
mv pre-migration/schema-<old>-to-<new>.sqlite monitor.sqlite
rm -r pre-migration
```

Leave `.console-private/` where it is and start the old release. Keep neither file inside the data directory: every file there counts towards the storage budgets, a release that does not know `pre-migration/` counts that too and never deletes it, and a second database can be enough to stop ingest. Data received after the upgrade stays in the moved database; delete it once you no longer need it.

## Start-up time on a large database

Two kinds of start-up work can take minutes on a database of several GB, more with a cold page cache after a reboot:

- **A schema migration**, on the first start of a release with a new schema, with the copy made before it. Measured on a 5.8 GB database with 16 million spans (4 cores, local SSD), schema 13 took 15 s with a warm cache and 31 s with a cold one.
- **A full integrity check** (`PRAGMA quick_check`), only when the previous run did not stop cleanly (a crash, `kill -9`, power loss). A graceful stop (SIGTERM, `docker compose stop`, a normal reboot) records a clean shutdown, and the next start skips the check. The same 7 GB database took 76 s to check with a cold cache. The check runs before the collector accepts any data: after an unclean stop, a damaged database is refused unchanged, as before. After a clean stop the check is skipped, so damage that happened while the collector was stopped (a disk fault, a copied-in file) is found only by `node dist/src/operator.js check` or a backup verify. Run it at any other time with `node dist/src/operator.js check` while the collector is stopped; it only reads, and never migrates an older database.

Neither counts against the fixed 10 s for ordinary initialisation. They have their own limit, `HM_STORAGE_STARTUP_TIMEOUT_S` (default 3600 s; `PULSERILL_STORAGE_STARTUP_TIMEOUT_S` in the Compose `.env`), so a stuck start still fails. While they run, the public listener is up: `/healthz` answers 200 `starting`, `/readyz` answers 503 with `"phase":"migrating"` or `"checking"`, other requests get 503 `storage_starting`, and the log says what is happening (`migrating schema 12 -> 13; this can take a few minutes on a large database`), then every 15 s how long it has been running with the database and WAL sizes, and its duration when done. A migration commits in steps: the schema changes up to schema 12 together, the schema 12 summary backfill batch by batch, then the later schema changes together. Stopping or killing the collector during it, a failure, or reaching the limit rolls back only the step in progress; the finished steps are kept and the next start continues from them. A crash after the first step also makes the next start run the integrity check first. Under systemd, a start that reaches the limit exits and `Restart=on-failure` starts it again, which continues the migration (a single schema step that cannot finish within the limit starts over each time); raise the limit if the log shows it was still running.

## Docker Compose installations

Use `deploy/pulserill.sh` (details in [deploy/README.md](../deploy/README.md)):

| Task | Command |
| --- | --- |
| Back up | `./pulserill.sh backup` |
| Upgrade | `./pulserill.sh update pulserill:<new version>` |
| Undo the last upgrade (also an interrupted one) | `./pulserill.sh rollback` |
| Restore any backup | `./pulserill.sh restore backups/pulserill-backup-<time> [IMAGE]` |

`update` stops PulseRill, takes the backup with the release being replaced, checks that the new release can read it, switches the image and waits for health. While the new release reports a migration in progress (`/readyz` `starting`), `update` keeps waiting and logs every 30 s that it is still starting, up to `PULSERILL_STORAGE_STARTUP_TIMEOUT_S` plus a minute. If the new release fails, exits or restarts, or reports anything but `starting` before it is ready, it restores the backup with the old release automatically. Restores always go into a new volume; the previous volume is kept until you remove it. Always upgrade through `update`: changing `PULSERILL_IMAGE` by hand skips the pre-upgrade backup.

## Offline operator commands

These are what `pulserill.sh` runs, for installations without Docker (paths relative to the release directory, `/opt/pulserill` in [deployment](deployment.md); run them as the service account with its environment file). `backup` and `restore` need the collector stopped (they take the data directory's ownership lock and are refused while it runs). A command that cannot do its work prints one `ERROR:` line on stderr and exits 1; the collector does the same when it cannot start. Set `HM_DEBUG=1` to add the stack trace.

- `node dist/src/operator.js backup DIR` writes `DIR/pulserill-backup-<time>/`: a consistent copy of the database made with SQLite's online backup API through a read-only connection (committed WAL included, never migrated), the `.console-private` keys and `manifest.json` with the release version, schema versions and SHA-256 checksums. It appears under its final name only when complete and checked with SQLite's `integrity_check`. `DIR` must be outside the data directory.
- `node dist/src/operator.js backup DIR --copy-only`, then `node dist/src/operator.js complete COPY`, makes the same backup in two steps, for a routine backup with a shorter stop. The first writes `DIR/unverified-pulserill-backup-<time>/`, which `restore` refuses; start the collector as soon as it ends. The second checks that copy, writes the manifest and gives it its final name. If the check fails, the copy keeps its `unverified-` name and is not a backup. Before an upgrade use the single step, so that nothing changes until the backup is verified.
- `node dist/src/operator.js verify BACKUP` checks the manifest, every checksum, the schema version and the SQLite integrity without writing anything, so the backup may be on read-only storage.
- `node dist/src/operator.js test-alert` sends a test message to the [alert receiver](incident-runbook.md#where-alerts-go) with the settings and the path of a real alert, and prints whether it was accepted. It does not open the database, so the collector may run.
- `node dist/src/operator.js restore BACKUP` verifies, then restores into an **empty** data directory only. It never migrates; the next start of the release does.

Never copy just `monitor.sqlite` from a running installation, and never mix a backup with newer `-wal`/`-shm` files. For a systemd installation, follow the step-by-step [upgrade and rollback](deployment.md#upgrading-and-rolling-back-without-docker), which keeps the restored data directory at the path the unit may write.

## Backups contain secrets

A backup holds the Console's private keys; without them the Owner's MFA and the Console credentials are unusable, and with them anyone can impersonate the installation. Keep backups readable only by the service account and copy them off the host encrypted.

## After a crash

Keep the database, `-wal` and `-shm` files together and start one release normally: SQLite recovers committed transactions. If the database is damaged, leave it untouched for investigation and restore the newest verified backup into a new data directory. If `.console-private/secrets.json` is missing or damaged, restore a backup that has it. Without one, the Console's [recovery command](../console/docs/authentication.md#when-the-secret-file-is-lost) can create new keys, at the price of every user's MFA. Keys that belong to another database are not replaced: restore the matching ones.

## How this is tested

- `scripts/docker-qualification/run.sh`: install, backup, a schema-migrating update with every row checked across the migration, the old release refusing the migrated database, rollback, automatic rollback of a release that fails after migrating, tampered and out-of-space backups, a second owner refused, graceful stop.
- `scripts/docker-qualification/upgrade-from.sh OLD NEW`: installs the previous release, seeds metrics, events and traces, upgrades, and checks every row of every table is still present and unchanged (the collector's own counters may only grow); then rollback, a corrupted backup refused, a concurrent command refused, and an update killed halfway recovered with `rollback`.

`scripts/release-check.sh` runs both with `DOCKER_LIFECYCLE=1` and `UPGRADE_FROM=<previous image>`.
