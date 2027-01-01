#!/usr/bin/env bash
# Docker lifecycle qualification of a release candidate, on an isolated Compose
# project: install, bootstrap, MFA, sources, ingest through Caddy/HTTPS,
# backup, a schema-migrating update, rollback, automatic rollback of a broken
# release, persistence and failure handling. Uses deploy/ exactly as shipped.
#
#   scripts/docker-qualification/run.sh [RC_IMAGE]
# Prerequisites: the RC image, plus the test-only derived images:
#   docker build -f scripts/docker-qualification/next-release.Dockerfile --build-arg BASE=$RC --target next   -t $RC-next   scripts/docker-qualification
#   docker build -f scripts/docker-qualification/next-release.Dockerfile --build-arg BASE=$RC --target broken -t $RC-broken scripts/docker-qualification
# Needs ports 80/443 free and the 172.30.86.0/24 subnet unused. Root is needed
# only for the out-of-space check (a small tmpfs mount).
set -uo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
RC="${1:-pulserill:$(node -p "require('$REPO/package.json').version")}"
NEXT="$RC-next" BROKEN="$RC-broken"
RESULTS="${RESULTS:-$REPO/.local/qualification/docker-lifecycle.log}"
# shellcheck source=common.sh
source "$REPO/scripts/docker-qualification/common.sh"
# Schema versions: the RC's newest migration, and one more for the derived next release.
latest_migration() { docker run --rm --entrypoint node "$1" --input-type=module -e "import { migrations } from '/app/dist/src/migrations.js'; console.log(Math.max(...migrations.map((m) => m.version)))"; }
OLD_SCHEMA="$(latest_migration "$RC")" NEW_SCHEMA="$(latest_migration "$NEXT")"
schema() { dc exec -T pulserill node -e "const D=require('/app/node_modules/better-sqlite3');const d=new D('/data/monitor.sqlite',{readonly:true});console.log(d.pragma('user_version',{simple:true}))"; }

say "RC $RC ($(docker image inspect "$RC" --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}')) project $ID"

# --- Fresh install exactly as deploy/README.md describes, and a source registered offline ---
install_and_enroll
check "running version is the RC" equals "$(running_version)" "$(docker run --rm --entrypoint node "$RC" /app/dist/src/operator.js version)"
register_source "[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\",\"service\":\"api\",\"type\":\"api\",\"displayName\":\"Shop API\",\"metricNames\":[\"http.requests\",\"http.errors\",\"http.duration\",\"http.active\"],\"labels\":{},\"dependencies\":[],\"expectedCadenceSeconds\":60}]" \
  "{\"role\":\"ingest\",\"owner\":\"shop\",\"scopes\":[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\"}],\"service\":\"api\"}"
check "ingest 25 requests, events and traces through Caddy with the SDK" rich_ingest 25
total=25
sleep 2
check "Console shows the 25 requests" expect_console $total

for service in pulserill caddy; do
  check "the $service container's logs are bounded" bash -c "docker inspect -f '{{.HostConfig.LogConfig.Type}} {{index .HostConfig.LogConfig.Config \"max-size\"}} {{index .HostConfig.LogConfig.Config \"max-file\"}}' \"\$1\" | grep -Eqx 'local [0-9]+m [0-9]+'" _ "$(dc ps -q "$service")"
done

# --- Caddy: compressed responses, request bodies up to the collector's own limit ---
curl_caddy() { curl -s --resolve pulserill.localhost:443:127.0.0.1 --cacert "$STATE/caddy-root.crt" "$@"; }
encoded() { # encoded ACCEPT_ENCODING PATH EXPECTED_ENCODING
  curl_caddy -H "Accept-Encoding: $1" -o /dev/null -D - "https://pulserill.localhost$2" | tr -d '\r' | grep -qix "content-encoding: $3"
}
post_body() { # post_body BYTES -> "<status> <content type>" of an ingest POST of that size
  head -c "$1" /dev/zero | tr '\0' ' ' | curl_caddy -o /dev/null -w '%{http_code} %{content_type}' -X POST \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @- https://pulserill.localhost/v1/ingest/traces
}
ASSET="$(curl_caddy https://pulserill.localhost/ | grep -o '/assets/[^"]*\.js' | head -1)"
say "Console script $ASSET: $(curl_caddy -o /dev/null -w '%{size_download}' "https://pulserill.localhost$ASSET") B raw, $(curl_caddy -H 'Accept-Encoding: gzip' -o /dev/null -w '%{size_download}' "https://pulserill.localhost$ASSET") B gzip"
check "the Console page names its script" test -n "$ASSET"
check "Console JavaScript is served gzip-compressed" encoded "gzip" "$ASSET" gzip
check "and zstd-compressed when the client prefers zstd" encoded "zstd, gzip" "$ASSET" zstd
check "and uncompressed to a client that asks for none" bash -c "! curl -s --resolve pulserill.localhost:443:127.0.0.1 --cacert '$STATE/caddy-root.crt' -D - -o /dev/null 'https://pulserill.localhost$ASSET' | grep -qi '^content-encoding'"
check "a 1,040,000-byte trace body reaches the collector (JSON answer)" bash -c "grep -q '^400 application/json' <<<\"\$1\"" _ "$(post_body 1040000)"
check "a 2 MB trace body gets the collector's JSON 413" bash -c "grep -q '^413 application/json' <<<\"\$1\"" _ "$(post_body 2000000)"
check "a 5 MB body is stopped at Caddy (413 without the collector's JSON)" bash -c "grep -qx '413 ' <<<\"\$1\"" _ "$(post_body 5000000)"

# --- Backup, then a real schema-migrating update ---
dc stop pulserill >/dev/null 2>&1
check "digest of every table at the RC schema ($OLD_SCHEMA)" digest old-schema.json
check "the digest has the metrics and events" has_rows old-schema.json rollups events "clickhouse spans" "clickhouse trace_index" "clickhouse service_minute"
check "ClickHouse stores the traces" test "$(dc exec -T clickhouse clickhouse-client --query 'SELECT count() FROM pulserill.spans')" -gt 0
cp -p "$DEPLOY/.env" "$WORK/env.plain"
# Every form of a line Compose accepts names the same image and volume.
for form in 's/^(PULSERILL_(IMAGE|DATA_VOLUME)=.*)/\1 # pinned/' 's/^(PULSERILL_(IMAGE|DATA_VOLUME))=/ \1 = /' \
  's/^(PULSERILL_(IMAGE|DATA_VOLUME))=/\1: /' 's/^(PULSERILL_(IMAGE|DATA_VOLUME))=(.*)/export \1="\3"/' \
  "s/^PULSERILL_DATA_VOLUME=.*/PULSERILL_DATA_VOLUME=\${COMPOSE_PROJECT_NAME}-data/"; do
  sed -E "$form" "$WORK/env.plain" > "$DEPLOY/.env"
  out="$(ops status 2>&1)"
  check "status reads .env like Compose after $form" grep -q "image $RC (.*, volume $ID-data\$" <<<"$out"
done
sed -E 's/^(PULSERILL_(IMAGE|DATA_VOLUME))=/export \1 = /' "$WORK/env.plain" > "$DEPLOY/.env"
check "backup (stop, copy, start, verify) with such a .env" ops backup --clickhouse
cp -p "$WORK/env.plain" "$DEPLOY/.env"
BK1="$(ls -d "$DEPLOY"/backups/pulserill-backup-* | tail -1)"
check "and an archive of ClickHouse beside it" test -s "$DEPLOY/clickhouse-backups/$(basename "$BK1").tar"
check "backup holds database, keys and manifest" bash -c "docker run --rm -v '$DEPLOY/backups:/b:ro' --user 1000 --entrypoint sh '$RC' -c 'ls -la /b/$(basename "$BK1") /b/$(basename "$BK1")/.console-private && test -f /b/$(basename "$BK1")/manifest.json && test -f /b/$(basename "$BK1")/.console-private/secrets.json'"
check "backups/ belongs to uid 1000, listable only by the operator's group" bash -c "stat -c '%u %g %a' '$DEPLOY/backups' | grep -qx \"1000 \$(stat -c %g '$DEPLOY') 750\""
check "backup is readable by no other host user" bash -c "stat -c '%a' '$BK1' | grep -qx 700"
# Compose prefers exported variables over .env; leftover ones must not make a
# command run (and report success on) something else.
leftover() { PULSERILL_IMAGE="$RC" PULSERILL_DATA_VOLUME="$ID-data" PULSERILL_DOMAIN=wrong.example COMPOSE_PROJECT_NAME="$ID-other" COMPOSE_FILE=/nonexistent ops "$@"; }
check "update to the next release (schema $NEW_SCHEMA), with leftover shell variables" leftover update "$NEXT"
check "running container is the next image" running_image_is "$NEXT"
check "a token exported in the shell is never printed" bash -c '! PULSERILL_TOKEN=leaked-token "$1/pulserill.sh" status 2>&1 | grep leaked-token' _ "$DEPLOY"
check "running version is the next release" equals "$(running_version)" "$(docker run --rm --entrypoint node "$NEXT" /app/dist/src/operator.js version)"
check "next release migrated one schema step" bash -c "[ $NEW_SCHEMA -eq $((OLD_SCHEMA+1)) ] && [ \"\$1\" = $NEW_SCHEMA ]" _ "$(schema)"
check "update leaves no second copy of the database in the volume, its backup is enough" no_kept_copy
check "and .env does not switch that copy off for later upgrades" bash -c "! grep -q PRE_MIGRATION '$DEPLOY/.env'"
dc stop pulserill >/dev/null 2>&1
check "every pre-migration row survives the migration unchanged" digest new-schema.json old-schema.json exact
dc up -d --wait --wait-timeout 120 >/dev/null 2>&1
check "Owner password, MFA, data and SSE survive the update" expect_console $total
check "existing ingest credential works after the update" ingest 5
total=$((total+5)); sleep 2
check "Console shows post-update data" expect_console $total
PRE_UPDATE_VOLUME="$(env_value PULSERILL_DATA_VOLUME)"

# --- An older release refuses the migrated volume without changing it ---
dc stop pulserill >/dev/null 2>&1
out="$(cd "$DEPLOY" && PULSERILL_IMAGE="$RC" timeout 60 docker compose run --rm --no-deps -T pulserill 2>&1)"
echo "$out" >> "$RESULTS"
check "old release refuses the newer schema" grep -q "Database schema is newer than this collector" <<<"$out"
dc up -d --wait --wait-timeout 120 >/dev/null 2>&1
check "migrated volume still at the new schema after the refusal" equals "$(schema)" "$NEW_SCHEMA"

# --- Rollback: the pre-update backup with the old release, in a new volume ---
check "rollback restore of the pre-update backup with the RC, with leftover shell variables" leftover restore "$BK1" "$RC" --clickhouse
check "the running container uses the restored volume" bash -c "docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' \"\$1\" | grep -q -- '-data-restored-'" _ "$(dc ps -q pulserill)"
check "rolled back to the RC" equals "$(running_version)" "$(docker run --rm --entrypoint node "$RC" /app/dist/src/operator.js version)"
check "rolled-back schema is the RC schema" equals "$(schema)" "$OLD_SCHEMA"
dc stop pulserill >/dev/null 2>&1
check "every pre-update row is back after the rollback" digest rolledback.json old-schema.json exact
dc up -d --wait --wait-timeout 120 >/dev/null 2>&1
check "rolled-back data is exactly the pre-update backup" expect_console 25
check "the migrated volume is kept" docker volume inspect "$PRE_UPDATE_VOLUME"
total=25

# --- Changing only the image tag by hand makes no backup, so the collector keeps a copy ---
cp -p "$DEPLOY/.env" "$WORK/env.plain"
sed -i "s|^PULSERILL_IMAGE=.*|PULSERILL_IMAGE=$NEXT|" "$DEPLOY/.env"
check "a hand-changed image migrates" dc up -d --wait --wait-timeout 120
check "and keeps a copy of the database in the volume" kept_copy
cp -p "$WORK/env.plain" "$DEPLOY/.env"
check "back to the RC from the backup" ops restore "$BK1" "$RC" --clickhouse

# --- A broken release: the update rolls back by itself ---
check "ingest before the broken update" ingest 3
total=$((total+3)); sleep 2
VOL_BEFORE_BROKEN="$(env_value PULSERILL_DATA_VOLUME)"
# Run from the parent directory by a relative path: the nested restore of the
# automatic rollback must still find the script.
out="$(cd "$WORK" && ./deploy/pulserill.sh update "$BROKEN" 2>&1)"; code=$?
echo "$out" >> "$RESULTS"
check "broken update exits non-zero" test "$code" -ne 0
check "broken update reports the automatic rollback" grep -q "rolling back" <<<"$out"
check "after automatic rollback the RC runs" equals "$(running_version)" "$(docker run --rm --entrypoint node "$RC" /app/dist/src/operator.js version)"
check "after automatic rollback .env names the RC" equals "$(env_value PULSERILL_IMAGE)" "$RC"
check "automatic rollback uses a new volume" bash -c "[ '$(env_value PULSERILL_DATA_VOLUME)' != '$VOL_BEFORE_BROKEN' ]"
check "no data lost by the failed update" expect_console $total
check "the failed release's volume is kept" docker volume inspect "$VOL_BEFORE_BROKEN"

# --- Failure handling ---
cp -a "$(ls -d "$DEPLOY"/backups/pulserill-backup-* | tail -1)" "$DEPLOY/backups/tampered"
docker run --rm -v "$DEPLOY/backups:/b" --user 0 --entrypoint sh "$RC" -c 'echo x >> /b/tampered/.console-private/secrets.json'
VOL="$(env_value PULSERILL_DATA_VOLUME)"
out="$(ops restore "$DEPLOY/backups/tampered" 2>&1)"; code=$?
echo "$out" >> "$RESULTS"
check "tampered backup is refused" bash -c "[ $code -ne 0 ] && grep -q 'checksum' <<<\"\$1\"" _ "$out"
check "installation keeps running after the refused restore" equals "$(env_value PULSERILL_DATA_VOLUME)" "$VOL"
check "and still serves its data" expect_console $total
# A restore that switches .env but never becomes healthy puts everything back.
cp -p "$DEPLOY/.env" "$WORK/env.before"
out="$(ops restore "$BK1" "$BROKEN" 2>&1)"; code=$?
echo "$out" >> "$RESULTS"
check "an unhealthy restore fails and says it switched back" bash -c "[ $code -ne 0 ] && grep -q 'switched back to volume' <<<\"\$1\"" _ "$out"
check "and leaves .env exactly as it was" cmp "$DEPLOY/.env" "$WORK/env.before"
check "the previous installation runs again with its data" expect_console $total

# A volume kept from an earlier restore in the same second is never reused or
# removed: a fake `date` names that volume first, then tells the real time.
KEPT="${ID}-data-restored-20200101T000000Z"
docker volume create "$KEPT" >/dev/null
docker run --rm -v "$KEPT:/v" --user 0 --entrypoint sh "$RC" -c 'echo kept > /v/marker'
mkdir -p "$WORK/bin"
cat > "$WORK/bin/date" <<EOF
#!/bin/sh
[ -e "$WORK/date-used" ] || { touch "$WORK/date-used"; echo 20200101T000000Z; exit 0; }
exec $(command -v date) "\$@"
EOF
chmod +x "$WORK/bin/date"
out="$(PATH="$WORK/bin:$PATH" ops restore "$DEPLOY/backups/tampered" 2>&1)"; code=$?
echo "$out" >> "$RESULTS"
check "a refused restore whose volume name is taken picks another" bash -c "[ $code -ne 0 ] && [ -e '$WORK/date-used' ] && ! grep -q '$KEPT' <<<\"\$1\"" _ "$out"
check "and leaves the earlier volume and its content" docker run --rm -v "$KEPT:/v" --user 0 --entrypoint grep "$RC" -qx kept /v/marker

# Disaster recovery as deploy/README.md describes it: the stack is down, a
# backup is copied in by another user (root-owned, private), restore without install.
docker run --rm -v "$DEPLOY/backups:/b" --user 0 --entrypoint sh "$RC" -c \
  "cp -a '/b/$(basename "$BK1")' /b/copied-in && chown -R 0:0 /b/copied-in && chmod -R go-rwx /b/copied-in"
docker run --rm -v "$DEPLOY/clickhouse-backups:/b" --user 0 --entrypoint sh "$RC" -c \
  "cp '/b/$(basename "$BK1").tar' /b/copied-in.tar && chown 0:0 /b/copied-in.tar && chmod 600 /b/copied-in.tar"
# "New host": the stack is down, .env names a volume that does not exist here,
# backups/ is a symlink to another disk and the script runs through a symlink.
dc down --timeout 20 >/dev/null 2>&1
mkdir -p "$WORK/other-disk" && mv "$DEPLOY/backups" "$WORK/other-disk/backups" && ln -s "$WORK/other-disk/backups" "$DEPLOY/backups"
ln -s "$DEPLOY" "$WORK/deploy-link"
sed -i "s/^PULSERILL_DATA_VOLUME=.*/PULSERILL_DATA_VOLUME=$ID-newhost/; /^PULSERILL_CLICKHOUSE_VOLUME=/d" "$DEPLOY/.env"
printf '\nPULSERILL_CLICKHOUSE_VOLUME=%s-newhost-clickhouse\n' "$ID" >> "$DEPLOY/.env"
out="$(cd "$WORK/deploy-link" && ./pulserill.sh restore backups/copied-in "$BROKEN" 2>&1)"; code=$?
echo "$out" >> "$RESULTS"
check "on a new host an unhealthy restore stops instead of starting an empty installation" bash -c "[ $code -ne 0 ] && grep -q 'PulseRill is stopped' <<<\"\$1\"" _ "$out"
check "and creates no empty volume" bash -c "! docker volume inspect '$ID-newhost' >/dev/null 2>&1"
# From another directory: a relative backup path is the caller's, not the script's.
out="$(cd "$WORK" && ./deploy-link/pulserill.sh restore deploy/backups/copied-in --clickhouse 2>&1)"; code=$?
echo "$out" >> "$RESULTS"
check "a backup copied in as root restores on the new host, by a path relative to the caller" test "$code" -eq 0
check "and no kept volume is claimed where there was none" bash -c "! grep -q 'is kept' <<<\"\$1\"" _ "$out"
check "with the backup's data" expect_console 25
total=25
# What the README's cron line leaves after a lost host: a backup without ClickHouse.
sed -i "s/^PULSERILL_CLICKHOUSE_VOLUME=.*/PULSERILL_CLICKHOUSE_VOLUME=$ID-empty-clickhouse/" "$DEPLOY/.env"
check "a backup without ClickHouse restores beside an empty one" ops restore backups/copied-in
check "and has the metrics that SQLite held" expect_console $total

# Every command as a host user that is neither root nor uid 1000.
if [ "$(id -u)" = 0 ] && command -v setpriv >/dev/null; then
  OP_UID=1501 DOCKER_GID="$(stat -c %g /var/run/docker.sock)"
  chmod 711 "$WORK"; mkdir -p "$WORK/home"; chown -R "$OP_UID:$OP_UID" "$DEPLOY" "$WORK/home"
  as_op() { (cd "$DEPLOY" && setpriv --reuid="$OP_UID" --regid="$OP_UID" --groups="$DOCKER_GID" env HOME="$WORK/home" "$@"); }
  check "uid $OP_UID runs the README's cron backup line" as_op bash -c './pulserill.sh backup >> backup.log 2>&1'
  NB="$(as_op bash -c 'ls -d backups/pulserill-backup-* | tail -1')"
  check "uid $OP_UID can list backups/ but not read inside a backup" as_op bash -c "ls backups >/dev/null && ! ls '$NB' >/dev/null 2>&1"
  check "uid $OP_UID restores that backup" as_op ./pulserill.sh restore "$NB"
  check "with its data" expect_console $total
else say "SKIP non-root operator (needs root and setpriv to switch user)"; fi

out="$(cd "$DEPLOY" && docker compose run --rm --no-deps -T -v "$DEPLOY/backups:/backups" pulserill node /app/dist/src/operator.js backup /backups 2>&1)"
echo "$out" >> "$RESULTS"
check "backup is refused while PulseRill runs" grep -q "Another collector owns" <<<"$out"
out="$(cd "$DEPLOY" && timeout 60 docker compose run --rm --no-deps -T pulserill node dist-server/console/server/main.js 2>&1)"
echo "$out" | tail -3 >> "$RESULTS"
check "a second server on the same volume is refused" grep -q "Another collector owns" <<<"$out"
if [ "$(id -u)" = 0 ]; then
  rm -rf "$DEPLOY/backups.full"; mv "$DEPLOY/backups" "$DEPLOY/backups.full"; mkdir "$DEPLOY/backups"
  mount -t tmpfs -o size=96k tmpfs "$DEPLOY/backups"
  out="$(ops backup 2>&1)"; code=$?
  echo "$out" >> "$RESULTS"
  check "backup to a full disk fails" test "$code" -ne 0
  check "a failed backup leaves no partial backup" bash -c "! ls -A '$DEPLOY/backups' | grep -q ."
  check "a failed backup starts PulseRill again" within 60 healthy
  check "installation works after the failed backup" expect_console $total
  umount "$DEPLOY/backups"; rmdir "$DEPLOY/backups"; mv "$DEPLOY/backups.full" "$DEPLOY/backups"
else say "SKIP out-of-space backup (needs root for a tmpfs mount)"; fi

# --- Persistence and graceful stop ---
check "down/up keeps everything" bash -c "cd '$DEPLOY' && docker compose down --timeout 20 && docker compose up -d --wait --wait-timeout 120"
check "data after down/up" expect_console $total
start=$(date +%s%N); dc stop pulserill >/dev/null 2>&1; stop_ms=$(( ($(date +%s%N)-start)/1000000 ))
code="$(docker inspect "$(dc ps -aq pulserill)" --format '{{.State.ExitCode}}')"
say "graceful stop ${stop_ms} ms, exit code $code"
check "graceful stop exits 0 within the 15 s grace period" bash -c "[ '$code' = 0 ] && [ $stop_ms -lt 15000 ]"
out="$(cd "$DEPLOY" && docker compose run --rm --no-deps -T pulserill node /app/dist/src/operator.js check)"
echo "$out" >> "$RESULTS"
check "integrity after the lifecycle" grep -q '"quick_check":"ok"' <<<"$out"

say "RESULT pass=$pass fail=$fail"
[ "$fail" -eq 0 ]
