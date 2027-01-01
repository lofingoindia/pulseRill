#!/usr/bin/env bash
# PulseRill operations for the Docker Compose deployment in this directory.
#
#   ./pulserill.sh install [DOMAIN]    first install: write .env, get the image,
#                                      create the Owner (interactive), start
#   ./pulserill.sh status              versions, volume, health
#   ./pulserill.sh backup [--clickhouse]
#                                      stop, copy to ./backups, start again, then
#                                      verify the copy while PulseRill runs;
#                                      --clickhouse also backs up traces,
#                                      metrics and events
#   ./pulserill.sh update IMAGE        back up, switch to IMAGE, verify; on failure
#                                      restore the backup and the old image
#                                      ("upgrade" is the same command)
#   ./pulserill.sh rollback            undo the last update: restore its backup
#                                      with the previous image (new volume)
#   ./pulserill.sh restore BACKUP [IMAGE] [--clickhouse]
#                                      restore a backup into a NEW volume and run
#                                      it (default: the current image), with
#                                      its ClickHouse backup if asked
#
# Backups contain the database and the Console's private keys. Copy them off
# this host (encrypted) after every backup.
set -euo pipefail
# A relative backup path is relative to the caller's directory, not to this one.
restore_src=""; if [ "${1:-}" = restore ] && [ -n "${2:-}" ]; then restore_src="$(realpath -m -- "$2")"; fi # works without read access to the backup itself
cd -P "$(dirname "$0")" # physical path: backup paths are compared after realpath
SELF="$PWD/$(basename "$0")" # nested calls work from any directory
BACKUPS="$(realpath -m -- "$PWD/backups")" # may be a symlink to another disk
compose() { docker compose "$@"; }
log() { printf '[pulserill] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

require_env() { [ -f .env ] || die "no .env here; run ./pulserill.sh install first"; }
# The settings this script needs, read from FILE by Compose itself, so both
# always agree on what a line means. One KEY=value line each.
read_env() { # read_env FILE
  local key
  { echo "services:"
    for key in PULSERILL_IMAGE PULSERILL_DATA_VOLUME PULSERILL_DOMAIN PULSERILL_STORAGE_STARTUP_TIMEOUT_S \
      PULSERILL_ROLLBACK_IMAGE PULSERILL_ROLLBACK_BACKUP COMPOSE_FILE PULSERILL_CLICKHOUSE_VOLUME; do
      printf '  %s: {image: "%s=${%s-}"}\n' "$key" "$key" "$key"
    done
    echo '  managed: {image: "MANAGED=${HM_CLICKHOUSE_URL:+yes}"}'
    echo '  snapshot: {image: "SNAPSHOT=${PULSERILL_CLICKHOUSE_BACKUP_S3:+yes}"}'
  } | docker compose --project-name pulserill-settings --env-file "$1" -f - config --images 2>/dev/null
}
settings_text=""
config_file=.env
load_env() { settings_text="$(read_env .env)" || die "Docker Compose cannot read .env"; }
env_value() { sed -n "s/^$1=//p" <<<"$settings_text"; }
# .env.previous: the configuration before the last change by this script. A
# restore that does not become healthy puts it back.
remember_env() { cp -p .env .env.previous; }
revert_env() { cp -p .env.previous .env.reverting && mv .env.reverting .env; load_env; }
# set_env KEY VALUE [KEY VALUE...]: one atomic rewrite of .env (a crash leaves
# either the old or the new file), only if Compose reads every value back.
set_env() {
  case "$*" in *$'\n'*) die "a value in .env cannot contain a line break" ;; esac
  local tmp new; tmp="$(mktemp "$PWD/.env.XXXXXX")" # mode 600
  # The key of a line in any form Compose accepts: K=v, K = v, K: v, export K=v.
  awk -v q="'" 'BEGIN { for (i = 2; i < ARGC; i += 2) { v = ARGV[i + 1]; if (v ~ /[^A-Za-z0-9_.\/:@%+,=-]/) v = q v q; val[ARGV[i]] = v; key[++n] = ARGV[i] }; ARGC = 2 }
       { k = $0; sub(/^[ \t]*(export[ \t]+)?/, "", k); sub(/[ \t]*[=:].*/, "", k)
         if (k in val) { if (!(k in done)) print k "=" val[k]; done[k] = 1; next }
         print }
       END { for (i = 1; i <= n; i++) if (!(key[i] in done)) { print key[i] "=" val[key[i]]; done[key[i]] = 1 } }' \
    "$config_file" "$@" > "$tmp" || { rm -f "$tmp"; die "could not rewrite .env"; }
  new="$(read_env "$tmp")" || { rm -f "$tmp"; die "could not rewrite .env"; }
  while [ $# -gt 0 ]; do
    # Compose answers COMPOSE_PROJECT_NAME with the name of the project it runs as.
    [ "$1" = COMPOSE_PROJECT_NAME ] || grep -qxF -- "$1=$2" <<<"$new" || { rm -f "$tmp"; die "cannot write $1=$2 to .env in a form Compose reads back"; }
    shift 2
  done
  mv "$tmp" "$config_file" || exit 1
  settings_text="$new"
}
image() { env_value PULSERILL_IMAGE; }
volume() { local v; v="$(env_value PULSERILL_DATA_VOLUME)"; echo "${v:-pulserill-data}"; }
image_version() { docker image inspect "$1" --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null; }
# The version of the source checkout this directory belongs to, if any.
source_version() { [ ! -f ../package.json ] || sed -n 's/^  "version": *"\([^"]*\)".*/\1/p' ../package.json | head -1; }
# Makes IMAGE available locally: already present, pulled, or built from this
# source checkout when IMAGE is the checkout's own release tag.
ensure_image() { # ensure_image IMAGE
  docker image inspect "$1" >/dev/null 2>&1 && return 0
  case "$1" in */*) log "pulling $1"; docker pull "$1" >&2 && return 0 ;; esac # registry names only
  local v; v="$(source_version)"
  if [ -n "$v" ] && [ "$1" = "pulserill:$v" ] && [ -x ../scripts/build-image.sh ]; then
    log "building $1 from this source checkout (a few minutes)"
    ../scripts/build-image.sh >&2 && return 0
  fi
  die "image $1 is not available; load an image archive or build it (see README.md)"
}
# True once the Owner exists on the data volume (the Console keys are created
# by bootstrap). A missing volume is a fresh install.
bootstrapped() {
  docker volume inspect "$(volume)" >/dev/null 2>&1 || return 1
  docker run --rm --no-healthcheck --entrypoint sh -v "$(volume):/data:ro" "$(image)" \
    -c 'test -f /data/.console-private/secrets.json'
}

# Runs an offline operator command with the collector stopped. Backups are
# mounted outside the data volume.
operator_name="" # set for one call: the name of its container
operator() { # operator IMAGE VOLUME ARGS...
  local img="$1" vol="$2"; shift 2
  PULSERILL_IMAGE="$img" PULSERILL_DATA_VOLUME="$vol" \
    compose run --rm --no-deps -T ${operator_name:+--name "$operator_name"} -v "$BACKUPS:/backups" pulserill node /app/dist/src/operator.js "$@"
}
prepare_backups() { # prepare_backups IMAGE
  mkdir -p "$BACKUPS"
  # Backups belong to the container user (uid 1000) and are private to it,
  # including any copied in from elsewhere. A copy cut short is only in the way
  # (no other command runs now). The group of this directory may
  # list backups/, so host-side path checks work for the operator (any user in
  # the docker group); only uid 1000 and root can read inside a backup.
  docker run --rm --no-healthcheck --user 0 --entrypoint sh -v "$BACKUPS:/backups" "$1" \
    -c "rm -rf /backups/.partial-pulserill-backup-*; chown -R 1000:1000 /backups && find /backups -mindepth 1 -exec chmod go-rwx {} + && chown 1000:$(stat -c %g .) /backups && chmod 750 /backups"
}
healthy_now() { compose exec -T pulserill node -e "fetch('http://127.0.0.1:4187/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; }
# Starts PulseRill where it ran before. Not ClickHouse: nothing here stopped it,
# and the Console, health and alerts work without it.
start_pulserill() { compose up -d --no-deps pulserill; }
# wait_healthy SECONDS [UP_ARGUMENTS...]: start, or say why it failed.
wait_healthy() {
  compose_says=""
  try_healthy "$@" && return 0
  log "not healthy. Last lines of Docker Compose and of the containers' logs:"
  tail -n 3 <<<"$compose_says" >&2
  docker compose logs --no-color --tail 15 >&2 || true
  return 1
}
# try_healthy: start, wait up to SECONDS for the container to be
# healthy (alive), then until /readyz is ready. A schema migration after an
# update, or an integrity check after an unclean stop, can take minutes on a
# large database: /readyz reports it as "starting", and this waits for it as
# long as the same container keeps running, up to the collector's own limit.
# Anything else (an exit or restart, "unavailable", no answer) fails at once.
try_healthy() {
  # A command killed while Compose was replacing the container leaves two, and
  # the next `up` fails on them. All data is in the volume, so start afresh.
  # Containers of `compose run`, such as one still verifying a backup, do not count.
  # Not through compose(): its redirection would also silence a trap that runs meanwhile.
  [ "$(compose ps -a pulserill --format '{{.Label "com.docker.compose.oneoff"}}' 2>/dev/null | grep -c False)" -le 1 ] || docker compose rm -sf pulserill >/dev/null 2>&1 || true
  compose_says="$(docker compose up -d --wait --wait-timeout "$@" 2>&1)" || return 1
  local id started limit deadline body code phase next=$((SECONDS + 30))
  id="$(compose ps -q pulserill)" || return 1
  started="$(docker inspect -f '{{.State.StartedAt}}' "$id")" || return 1
  limit="$(env_value PULSERILL_STORAGE_STARTUP_TIMEOUT_S)"
  deadline=$((SECONDS + ${limit:-3600} + 60))
  while :; do
    body="$(compose exec -T pulserill node -e "fetch('http://127.0.0.1:4187/readyz').then(async r=>{process.stdout.write(await r.text());process.exit(r.ok?0:3)},()=>process.exit(1))" 2>/dev/null)"; code=$?
    [ "$code" -eq 0 ] && return 0
    [ "$code" -eq 3 ] && grep -q '"status":"starting"' <<<"$body" || return 1
    [ "$(docker inspect -f '{{.State.StartedAt}}' "$id" 2>/dev/null)" = "$started" ] || return 1
    [ "$SECONDS" -lt "$deadline" ] || return 1
    if [ "$SECONDS" -ge "$next" ]; then
      phase="$(sed -n 's/.*"phase":"\([a-z]*\)".*/\1/p' <<<"$body")"
      log "PulseRill is still starting (${phase:-starting}); a schema migration or integrity check can take minutes on a large database (docker compose logs pulserill shows its progress)"
      next=$((SECONDS + 30))
    fi
    sleep 2
  done
}
backup_with() { # backup_with IMAGE -> prints the backup path on the host
  local out
  prepare_backups "$1"
  out="$(operator "$1" "$(volume)" backup /backups)" || return 1
  log "backup: $out"
  printf '%s\n' "$BACKUPS/$(node_free_basename backup "$out")"
}
# Extracts a directory name from the operator's JSON line without needing Node
# or jq on the host: KEY is "backup" or, for a copy, "unverified".
node_free_basename() { sed -n 's|.*"'"$1"'":"/backups/\([^"]*\)".*|\1|p' <<<"$2"; } # node_free_basename KEY LINE

# Stage secrets and overrides with the image switch. Existing compose files
# remain byte-for-byte unchanged, including an implicit user override.
# Pull before anything stops: a slow or failed download must not add downtime.
ensure_clickhouse() {
  [ -z "$(env_value MANAGED)" ] && [ -f clickhouse.yaml ] || return 0
  local img; img="$(sed -n 's/^    image: //p' clickhouse.yaml)"
  [ -z "$img" ] || ensure_image "$img"
}
default_files() { # what Compose reads without COMPOSE_FILE
  local override
  for override in compose.override.yaml compose.override.yml docker-compose.override.yaml docker-compose.override.yml; do
    if [ -f "$override" ]; then echo "compose.yaml:$override"; return; fi
  done
  echo compose.yaml
}
configure_clickhouse() (
  config_file="$(mktemp "$PWD/.env.XXXXXX")" || exit 1
  trap 'rm -f "$config_file"' EXIT
  cat .env > "$config_file" || exit 1
  files="$(env_value COMPOSE_FILE)"
  [ -n "$files" ] || files="$(default_files)"
  override=clickhouse.yaml
  if [ -n "$(env_value MANAGED)" ]; then
    override=clickhouse-managed.yaml
  else
    [ -f clickhouse-config.xml ] && [ -f clickhouse-users.xml ] || die "missing ClickHouse configuration files"
    if ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?HM_CLICKHOUSE_(READ|WRITE|MIGRATE)_(PASSWORD|SHA256)[[:space:]]*[=:]' .env; then
      printf '\n' >> "$config_file" || exit 1
      for role in READ WRITE MIGRATE; do
        password="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" || exit 1
        [[ "$password" =~ ^[a-f0-9]{64}$ ]] || exit 1
        digest="$(printf %s "$password" | sha256sum | cut -d' ' -f1)" || exit 1
        printf 'HM_CLICKHOUSE_%s_PASSWORD=%s\nHM_CLICKHOUSE_%s_SHA256=%s\n' \
          "$role" "$password" "$role" "$digest" >> "$config_file" || exit 1
      done
    fi
  fi
  [ -f "$override" ] || die "missing $override"
  IFS=: read -ra list <<<"$files"
  # Directly after compose.yaml, so the operator's own overrides still win.
  files="${list[0]}:$override"
  for file in "${list[@]:1}"; do
    case "$file" in clickhouse.yaml|clickhouse-managed.yaml) continue ;; esac
    files+=":$file"
  done
  set_env COMPOSE_FILE "$files" "$@" || exit 1
  docker compose --env-file "$config_file" config --quiet >/dev/null 2>&1 || die "invalid Compose or ClickHouse configuration"
  mv "$config_file" .env || exit 1
)

has_clickhouse() { # false before the update that adds it
  case ":$(env_value COMPOSE_FILE):" in *:clickhouse.yaml:*|*:clickhouse-managed.yaml:*) ;; *) return 1 ;; esac
}
# S3: use the image's HTTP client and the migration account. Never pass a
# credential to Docker on the command line or print a query exception.
clickhouse_snapshot() {
  compose run --rm --no-deps -T pulserill node --input-type=module - "$1" "$2" < clickhouse-backup.mjs
}
snapshot_if_enabled() {
  [ -n "$(env_value SNAPSHOT)" ] || return 0
  clickhouse_snapshot backup "$1" || return 1
  log "ClickHouse S3 backup: $1"
}
# The local ClickHouse writes one archive per backup into this directory.
ARCHIVES="$PWD/clickhouse-backups"
clickhouse_local() { compose exec -T clickhouse clickhouse-client --receive_timeout 86400 --query "$1"; }
prepare_archives() { # as prepare_backups, for the ClickHouse user
  mkdir -p "$ARCHIVES"
  docker run --rm --no-healthcheck --user 0 --entrypoint sh -v "$ARCHIVES:/backups" "$1" \
    -c "chown 101:$(stat -c %g .) /backups && chmod 750 /backups && rm -rf /backups/partial-* && find /backups -type f -exec chown 101:101 {} +"
}
archive_clickhouse() { # archive_clickhouse NAME
  local need total free
  need="$(clickhouse_local "SELECT intDiv(sum(bytes_on_disk), 1024) FROM system.parts WHERE database = 'pulserill' AND active")" || return 1
  # As the container sees it: a disk mounted there later is not in it yet.
  read -r total free < <(compose exec -T clickhouse df -Pk /backups | awk 'NR == 2 { print $2, $4 }')
  [ -n "$free" ] || return 1
  # Below this PulseRill warns, and a little later it removes the oldest day.
  if [ $((free - need)) -lt $((total / 4)) ]; then
    log "ERROR: a ClickHouse backup needs $((need / 1048576 + 1)) GiB, and a quarter of the disk must stay free after it. Delete old archives in $ARCHIVES, or mount another disk there and run: docker compose up -d --force-recreate clickhouse"
    return 1
  fi
  clickhouse_local "BACKUP DATABASE pulserill TO File('/backups/partial-$1.tar')" >/dev/null \
    && compose exec -T clickhouse sync "/backups/partial-$1.tar" \
    && compose exec -T clickhouse mv "/backups/partial-$1.tar" "/backups/$1.tar" || return 1
  if [ ! -f "$ARCHIVES/$1.tar" ]; then
    compose exec -T clickhouse rm "/backups/$1.tar"
    log "ERROR: ClickHouse does not see the disk at $ARCHIVES. Run: docker compose up -d --force-recreate clickhouse"
    return 1
  fi
  log "ClickHouse backup: $ARCHIVES/$1.tar"
}
restore_clickhouse() {
  [ -n "$with_clickhouse" ] || return 0
  if [ -z "$(env_value MANAGED)" ]; then
    local fresh="$target-clickhouse"
    if docker volume inspect "$fresh" >/dev/null 2>&1; then return 1; fi
    (set_env PULSERILL_CLICKHOUSE_VOLUME "$fresh") || return 1
    compose up -d --wait --wait-timeout 180 clickhouse || return 1
  fi
  if [ "$with_clickhouse" = s3 ]; then clickhouse_snapshot restore "$(basename "$src")"; return; fi
  prepare_archives "$img" && clickhouse_local "RESTORE DATABASE pulserill FROM File('/backups/$(basename "$src").tar')" >/dev/null
}

cmd="${1:-}"
# Compose prefers a variable exported in the shell over .env, so a leftover one
# would make it run something other than what this script reads and writes in
# .env. Only .env counts; a first install copies selected settings into it.
declare -A shell=()
for key in $(compgen -e PULSERILL_) $(compgen -e HM_CLICKHOUSE_) HM_PRE_MIGRATION_SNAPSHOT COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PATH_SEPARATOR COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_DISABLE_ENV_FILE; do
  case "$key" in PULSERILL_LOCKED|PULSERILL_NO_RESTART|PULSERILL_REVERT) continue ;; esac # set by this script for nested calls
  [ -z "${!key:-}" ] || shell[$key]="${!key}"
  unset "$key"
done
[ "$cmd" = install ] || [ -z "$cmd" ] || require_env
if [ -f .env ] && [ -n "$cmd" ]; then
  chmod 600 .env
  load_env
  for key in "${!shell[@]}"; do
    [ "${shell[$key]}" = "$(env_value "$key")" ] || log "ignoring $key from the shell; only .env counts"
  done
fi
# One changing command at a time (a cron backup must not race an update).
case "$cmd" in
  install|backup|update|upgrade|rollback|restore)
    if [ -z "${PULSERILL_LOCKED:-}" ]; then
      exec 9>.pulserill.lock
      flock -n 9 || die "another ./pulserill.sh command is running here"
      export PULSERILL_LOCKED=1 # inherited by the nested restore of a rollback
    fi ;;
esac
case "$cmd" in
  install)
    domain="${2:-}"
    if [ ! -f .env ]; then
      if [ -z "$domain" ]; then
        [ -t 0 ] || die "usage: ./pulserill.sh install DOMAIN (or 'localhost' to try it on this machine)"
        read -r -p "Domain name for PulseRill (DNS must point here; 'localhost' to try it locally): " domain
      fi
      [[ "$domain" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "'$domain' is not a valid domain name"
      # Defaults: this checkout's release image. The environment can override
      # the image, data volume and Compose project name.
      settings=(PULSERILL_DOMAIN "$domain")
      v="$(source_version)"; [ -z "$v" ] || : "${shell[PULSERILL_IMAGE]:=pulserill:$v}"
      for key in PULSERILL_IMAGE PULSERILL_DATA_VOLUME COMPOSE_PROJECT_NAME; do
        [ -z "${shell[$key]:-}" ] || settings+=("$key" "${shell[$key]}")
      done
      vol="${shell[PULSERILL_DATA_VOLUME]:-pulserill-data}"
      # After a restore, .env names the restored volume. Without .env this would
      # start the pre-restore data (or a new Owner), so stop and say so.
      restored="$(docker volume ls -q | grep -E "^$vol-restored-" || true)"
      [ -z "$restored" ] || die "no .env, but restored volumes exist: $(tr "\n" " " <<<"$restored"). The last installation here probably ran from the newest of them; recreate .env from .env.example with PULSERILL_DATA_VOLUME set to it, then run ./pulserill.sh install again"
      (umask 077; cp .env.example .env)
      # A failed install must not leave the example as this host's settings.
      (set_env "${settings[@]}") || { rm -f .env; exit 1; }
      if [ -n "${shell[HM_CLICKHOUSE_URL]:-}" ]; then
        endpoint="${shell[HM_CLICKHOUSE_URL]}"
        [[ "$endpoint" = https://* && "$endpoint" != *"'"* && ! "$endpoint" =~ [[:space:]] ]] || { rm -f .env; die "use an HTTPS URL with percent-encoded credentials"; }
        printf "\nHM_CLICKHOUSE_URL='%s'\n" "$endpoint" >> .env || { rm -f .env; exit 1; }
      fi
      load_env
      log "wrote .env for $domain"
    elif [ -n "$domain" ] && [ "$domain" != "$(env_value PULSERILL_DOMAIN)" ]; then
      die ".env already exists for $(env_value PULSERILL_DOMAIN); edit it or remove it to install for $domain"
    fi
    ensure_image "$(image)"
    configure_clickhouse
    load_env
    if bootstrapped; then
      log "the Owner already exists on volume $(volume); starting"
    else
      [ -t 0 ] || die "creating the Owner needs an interactive terminal; run ./pulserill.sh install from one"
      log "create the Owner account (the password is never shown or stored in plain text)"
      compose run --rm --no-deps pulserill node dist-server/console/server/bootstrap/operator.js bootstrap \
        || die "Owner bootstrap failed; nothing was started"
    fi
    log "starting PulseRill (image $(image), volume $(volume))"
    wait_healthy 180 || die "PulseRill did not become healthy"
    log "ready: https://$(env_value PULSERILL_DOMAIN) - sign in as the Owner and enroll MFA"
    [ "$(env_value PULSERILL_DOMAIN)" != localhost ] || log "localhost uses Caddy's local certificate authority, so the browser warns about the certificate"
    ;;
  status)
    log "image $(image) (version $(image_version "$(image)" || echo unknown)), volume $(volume)"
    compose ps
    if compose exec -T pulserill node /app/dist/src/operator.js version 2>/dev/null; then
      compose exec -T pulserill node -e "fetch('http://127.0.0.1:4187/readyz').then(async r=>{console.log('readyz',r.status,await r.text());process.exit(r.ok?0:1)},()=>process.exit(1))"
    else log "PulseRill is not running"; fi
    ;;
  backup)
    archive="${2:-}"
    [ -z "$archive" ] || { [ "$archive" = --clickhouse ] && has_clickhouse; } || die "usage: ./pulserill.sh backup [--clickhouse] (with ClickHouse in COMPOSE_FILE)"
    [ -z "$archive" ] || [ -n "$(env_value SNAPSHOT)" ] || [ -z "$(env_value MANAGED)" ] || die "back up a managed ClickHouse with its own tools, or set PULSERILL_CLICKHOUSE_BACKUP_S3"
    img="$(image)"
    prepare_backups "$img"
    # Stopped only for the copy, and started again however this ends: an error,
    # Ctrl-C, a lost SSH session (then nothing can be printed either). The
    # copying container can outlive its command and would still own the data.
    copier="pulserill-copy-$$"
    # Docker's commands handle Ctrl-C themselves, so ignoring it here is not
    # enough: a second one would end them. In a session of their own they never
    # get it. An interrupted stop still goes on in the container, and until it
    # has exited "up" would leave it as it is: wait for that first. After an
    # interrupted replacement of the container "up" can fail: start afresh.
    start_again() {
      trap '' INT TERM HUP PIPE; set +e
      log "starting PulseRill again"
      setsid docker rm -f "$copier" >/dev/null 2>&1
      [ -n "$stopped" ] || setsid docker compose stop pulserill >/dev/null 2>&1
      setsid docker compose up -d --no-deps pulserill >/dev/null 2>&1 \
        || { setsid docker compose rm -sf pulserill; setsid docker compose up -d --no-deps pulserill; } >/dev/null 2>&1 \
        || log "ERROR: PulseRill is stopped; start it with 'docker compose up -d'"
    }
    stopped=""
    trap start_again EXIT
    trap 'exit 1' INT TERM HUP PIPE
    compose stop pulserill; stopped=1
    out="$(operator_name="$copier" operator "$img" "$(volume)" backup /backups --copy-only)" || die "backup failed; nothing was changed"
    healthy=1; wait_healthy 120 --no-deps pulserill || { healthy=""; log "ERROR: PulseRill did not become healthy after the copy"; }
    trap - EXIT INT TERM HUP PIPE
    copy="$(node_free_basename unverified "$out")"
    # A release from before --copy-only ignores it and has made a verified backup.
    if [ -n "$copy" ]; then
      log "copied; verifying $BACKUPS/$copy while PulseRill runs (a large database takes minutes)"
      out="$(operator "$img" "$(volume)" complete "/backups/$copy")" \
        || die "the copy could not be verified and is NOT a backup: $BACKUPS/$copy. PulseRill was started again. If the check found damage, the live database probably has it too: keep your earlier backups"
    fi
    name="$(node_free_basename backup "$out")"
    log "done: $BACKUPS/$name"
    if [ -n "$(env_value SNAPSHOT)" ]; then
      snapshot_if_enabled "$name" || die "the ClickHouse backup failed; $BACKUPS/$name is complete without it"
    elif [ -n "$archive" ]; then
      { prepare_archives "$img" && archive_clickhouse "$name"; } || die "the ClickHouse backup failed; $BACKUPS/$name is complete without it"
    elif has_clickhouse; then
      log "NOTE: this backup has the accounts, settings, credentials and incidents. It does not have the traces, metrics and events in ClickHouse (see Backups in README.md)"
    fi
    [ -n "$healthy" ] || die "PulseRill is not healthy; see 'docker compose logs pulserill'"
    ;;
  update|upgrade)
    new="${2:-}"; [ -n "$new" ] || die "usage: ./pulserill.sh update IMAGE"
    old="$(image)"
    ensure_image "$new"
    ensure_clickhouse
    [ "$new" != "$old" ] || die "$new is already the configured image"
    log "updating $old (version $(image_version "$old")) -> $new (version $(image_version "$new"))"
    has_clickhouse || log "NOTE: traces move to ClickHouse and start empty there. The metric and event history is copied. The backup keeps the old traces"
    # A new update replaces what ./pulserill.sh rollback would undo. Cleared
    # before stopping, so an interrupted update never leaves a rollback to an
    # older backup; restored if this update stops before switching.
    remember_env
    unchanged() { revert_env; start_pulserill; die "$1; nothing was changed"; }
    set_env PULSERILL_ROLLBACK_IMAGE "" PULSERILL_ROLLBACK_BACKUP ""
    compose stop pulserill || unchanged "could not stop PulseRill"
    # The backup is taken by the release being replaced. Neither release's
    # backup migrates the database, so this is the exact pre-upgrade state.
    path="$(backup_with "$old")" || unchanged "pre-update backup failed"
    # The new release must be able to read and restore this backup.
    operator "$new" "$(volume)" verify "/backups/$(basename "$path")" >/dev/null \
      || unchanged "the new image cannot verify the backup"
    ! has_clickhouse || snapshot_if_enabled "$(basename "$path")" || unchanged "ClickHouse backup failed"
    cp -p .env.previous .env.rollback || unchanged "could not save rollback settings"
    # One rewrite switches the image and records the rollback, so
    # ./pulserill.sh rollback also recovers an update interrupted after this.
    configure_clickhouse PULSERILL_ROLLBACK_IMAGE "$old" PULSERILL_ROLLBACK_BACKUP "$path" PULSERILL_IMAGE "$new" \
      || unchanged "could not prepare ClickHouse"
    load_env
    # The backup above replaces the copy a schema upgrade would keep in the data
    # volume. Set for this start only, never in .env: any later start, also of
    # another image, makes the copy again.
    if HM_PRE_MIGRATION_SNAPSHOT=0 wait_healthy 180; then
      log "updated to $new; pre-update backup: $path (undo with ./pulserill.sh rollback)"
      exit 0
    fi
    log "the new release did not become healthy"
    log "rolling back: restoring $path with $old into a new volume"
    compose stop pulserill
    # If the restore fails, leave PulseRill stopped rather than restart the
    # release that just failed.
    PULSERILL_REVERT=1 PULSERILL_NO_RESTART=1 "$SELF" restore "$path" "$old" \
      || die "automatic rollback failed; PulseRill is stopped and .env still names $new. Retry with ./pulserill.sh rollback"
    die "update to $new failed and was rolled back to $old (backup $path)"
    ;;
  rollback)
    img="$(env_value PULSERILL_ROLLBACK_IMAGE)" bk="$(env_value PULSERILL_ROLLBACK_BACKUP)"
    [ -n "$img" ] && [ -n "$bk" ] || die "no update to roll back (rollback undoes the last ./pulserill.sh update; if an update was interrupted before it switched images, 'docker compose up -d' starts the unchanged installation)"
    ensure_image "$img"
    prepare_backups "$img"
    [ -d "$bk" ] || die "the pre-update backup $bk is missing"
    # Never restart a release that is not healthy now (for example after a
    # failed automatic rollback) if this rollback fails too.
    healthy_now || export PULSERILL_NO_RESTART=1
    log "rolling back to $img with the pre-update backup $(basename "$bk") (taken $(date -r "$bk" '+%Y-%m-%d %H:%M %Z')); data received since then stays only in volume $(volume), which is kept"
    PULSERILL_REVERT=1 "$SELF" restore "$bk" "$img" || die "rollback failed (see above); retry with ./pulserill.sh rollback"
    log "rolled back to $img"
    ;;
  restore)
    src="$restore_src"; with_clickhouse=""
    [ -n "$src" ] || die "usage: ./pulserill.sh restore BACKUP_DIR [IMAGE] [--clickhouse]"
    shift 2
    img="$(image)"
    if [ "$#" -gt 0 ] && [ "$1" != --clickhouse ]; then img="$1"; shift; fi
    if [ "$#" -eq 1 ] && [ "$1" = --clickhouse ]; then
      if [ -z "$(env_value MANAGED)" ] && [ -f "$ARCHIVES/$(basename "$src").tar" ]; then with_clickhouse=local
      elif [ -n "$(env_value SNAPSHOT)" ]; then with_clickhouse=s3
      else die "no ClickHouse backup $ARCHIVES/$(basename "$src").tar, and PULSERILL_CLICKHOUSE_BACKUP_S3 is not set"; fi
    elif [ "$#" -gt 0 ]; then die "unexpected restore arguments"; fi
    case "$src" in "$BACKUPS"/*) ;; *) die "the backup must be inside $BACKUPS" ;; esac
    ensure_image "$img"
    prepare_backups "$img" # also makes a backup copied in by another user usable
    [ -d "$src" ] || die "no backup directory $src"
    # On a new host (disaster recovery) the volume in .env does not exist, so a
    # failed restore must not start an empty installation in its place.
    kept="; volume $(volume) is kept"
    docker volume inspect "$(volume)" >/dev/null 2>&1 || { export PULSERILL_NO_RESTART=1; kept=""; }
    # Never reuse a volume: a failed restore keeps its own for inspection, and
    # the one removed below must be the one this run created.
    base="$(volume)"
    while target="${base%%-restored-*}-restored-$(date -u +%Y%m%dT%H%M%SZ)"; docker volume inspect "$target" >/dev/null 2>&1; do sleep 1; done
    log "restoring $(basename "$src") into new volume $target with $img$kept"
    operator "$img" "$target" verify "/backups/${src#"$BACKUPS"/}" >/dev/null \
      || { docker volume rm "$target" >/dev/null 2>&1 || true; die "backup verification failed; nothing was changed"; }
    compose stop pulserill
    if ! operator "$img" "$target" restore "/backups/${src#"$BACKUPS"/}"; then
      [ -n "${PULSERILL_NO_RESTART:-}" ] || { start_pulserill; die "restore failed; still running from volume $(volume) (new volume $target left for inspection)"; }
      die "restore failed; new volume $target left for inspection"
    fi
    remember_env
    reverted=()
    if [ -n "${PULSERILL_REVERT:-}" ] && [ -f .env.rollback ]; then
      # A pre-ClickHouse release must be able to boot even if ClickHouse never started.
      # Only the Compose files go back; settings changed since the update stay.
      files="$(read_env .env.rollback | sed -n 's/^COMPOSE_FILE=//p')"
      if [[ ":$(env_value COMPOSE_FILE):" = *:clickhouse.yaml:* && ":$files:" != *:clickhouse.yaml:* ]]; then
        compose rm -sf clickhouse || true # preserve the named volume
      fi
      [ -n "$files" ] || files="$(default_files)" # Compose refuses an empty COMPOSE_FILE
      reverted=(COMPOSE_FILE "$files")
    fi
    # A restore is a new starting point: nothing is left for rollback to undo.
    set_env PULSERILL_DATA_VOLUME "$target" PULSERILL_IMAGE "$img" PULSERILL_ROLLBACK_IMAGE "" PULSERILL_ROLLBACK_BACKUP "" "${reverted[@]}"
    if [ -z "${PULSERILL_REVERT:-}" ] && [ -f clickhouse.yaml ]; then
      # A new host, or a backup from before ClickHouse was required.
      ensure_clickhouse
      configure_clickhouse || { revert_env; die "could not prepare ClickHouse; .env is back as it was"; }
      load_env
    fi
    if ! restore_clickhouse || ! wait_healthy 180; then
      revert_env # back to the configuration before this restore, first
      log "the restore failed or the restored installation did not become healthy"
      compose stop pulserill
      [ -z "${PULSERILL_NO_RESTART:-}" ] || die "restored volume $target did not become healthy; .env is back as it was and PulseRill is stopped ($target kept for inspection)"
      wait_healthy 180 || { start_pulserill; die "restored volume $target did not become healthy; .env is back to volume $(volume), but that did not become healthy either"; }
      die "restored volume $target did not become healthy; switched back to volume $(volume), which is running again ($target kept for inspection)"
    fi
    [ -n "$with_clickhouse" ] || [ -n "${PULSERILL_REVERT:-}" ] || log "NOTE: traces, metrics and events were not restored; ClickHouse has what it had before. Add --clickhouse to restore them too, from a backup that has them"
    log "running from $target${kept:+. The previous volume is kept; remove it with 'docker volume rm' once you no longer need it}"
    ;;
  *)
    sed -n '2,19p' "$SELF" >&2; exit 2 ;;
esac
