#!/usr/bin/env bash
# A disposable Compose project with the old release and actual old installer.
# Use the .mjs wrapper to capture results, enforce a deadline and own cleanup.
set -euo pipefail
[[ "${PULSERILL_QA_DISPOSABLE:-}" == 1 && -n "${PULSERILL_QA_TOKEN:-}" ]] || exit 2
RC="${PULSERILL_QA_OLD_IMAGE:?}" NEW="${PULSERILL_QA_NEW_IMAGE:?}"
docker image inspect "$RC" "$NEW" >/dev/null
# shellcheck source=docker-qualification/common.sh
source scripts/docker-qualification/common.sh
for file in compose.yaml pulserill.sh Caddyfile .env.example; do
  git show "5b03317:deploy/$file" > "$DEPLOY/$file"
done
rm -f "$DEPLOY/.env"
# An operator customization must survive both rollback and upgrade.
echo '# installation customization' >> "$DEPLOY/compose.yaml"
cp "$DEPLOY/compose.yaml" "$WORK/original"
INSTALL_ENV="COMPOSE_PROJECT_NAME=$ID PULSERILL_IMAGE=$RC PULSERILL_DATA_VOLUME=$ID-data" INSTALL_ARGS="pulserill.localhost" install_and_enroll
grep -qx "COMPOSE_PROJECT_NAME=$ID" "$DEPLOY/.env" || exit 1
register_source "[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\",\"service\":\"api\",\"type\":\"api\",\"displayName\":\"Shop API\",\"metricNames\":[\"http.requests\",\"http.errors\",\"http.duration\",\"http.active\"],\"labels\":{},\"dependencies\":[],\"expectedCadenceSeconds\":60}]" \
  "{\"role\":\"ingest\",\"owner\":\"shop\",\"scopes\":[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\"}],\"service\":\"api\"}"
check "old release receives traces, metrics and events" rich_ingest 40
check "old data visible with MFA" expect_console 40
dc stop pulserill >/dev/null
check "seed digest" digest before.json
check "old traces exist" has_rows before.json rollups events spans
dc up -d --wait --wait-timeout 120 >/dev/null
expect_refusal() { ! ops update "$NEW"; }
check "old installer update fails without ClickHouse" expect_refusal
check "automatic rollback uses the old image" running_image_is "$RC"
# Compare before signing in: a login changes the Owner's row.
dc stop pulserill >/dev/null
check "automatic rollback kept every row" digest rolledback.json before.json
dc up -d --wait --wait-timeout 120 >/dev/null
check "automatic rollback retained the data" expect_console 40
dc stop pulserill >/dev/null
check "digest before the upgrade" digest before.json
dc up -d --wait --wait-timeout 120 >/dev/null
cp "$REPO/deploy/pulserill.sh" "$DEPLOY/"
check "upgraded installer provisions private ClickHouse" ops update "$NEW"
check "new image running" running_image_is "$NEW"
check "custom Compose unchanged" cmp "$WORK/original" "$DEPLOY/compose.yaml"
check "password file remains private" equals "$(stat -c %a "$DEPLOY/.env")" 600
check "no published ClickHouse ports" equals "$(docker port "$(dc ps -q clickhouse)")" ""
count_spans() { dc exec -T clickhouse clickhouse-client --query "SELECT count() FROM pulserill.spans"; }
check "no old traces migrated" equals "$(count_spans)" 0
check "new release accepts old credential" rich_ingest 5
check "new traces reach ClickHouse" test "$(count_spans)" -gt 0
check "verified SQLite backup under the new release" ops backup
if [[ -n "${PULSERILL_QA_S3_PREFIX:-}" ]]; then
  [[ "$PULSERILL_QA_S3_PREFIX" =~ ^https://[a-zA-Z0-9.:-]+(/[a-zA-Z0-9._-]+)*$ ]] || exit 2
  # The restore clears rollback. Save its metadata to exercise it afterwards.
  cp "$DEPLOY/.env" "$WORK/upgraded.env"
  printf '\nPULSERILL_CLICKHOUSE_BACKUP_S3=%s/%s\n' "$PULSERILL_QA_S3_PREFIX" "$ID" >> "$DEPLOY/.env"
  check "full S3 backup" ops backup
  latest() { find "$DEPLOY/backups" -maxdepth 1 -name 'pulserill-backup-*' | sort | tail -1; }
  printf 'PULSERILL_CLICKHOUSE_BACKUP_BASE=%s\n' "$(basename "$(latest)")" >> "$DEPLOY/.env"
  check "more telemetry" rich_ingest 5
  expected="$(count_spans)"
  check "incremental S3 backup" ops backup
  check "empty volume restore from incremental backup" ops restore "$(latest)" --clickhouse
  check "restored ClickHouse count" equals "$(count_spans)" "$expected"
  dc stop pulserill >/dev/null
  cp "$WORK/upgraded.env" "$DEPLOY/.env"
  dc up -d --wait --wait-timeout 180 >/dev/null
fi
check "manual rollback" ops rollback
check "old image running" running_image_is "$RC"
check "old Compose unchanged" cmp "$WORK/original" "$DEPLOY/compose.yaml"
dc stop pulserill >/dev/null
check "old SQLite integrity" quick_check
check "old spans still present" digest restored.json before.json
dc up -d --wait --wait-timeout 120 >/dev/null
check "old control credentials and data still work" expect_console 40
[[ $fail == 0 ]]
