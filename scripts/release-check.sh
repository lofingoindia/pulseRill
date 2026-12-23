#!/usr/bin/env bash
# Local release checks: the same gates for every candidate, run on a Linux host
# with Node 24, Docker and python3. Hosted CI (.github/workflows/ci.yml) runs
# only the gates that need no Docker.
#   scripts/release-check.sh          tests + image for this host's architecture
#   PLATFORM=linux/arm64 scripts/release-check.sh   image under that platform
#   TAG=pulserill:x SKIP_IMAGE_BUILD=1 ...          check an image built elsewhere
#   DOCKER_LIFECYCLE=1 ...    also the Compose lifecycle qualification (install,
#                             backup, migrating update, rollbacks, failures)
#   UPGRADE_FROM=IMAGE ...    also upgrade from that previous release with its data
#   SKIP_CONSOLE_E2E=1 ...    skip the Console browser suite (needs
#                             `npx playwright install chromium` in console/)
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM="${PLATFORM:-}"
TAG="${TAG:-pulserill:check}"

step() { printf '\n== %s\n' "$*"; }

step "Repository hygiene"
bash scripts/check-hygiene.sh

step "Collector, SDK and integration tests"
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix examples/messaging
npm run build:sdk
npm run typecheck
npm test

step "Packed SDK installs and runs in a separate consumer"
node scripts/verify-sdk-package.mjs

step "SDK install commands in the docs run as written"
node scripts/check-docs-install.mjs

step "OpenTelemetry interoperability (needs python3)"
npm run test:interop

step "Console lint, typecheck and tests"
(cd console && npm ci && npm run lint && npm run typecheck && npm test)

if [ "${SKIP_CONSOLE_E2E:-}" = 1 ]; then
  step "Console browser and axe suite (skipped: SKIP_CONSOLE_E2E=1)"
else
  step "Console browser and axe suite"
  (cd console && npm run build && npm run test:e2e)
fi

if [ "${SKIP_IMAGE_BUILD:-}" = 1 ]; then
  step "Image $TAG (built elsewhere)"
  docker image inspect "$TAG" --format '{{.Id}} {{.Architecture}}'
else
  step "Image build ${PLATFORM:-native}"
  docker build ${PLATFORM:+--platform "$PLATFORM"} -t "$TAG" .
fi

step "Native SQLite loads in the image"
docker run --rm ${PLATFORM:+--platform "$PLATFORM"} --entrypoint node "$TAG" \
  -e "const D=require('/app/node_modules/better-sqlite3'); console.log(process.arch, new D(':memory:').prepare('select sqlite_version() v').get().v)"

step "Store opens, migrates and passes its integrity check on a fresh volume"
VOL="pulserill-check-$$"
docker volume create "$VOL" >/dev/null
first=
trap 'docker rm -f $first >/dev/null 2>&1 || :; docker volume rm -f "$VOL" >/dev/null' EXIT
# The image binds 0.0.0.0 and refuses that without a TLS proxy (HM_TLS_PROXY=1,
# set by deploy/compose.yaml). The operator binds nothing, so use loopback here
# instead of asserting a proxy that does not exist.
run() { docker run ${PLATFORM:+--platform "$PLATFORM"} -e HM_HOST=127.0.0.1 -v "$VOL":/data "$@"; }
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

if [ "${DOCKER_LIFECYCLE:-}" = 1 ]; then
  step "Compose lifecycle qualification"
  for target in next broken; do
    docker build -q -f scripts/docker-qualification/next-release.Dockerfile --build-arg BASE="$TAG" \
      --target "$target" -t "$TAG-$target" scripts/docker-qualification >/dev/null
  done
  scripts/docker-qualification/run.sh "$TAG"
fi

if [ -n "${UPGRADE_FROM:-}" ]; then
  step "Upgrade from $UPGRADE_FROM with its data"
  scripts/docker-qualification/upgrade-from.sh "$UPGRADE_FROM" "$TAG"
fi

step "All release checks passed"
