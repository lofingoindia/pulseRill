#!/usr/bin/env bash
# Run one integration suite against a dedicated disposable server. Never inherit
# a real cluster or pass a password in argv. The only published port is loopback.
set -euo pipefail
for key in $(compgen -e HM_CLICKHOUSE_); do unset "$key"; done
CLICKHOUSE_PASSWORD="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
export CLICKHOUSE_PASSWORD
id="$(docker run -d --rm -p 127.0.0.1::8123 -e CLICKHOUSE_PASSWORD -e CLICKHOUSE_DB=qa_release clickhouse/clickhouse-server:26.8)"
trap 'docker rm -f -v "$id" >/dev/null 2>&1 || :' EXIT
export PULSERILL_TEST_DB_CONTAINER="$id"
export HM_CLICKHOUSE_DATABASE=qa_release
export HM_CLICKHOUSE_READ_PASSWORD="$CLICKHOUSE_PASSWORD"
export HM_CLICKHOUSE_WRITE_PASSWORD="$CLICKHOUSE_PASSWORD"
export HM_CLICKHOUSE_MIGRATE_PASSWORD="$CLICKHOUSE_PASSWORD"
unset CLICKHOUSE_PASSWORD
HM_CLICKHOUSE_URL="http://$(docker port "$id" 8123/tcp)"
export HM_CLICKHOUSE_URL
ready=
for _ in $(seq 60); do
  if node --input-type=module -e '
    const auth = Buffer.from("default:" + process.env.HM_CLICKHOUSE_READ_PASSWORD).toString("base64");
    const result = await fetch(process.env.HM_CLICKHOUSE_URL + "/?database=qa_release", {
      method:"POST", headers:{authorization:"Basic " + auth}, body:"SELECT 1",
      signal:AbortSignal.timeout(1000)
    });
    if (!result.ok || (await result.text()).trim() !== "1") process.exit(1);
  ' 2>/dev/null; then ready=1; break; fi
  sleep 1
done
[[ -n "$ready" ]] || { echo "ClickHouse test server failed to start" >&2; exit 1; }
"$@"
