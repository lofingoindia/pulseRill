# Health, incidents and alerts

Healthy requires fresh successful evidence. Idle requires a fresh idle worker observation, not absence of traffic. Down means measured unavailability; Degraded means sustained fresh unhealthy evidence/thresholds; Unknown means no usable fresh observation. A disappeared instance may have scaled in, so missing heartbeats are not asserted as a business outage. Use an independent approved read-only HTTP probe when reachability must be measured while a source cannot report.

The evaluator runs every 15 seconds. Failure/recovery hysteresis counts **distinct measured observations**, not repeated reads of one sample. A service shows the worst status among its fresh instances, and only new observations of the instances that report the failure count toward it: a healthy instance does not confirm another one's failed check. Down and Degraded observations count toward the same failure, Healthy and Idle ones toward the same recovery. While a service is failing, Down shows (and escalates the incident) at the first Down observation; it eases to Degraded once two observations in a row say so. API error/latency conditions require at least 100 requests/samples in the rolling five-minute window. Threshold defaults are .05 errors/timeouts, p95 1000ms, overdue backlog 1800s; all are scoped audited policy. Missing telemetry never resolves an existing outage. Fresh recovery observations resolve it; a unique partial index prevents two active incidents for the same source. An incident names the latest cause of the failure, not the recovery: the first healthy observations change neither its status nor its reason, so history and the `resolved` alert say what broke. Dependency edges aid correlation; they do not automatically prove root cause or cascade fake incidents.

For an incident, inspect service freshness/capability state, contributing API samples and database/worker evidence, then confirm the source independently. Acknowledge with a reason; acknowledgment records actor/timeline and leaves the incident active. Do not reset health by sending a fake success heartbeat. A stopped/idle scheduler can be Degraded even with no pending jobs if its required successful cadence is missed.

Configured independent HTTPS alerts deliver open/escalated/recovered incident events. Payload: `version`, `deliveryId`, `event`, `application`, `environment`, `service`, `status`, safe `reason`, `opened`, `resolved`. Header `Idempotency-Key` matches `incident-<id>-<event>`; authentication is the distinct bearer secret. Durable attempts reserve before sending, retry with 1m–1h exponential delay, cap five attempts/minute/app and two sends/tick. The newest alert goes first, an app at its cap holds up no other app, and `resolved` is sent only after the earlier alerts of its incident. After a receiver outage `escalated` can therefore arrive before `opened`, and `resolved` can wait for their next retry, up to an hour. A timeout can follow remote acceptance, so the receiver must deduplicate. Outcome records describe transport acceptance, not verified human notification delivery.

An alert is sent or retried while its incident is open and for 24 hours after it ends, so one raised while the receiver was down for some hours still arrives. An alert that will not be sent is finished with the reason, shown on the incident page and as `outcome` in `GET /v1/incidents/:id`:

| `outcome` | Meaning |
| --- | --- |
| `null` | Queued, not tried yet |
| `accepted` | The receiver answered 2xx |
| `rejected`, `transport_failed` | The last attempt failed; it is retried |
| `expired` | The incident ended more than 24 hours ago |
| `muted` | Alerts were turned off for the environment. Turning them on again does not send it |
| `no_receiver` | The incident ended before a receiver was configured. Incidents still open when one is configured are sent |
| `not_announced` | A recovery whose outage was never delivered |

Collector storage pressure has a separate bounded best-effort `collector_storage` alert path when durable writes are unavailable. No production receiver is configured by default; the dashboard says so. A same-host collector cannot alert while its host is off. Off-host uptime monitoring is an external deployment requirement.

For collector outage, business requests continue. Source packets retry with bounded expiry and may drop after four minutes; restart recovery does not replay missing source telemetry. Check process liveness, readiness, disk/headroom, native module/runtime, owner lock and last safe failure category. For storage-full/permission/corruption failures preserve evidence, restore capacity or verified backups, then verify new ingestion and freshness. Never add a second queue or silently erase audit/history to recover.

For Redis failure, inspect actual publisher/subscriber readiness and command failures. A healthy PING is insufficient for a required subscription. Cache-hit rate is Unsupported for a pub/sub-only transport. For database optional-statistics failure, distinguish successful connectivity from absent grants/extensions. For a stale chart, check source measured time, receipt gaps, sample count, selected scope/time/route and collector sequence before interpreting a green cached value.
