# Queue registration, snapshots and read APIs

This contract observes existing queues. It never creates a queue, claims a job, acknowledges a message, retries work, pauses workers or reads business payloads. RabbitMQ and BullMQ adapters are optional. Other integrations, including an existing SQL job table, can report reviewed engine aliases through the same SDK or HTTP contract.

## Reviewed registration

Use the existing signed, audited `POST /v1/registrations` service mutation, with its current revision and provisioning authority. The full `registration` may include up to 20 exact queue tuples:

```json
{
  "queues": [
    {
      "engine": "rabbitmq",
      "queue": "orders",
      "vhost": "tenant",
      "displayName": "Order processing",
      "role": "observer",
      "capabilities": [
        "ready",
        "unacknowledged",
        "consumers",
        "oldest_message_age"
      ],
      "metrics": ["queue.ready", "queue.unacknowledged", "queue.consumers"]
    }
  ]
}
```

This is an excerpt, not a complete registration mutation. See [online management](online-management.md) for the complete envelope and actor signature. `role` is descriptive (`producer`, `consumer`, `observer`), defaulting to `observer`; it grants no broker or collector authority. Engine, queue and optional vhost are safe operator aliases matching the existing code pattern, at most 96 characters. They are never credentials, broker URLs or raw resource paths. Tuples are unique per source. Different services and environments can register the same tuple independently; the label arrays do not create a Cartesian queue inventory.

Declare at most 32 unique capability names and 32 unique built-in historical metric names per tuple. Historical names must also occur in the source's `metricNames`; their engine/queue/vhost aliases must occur in the corresponding source label allowlists. `metrics:[]` permits capability-only reporting without claiming historical series. Custom metrics retain their separate definition/query contract and are not included in this built-in discovery list. Queue registration is optional, so existing V1 sources remain valid. Observations require an explicit tuple registration. Removing a tuple hides it from current discovery; historical metric retention remains independent.

## Snapshot ingestion

`POST /v1/ingest/queues` requires the existing single-service ingest credential. Send the usual version-1 identity, boot, sequence and UTC-minute `start/end` envelope, plus `queues` (1–20 entries):

```json
{
  "engine": "rabbitmq",
  "queue": "orders",
  "vhost": "tenant",
  "observedAt": 1791590400000,
  "capabilities": [
    {
      "name": "ready",
      "state": "available",
      "source": "queue",
      "value": 4,
      "unit": "count"
    },
    { "name": "oldest_message_age", "state": "unsupported", "source": "queue" }
  ]
}
```

The example is one `queues` entry; replace its timestamp with the actual measurement time. `observedAt` is Unix milliseconds, no more than 24 hours old or five seconds after the batch end. It can predate the transport interval because a cached probe must preserve its original measurement. The envelope still obeys the five-minute ingestion window. Duplicate tuples/names, unregistered capabilities, unknown fields, business payloads and nonfinite/out-of-range values are rejected. The six capability states are `available`, `unsupported`, `permission_denied`, `not_configured`, `unavailable`, `stale`. Only `available` may carry a numeric value (0–1e15). Units are `ms`, `count`, `bytes`, `seconds`, `ratio`; source is `client`, `server`, `probe`, `queue`, `process`.

Receipts, shared source/application/global quotas, latest observations and SSE sequence changes commit together. An observation costs one quota point plus one per capability. Retry the identical kind/boot/sequence payload; changed replays return `batch_conflict`. The latest table holds one row per admitted instance/boot/tuple. Equal or older measurement timestamps cannot overwrite its value or refresh its receipt time. Indexed maintenance expires entries after 24 hours, in batches of at most 500; instance deletion cascades. Metric rollups remain the historical store, and ingestion never contacts a broker.

## SDK transport and cost

Call `client.queueObservation(observation)` for capability-only reporting, or `recordQueueObservation(client, observation)` from the `queues` export to also record known available built-in gauges. Native `recordRabbitSnapshot` and `recordBullSnapshot` call this path. SDK snapshots copy only allowed metadata fields, coalesce the newest timestamp per tuple, and cap pending tuples at 20 and capabilities at 32. Calls perform no network I/O. No new timer, mandatory queue driver, Redis connection or queue scan is introduced.

Each existing background flush with new snapshots adds **one optional queue HTTP packet**, in addition to any metric/heartbeat packets. It shares the finite packet queue, deadlines, retry count, cooldown and one outstanding transport operation. This is a measurable additional cold-path ingestion cost, not zero overhead. A V1 collector does not implement the new endpoint; snapshot reads require V2 even though existing metric/heartbeat ingestion remains compatible. Final sustained performance/capacity acceptance is still pending.

## Read contracts

Both endpoints require a read credential authorized for exact `app` and `environment`:

| Endpoint                | Additional selection                                                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/queues`        | Optional `service`, `instance`, `engine`, `queue`, `vhost`, `limit`, `cursor`                                         |
| `GET /v1/queues/:queue` | Required `service` and `engine`; optional `vhost` and `instance`. The path queue must equal any supplied query queue. |

List pages default to 10, maximum 20 (also bounded by the deployment query ceiling). Returned `q1_...` cursors are opaque and bound to scope and filters; pass unchanged. Binary service/engine/queue/vhost ordering resolves ties. Changing filters with a cursor returns `invalid_queue_cursor`. An unregistered exact detail tuple returns `queue_not_found`; no other vhost is substituted. On list/history/trace queries, omitted vhost means all vhosts; `vhost=` explicitly selects the absence of a vhost label. On detail, omitted/empty vhost identifies the tuple registered without a vhost.

Each view includes reviewed metadata, `observationState` (`unobserved`, `observed`, `stale`), `coverage` (`unobserved`, `partial`, `reported`), `missingCapabilities`, `freshnessMs`, nullable `current`, exact `historyQuery`, and `aggregation:"latest_observer_never_summed"`. `reported` means every declared name was supplied, not that every capability is supported or healthy. Current evidence identifies instance/boot and original `measuredAt`/`receivedAt`, with `evidence:"source_reported"`. Missing evidence remains null. Freshness is the larger of policy stale time and twice source cadence. Stale available values retain their numeric evidence but change state to `stale`; unsupported/denied/unconfigured states remain explicit. Removed capability declarations are filtered from old snapshots.

Without an instance filter, current selects the newest original observation across retained source instances; it does **not** sum observers of the same global queue. Use an instance filter to examine one observer. Rabbit ready/unacknowledged and Bull waiting/active/delayed remain distinct, and retained failures are not a new-failure rate. The contract does not invent a universal queue health color or zero for unsupported measurements.

Use `historyQuery` with `/v1/metrics`, adding a declared metric and bounded time range, or with `/v1/traces`, adding kind/error filters as needed. The selector always includes vhost (empty for no label), preventing accidental merging of another namespace. Histograms merge bucket counts only after selection; gauge observers are not summed. Trace retention/sampling can omit producer/consumer evidence and does not prove complete execution. SSE carries only coalesced sequence invalidations; refetch authorized snapshots after changes/reconnects.

An admin gateway in your own application can forward these reads with a read credential for the exact scope. Queue registration uses `POST /v1/registrations` as described in [online management](online-management.md).

## SQL-backed scheduled work

The sample app source example registers `(sql-jobs,notification-due)` on `scheduled-worker`. The existing 60-second runtime observation records `queue.waiting` and one capability snapshot from the same bounded SQL result. It adds no SQL query, queue driver, Redis connection, claim, retry, acknowledgment or business-request monitoring dependency.

`waiting` counts up to 200 pending notification-due candidates whose due and optional retry timestamps have arrived. Future retries are deliberately excluded, along with future-due, completed, cancelled and failed work. These are observable candidates; the worker still rechecks eligibility when executing. They are not the entire backlog, an active-worker count, or guaranteed successful deliveries.

`waiting_capped=1` means the count may be a lower bound. `oldest_eligible_age` uses the later of due time and the last owner-scheduled retry time, in seconds. It is available only when the bounded sample covers fewer than 200 eligible candidates; at the cap it is `unavailable`, without an invented zero. The existing `worker.oldest_due_seconds` retains its original overdue-since-due meaning and must not be relabeled as time waiting after a retry. Queue capabilities also report the real scheduler freshness, durable progress cursor and cumulative scheduler failure count. Worker count, active jobs and delayed inventory remain `unsupported` because this projection does not scan or invent them.

Updating an existing installation requires the normal audited full source-registration mutation, including the example's queue tuple, capability names, `queue.waiting` metric and engine/queue labels.

## Verification

`tests/queues.test.ts` covers transactional retries/quotas, reviewed registration/CAS/audit, bounded SDK copying/coalescing, exact tuple HTTP pagination, stale/unsupported/missing states, separate observers, current-row expiry/cascade, empty-vhost metric/trace selection and real SSE revocation. The native RabbitMQ/BullMQ matrices additionally read actual adapter measurements through the authenticated queue endpoint.
