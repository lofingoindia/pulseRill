# Replicas and shards (experimental)

> **Experimental.** Nothing on this page has run on separate hosts at the named rates. Single steps were tried with all roles on one machine. Use one ClickHouse server in production, and see [the qualification record](qualification-record.md) for what was measured.

Use one host per role instance. These Compose overlays assume a private encrypted, attachable Docker overlay network spanning Linux hosts. They publish only Caddy's ports 80 and 443 on gateway and control hosts. Do not publish any database or Keeper port. The same release image runs every PulseRill process. Test these starting sizes against your data before exposing traffic.

| Stage | Gateway hosts | ClickHouse hosts | Keeper hosts | Control |
| --- | --- | --- | --- | --- |
| 2 | 3 × 4 vCPU | ch1, ch2 in shard 1 | keeper1 to keeper3 | one |
| 3 | 10 or more | ch1 to ch8, consecutive pairs in shards 1 to 4 | keeper1 to keeper3 | one |

Start with 32 vCPU, 128 GB RAM and 7.5 TB per database host for the target five billion daily spans per shard at seven days. Use durable block storage with two replicas. For stronger protection on local disks add a third host to every pair, list it in both the stage XML and JSON and set `HM_CLICKHOUSE_QUORUM=2`. With the default quorum of one, losing the only up-to-date disk before replication can lose acknowledged data.

## Provision

1. Prepare Docker Engine with Compose v2 on every host. Use an isolated Swarm network for service discovery. On a manager run `docker swarm init --advertise-addr PRIVATE_IP` if needed, join the other hosts with the private worker join token, then run `docker network create --driver overlay --attachable --opt encrypted pulserill-private`. Allow the Swarm ports and IPsec only between trusted hosts. No Swarm services or public database listeners are needed.
2. Copy `deploy/` unchanged. Run `bash deploy/scale/credentials.sh /secure/pulserill-keys` once on a provisioning machine. Copy only the role's file to `deploy/scale/.env` on each host with mode 600. Keeper needs only its numeric ID. Gateways receive only an INSERT password and the shared internal secret. Preserve the key files encrypted off-host.
3. Use a dedicated CA and a different PEM certificate and private key on each replica, Keeper and control host. In `/etc/pulserill/tls` install `ca.pem`, `node.pem` and `node.key`. Each certificate must cover the corresponding private DNS alias as a SAN, for example `keeper1`, `ch1` or `control.internal`. Include IP SAN `127.0.0.1` on replicas for the local operator. Issue database and Keeper certificates for both client and server authentication. Permit the container service user to read the key, never other host users. Gateways need only `ca.pem`. Keep the CA key offline. Public DNS points each app host's unique domain at its Caddy listener. See [ClickHouse TLS](https://clickhouse.com/docs/guides/sre/configuring-ssl).
4. On each host run the following in `deploy/scale`. For stage 3 replace `stage2.yaml` with `stage3.yaml`. Set exactly one profile on each machine. The two files must use the same topology everywhere.

```sh
cd deploy/scale
dc() { docker compose -f compose.yaml -f stage2.yaml --profile "$ROLE" "$@"; }
```

5. Keeper hosts first. Set `KEEPER_ID=1`, `2` or `3` in the respective private .env. Run `ROLE=keeper`, then `dc up -d` on each host. Confirm a leader and two followers before proceeding. Keeper uses mutual TLS for clients and Raft.
6. On each replica append `PULSERILL_NODE=ch1` and `PULSERILL_SHARD=1` to its private .env using its actual node and shard numbers. Run these commands on each host after the server has started.

```sh
ROLE=replica
dc up -d
dc exec -T replica clickhouse-client --secure --host 127.0.0.1 --port 9440 --query 'CREATE DATABASE IF NOT EXISTS pulserill'
dc exec -T replica clickhouse-client --secure --host 127.0.0.1 --port 9440 --query "SELECT shard_num, replica_num, host_name FROM system.clusters WHERE cluster = 'pulserill'"
```

7. On the control and gateway hosts set `PULSERILL_IMAGE` to the exact release image, and `PULSERILL_DOMAIN` to each host's public domain. Set the same `HM_GATEWAY_COUNT` and `HM_MAX_SPANS_PER_SECOND` everywhere when overriding defaults. The built-in control gateway is excluded from public trace traffic. On the control host create the Owner once, then start the server. On an existing control volume skip bootstrap.

```sh
ROLE=control
dc run --rm --no-deps control node dist-server/console/server/bootstrap/operator.js bootstrap
dc up -d
```

8. Check readiness, enroll MFA and register sources. Start each gateway with `ROLE=gateway` then `dc up -d`. Check each HTTPS `/readyz`. Route only POST requests to `/v1/traces` and `/v1/ingest/traces` to these gateways. Route everything else to control. For one SDK endpoint use an HTTPS application load balancer with host and SNI set to each backend's domain. Allow 4 MiB request bodies. Block `/internal/*` at the edge. The separate TLS endpoint `https://control.internal:9443` requires the shared gateway secret. Gateway settings refresh every five seconds, counters every ten seconds. During a control outage cached credentials, including recently revoked ones, may work for up to `HM_GATEWAY_SETTINGS_TTL_S` (default 900). A restarted gateway needs a fresh snapshot. During a control outage, [ambiguous exports](clickhouse.md#writes-limits-and-outages) receive a retryable 503 when a previous decision cannot be established.

## Growth and recovery

Gateways share a limit of 1,000 distinct operation names per service. The control plane registers only their hashes in SQLite. A gateway asks for the registry on a cache miss and uses a 250 ms timeout. Unknown operations during a control outage or beyond the limit roll up under `(other)`. Raw span names remain unchanged.

Keep stable node and shard names. Stage 2 uses a 410,000-entry deduplication window. Stage 3 assumes a central Collector tier batching 8,192 spans per request, with at least 105,000 entries per shard. Size the window for twice the peak request rate times 600 seconds. Increase it for smaller batches or requests touching more partitions. Never lower it during a transition.

Provision new nodes and their databases first. Update the read topology XML on all replicas to include existing and new shards and verify `system.clusters`. Upgrade the control overlay to initialize the new replicas. Confirm all tables are ready before rolling gateways one at a time to the new shard list. For a planned transition drain senders and let outstanding retries finish. During an online transition retries crossing the layout boundary can duplicate spans. Old shards must stay readable through retention. A replica reordering within a shard preserves retry identity. Back up the SQLite control volume and snapshots of every shard at a coordinated cut.

## Disposable fault lab

Use the stage 3 topology on control and all eight replica hosts, with three gateways initially running the stage 2 overlay. On control and gateways override `HM_GATEWAY_COUNT=3`, `HM_MAX_SPANS_PER_SECOND=800000` and `HM_CLICKHOUSE_DEDUP_WINDOW=410000`. Use a distinct lab cluster and CA. Provide SSH aliases `pulserill-lab-gw1` through `pulserill-lab-gw3` and `pulserill-lab-ch1` through `pulserill-lab-ch8`. Each remote checkout must be at `/opt/pulserill`. On each host write its exact short alias (e.g. `gw2`) to `/etc/pulserill/disposable-qa` only on a disposable machine. The runner needs pinned SSH host keys and noninteractive Docker access.

For the supplied Compose lab set `PULSERILL_QA_CH_DATABASE=pulserill` and `PULSERILL_QA_DEDICATED_LAB=1` on the disposable runner. All replicas must be reachable when bootstrapping the control plane.

Use `chmod +x deploy/scale/lab-fault.sh` and set `PULSERILL_QA_FAULT_HOOK="$PWD/deploy/scale/lab-fault.sh"` for the cluster qualification runner. The hook switches gateway 2 to its second replica, stops gateway 3 and replica 1, recovers both, expands the writers to four shards and checks replication. If the run stops early, restore each lab host with its original profile before retrying. This gate requires real infrastructure and has not been run.
