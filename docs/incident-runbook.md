# Health, incidents and alerts

If ClickHouse is unreachable, services that require trace evidence become Unknown. Their incidents remain unchanged until evidence returns. Check the independent storage alert, database reachability, replication and free disk. SDK request counters and direct failures can still drive incident decisions.

Healthy requires fresh successful evidence: a heartbeat, a probe or, for a service without heartbeats, [requests in its OpenTelemetry traces](otlp.md#requests-errors-and-health). Idle requires a fresh idle worker observation, not absence of traffic. Down means measured unavailability; Degraded means sustained fresh unhealthy evidence/thresholds; Unknown means no usable fresh observation. One missing instance of several may have been scaled in and opens no incident; [a whole service that stops reporting](#a-service-that-stops-reporting) does. It still shows as Unknown, because nothing measured what became of it. Evidence dated more than five seconds ahead of the collector's clock is ignored, so after the clock was turned back a service is Unknown until it reports again, or Degraded when the requests in its traces fail. Use an independent approved read-only HTTP probe when reachability must be measured while a source cannot report.

The evaluator runs every 15 seconds. Failure/recovery hysteresis counts **distinct measured observations**, not repeated reads of one sample. A service shows the worst status among its fresh instances, and only new observations of the instances that report the failure count toward it: a healthy instance does not confirm another one's failed check. The API error and latency rules judge the service as a whole, so for them the observations of every instance count. Down and Degraded observations count toward the same failure, Healthy and Idle ones toward the same recovery. While a service is failing, Down shows (and escalates the incident) at the first Down observation; it eases to Degraded once two observations in a row say so. The API error and latency thresholds apply from 100 requests/samples in the rolling five-minute window. With fewer requests, single failures swing the rate, so it takes five failed requests that are at least half of all; latency is not judged. A service with less than about one request a minute never has five in the window: check it with an HTTP probe. When the requests stop, the failures leave the window after about five minutes, and as long as heartbeats arrive the incident resolves without a successful request. Threshold defaults are .05 errors/timeouts, p95 1000ms, overdue backlog 1800s; all are scoped audited policy. Missing telemetry never resolves an existing outage. Fresh recovery observations resolve it, and so does disabling its source, which can report no recovery: the timeline then ends with `source_disabled`, not `resolved`. The `resolved` alert is sent in both cases, so a pager does not keep the incident open; a unique partial index prevents two active incidents for the same source. An incident names the latest cause of the failure, not the recovery: the first healthy observations change neither its status nor its reason, so history and the `resolved` alert say what broke. Dependency edges aid correlation; they do not automatically prove root cause or cascade fake incidents.

In the Console, "Metrics" and "Failed traces" on the incident page open that service from 15 minutes before the incident opened until five minutes after it was resolved, or until now while it is open. The service's Overview tab shows requests, error rate and p95 one beside the other, and a gap in the error rate where nothing was requested. Drag over a chart to zoom the page to that time; the browser's Back button undoes it, and "Custom range" in the time menu does the same with the keyboard. A route on the Performance page leads to its traces in the same time range. `unmatched` and `other` are not routes but [shared labels](web-frameworks.md#http-metrics-need-no-route-list) of the metrics, so those rows have no link. No failed traces do not mean that nothing failed: a service that is slow or stopped reporting has none, sampling leaves requests out, and old traces are deleted.

For an incident, inspect service freshness/capability state, contributing API samples and database/worker evidence, then confirm the source independently. Acknowledge with a reason; acknowledgment records actor/timeline and leaves the incident active. Do not reset health by sending a fake success heartbeat. A stopped/idle scheduler can be Degraded even with no pending jobs if its required successful cadence is missed.

## A service that stops reporting

When every instance of a service is silent, an incident opens with status `Unknown` and reason `stopped_reporting`, about five minutes after the last packet: two minutes until its heartbeat is stale, then three minutes in which nothing arrives. The process crashed or was stopped, or it cannot reach the collector or was refused. Check in this order: whether several services went silent together (then look at their host or the network to the collector first), whether the process runs, its log for SDK warnings, and its endpoint and token.

These open no incident for silence:

- One of several instances disappears, in a scale-in or a rolling deploy.
- The service is back within the five minutes, as after a restart.
- The collector itself was off, or could not write, for longer than the expected cadence of the source, and the last heartbeat is stale when it is back. From then on the source has as long to report again as after a packet: the five minutes, or two cadences and three minutes for a slow one. After any other pause the time still counts from that heartbeat, so a run of a nightly job that fell into the pause counts as missed.
- Metrics or other packets still arrive without heartbeats: the service shows as Unknown. Traces do not count as a sign of life, also when the requests in them succeed; when these fail, such a service is Degraded.
- No heartbeat of the source is on record: it never sent one, or the last is older than the 1-minute detail (seven days by default). A source that sends only metrics or [only traces](otlp.md#requests-errors-and-health) may be quiet because it had nothing to measure.
- Its last packet is more than a day old, plus four times the expected cadence of a slow source. So an update of the collector, or its start after a long stop, does not announce services that were gone long before.
- Ingestion of the source is suspended. Do this for a service you stop on purpose; for an environment whose services come and go, turn its alerts off. Enabled again when its last heartbeat is stale, the source also has as long to report as after a packet. Enabled earlier, the time still counts from that heartbeat, so a nightly run that was refused counts as missed.

The incident ends as others do, at the second Healthy or Idle heartbeat in a row, or three minutes after the first one of a source that is expected to report less often than that. Without a heartbeat, any packet but a trace ends it, about a minute later (three at most). A service that comes back Down or Degraded turns the same incident into that failure instead of resolving it. If a service that is already failing stops reporting, its incident stays open with the status it had; the reason and a timeline event say `stopped_reporting`. No alert is sent for that, nor when a silent service comes back Degraded: an incident sends one `escalated` alert, when it becomes Down.

### Jobs that run once a night

A process that reports only while its job runs looks like a service that died after every run. Give the source the schedule: set **Expected cadence** in the Console (Services, the service, Settings) or `expectedCadenceSeconds` in its registration. A heartbeat then counts for twice this time, so the service also shows its last state that long:

| Job | Expected cadence | An incident opens |
| --- | --- | --- |
| Hourly | 3600 | 2 hours and 3 minutes after the last run |
| Nightly | 86400 | 2 days and 3 minutes after the last run: two runs were missed |
| Nightly, each run matters | 45000 | 25 hours and 3 minutes after the last run: one run was missed, or is over an hour late |

One heartbeat a run is enough, and the next run ends the incident. The heartbeat must outlive the wait, so keep the 1-minute detail of the environment at three days or more for a nightly job (the default is seven). 86400 is the longest cadence. For rarer jobs, report from a process that always runs, or turn off the alerts of an environment of their own. The same setting suits any source or probe that reports less than every two minutes. Without it, one that reports only every five minutes or less often has an incident although nothing is wrong, and the incident stays open: the service is Unknown again before each next report.

## Alerts

### Where alerts go

Alerts tell a person that an incident opened, got worse or ended. One receiver is configured on the collector:

- **Slack**: create an [incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/) for the channel, then set `HM_ALERT_FORMAT=slack` and `HM_ALERT_URL` to its URL.
- **Discord**: in the channel's settings, under Integrations, create a webhook, then set `HM_ALERT_FORMAT=discord` and `HM_ALERT_URL` to its URL. For a thread, add `?thread_id=<id>`.
- **A receiver of your own**: `HM_ALERT_URL`, `HM_ALERT_IPS` and `HM_ALERT_TOKEN`. It gets the JSON described below. Telegram and email are not supported directly.

Neither chat service needs `HM_ALERT_IPS` or `HM_ALERT_TOKEN` ([why](security.md)); a token that is set is not sent to them. The webhook URL is a secret: anyone who has it can post in the channel. The message is plain text, with times in UTC:

```
Down: api (shop / production)
Cause: High error rate
Incident opened 2026-01-02 03:04 UTC
https://monitor.example.com/incidents/7?app=shop&environment=production
```

The link opens the incident in the Console, after signing in if needed. It is there when `HM_CONSOLE_ORIGIN` is a public `https://` address, which Docker Compose sets from the domain.

It begins with `No heartbeat` when a service [stopped reporting](#a-service-that-stops-reporting), `Escalated to Down` when a degraded service went down, `Resolved` when the incident ended, and `Was Down` when the alert could only be delivered after the end. The incident opens some minutes after the trouble began, about five after the last heartbeat of a silent service, so look at logs from before that time. A chat service shows a message twice if its answer to the first one was lost.

The operator command `test-alert` sends a test message to the receiver and prints the result, for example [with Docker Compose](../deploy/README.md#alerts). A receiver of your own gets it as `event` `test` with only `version` and `deliveryId`.

### The JSON for a receiver of your own

HTTPS alerts deliver open/escalated/recovered incident events. Payload: `version`, `deliveryId`, `event`, `application`, `environment`, `service`, `status` (`Down`, `Degraded`, or `Unknown` for a service that stopped reporting), safe `reason`, `opened`, `resolved`, and `url`, the incident in the Console, when `HM_CONSOLE_ORIGIN` is a public `https://` address. Header `Idempotency-Key` matches `incident-<id>-<event>`; authentication is the distinct bearer secret.

### Delivery

Durable attempts reserve before sending, retry with 1m–1h exponential delay, cap five attempts/minute/app and two sends/tick. After an answer of 429 with `Retry-After` in seconds nothing is sent until that time is over, an hour at most. The newest alert goes first, an app at its cap holds up no other app, and `resolved` is sent only after the earlier alerts of its incident. After a receiver outage `escalated` can therefore arrive before `opened`, and `resolved` can wait for their next retry, up to an hour. If the receiver keeps refusing `opened`, `resolved` waits for it, also when `escalated` was accepted, and both expire 24 hours after the incident ends. A timeout can follow remote acceptance, so the receiver must deduplicate. Outcome records describe transport acceptance, not verified human notification delivery.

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

## When PulseRill or a dependency fails

For collector outage, business requests continue. Source packets retry with bounded expiry and may drop after four minutes; restart recovery does not replay missing source telemetry. Check process liveness, readiness, disk/headroom, native module/runtime, owner lock and last safe failure category. For storage-full/permission/corruption failures preserve evidence, restore capacity or verified backups, then verify new ingestion and freshness. Never add a second queue or silently erase audit/history to recover.

For Redis failure, inspect actual publisher/subscriber readiness and command failures. A healthy PING is insufficient for a required subscription. Cache-hit rate is Unsupported for a pub/sub-only transport. For database optional-statistics failure, distinguish successful connectivity from absent grants/extensions. For a stale chart, check source measured time, receipt gaps, sample count, selected scope/time/route and collector sequence before interpreting a green cached value.
