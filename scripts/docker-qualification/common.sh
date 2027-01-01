# shellcheck shell=bash
# Shared setup for the Docker qualification scripts (sourced, not executed).
# Creates an isolated Compose project from deploy/ as shipped, plus helpers.
# Callers set RC (image) before sourcing; RESULTS may be overridden.
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Below 15% free PulseRill rightly accepts no traces, and the run needs about 4 GB.
df --output=avail,size "$(docker info -f '{{.DockerRootDir}}')" | awk 'NR == 2 { exit $1 < $2 * 0.15 + 4194304 }' ||
  { echo "Docker's disk needs 15% + 4 GB of free space" >&2; exit 2; }
ID="pq$(date +%s)"
WORK="$(mktemp -d)"
DEPLOY="$WORK/deploy" STATE="$WORK/state" Q="$REPO/scripts/docker-qualification"
RESULTS="${RESULTS:-$REPO/.local/qualification/docker-$(basename "$0" .sh).log}"
mkdir -p "$(dirname "$RESULTS")" "$STATE"
: > "$RESULTS"
cp -r "$REPO/deploy" "$DEPLOY"
cp "$REPO/package.json" "$WORK/" # as in a source checkout, whose version names the default image
rm -rf "$DEPLOY/backups" "$DEPLOY/.env"
PW="$(node -e 'console.log(require("crypto").randomBytes(18).toString("base64url"))')"
APP="${APP:-shop}" ENVIRONMENT="${ENVIRONMENT:-production}"
NET="${ID}_pulserill"
pass=0 fail=0

say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$RESULTS" >&2; }
check() { # check NAME COMMAND...
  local name="$1"; shift
  if "$@" >>"$RESULTS" 2>&1; then pass=$((pass+1)); say "PASS $name"; else fail=$((fail+1)); say "FAIL $name"; fi
}
dc() { (cd "$DEPLOY" && docker compose "$@"); }
ops() { (cd "$DEPLOY" && ./pulserill.sh "$@"); }
env_value() { sed -n "s/^$1=//p" "$DEPLOY/.env" | tail -1; }
within() { # within SECONDS COMMAND...: until the command succeeds
  local end=$(( $(date +%s) + $1 )); shift
  until "$@"; do [ "$(date +%s)" -lt "$end" ] || return 1; sleep 1; done
}
healthy() { [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q pulserill)" 2>/dev/null)" = healthy ]; }
equals() { [ "$1" = "$2" ] || { echo "expected '$2', got '$1'"; return 1; }; }
extra_cleanup() { :; }
cleanup() {
  extra_cleanup
  dc down --timeout 20 >/dev/null 2>&1
  for v in $(docker volume ls -q | grep -E "^(${ID}-|${ID}_)"); do docker volume rm -f "$v" >/dev/null; done
  mountpoint -q "$DEPLOY/backups" 2>/dev/null && umount "$DEPLOY/backups"
  docker run --rm -v "$WORK:/w" --user 0 --entrypoint rm "$RC" -rf /w/deploy/backups /w/deploy/clickhouse-backups >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

cat > "$DEPLOY/.env" <<EOF
COMPOSE_PROJECT_NAME=$ID
PULSERILL_DOMAIN=pulserill.localhost
PULSERILL_IMAGE=$RC
PULSERILL_DATA_VOLUME=$ID-data
PULSERILL_STORAGE_SOFT_MB=4096
PULSERILL_STORAGE_HARD_MB=6144
PULSERILL_MAX_APPS=5
PULSERILL_MAX_RETENTION_DAYS=30
EOF

# Test clients (a browser using the Console, an SDK source) on the Compose
# network, trusting Caddy's local CA for https://pulserill.localhost.
client() { # client SCRIPT ARGS...
  docker run --rm --user 0 --network "$NET" --ip 172.30.86.100 --add-host pulserill.localhost:172.30.86.10 \
    -e NODE_EXTRA_CA_CERTS=/state/caddy-root.crt -e BASE=https://pulserill.localhost -e ENDPOINT=https://pulserill.localhost \
    -e PW="$PW" -e STATE=/state/totp -e APP="$APP" -e ENVIRONMENT="$ENVIRONMENT" -e TOKEN="${TOKEN:-}" -e COUNT="${COUNT:-0}" \
    -e SINCE="${SINCE:-}" -e SERVICE="${SERVICE:-api}" -e INSTANCE="${INSTANCE:-}" -e RICH="${RICH:-}" \
    -v "$Q:/q:ro" -v "$STATE:/state" --entrypoint node "$RC" "/q/$1" "${@:2}"
}
expect_console() { # expect_console REQUESTS_TOTAL: login, MFA, catalog, metrics, SSE
  local out; out="$(client console-client.mjs check)" || { echo "$out"; return 1; }
  echo "$out"
  node -e '
    const o = JSON.parse(process.argv[1]), want = Number(process.argv[2]);
    if (!(o.password === 200 && [401,403].includes(o.beforeMfa) && o.mfa === 200 && o.catalog === 200 && o.metrics === 200 && o.sse === 200 && o.requestsTotal === want))
      { console.error("unexpected console state, want requestsTotal", want); process.exit(1); }' "$out" "$1"
}
ingest() { COUNT="$1" client ingest.mjs; }
rich_ingest() { RICH=1 ingest "$@"; } # plus events and traces
running_version() { dc exec -T pulserill node /app/dist/src/operator.js version; }
# The running container uses exactly IMAGE (by image ID, not by version label).
running_image_is() { equals "$(docker inspect -f '{{.Image}}' "$(dc ps -q pulserill)")" "$(docker image inspect -f '{{.Id}}' "$1")"; }
# The collector's own copy of the database from before a schema upgrade.
kept_copy() { dc exec -T pulserill sh -c 'ls /data/pre-migration/*.sqlite'; }
no_kept_copy() { dc exec -T pulserill sh -c '! ls /data/pre-migration/*.sqlite'; }
quick_check() { dc run --rm --no-deps -T pulserill node /app/dist/src/operator.js check | grep -q '"quick_check":"ok"'; }
# digest OUT [BEFORE]: row-level digest of every table (data-digest.mjs); with
# BEFORE, fails unless every BEFORE row is still present. Collector stopped,
# ClickHouse running.
DIGEST="$WORK/digest"; mkdir -p "$DIGEST"; chmod 777 "$DIGEST" # written by the container's uid 1000
# has_rows DIGEST TABLE...: the seed really reached these tables.
has_rows() { node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const t of process.argv.slice(2)){console.log(t,d.tables[t]?.count);if(!(d.tables[t]?.count>0))process.exit(1)}' "$DIGEST/$1" "${@:2}"; }
digest() { dc run --rm --no-deps -T -v "$Q:/q:ro" -v "$DIGEST:/digest" pulserill node /q/data-digest.mjs "/digest/$1" ${2:+"/digest/$2"} ${3:-}; }

# Fresh install exactly as deploy/README.md describes: the one install command
# (Owner bootstrap through a real terminal, start), then MFA. INSTALL_ARGS and
# INSTALL_ENV (VAR=value words) are passed to ./pulserill.sh install.
install_and_enroll() {
  local out start
  start=$(date +%s)
  out="$(cd "$DEPLOY" && python3 "$Q/pty-bootstrap.py" "env ${INSTALL_ENV:-} ./pulserill.sh install ${INSTALL_ARGS:-}" owner "$PW" "$PW")"
  INSTALL_SECONDS=$(( $(date +%s) - start ))
  echo "$out" >> "$RESULTS"
  check "one-command install creates the Owner" grep -q "Operator ready" <<<"$out"
  check "install output does not contain the password" bash -c "! grep -qF -- '$PW' <<<\"\$1\"" _ "$out"
  check "install command succeeds" grep -q "^exit: 0" <<<"$out"
  say "install took ${INSTALL_SECONDS}s (image already present)"
  check "install is healthy in under 120 s" test "$INSTALL_SECONDS" -lt 120
  check "PulseRill is healthy after install" dc up -d --wait --wait-timeout 120
  for _ in $(seq 1 30); do dc cp caddy:/data/caddy/pki/authorities/local/root.crt "$STATE/caddy-root.crt" >/dev/null 2>&1 && break; sleep 1; done
  enroll() { local out; out="$(client console-client.mjs enroll)"; echo "$out"; grep -q '"mfa":200' <<<"$out"; }
  check "Owner enrolls MFA through Caddy" enroll
}

# register_source SOURCES_JSON CREDENTIAL_JSON: offline, as documented; sets TOKEN.
register_source() {
  printf '%s\n' "$1" > "$STATE/sources.json"
  printf '%s\n' "$2" > "$STATE/credential.json"
  dc stop pulserill >/dev/null 2>&1
  check "operator register while stopped" bash -c "cd '$DEPLOY' && docker compose run --rm -T pulserill node /app/dist/src/operator.js register /dev/stdin < '$STATE/sources.json'"
  TOKEN="$(cd "$DEPLOY" && docker compose run --rm -T pulserill node /app/dist/src/operator.js issue /dev/stdin < "$STATE/credential.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token))')"
  export TOKEN
  check "operator issue returns a token" test -n "$TOKEN"
  check "restart after operator commands" dc up -d --wait --wait-timeout 120
}
