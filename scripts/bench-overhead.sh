#!/usr/bin/env bash
# T6v2 overhead benchmark (bench/overhead/README.md).
#   npm run bench:overhead [-- run.mjs options]
# The npm script gives the collector a disposable ClickHouse (needs Docker).
# Builds the collector and the SDK package, then runs the duet with the two
# service arms pinned to one CPU each (the first two CPUs this process may
# use) and the load generator and collector pinned to the remaining allowed
# CPUs. Needs Linux, taskset and at least 4 allowed CPUs for a counted run;
# otherwise it runs unpinned, and such a run is never counted.
# Exit codes are run.mjs's (0 PASS, 1 FAIL, 2 harness error or failed build,
# 3 INCONCLUSIVE), or 124 when the deadline (BENCH_DEADLINE_SECONDS, default
# 1200 = the 20-minute budget) stops it. BENCH_SKIP_BUILD=1 reuses the
# existing build; such a run is never counted.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -n "${PULSERILL_TEST_DB_CONTAINER:-}" ]] || { echo "run this with: npm run bench:overhead" >&2; exit 2; }
# run.mjs counts a run only if this stamp names the commit under test and the
# token this invocation passes it, so a later build or a direct run.mjs
# launch cannot reuse it.
rm -f dist/.bench-build-commit
unset BENCH_BUILD_TOKEN
if [[ "${BENCH_SKIP_BUILD:-0}" != "1" ]]; then
  npm run build >/dev/null || exit 2
  npm run build:sdk >/dev/null || exit 2
  BENCH_BUILD_TOKEN=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  export BENCH_BUILD_TOKEN
  echo "$(git rev-parse HEAD) $BENCH_BUILD_TOKEN" > dist/.bench-build-commit
fi
deadline=(timeout --kill-after=10 "${BENCH_DEADLINE_SECONDS:-1200}")
allowed=()
if command -v taskset >/dev/null; then
  # Expand this process's affinity list ("0-3,6") into single CPU numbers.
  IFS=, read -ra parts <<<"$(taskset -pc $$ | sed 's/.*: //')"
  for part in "${parts[@]}"; do
    if [[ $part == *-* ]]; then
      for ((cpu = ${part%-*}; cpu <= ${part#*-}; cpu++)); do allowed+=("$cpu"); done
    else
      allowed+=("$part")
    fi
  done
fi
if (( ${#allowed[@]} >= 4 )); then
  export BENCH_SERVICE_CORES="${allowed[0]},${allowed[1]}"
  export BENCH_LOAD_CORES
  BENCH_LOAD_CORES=$(IFS=,; echo "${allowed[*]:2}")
  # The collector's ClickHouse is a container, which does not inherit taskset.
  docker update --cpuset-cpus "$BENCH_LOAD_CORES" "$PULSERILL_TEST_DB_CONTAINER" >/dev/null || exit 2
  exec "${deadline[@]}" taskset -c "$BENCH_LOAD_CORES" node bench/overhead/run.mjs "$@"
fi
echo "warning: taskset or 4 allowed CPUs unavailable; running unpinned (never counted)" >&2
exec "${deadline[@]}" node bench/overhead/run.mjs "$@"
