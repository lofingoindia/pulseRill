#!/usr/bin/env bash
# Breaks the Docker deployment while packets arrive, on an isolated Compose
# project using deploy/ as shipped and small disks of its own: every process
# killed, ClickHouse stopped, hung and slowed down, full disks, malformed and
# oversized requests, another app's credentials, everything restarted. Then it
# compares what was sent, acknowledged and stored (ledger.mjs).
#
#   [MEMORY=4g] scripts/docker-qualification/faults.sh [RC_IMAGE]
# Needs root (loop devices, signals to container processes), ports 80/443 free
# and the 172.30.86.0/24 subnet unused. MEMORY bounds all containers together,
# as a host with that much RAM would; it needs the cgroupfs driver and cgroup v1.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
RC="${1:-pulserill:$(node -p "require('$REPO/package.json').version")}"
# shellcheck source=common.sh
source "$REPO/scripts/docker-qualification/common.sh"
[ "$(id -u)" = 0 ] || { say "SKIP: needs root"; exit 1; }
SENDER="$ID-ledger" GROUP="/sys/fs/cgroup/memory/$ID"
extra_cleanup() {
  docker rm -f "$SENDER" >/dev/null 2>&1
  dc down --timeout 20 >/dev/null 2>&1
  docker volume rm "$ID-data" "$ID-clickhouse" >/dev/null 2>&1
  umount "$WORK/data" "$WORK/clickhouse" 2>/dev/null
  [ ! -d "$GROUP" ] || rmdir "$GROUP"
}
say "RC $RC ($(docker image inspect "$RC" --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}')) project $ID"

# --- Two small disks, and as much memory as the smallest documented host ---
disk() { # disk NAME MIB VOLUME
  truncate -s "$2M" "$WORK/$1.img" && mkfs.ext4 -q -F "$WORK/$1.img" && mkdir -p "$WORK/$1" && mount -o loop "$WORK/$1.img" "$WORK/$1" \
    && mkdir "$WORK/$1/volume" && docker volume create --opt type=none --opt o=bind --opt device="$WORK/$1/volume" "$3" >/dev/null
}
disk data 512 "$ID-data" && disk clickhouse 3072 "$ID-clickhouse" || { say "ABORT: no disks"; exit 1; }
chown 1000:1000 "$WORK/data/volume"; chmod 700 "$WORK/data/volume"
echo "PULSERILL_CLICKHOUSE_VOLUME=$ID-clickhouse" >> "$DEPLOY/.env"
if [ -n "${MEMORY:-}" ]; then
  mkdir "$GROUP" && echo "$MEMORY" > "$GROUP/memory.limit_in_bytes" || { say "ABORT: no cgroup"; exit 1; }
  { echo "services:"; for s in pulserill clickhouse caddy; do printf '  %s: { cgroup_parent: /%s, mem_limit: %s }\n' "$s" "$ID" "$MEMORY"; done; } > "$DEPLOY/compose.override.yaml"
  say "all containers together have $MEMORY of memory"
fi

install_and_enroll
register_source "[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\",\"service\":\"api\",\"type\":\"api\",\"displayName\":\"Shop API\",\"metricNames\":[\"http.requests\"],\"labels\":{},\"dependencies\":[],\"expectedCadenceSeconds\":60},
  {\"app\":\"other\",\"environment\":\"$ENVIRONMENT\",\"service\":\"api\",\"type\":\"api\",\"displayName\":\"Other API\",\"metricNames\":[\"http.requests\"],\"labels\":{},\"dependencies\":[],\"expectedCadenceSeconds\":60}]" \
  "{\"role\":\"ingest\",\"owner\":\"shop\",\"scopes\":[{\"app\":\"$APP\",\"environment\":\"$ENVIRONMENT\"}],\"service\":\"api\"}"
issue() { # issue APP -> a read credential
  (cd "$DEPLOY" && echo "{\"role\":\"read\",\"owner\":\"qa\",\"scopes\":[{\"app\":\"$1\",\"environment\":\"$ENVIRONMENT\"}]}" \
    | docker compose run --rm -T pulserill node /app/dist/src/operator.js issue /dev/stdin 2>/dev/null) | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token))'
}
dc stop pulserill >/dev/null 2>&1
READ="$(issue "$APP")" OTHER="$(issue other)"
dc up -d --wait --wait-timeout 120 >/dev/null 2>&1

ready() { dc exec -T pulserill node -e "fetch('http://127.0.0.1:4187/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; }
restarts() { docker inspect -f '{{.RestartCount}}' "$(dc ps -aq "$1")"; }
not_ready() { ! ready; }
restarted() { [ "$(restarts "$1")" -gt "$2" ]; } # restarted SERVICE COUNT_BEFORE
all_restarts() { echo "$(restarts pulserill) $(restarts clickhouse) $(restarts caddy)"; }
crash() { # crash SERVICE; between two starts a container has process 0
  local pid; pid="$(docker inspect -f '{{.State.Pid}}' "$(dc ps -q "$1")")"
  [ "$pid" -gt 0 ] && kill -9 "$pid"
}
api() { # api TOKEN PATH [CURL ARGUMENTS...] -> status
  curl -s -o "$WORK/answer" -w '%{http_code}' --max-time 15 --resolve pulserill.localhost:443:127.0.0.1 --cacert "$STATE/caddy-root.crt" \
    -H "Authorization: Bearer $1" "${@:3}" "https://pulserill.localhost$2"
}
answers() { # answers STATUSES TOKEN PATH [CURL ARGUMENTS...]
  local got; got="$(api "${@:2}")"; echo "$got $3 $(head -c 200 "$WORK/answer")"; [[ " $1 " == *" $got "* ]]
}
one_span() { # a trace packet of its own
  node -e 'const id=require("crypto").randomBytes(16).toString("hex"),n=Date.now();console.log(JSON.stringify({resourceSpans:[{resource:{attributes:[{key:"service.name",value:{stringValue:"api"}}]},scopeSpans:[{spans:[{traceId:id,spanId:id.slice(16),name:"GET /one",kind:2,startTimeUnixNano:n-50+"000000",endTimeUnixNano:n-10+"000000",attributes:[],status:{}}]}]}]}))' > "$WORK/span"
}
metrics() { # metrics STATUS: a metric packet of its own
  node -e 'const end=Date.now()-20,[,app,environment]=process.argv;console.log(JSON.stringify({version:1,app,environment,service:"api",instance:"one",boot:require("crypto").randomUUID(),sequence:1,start:Math.max(end-5,Math.floor(end/60000)*60000),end,metrics:[{name:"http.requests",value:1,labels:{}}]}))' "$APP" "$ENVIRONMENT" > "$WORK/metrics"
  answers "$1" "$TOKEN" /v1/ingest/metrics -H 'Content-Type: application/json' --data-binary @"$WORK/metrics"
}
traces() { one_span; answers "$1" "$TOKEN" /v1/traces -H 'Content-Type: application/json' --data-binary @"$WORK/span"; } # traces STATUSES

docker run -d --name "$SENDER" --network "$NET" --ip 172.30.86.101 --user 0 --add-host pulserill.localhost:172.30.86.10 \
  -e NODE_EXTRA_CA_CERTS=/state/caddy-root.crt -e ENDPOINT=https://pulserill.localhost -e TOKEN="$TOKEN" -e APP="$APP" -e ENVIRONMENT="$ENVIRONMENT" \
  -v "$Q:/q:ro" -v "$STATE:/state" --entrypoint node "$RC" /q/ledger.mjs send >/dev/null
sleep 10

# --- Kill every process ---
for service in pulserill clickhouse caddy pulserill clickhouse; do
  before="$(restarts "$service")"
  crash "$service"
  check "$service killed: Docker starts it again" within 20 restarted "$service" "$before"
  check "and traces are stored again" within 60 traces 200
  sleep 5
done

# --- ClickHouse away, hung and slow ---
dc stop clickhouse >/dev/null 2>&1
check "ClickHouse stopped: trace packets get 503, to be sent again" within 30 traces 503
check "and the rest of PulseRill goes on" ready
check "and the Console page loads" answers 200 none /
sleep 20
dc start clickhouse >/dev/null 2>&1
check "ClickHouse back: traces are stored again" within 90 traces 200
dc pause clickhouse >/dev/null 2>&1
check "ClickHouse hung: trace packets get 503, or no answer within 15 s" within 60 traces "503 000"
check "and the rest of PulseRill goes on" ready
sleep 15
dc unpause clickhouse >/dev/null 2>&1
check "ClickHouse goes on: traces are stored again" within 90 traces 200
query_ms() { local start; start="$(date +%s%3N)"; dc exec -T clickhouse clickhouse-client --query "SELECT 1" >/dev/null && echo $(( $(date +%s%3N) - start )); }
quick="$(query_ms)"
docker update --cpu-quota 5000 --cpu-period 100000 "$(dc ps -q clickhouse)" >/dev/null # a twentieth of a CPU
slow="$(query_ms)"
check "ClickHouse is at least three times slower ($quick -> $slow ms)" test "$slow" -gt $(( quick * 3 ))
sleep 30
docker update --cpu-quota -1 "$(dc ps -q clickhouse)" >/dev/null
check "ClickHouse slow for 30 s, then traces are stored again" within 90 traces 200

# --- Full disks ---
before="$(all_restarts)"
fill() { dd if=/dev/zero of="$WORK/$1/filler" bs=1M >/dev/null 2>&1; df -Pm "$WORK/$1" | tail -1; }
empty() { rm -f "$WORK/$1/filler"; }
say "$(fill clickhouse)"
check "ClickHouse disk full: trace packets get 503, to be sent again" within 90 traces 503
sleep 10
empty clickhouse
check "space again: they are stored" within 120 traces 200
say "$(fill data)"
check "control disk full: metric packets get 503, to be sent again" within 60 metrics 503
check "and /readyz says so" within 60 not_ready
empty data
check "space again on the control disk: they are stored" within 120 metrics 200
check "and PulseRill is ready again" within 60 ready
check "no process ended because of a full disk" equals "$(all_restarts)" "$before"

# --- Malformed and oversized requests ---
json=(-H 'Content-Type: application/json')
head -c 5000000 /dev/zero | tr '\0' ' ' > "$WORK/large"
head -c 2000000 /dev/zero | gzip > "$WORK/zeros.gz"
head -c 900000000 /dev/zero | gzip > "$WORK/bomb.gz"
node -e 'process.stdout.write("[".repeat(500000))' > "$WORK/deep"
head -c 100000 /dev/urandom > "$WORK/random"
for path in /v1/traces /v1/ingest/traces /v1/ingest/metrics /v1/ingest/events; do
  check "$path refuses a truncated body" answers 400 "$TOKEN" "$path" "${json[@]}" --data-binary '{"resourceSpans":[{'
  check "$path refuses 500,000 open brackets" answers "400 413" "$TOKEN" "$path" "${json[@]}" --data-binary @"$WORK/deep"
  check "$path refuses 5 MB" answers 413 "$TOKEN" "$path" "${json[@]}" --data-binary @"$WORK/large"
  check "$path refuses another content type" answers "400 415" "$TOKEN" "$path" -H 'Content-Type: text/plain' --data-binary x
  check "$path refuses an unknown credential" answers 401 "hm_$(printf '0%.0s' {1..24}).$(printf 'A%.0s' {1..43})" "$path" "${json[@]}" --data-binary '{}'
done
check "random bytes as protobuf are refused" answers 400 "$TOKEN" /v1/traces -H 'Content-Type: application/x-protobuf' --data-binary @"$WORK/random"
check "gzip that is not JSON is refused" answers 400 "$TOKEN" /v1/traces "${json[@]}" -H 'Content-Encoding: gzip' --data-binary @"$WORK/zeros.gz"
check "a gzip bomb of 900 MB is refused" answers 413 "$TOKEN" /v1/traces "${json[@]}" -H 'Content-Encoding: gzip' --data-binary @"$WORK/bomb.gz"
check "none of it ended a process" equals "$(all_restarts)" "$before"
check "and PulseRill is ready" ready

# --- Another app's data ---
range="from=$(( ($(date +%s) - 3600) * 1000 ))&to=$(date +%s)000"
scope="app=$APP&environment=$ENVIRONMENT"
check "the app's own credential lists its traces" answers 200 "$READ" "/v1/traces?$scope&service=api&limit=1&$range"
TRACE="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).data[0].id' "$WORK/answer")"
check "and opens one" answers 200 "$READ" "/v1/traces/$TRACE?$scope"
for path in "/v1/traces?$scope&service=api&$range" "/v1/traces/$TRACE?$scope" "/v1/metrics?$scope&service=api&metric=http.requests&$range" \
  "/v1/events?$scope&$range" "/v1/services?$scope" "/v1/incidents?$scope" "/v1/capacity?$scope" "/v1/settings?$scope"; do
  check "another app's credential is refused at ${path%%\?*}" answers 403 "$OTHER" "$path"
done
check "the trace does not exist in the other app" answers 404 "$OTHER" "/v1/traces/$TRACE?app=other&environment=$ENVIRONMENT"
check "an ingest credential reads nothing" answers 403 "$TOKEN" "/v1/traces?$scope&service=api&$range"
check "a read credential writes nothing" answers 403 "$READ" /v1/traces "${json[@]}" --data-binary @"$WORK/span"

# --- Everything at once, then the sums ---
dc restart --timeout 20 >/dev/null 2>&1
check "everything restarted under load: traces are stored again" within 120 traces 200
for service in pulserill clickhouse caddy; do crash "$service"; done
check "everything killed at once: traces are stored again" within 120 traces 200
sleep 10
say "$(docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | grep "$ID-[pc]" | tr '\n' ' ')"
if [ -d "$GROUP" ]; then
  say "peak memory of all containers: $(( $(cat "$GROUP/memory.max_usage_in_bytes") / 1048576 )) MiB (with the page cache)"
  check "no process ended for lack of memory" equals "$(cat "$GROUP"/memory.oom_control "$GROUP"/*/memory.oom_control | awk '/^oom_kill / { n += $2 } END { print n + 0 }')" 0
fi
check "the sender delivers what it still has" docker stop --timeout 180 "$SENDER"
check "and ends by itself" equals "$(docker inspect -f '{{.State.ExitCode}}' "$SENDER")" 0
sums="$(dc run --rm --no-deps -T -v "$Q:/q:ro" -v "$STATE:/state:ro" --user 0 pulserill node /q/ledger.mjs verify 2>>"$RESULTS")"; code=$?
say "$sums"
check "sent, acknowledged and stored are equal, and nothing is stored twice" test "$code" -eq 0
dc stop pulserill >/dev/null 2>&1
check "quick_check ok" quick_check
say "RESULT pass=$pass fail=$fail"
[ "$fail" -eq 0 ]
