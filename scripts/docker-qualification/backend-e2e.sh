#!/usr/bin/env bash
# End-to-end qualification with a real backend that installs the packaged SDK
# like any consumer: orders API -> SDK -> HTTPS through Caddy -> authenticated
# ingestion -> SQLite -> Console API. Then the same business load with
# monitoring failing in every way the SDK must tolerate.
#
#   scripts/docker-qualification/backend-e2e.sh [RC_IMAGE]
set -uo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
RC="${1:-pulserill:$(node -p "require('$REPO/package.json').version")}"
NODE_IMAGE="${NODE_IMAGE:-node:24-bookworm-slim}"
source "$REPO/scripts/docker-qualification/common.sh"
CONSUMER="$WORK/consumer" EVIDENCE="$WORK/evidence"
mkdir -p "$CONSUMER" "$EVIDENCE"
BACKEND_NAME="$ID-backend"
extra_cleanup() {
  docker rm -f "$BACKEND_NAME" >/dev/null 2>&1
  rm -rf "$(dirname "$RESULTS")/backend-e2e-evidence" && cp -r "$EVIDENCE" "$(dirname "$RESULTS")/backend-e2e-evidence"
}

say "RC $RC ($(docker image inspect "$RC" --format '{{.Id}}')) project $ID"

# --- Package the SDK and install it into a fresh consumer, no monorepo access ---
(cd "$REPO" && npm run -s build:sdk >/dev/null && npm pack ./sdk --pack-destination "$CONSUMER" --silent >/dev/null)
TGZ="$(ls "$CONSUMER"/pulserill-sdk-*.tgz)"
say "SDK archive $(basename "$TGZ") sha256 $(sha256sum "$TGZ" | cut -d' ' -f1) bytes $(stat -c %s "$TGZ")"
cp "$REPO/examples/orders-backend/package.json" "$REPO/examples/orders-backend/server.mjs" "$CONSUMER/"
check "SDK installs from its archive with no registry access" docker run --rm --network none -v "$CONSUMER:/w" -w /w "$NODE_IMAGE" \
  npm install --offline --no-audit --no-fund "./$(basename "$TGZ")"
check "installed package holds only its build output, README and licence" bash -c "cd '$CONSUMER/node_modules/@pulserill/sdk' && ls -A | LC_ALL=C sort | tr '\n' ' ' | grep -qx 'LICENSE README.md dist package.json '"
check "consumer resolves the package entry points" docker run --rm --network none -v "$CONSUMER:/w" -w /w "$NODE_IMAGE" \
  node -e "Promise.all(['@pulserill/sdk','@pulserill/sdk/adapters','@pulserill/sdk/metrics'].map(m=>import(m))).then(([m])=>{if(typeof m.MonitorClient!=='function')process.exit(1)})"

# --- PulseRill, as deployed ---
install_and_enroll
SOURCE='[{"app":"shop","environment":"production","service":"orders-api","type":"api","displayName":"Orders API",
  "metricNames":["http.requests","http.errors","http.duration","http.active","http.timeouts","db.operations","db.failures","db.duration","worker.processed","worker.failed","worker.duration","worker.active","process.rss","process.heap","process.uptime","process.cpu_ms","process.event_loop_ms","process.event_loop_max_ms","sdk.dropped","sdk.flush_failed"],
  "labels":{"route":["/orders","/orders/:id","/slow","/fail"],"operation":["orders.insert","orders.select","orders.fulfil"]},"dependencies":[],"expectedCadenceSeconds":15}]'
register_source "$SOURCE" '{"role":"ingest","owner":"orders","scopes":[{"app":"shop","environment":"production"}],"service":"orders-api"}'

backend() { # backend NAME [ENV=VALUE...]: start the orders API (monitoring per env)
  docker rm -f "$BACKEND_NAME" >/dev/null 2>&1
  local args=() kv
  for kv in "${@:2}"; do args+=(-e "$kv"); done
  docker run -d --name "$BACKEND_NAME" --network "$NET" --ip 172.30.86.50 --add-host pulserill.localhost:172.30.86.10 \
    -e NODE_EXTRA_CA_CERTS=/state/caddy-root.crt -e PORT=3000 "${args[@]}" \
    -v "$CONSUMER:/w:ro" -v "$STATE:/state:ro" -w /w "$NODE_IMAGE" node server.mjs >/dev/null
  for _ in $(seq 1 50); do docker logs "$BACKEND_NAME" 2>&1 | grep -q listening && return 0; sleep 0.2; done
  docker logs "$BACKEND_NAME"; return 1
}
load() { # load PHASE REQUESTS: business load with an exact ledger -> $EVIDENCE/PHASE.json
  docker run --rm --network "$NET" --ip 172.30.86.60 -e BACKEND=http://172.30.86.50:3000 -e PHASE="$1" -e REQUESTS="$2" -e RATE="${RATE:-30}" -e SEED="${SEED:-7}" \
    -v "$Q:/q:ro" "$NODE_IMAGE" node /q/load.mjs > "$EVIDENCE/$1.json"
  local code=$?
  node -e 'const r=require(process.argv[1]); console.log(JSON.stringify({phase:r.phase,mismatches:r.mismatchCount,transport:r.transportErrors,p50:r.latencyMs.p50?.toFixed(2),p95:r.latencyMs.p95?.toFixed(2),p99:r.latencyMs.p99?.toFixed(2),orders:r.stats.orders,monitoring:r.stats.monitoring&&{dropped:r.stats.monitoring.dropped,pending:r.stats.monitoring.pending}}))' "$EVIDENCE/$1.json" >&2
  return $code
}
stop_backend() { # stop_backend PHASE: graceful stop; records time, exit code and SDK shutdown report
  local start end
  start=$(date +%s%N); docker stop -t 15 "$BACKEND_NAME" >/dev/null; end=$(date +%s%N)
  local ms=$(( (end-start)/1000000 )) code; code=$(docker inspect "$BACKEND_NAME" --format '{{.State.ExitCode}}')
  say "$1 backend stop ${ms} ms exit $code $(docker logs "$BACKEND_NAME" 2>&1 | grep 'monitoring shutdown' | tail -1)"
  [ "$code" = 0 ] && [ "$ms" -lt 8000 ]
}
MON=(MONITOR_URL=https://pulserill.localhost "MONITOR_INGEST_TOKEN=$TOKEN" MONITOR_APP=shop MONITOR_ENVIRONMENT=production MONITOR_SAMPLE_RATE=0.1)

# --- P0 baseline without any SDK, P1 healthy monitoring ---
check "P0 backend without monitoring starts" backend p0
check "P0 business load is exact without monitoring" load p0-baseline 600
check "P0 backend stops cleanly" stop_backend p0
SINCE=$(( $(date +%s%3N) - 1000 )); export SINCE
check "P1 backend with monitoring starts" backend p1 "${MON[@]}" INSTANCE=orders-p1
check "P1 business load is exact with monitoring (paced over 20 s: flush cadence and runtime metrics)" load p1-healthy 600
sleep 2
check "P1 backend stops cleanly" stop_backend p1
# Drained, or the only packets left are traces the collector's per-minute trace
# quota deferred past the 5 s shutdown deadline (reported, never hidden).
shutdown_honest() {
  docker logs "$BACKEND_NAME" 2>&1 | sed -n 's/^monitoring shutdown //p' | tail -1 | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { const r = JSON.parse(s); console.log(JSON.stringify(r));
      process.exit(r.state === "drained" || (r.pendingPackets === r.quotaThrottledPackets && r.droppedDuringShutdown === 0 && !r.deadlineReached) ? 0 : 1); });'
}
check "P1 SDK shutdown drained (or deferred only quota-limited traces)" shutdown_honest
sleep 3
INSTANCE=orders-p1 SERVICE=orders-api client console-client.mjs telemetry > "$EVIDENCE/p1-telemetry.json" 2>>"$RESULTS"
check "Console shows exactly what the backend did" node "$Q/verify-telemetry.mjs" "$EVIDENCE/p1-telemetry.json" "$EVIDENCE/p1-healthy.json"

# --- Monitoring failures: business outcomes must not change ---
check "P2 backend starts (collector will be stopped)" backend p2 "${MON[@]}"
dc stop pulserill >/dev/null 2>&1
check "P2 collector stopped (Caddy 502): business load exact" load p2-collector-down 400
check "P2 backend keeps running" bash -c "[ \"\$(docker inspect '$BACKEND_NAME' --format '{{.State.Running}}')\" = true ]"
dc stop caddy >/dev/null 2>&1
check "P3 proxy stopped too (connection refused): business load exact" load p3-proxy-down 400
check "P3 shutdown with monitoring unreachable stays within its deadline" stop_backend p3
check "P4 backend with an invalid ingest token starts" backend p4 MONITOR_URL=https://pulserill.localhost MONITOR_INGEST_TOKEN=hm_000000000000000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA MONITOR_APP=shop MONITOR_ENVIRONMENT=production
check "PulseRill back up for the remaining phases" dc up -d --wait --wait-timeout 120
check "P4 rejected credentials (401): business load exact" load p4-invalid-token 400
check "P4 backend stops cleanly" stop_backend p4
check "P5 backend pointed at a black-hole address starts" backend p5 MONITOR_URL=https://10.255.255.1 "MONITOR_INGEST_TOKEN=$TOKEN" MONITOR_APP=shop MONITOR_ENVIRONMENT=production
check "P5 unanswered monitoring connections: business load exact" load p5-blackhole 400
check "P5 shutdown with hanging transport stays within its deadline" stop_backend p5
check "P6 backend with a one-packet SDK buffer starts" backend p6 "${MON[@]}" MONITOR_MAX_PENDING=1
dc stop pulserill >/dev/null 2>&1
check "P6 full SDK buffer during an outage: business load exact" load p6-buffer-full 600
check "P6 SDK reports what it dropped" node -e 'const r=require(process.argv[1]); process.exit(r.stats.monitoring.dropped>0?0:1)' "$EVIDENCE/p6-buffer-full.json"
check "P6 shutdown with a full buffer stays within its deadline" stop_backend p6
# Recovery in the same process: an outage, then the collector returns. The SDK
# waits out its retry cooldown (15-30 s by design) and must then deliver.
check "P7 backend with default buffers starts during the outage" backend p7 "${MON[@]}" INSTANCE=orders-p7
check "P7a load during the outage is exact" load p7a-outage 200
check "P7 collector recovers" dc up -d --wait --wait-timeout 120
RATE=10 check "P7b business load after recovery is exact (paced over 40 s)" load p7b-recovered 400
sleep 2
check "P7 backend stops cleanly" stop_backend p7
sleep 3
SINCE="$(node -p 'require(process.argv[1]).startedAt' "$EVIDENCE/p7a-outage.json")" INSTANCE=orders-p7 SERVICE=orders-api client console-client.mjs telemetry > "$EVIDENCE/p7-telemetry.json" 2>>"$RESULTS"
check "after recovery the Console shows everything sent since, within the SDK's reported loss" node "$Q/verify-telemetry.mjs" "$EVIDENCE/p7-telemetry.json" "$EVIDENCE/p7a-outage.json" "$EVIDENCE/p7b-recovered.json" --allow-loss

node -e '
  const fs=require("fs"), dir=process.argv[1];
  const rows=fs.readdirSync(dir).filter(f=>/^p\d[a-z]?-.*\.json$/.test(f)&&!f.includes("telemetry")).sort().map(f=>{const r=JSON.parse(fs.readFileSync(dir+"/"+f));return [r.phase,r.mismatchCount,r.transportErrors,r.latencyMs.p50.toFixed(2),r.latencyMs.p95.toFixed(2),r.latencyMs.p99.toFixed(2)].join(" | ")});
  console.log("phase | mismatches | transport errors | p50 ms | p95 ms | p99 ms\n"+rows.join("\n"))' "$EVIDENCE" | tee -a "$RESULTS" >&2
say "RESULT pass=$pass fail=$fail"
[ "$fail" -eq 0 ]
