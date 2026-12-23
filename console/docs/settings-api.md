# Monitoring settings and API mapping

## Reads

Console calls are session-protected; the gateway attaches installed read authority to the listed actual V2 paths. Every business request includes exact app/environment, with optional owned service and validated filters.

| Console resource         | Actual collector path                   | UI                                                                                  |
| ------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------- |
| catalog                  | /v1/apps                                | scope selectors, Applications; scoped counts plus bounded current-health projection |
| overview                 | /v1/overview                            | Overview, services, collector resources                                             |
| services, services/:id   | /v1/services, /v1/services/:id          | service inventory/detail                                                            |
| databases, workers       | /v1/databases, /v1/workers              | engine and worker evidence                                                          |
| metrics                  | /v1/metrics                             | Overview, Performance, service/database/queue charts                                |
| availability             | /v1/availability                        | observed status occupancy                                                           |
| incidents, incidents/:id | /v1/incidents, /v1/incidents/:id        | lifecycle and alert delivery                                                        |
| traces, traces/:id       | /v1/traces, /v1/traces/:id              | retained search/waterfall                                                           |
| queues, queues/:id       | /v1/queues, /v1/queues/:id              | reviewed native inventory/detail                                                    |
| dependencies             | /v1/apps/:app/dependencies              | application dependency map                                                          |
| registrations            | /v1/registrations                       | identity, labels, metrics, source policy                                            |
| credentials              | /v1/credentials                         | source ingest metadata only                                                         |
| metric-definitions       | /v1/metric-definitions                  | approved custom definitions                                                         |
| diagnostics              | /v1/diagnostics                         | desired/effective/applied diagnostic state                                          |
| settings, capacity       | /v1/settings, /v1/capacity              | effective policy and accounting                                                     |
| audit                    | /v1/settings/audit                      | signed mutation history                                                             |
| Console stream           | /v1/stream through actual loopback HTTP | sequence/timestamp invalidation                                                     |

Descriptions, Console accounts/security audit and zero-environment app identities use narrow scoped Console services on the existing Store. They do not alter telemetry contracts.

## Mutations

| Console operation                       | Actual operation                                             | Authority                                                |
| --------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| POST /console/api/registrations         | POST /v1/registrations                                       | Owner for app/env; scoped Owner/Admin for service/policy |
| POST /console/api/credentials           | POST /v1/credentials                                         | scoped Owner/Admin; exact target ingest key verified     |
| POST /console/api/settings              | PATCH /v1/settings                                           | scoped Owner/Admin                                       |
| POST /console/api/metric-definitions    | POST /v1/metric-definitions                                  | scoped Owner/Admin                                       |
| POST /console/api/diagnostics           | PATCH /v1/diagnostics                                        | scoped Owner/Admin                                       |
| POST /console/incidents/:id/acknowledge | POST /v1/incidents/:id/acknowledge                           | scoped Owner/Admin                                       |
| POST /console/onboarding                | reviewed profile → POST /v1/registrations + Console metadata | scoped Owner/Admin                                       |
| POST /console/metadata                  | Console description CAS transaction                          | scoped Owner/Admin + installed provisioning authority    |

All require Origin/CSRF/current session/recent auth, appropriate schema/revision/reason and a derived signed collector actor where forwarded. Viewer cannot mutate. Acknowledgment does not recover an incident.

Independent routes under `/console/auth`: session, login, permanent-password, enrollment, verify, logout, logout-all, security, password, users, users/:id and paginated audit. Authenticated actions use the verified session without another password/MFA challenge. Account management is Owner-only; identity secrets are excluded from public user fields.

## Policies versus deployment caps

The UI edits environment retention at minute/five-minute/hour resolutions, traces/events/incidents retention, ordinary sampling, stale threshold, failure/recovery observations, error/latency/backlog thresholds, probe cadence and external-alert enablement. The collector validates all relationships and deployment maximums.

Source controls edit enabled ingestion, series/instance/batch/point limits and approved registration values. Registration cannot change immutable identity/type. Queue tuples and diagnostic allowlists are preserved by registration editing.

Custom metric mathematics, owning service, unit and histogram bucket profile are reviewed at creation; later changes follow actual backend immutability. Approved bounded labels, reserved cardinality/storage and enabled state are visible. The browser uses the real SDK bucket boundaries for ms/seconds/bytes/count/ratio; select the owning service for custom aggregation.

Temporary diagnostics show desired rate, effective rate/expiry, source-applied reports and ceiling. Delivery does not prove instrumentation was applied. Start/Stop follows exact revisions and deployment/source bounds.

Deployment caps, runtime host/ports, collector storage budgets and server-enforced maximums are displayed, not editable from the browser. Capacity projections remain unobserved until measured; configured retention is not a guaranteed coverage promise.

## Query semantics

From/to are exact UTC epoch milliseconds; custom intervals must be past, ordered and at most 180 days. Collector resolution/retention controls still apply. Counter observations are interval deltas; histograms merge disjoint counts before quantiles. Timeouts are already errors. Gauges are distinct per series/instance and never summed.

Long-range aggregated gauges and some custom aggregation combinations are rejected by the current backend. Arbitrary custom label filtering is not provided by the V2 fixed query fields. Route aggregation groups routes; operation filters select approved operation evidence, without inventing an operation grouping API. Previous-interval comparison uses a real adjacent interval and shows unavailable if empty.
