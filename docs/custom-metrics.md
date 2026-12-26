# Registered custom metrics

Custom metrics extend the built-in catalog without opening arbitrary runtime names or labels. Definitions belong to one exact application, environment and service. Ingest credentials cannot create them. The existing non-hierarchical admin credential and a request-bound signed actor assertion are required for `POST /v1/metric-definitions`. The collector stays running and owns the transaction, revision check, nonce consumption and audit.

## Definition and ingestion

Register this body with the same actor signing contract as settings mutations, signing the complete body and the exact `POST /v1/metric-definitions` path:

```json
{
  "definition": {
    "app": "hotel",
    "environment": "production",
    "service": "api",
    "name": "custom.hotel.checkin.duration",
    "kind": "histogram",
    "unit": "ms",
    "description": "Front desk processing duration",
    "labels": { "operation": ["front-desk"] },
    "bucketProfile": "duration-ms",
    "updateBehavior": "samples",
    "signed": false,
    "maxSeries": 1,
    "maxSamplesPerMinute": 1000,
    "expectedCadenceSeconds": 15,
    "enabled": true
  },
  "revision": 0,
  "reason": "Approved bounded check-in processing duration"
}
```

The service must already be registered in that exact scope. Creation supplies revision zero; the response supplies a durable definition with revision one plus actor, reason, creation/change timestamps and conservative byte estimates (`dailyBytes`, `retainedBytes`: daily growth and full-retention size at the service's active instances when the definition or the retention policy last changed, or at the last restart). `GET /v1/metric-definitions?app=hotel&environment=production&service=api` returns definitions and the deployment's enforced bounds. Read credentials have only their explicitly allowed scopes.

Pass the reviewed response definition to the SDK at initialization:

```ts
const monitor = new MonitorClient({
  endpoint,
  token,
  app: "hotel",
  environment: "production",
  service: "api",
  instance: "hotel-api-1",
  customDefinitions: [approvedDefinition],
});
const recordDuration = monitor.bindCustom("custom.hotel.checkin.duration", {
  operation: "front-desk",
});
recordDuration(125);
```

Binding validates and freezes a local copy once. Each call updates bounded memory; it performs no network registration or lookup. Built-in `bind` remains limited to its typed catalog. A custom binding requires every declared fixed label and rejects any additional label or unapproved value. Names use `custom.` followed by at most 56 lowercase letters, digits, dots or underscores, starting with a letter. Fixed label keys use lowercase letters/digits/underscores, at most 32 characters, starting with a letter; at most four keys and twenty explicitly approved values per key are allowed. Identity-like/customer-provided labels are never suitable for registration.

HTTP integrations submit the existing identity/receipt envelope to `/v1/ingest/metrics`, with a metric such as:

```json
{
  "name": "custom.hotel.checkin.duration",
  "labels": { "operation": "front-desk" },
  "definitionRevision": 1,
  "count": 1,
  "sum": 125,
  "buckets": [0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]
}
```

Buckets are disjoint, with a final overflow bucket. Every packet is independently checked against the collector's current definition. Wrong owner/revision, disabled or unregistered names, arbitrary labels, wrong shape, negative counter/histogram values and inconsistent bucket totals are rejected; a label key or value the definition does not declare drops only that entry (`label_not_registered`, below). Counters are nonnegative integer interval deltas; gauges are finite latest values and permit negative values only when explicitly defined as signed. Histograms accept nonnegative finite samples. Counters/gauges submit `value`, without histogram fields. Histograms submit `count`, `sum` and `buckets`, without `value`. Existing receipt replay/conflict, overlap, timestamp, body and global quotas still apply; any other rejection rolls back the entire batch.

## Semantics and history

The five profiles are `duration-ms`, `duration-seconds`, `bytes`, `count`, and `ratio`; their matching units and immutable boundaries are exported from `@pulserill/sdk/custom`. Millisecond boundaries equal the V1 built-in duration boundaries. No arbitrary per-instance buckets are accepted.

Kind, unit, bucket profile, update behavior, signedness, maximum series/samples, cadence and label keys are immutable. Descriptions and enabled state may change; label values may only expand within the original series reservation. Every change needs the current revision, actor proof and audit reason. Mathematical changes require a new versioned name. A changed revision requires refreshing the SDK's reviewed local definition; older instances are rejected until updated, without affecting their business requests.

Disabling retains the definition, its series reservation and historical rows. History and percentile calculations still use the original profile, including aggregation across instances and coarser resolutions. Custom aggregate queries require the owning `service`, preventing different services with identically named custom metrics from mixing incompatible semantics. Gauges remain separate per instance and do not support sum aggregation. Historical definitions are not deleted by maintenance.

## Capacity

Default environment ceilings are 32 definitions per service, 128 per app, 32 reserved series per custom metric, 10,000 accepted custom samples per minute and 8 MiB estimated daily growth per definition. Deployment variables can lower these bounds. Fixed-label combinations must fit the metric's reservation; total reservations also fit the existing service/app series ceilings, including the built-in series written in the last hour. Actual ingestion additionally checks series and all-instance minute quotas. For counters the delta value consumes the allowance, histograms consume their sample count, and gauges consume one submitted observation.

A custom entry is dropped on its own, and the rest of the packet, built-in metrics included, is stored and acknowledged with HTTP 200, when:

- `custom_sample_limit`: it would exceed its definition's `maxSamplesPerMinute` (counted per metric across all its series and instances, per UTC minute);
- `custom_storage_reservation`: the definition's estimated daily growth at the service's active instances is over `HM_MAX_CUSTOM_DAILY_MB` (see below), for example after an extra instance of the service. Only that definition's entries are dropped, and it fits again on its own once instances stop sending;
- `custom_series_limit`: it would add a series past the definition's `maxSeries` (series written in the last hour);
- `series_limit`: it would add a series past the service's or app's series ceiling (`HM_MAX_SERIES`, `HM_MAX_APP_SERIES`, counting series written in the last hour), for example after built-in series filled the room left beside the reservations or the ceiling was lowered;
- `label_not_registered`: a label key or value is not declared by the definition (an SDK with an older copy of the definition).

Built-in metrics (every name in `sdk/metrics.ts`) need no registration. A registered service stores any built-in name with any schema-valid value of its built-in labels (`route`, `method`, `outcome`, `operation`, `stage`, `dependency`, `queue`, `vhost`, `engine`), whatever its registration's `metricNames` and `labels` list, so a new route, an Express CORS preflight's `*` route or a new worker stage is stored the moment app code sends it. The registration's `metricNames` and `labels` remain the reviewed description of the service: the Console's service pages offer the registered metric names, and [queue tuples](queues.md) must name registered metrics and labels; they never drop built-in data. The series ceiling, not the registration, bounds a service's cardinality: a built-in entry that would add a series past the service's or app's ceiling is dropped alone with `series_limit`, like a custom entry, and the rest of the packet is stored. The ceilings count active series, those written in the last hour (the hour of history that is never evicted, see [storage capacity](storage-capacity.md)); a series not written for an hour stops counting, though its history is kept, and takes a place again when it is next written. So a burst of raw paths (an `options.route` that returns `req.path`, a ``monitor.request(`/orders/${id}`)``) drops new series for at most an hour after it stops, and maintenance deletes each of its series once its last rollup is evicted or expires. While a flood of new series goes on, the ceiling stays full and its new series are dropped: at most the ceiling's worth of new series an hour is stored. The SDK's own bounds keep that rare: it binds at most `maxSeries` series (200 by default) per process, and its middleware labels a request only with a route template (the framework's matched route or the `route` option's answer), never the raw path.

A built-in name the collector does not know, which only a newer SDK sends, is dropped alone too (`unknown_metric`, which SDK 1.0.8 and earlier report as `metric_rejected`), so upgrade the collector to keep that metric. Its entry must be well formed: lowercase dotted name, text labels and numbers. A malformed entry refuses the whole packet with `400 invalid_request`, as does a known name with a label it does not have. A 1.0.0 collector refuses the whole packet for an unknown name too, so the SDK sends the built-in metrics added since (`process.event_loop_max_ms`) only to a collector whose answers carry `X-Monitor-Unknown-Metrics: dropped`.

The ack reports `rejectedMetrics` (dropped entries), `rejectedSamples`, `rejectReasons` (for example `{"custom_storage_reservation": 1}`), `rejectedMetricNames` and `rejectedLabels`, up to 16 distinct `{metric, label, value}` that a custom definition does not declare (`value` is `null` for a declared custom label key the entry left out). Dropped samples do not consume the sample quota, and dropped entries do not use up the app or source point budgets (`HM_MAX_APP_POINTS_PER_MINUTE`, the source's `maxPointsPerMinute`): a packet is admitted only if all its entries fit those budgets, and the dropped ones are refunded in the same transaction. An identical replay is acknowledged as a duplicate with zero rejections.

The SDK applies the same per-metric count across all of a metric's series in each wall-clock minute and drops (and counts in `stats().dropped`) samples that would exceed `maxSamplesPerMinute`, so one process rarely sends samples the collector must drop; it cannot see other instances' samples. When the ack reports dropped samples, the SDK counts them in `stats().dropped`, reports each reason once per answer to `onError` (kind `rejected`, status 200, `code` the reason; without `onError`, a one-time process warning), treats the packet as delivered and stops recording each named custom metric until the next UTC minute, whatever the reason; built-in metrics are never muted, so a series past the ceiling costs only its own samples. A definition that does not fit can start fitting again at any time (instances stop sending, the operator raises the bound), so the SDK tries the metric again each minute instead of giving it up. An older collector that refuses the whole packet with `429 custom_sample_limit` makes the SDK drop only that packet and report it (`onError` kind `rejected`), without the outage backoff that would delay other signals. Body bytes and aggregate ingest ceilings remain unchanged.

### Storage

Custom history follows the app's [size-based retention](storage-capacity.md#fair-storage-shares-and-size-based-retention) exactly like built-in history: it is kept for up to the scope's configured retention, or less when the app's share is full, when maintenance evicts the app's oldest rows, built-in and custom alike. Nothing is reserved up front, so registering a definition never depends on how much built-in history the app keeps, and an extra instance never takes history away from another definition.

Admission bounds the rate at which one definition can write: its estimated daily growth, `rowEstimate × maxSeries × instances × 1752` bytes (every minute, five-minute and hourly row of a day, even for a declared slower cadence), must stay within `HM_MAX_CUSTOM_DAILY_MB` (8 MiB by default). `instances` is the service's active instances: those that sent anything in the last five minutes (the same window that bounds concurrent instances, `HM_MAX_INSTANCES`), at least one. The bound is checked when the definition is registered and, live, for every custom entry a packet carries. A new boot of an existing stable instance is not another instance. When an extra instance makes a definition's estimate pass the bound, that definition's entries are dropped from every instance (`custom_storage_reservation`) while the others and every built-in metric are stored; five minutes after the extra instance stops sending it no longer counts and the definition is stored again, with no operator step. A failed check writes nothing. `GET /v1/capacity` lists every enabled definition with its active `instances`, `dailyBytes` and whether it `fits` (see [capacity fields](storage-capacity.md#response-fields-and-coverage)), and the Console's capacity view names the definitions that do not fit.

### Capacity at the defaults

The row estimate is sized from the definition itself: its app, environment, service and metric names (stored three times: table, primary key, query index), its label keys and longest label values and a 96-character instance (twice), its bucket JSON at the widest counts its `maxSamplesPerMinute` allows, and 160 bytes of headers and numeric columns, times 1.35 for page fill, plus whole overflow pages when the primary key is past SQLite's local payload threshold. `retainedBytes` is the same estimate over the full retention (`1440 × minuteDays + 288 × fiveMinuteDays + 24 × hourlyDays` rows, 23,040 at the default 7, 30 and 180 days): the share of the app's history the definition takes when history is not trimmed.

| One-series definition, default retention, one instance              | Row estimate | Daily estimate | Full retention | Measured per row | Series per definition at 8 MiB/day |
| ------------------------------------------------------------------- | ------------ | -------------- | -------------- | ---------------- | ---------------------------------- |
| Counter, 12-character app/environment/service names, one short label | 747 B        | 1,308,744 B    | 17,210,880 B   | 559 to 621 B     | 6                                  |
| `duration-ms` histogram, same names                                 | 905 B        | 1,585,560 B    | 20,851,200 B   | 677 to 734 B     | 5                                  |
| Counter with maximum-length names and four maximum-length labels    | 7,470 B      | 13,087,440 B   | 172,108,800 B  | 6,585 to 6,600 B | 0                                  |

So at the defaults a service can register its 32 one-series short counters, each with up to six series (or six instances of one series); the series and instances multiply. The maximum-length counter needs 13 MB a day for one instance and is refused at the default `HM_MAX_CUSTOM_DAILY_MB`. How long history is kept depends on the app's share: a default share (37,580,963 bytes) holds full default retention for about two short one-series counters and nothing else; beside a typical service's built-in history it holds days, not months, and every metric of the app is trimmed the same way.

The measured column is full retention with rows written, updated and expired as ingestion does, 96-character instance names and 2 to 32 instances interleaved (the more instances, the emptier the table pages that expired minute rows leave behind; the 32-instance short counter is 621 B). The lower values have typical histogram counts, the higher ones the widest counts the definition allows. A test (`a custom definition's full-retention estimate covers the bytes of its full retention`) writes every row of a short counter, a histogram and a maximum-length counter for two instances and checks that the bytes SQLite uses stay at or below the estimate and above 70% of it.

To keep more history, raise the share or shorten retention: `HM_MAX_APPS` (the share is divided among the configured apps; `HM_MAX_APPS=1` gives one app 375,809,638 bytes) or `HM_STORAGE_SOFT_MB` (at most 70% of `HM_STORAGE_HARD_MB` counts). To let a definition have more series or instances, raise `HM_MAX_CUSTOM_DAILY_MB` (up to 128).

When a definition does not fit at registration, `409 custom_storage_reservation` carries a `capacity` object: `dailyLimitBytes` (`HM_MAX_CUSTOM_DAILY_MB`), `requestedDailyBytes` (this definition's daily estimate), `seriesDailyBytes` (one series of it), `instances` (the active instances counted, at least one) and `seriesFit` (how many series of this shape fit now). Registering the same shape with `maxSeries` equal to `seriesFit` passes; the per-metric and service series ceilings still apply. A metrics packet never gets this 409: its custom entries are dropped as described above.

The same row estimate charges the retained-bytes ledger for every stored row (built-in rows count each histogram bucket at 24 characters, since their counts are unbounded), and eviction frees exactly what the ledger charged. `npm run measure:storage` checks the ledger and the row estimate against measured bytes for all five histogram profiles, counters and signed gauges, custom and built-in, with short and maximum permitted keys. Startup refreshes derived estimates without changing definition revisions/audit. If a tighter deployment bound (`HM_MAX_CUSTOM_DAILY_MB`) no longer fits a definition, its new entries are dropped with `custom_storage_reservation` while the rest of each packet is stored; retained history and accepted duplicate acknowledgments remain available.

The latest calibration additionally checks incremental ledger estimates for all 18 built-in/custom cases. Accelerated timestamps measure disk occupancy, not sustained performance/retention acceptance. Larger concurrent-reader, backup, migration and cleanup-backlog qualification remains open. No query performs a cleanup or full vacuum.
