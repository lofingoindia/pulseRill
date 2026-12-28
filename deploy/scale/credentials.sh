#!/usr/bin/env bash
# Create once on the provisioning machine. Distribute only the file for each role.
set -euo pipefail
umask 077
dir="${1:?provide a new private directory outside the checkout}"
mkdir -m 700 "$dir"
secret() { openssl rand -hex 32; }
printf 'HM_GATEWAY_SECRET=%s\n' "$(secret)" > "$dir/control.env"
cp "$dir/control.env" "$dir/gateway.env"
printf 'PULSERILL_REPLICATION_SECRET=%s\n' "$(secret)" > "$dir/replica.env"
for role in READ WRITE MIGRATE; do
  password="$(secret)"
  digest="$(printf %s "$password" | sha256sum | cut -d' ' -f1)"
  printf 'HM_CLICKHOUSE_%s_SHA256=%s\n' "$role" "$digest" >> "$dir/replica.env"
  printf 'HM_CLICKHOUSE_%s_PASSWORD=%s\n' "$role" "$password" >> "$dir/control.env"
  case "$role" in
    READ) printf 'HM_CLICKHOUSE_READ_PASSWORD=%s\n' "$password" >> "$dir/replica.env" ;;
    WRITE) printf 'HM_CLICKHOUSE_WRITE_PASSWORD=%s\n' "$password" >> "$dir/gateway.env" ;;
  esac
done
