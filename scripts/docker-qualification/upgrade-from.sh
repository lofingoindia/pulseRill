#!/usr/bin/env bash
# Upgrade from the previous release with its data, on an isolated Compose
# project using deploy/ as shipped:
#   install OLD with ./pulserill.sh install (fresh .env) -> seed data -> digest
#   every table -> ./pulserill.sh update NEW -> every pre-upgrade row is still
#   present and unchanged, metrics and events in SQLite or ClickHouse ->
#   ./pulserill.sh rollback -> OLD runs exactly the pre-upgrade rows again ->
#   quick_check ok. (data-digest.mjs: the collector's live counters must keep
#   their keys and never go down.) Seeds metrics,
#   events and traces; the image ID of the running container is checked, since
#   two releases can share a version label.
#
#   scripts/docker-qualification/upgrade-from.sh OLD_IMAGE NEW_IMAGE
# Needs ports 80/443 free and the 172.30.86.0/24 subnet unused.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
[ $# -eq 2 ] || { echo "usage: $0 OLD_IMAGE NEW_IMAGE" >&2; exit 2; }
OLD="$1" NEW="$2" RC="$1"
RESULTS="${RESULTS:-$REPO/.local/qualification/docker-upgrade.log}"
# shellcheck source=common.sh disable=SC2034 # RC is read by common.sh
source "$REPO/scripts/docker-qualification/common.sh"
version_of() { docker run --rm --entrypoint node "$1" /app/dist/src/operator.js version; }

say "OLD $OLD ($(docker image inspect "$OLD" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')) NEW $NEW ($(docker image inspect "$NEW" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')) project $ID"

# --- Install the old release from scratch: the installer writes .env ---
rm -f "$DEPLOY/.env"
INSTALL_ENV="COMPOSE_PROJECT_NAME=$ID PULSERILL_IMAGE=$OLD PULSERILL_DATA_VOLUME=$ID-data" INSTALL_ARGS="pulserill.localhost" install_and_enroll
# Everything below must stay inside this test's Compose project and volumes.
grep -qx "COMPOSE_PROJECT_NAME=$ID" "$DEPLOY/.env" || { say "ABORT: the installer did not write this test's project name"; rm -f "$DEPLOY/.env"; exit 1; }
check "installer wrote .env for the domain" grep -q "^PULSERILL_DOMAIN=pulserill.localhost$" "$DEPLOY/.env"
check ".env is private to its owner" bash -c "stat -c %a '$DEPLOY/.env' | grep -qx 600"
check "running version is the old release" equals "$(running_version)" "$(version_of "$OLD")"
check "running container is the old image" running_image_is "$OLD"
out="$(cd "$DEPLOY" && ./pulserill.sh install 2>&1)"; echo "$out" >> "$RESULTS"
check "install again is a no-op on an installed system" grep -q "Owner already exists" <<<"$out"

# --- Seed data, then digest every table ---
register_source "[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\",\"service\":\"api\",\"type\":\"api\",\"displayName\":\"Shop API\",\"metricNames\":[\"http.requests\",\"http.errors\",\"http.duration\",\"http.active\"],\"labels\":{},\"dependencies\":[],\"expectedCadenceSeconds\":60}]" \
  "{\"role\":\"ingest\",\"owner\":\"shop\",\"scopes\":[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\"}],\"service\":\"api\"}"
check "ingest 40 requests, 3 events and traces with the old release's SDK" rich_ingest 40
sleep 2
check "Console shows the 40 requests" expect_console 40
dc stop pulserill >/dev/null 2>&1
check "digest of every table before the upgrade" digest before.json
check "the seed holds metrics, events and traces" has_rows before.json rollups events spans

# The prior release had no ClickHouse service or passwords. Leave the
# operator's remaining Compose project and SQLite volume unchanged.
dc down --timeout 20 >/dev/null 2>&1
sed -i '/^HM_CLICKHOUSE_/d; /^COMPOSE_FILE=/d' "$DEPLOY/.env"
# --- Upgrade with the documented command ---
check "update to the new release" ops update "$NEW"
check "running version is the new release" equals "$(running_version)" "$(version_of "$NEW")"
check "running container is the new image" running_image_is "$NEW"
check "no second copy of the database in the volume" no_kept_copy
dc stop pulserill >/dev/null 2>&1
check "every pre-upgrade row is present and unchanged" digest after.json before.json
check "quick_check ok after the upgrade" quick_check
dc up -d --wait --wait-timeout 120 >/dev/null 2>&1
check "Owner, MFA and data work after the upgrade" expect_console 40
check "the old ingest credential works on the new release" ingest 5
sleep 2
check "Console shows post-upgrade data" expect_console 45

# --- Undo the upgrade with the rollback command ---
UPGRADED_VOLUME="$(env_value PULSERILL_DATA_VOLUME)"
check "rollback" ops rollback
check "rolled back to the old release" equals "$(running_version)" "$(version_of "$OLD")"
check "running container is the old image again" running_image_is "$OLD"
dc stop pulserill >/dev/null 2>&1
check "restored rows are the pre-upgrade rows" digest rolledback.json before.json
check "quick_check ok on the restored volume" quick_check
dc up -d --wait --wait-timeout 120 >/dev/null 2>&1
check "rolled-back installation has the pre-upgrade data" expect_console 40
check "the upgraded volume is kept" docker volume inspect "$UPGRADED_VOLUME"
check "rollback information is cleared" bash -c "[ -z \"\$(sed -n 's/^PULSERILL_ROLLBACK_BACKUP=//p' '$DEPLOY/.env')\" ]"
out="$(ops rollback 2>&1)"; code=$?; echo "$out" >> "$RESULTS"
check "a second rollback is refused" bash -c "[ $code -ne 0 ] && grep -q 'no update to roll back' <<<\"\$1\"" _ "$out"

# --- Adversarial: concurrent commands, a corrupt backup, an interrupted update ---
(cd "$DEPLOY" && exec 9>.pulserill.lock && flock 9 && exec sleep 30) & holder=$!
sleep 1
out="$(ops backup 2>&1)"; code=$?; echo "$out" >> "$RESULTS"
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
check "a second changing command is refused while one runs" bash -c "[ $code -ne 0 ] && grep -q 'another ./pulserill.sh command is running' <<<\"\$1\"" _ "$out"

LATEST="$(find "$DEPLOY/backups" -maxdepth 1 -name 'pulserill-backup-*' | sort | tail -1)"
docker run --rm -v "$DEPLOY/backups:/b" --user 0 --entrypoint sh "$OLD" -c \
  "cp -a '/b/$(basename "$LATEST")' /b/corrupt && printf 'XXXXXXXX' | dd of=/b/corrupt/monitor.sqlite bs=1 seek=8192 conv=notrunc 2>/dev/null"
VOL="$(env_value PULSERILL_DATA_VOLUME)"
out="$(ops restore "$DEPLOY/backups/corrupt" 2>&1)"; code=$?; echo "$out" >> "$RESULTS"
check "a backup with a corrupted database is refused" bash -c "[ $code -ne 0 ] && grep -q 'checksum' <<<\"\$1\"" _ "$out"
check "the installation is unchanged after the refused restore" equals "$(env_value PULSERILL_DATA_VOLUME)" "$VOL"
check "and still serves its data" expect_console 40

# Kill a whole update (as a lost SSH session would) before it switched images,
# right after an update that succeeded: the configured image is unchanged and
# the earlier update's rollback is gone, so rollback can never restore that
# older backup over newer data.
# The first upgrade's volume contains later rollup versions. Start with a
# fresh history target for the SQLite-only state restored by the old release.
printf '\nPULSERILL_CLICKHOUSE_VOLUME=%s-reupgrade\n' "$ID" >> "$DEPLOY/.env"
check "an update that succeeds" ops update "$NEW"
PRE="$(env_value PULSERILL_ROLLBACK_BACKUP)"
check "records its rollback" test -n "$PRE"
setsid bash -c "cd '$DEPLOY' && exec ./pulserill.sh update '$OLD'" >>"$RESULTS" 2>&1 & upd=$!
for _ in $(seq 1 240); do [ -z "$(dc ps -q --status running pulserill)" ] && break; sleep 0.25; done
kill -9 -- "-$upd" 2>/dev/null; wait "$upd" 2>/dev/null
# An operator container started by the killed command finishes on its own.
for _ in $(seq 1 120); do [ -z "$(docker ps -q --filter "label=com.docker.compose.project=$ID" --filter label=com.docker.compose.oneoff=True)" ] && break; sleep 0.5; done
check "a next update killed before the switch leaves the image configured" equals "$(env_value PULSERILL_IMAGE)" "$NEW"
check "and has cleared the earlier update's rollback" test -z "$(env_value PULSERILL_ROLLBACK_BACKUP)"
out="$(ops rollback 2>&1)"; code=$?; echo "$out" >> "$RESULTS"
check "rollback then says there is nothing to undo and how to start" bash -c "[ $code -ne 0 ] && grep -q 'docker compose up -d' <<<\"\$1\"" _ "$out"
check "docker compose up -d starts the unchanged installation" dc up -d --wait --wait-timeout 120
check "running container is still the configured image" running_image_is "$NEW"
check "with its data" expect_console 40
# Back to the old release (its pre-update backup) for the next case.
check "restore the earlier pre-update backup with the old release" ops restore "$PRE" "$OLD"
check "running container is the old image" running_image_is "$OLD"

# Kill the whole update after it switched images.
setsid bash -c "cd '$DEPLOY' && exec ./pulserill.sh update '$NEW'" >>"$RESULTS" 2>&1 & upd=$!
for _ in $(seq 1 240); do [ "$(env_value PULSERILL_IMAGE)" = "$NEW" ] && break; sleep 0.5; done
kill -9 -- "-$upd" 2>/dev/null; wait "$upd" 2>/dev/null
check "the update was interrupted after switching the image" equals "$(env_value PULSERILL_IMAGE)" "$NEW"
# Depending on the moment, Compose leaves the old and the new container behind.
# Make sure of it: a second container with the service's labels.
if [ "$(dc ps -aq pulserill | wc -l)" -eq 1 ]; then
  one="$(dc ps -aq pulserill)" labels=()
  while IFS= read -r label; do labels+=(--label "$label"); done < <(docker inspect "$one" \
    -f '{{range $k, $v := .Config.Labels}}{{$k}}={{$v}}{{"\n"}}{{end}}' | grep '^com\.docker\.compose')
  docker create --name "${one:0:12}_$ID-pulserill-1" "${labels[@]}" \
    --label "com.docker.compose.replace=$ID-pulserill-1" --entrypoint sleep "$NEW" 600 >/dev/null
fi
check "two containers of the service are left" test "$(dc ps -aq pulserill | wc -l)" -eq 2
check "rollback recovers the interrupted update" ops rollback
check "the old release runs again" running_image_is "$OLD"
check "with the pre-update data" expect_console 40
dc stop pulserill >/dev/null 2>&1
check "quick_check ok after recovering the interrupted update" quick_check

say "RESULT pass=$pass fail=$fail install=${INSTALL_SECONDS}s"
[ "$fail" -eq 0 ]
