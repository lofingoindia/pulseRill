#!/usr/bin/env bash
# Invoked inside with-test-clickhouse.sh by release-check.sh.
set -euo pipefail
TAG="${1:?}" PLATFORM="${2:-}"
VOL="pulserill-check-$$"
docker volume create "$VOL" >/dev/null
first=
trap 'docker rm -f $first >/dev/null 2>&1 || :; docker volume rm -f "$VOL" >/dev/null' EXIT
# The image binds 0.0.0.0 and refuses that without a TLS proxy (HM_TLS_PROXY=1,
# set by deploy/compose.yaml). The operator binds nothing, so use loopback here
# instead of asserting a proxy that does not exist.
run() { docker run ${PLATFORM:+--platform "$PLATFORM"} --network "container:$PULSERILL_TEST_DB_CONTAINER" \
  -e HM_CLICKHOUSE_URL=http://127.0.0.1:8123 -e HM_CLICKHOUSE_DATABASE \
  -e HM_CLICKHOUSE_READ_PASSWORD -e HM_CLICKHOUSE_WRITE_PASSWORD -e HM_CLICKHOUSE_MIGRATE_PASSWORD \
  -e HM_HOST=127.0.0.1 -v "$VOL":/data "$@"; }
# The first start creates the database; `check` only reads.
first="$(run -d "$TAG" node /app/dist/src/main.js)"
ready=
for _ in $(seq 60); do
  docker exec "$first" node -e "fetch('http://127.0.0.1:4187/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null && ready=1 && break
  [ "$(docker inspect -f '{{.State.Running}}' "$first")" = true ] || break
  sleep 1
done
[ -n "$ready" ] || { docker logs "$first" >&2; echo "The collector did not become ready." >&2; exit 1; }
docker stop "$first" >/dev/null
report="$(run --rm "$TAG" node /app/dist/src/operator.js check)"
echo "$report"
grep -q '"quick_check":"ok"' <<<"$report"
