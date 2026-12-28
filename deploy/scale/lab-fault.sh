#!/usr/bin/env bash
# The load runner executes this hook against explicitly designated QA hosts.
set -euo pipefail
[[ "${PULSERILL_QA_TOKEN:-}" =~ ^[a-f0-9-]{36}$ ]] || exit 2
action="${1:?}"
lab() {
  local host="$1" command="$2"
  ssh -o BatchMode=yes -o ConnectTimeout=4 -o StrictHostKeyChecking=yes "pulserill-lab-$host" \
    bash -s -- "$host" "$command" <<'REMOTE' >&2
set -euo pipefail
cd /opt/pulserill/deploy/scale
[[ "$(cat /etc/pulserill/disposable-qa)" == "$1" ]]
dc() { docker compose -f compose.yaml -f "$stage.yaml" "${extra[@]}" --profile "$role" "$@"; }
extra=()
case "$1" in
  gw[1-3]) stage=stage2; role=gateway ;;
  ch[1-8]) stage=stage3; role=replica ;;
  *) exit 2 ;;
esac
case "$2" in
  stop)
    dc stop "$role"
    [[ -z "$(dc ps -q --status running "$role")" ]]
    ;;
  switch|expand|recover)
    if [[ "$2" == switch ]]; then extra=(-f lab-switch.yaml); fi
    if [[ "$2" == expand ]]; then stage=stage3; fi
    if [[ "$role" == gateway ]]; then
      dc up -d --force-recreate --wait --wait-timeout 60
      dc exec -T gateway node --input-type=module -e '
        const layout = JSON.parse(process.env.HM_CLICKHOUSE_SHARDS);
        if (layout.length !== Number(process.argv[1]) ||
            layout[0][0] !== "https://" + process.argv[2] + ":8443") process.exit(1);
        const until = Date.now() + 20000;
        while (Date.now() < until) {
          if (await fetch("http://127.0.0.1:4187/readyz").then(r=>r.ok,()=>false)) process.exit(0);
          await new Promise(r => setTimeout(r, 200));
        }
        process.exit(1);
      ' "$([[ "$stage" == stage3 ]] && echo 4 || echo 1)" "$([[ "$2" == switch ]] && echo ch2 || echo ch1)"
    else
      dc start replica
      [[ -n "$(dc ps -q --status running replica)" ]]
    fi
    ;;
  sync)
    db() { dc exec -T replica clickhouse-client --host 127.0.0.1 --secure --port 9440 --query "$1"; }
    for table in spans trace_index service_minute; do
      db "SYSTEM SYNC REPLICA pulserill.$table LIGHTWEIGHT"
    done
    [[ "$(db "SELECT count() FROM system.replicas WHERE database='pulserill' AND table IN ('spans','trace_index','service_minute') AND NOT is_readonly AND active_replicas >= 2 AND inserts_in_queue=0")" == 3 ]]
    ;;
  *) exit 2 ;;
esac
REMOTE
}
case "$action" in
  switch-replica) lab gw2 switch ;;
  stop-gateway) lab gw3 stop ;;
  stop-replica) lab ch1 stop ;;
  recover) lab ch1 recover; lab gw3 recover ;;
  expand-shards) for i in {1..3}; do lab "gw$i" expand; done ;;
  await-sync) for i in {1..8}; do lab "ch$i" sync; done ;;
  *) exit 2 ;;
esac
printf '{"action":"%s","verified":true}\n' "$action"
