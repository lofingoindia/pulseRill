# Online registration and credential lifecycle

The running collector is the sole SQLite writer. Manage applications, environments, services, source limits and credentials through its authenticated HTTP API. No onboarding or rotation step requires stopping it. The offline operator remains an initial bootstrap/recovery tool: it rejects a live owner before changing schema or disk budgets. Stop the owner before using it.

## Explicit authority

Roles remain independent. An ingest token cannot query or administer monitoring. A read token cannot ingest or mutate. An admin token cannot read query APIs. Scope matches exact application/environment pairs; owning one application never grants another.

For online registration and credential operations, bootstrap an admin credential with `provisioning: true`. Ordinary admin credentials may change already-authorized monitoring settings and custom definitions but cannot provision sources or source tokens. A scoped provisioning credential may include trusted, planned application/environment pairs before those sources exist.

For an installation operator that must onboard future applications without more offline bootstrap, explicitly bootstrap `authority: "installation"` on an admin credential with `provisioning: true` and no service. This grants administrative monitoring operations across applications, while admin still cannot read query APIs. Separately bootstrap a read credential with `authority: "installation"` and no service for an installation-wide dashboard. These are deliberate high-authority grants, never implied by OWNER membership, ordinary admin role or browser input. Online issuance can only create a single-service ingest credential; it cannot grant read, admin, provisioning or installation authority.

Example trusted bootstrap specifications, stored privately:

```json
{
  "role": "admin",
  "owner": "installation-operator",
  "scopes": [{ "app": "initial-app", "environment": "production" }],
  "provisioning": true,
  "authority": "installation"
}
```

```json
{
  "role": "read",
  "owner": "installation-dashboard",
  "scopes": [{ "app": "initial-app", "environment": "production" }],
  "authority": "installation"
}
```

Use `npm run operator -- issue /absolute/private/spec.json` only while the collector is stopped. Capture its one-time stdout directly into a secret manager; do not send it to application logs. Keep `HM_ACTOR_KEY` private and at least 32 characters. Keep the read/admin/actor credentials on the server side of any application that calls the collector. An installation-authority credential is for this explicitly authorized installation mode only; it cannot expand an actual scoped collector credential.

## Signed administrative requests

Every mutation requires Bearer admin authorization plus the existing actor headers: `x-monitor-actor`, `x-monitor-time` (milliseconds), `x-monitor-nonce` (32 lowercase hexadecimal characters) and `x-monitor-signature` (HMAC-SHA256 hexadecimal). Actor time must be within 30 seconds. Sign the canonical JSON of the exact transmitted body, the exact HTTP method/path, credential ID, actor, time and nonce using [the actor protocol](security.md). Nonce consumption, optimistic revision, mutation and audit commit together; failed requests consume no nonce or revision. Never retry an unknown-outcome issuance blindly: inspect metadata first, then rotate/revoke if its secret was lost.

All responses carry `Cache-Control: private, no-store`. Successful writes increment the durable sequence, so existing SSE clients reconcile through the normal change stream. There is no second writer or management queue.

## Application, environment and service APIs

`GET /v1/registrations?app=APP&environment=ENV` requires read authority. It returns `data.application`, `data.environment`, `data.services` and environment-enforced `data.bounds`. New app/environment revisions are 0; a new service revision becomes 1 when registered. Service revisions also advance when a key is issued, preventing concurrent duplicate issuance from a stale source view.

`POST /v1/registrations` accepts one of four strict bodies:

```json
{
  "kind": "application",
  "app": "restaurant",
  "environment": "production",
  "displayName": "Restaurant",
  "revision": 0,
  "reason": "Approved new application integration"
}
```

```json
{
  "kind": "environment",
  "app": "restaurant",
  "environment": "production",
  "displayName": "Production",
  "revision": 0,
  "reason": "Approved production monitoring environment"
}
```

```json
{
  "kind": "service",
  "app": "restaurant",
  "environment": "production",
  "revision": 0,
  "reason": "Approved API metric and label contract",
  "registration": {
    "app": "restaurant",
    "environment": "production",
    "service": "api",
    "type": "api",
    "displayName": "Restaurant API",
    "metricNames": ["http.requests", "http.errors", "http.duration"],
    "labels": {
      "route": ["/orders/:id"],
      "method": ["GET", "POST"],
      "outcome": ["success", "client_error", "server_error", "timeout"]
    },
    "dependencies": [],
    "expectedCadenceSeconds": 60
  }
}
```

Create the application first, then its environment and services. A failed later step leaves the earlier identities visible for repair. For edits, send the current revision. Application/environment display names can change. Service identity/type remain immutable; optional [queue metadata](queues.md) declares exact reviewed tuples through this same full service mutation; preserve its full metric, fixed-label, dependency and diagnostic configuration when editing. Dependencies must exist in the same environment; cycles are rejected. Arbitrary names/labels, unknown sources and deployment-cap increases are rejected.

Source limits use the same service revision:

```json
{
  "kind": "policy",
  "app": "restaurant",
  "environment": "production",
  "service": "api",
  "revision": 1,
  "reason": "Approved bounded source ingestion policy",
  "policy": {
    "enabled": true,
    "maxSeries": 200,
    "maxInstances": 8,
    "maxBatchesPerMinute": 120,
    "maxPointsPerMinute": 10000
  }
}
```

These limits can only lower environment caps. Batches/points are counted across all of the service's credentials within the same transaction as the receipt and metrics. Disabling denies subsequent ingestion, including duplicate retries; it preserves historical data. At the next health evaluation (within 15 seconds) the source shows as Unknown with reason `source_disabled`, and its open incident is resolved, with `source_disabled` instead of `resolved` in the incident's timeline. Issuance/rotation is unavailable for disabled sources. Revocation remains available for recovery. Re-enabling restores accepted receipt idempotency.

## Source credentials

`GET /v1/credentials?app=APP&environment=ENV[&service=SERVICE]` requires read authority and returns up to 100 recent source-key metadata records plus `truncated`. Metadata includes ID, role, source scope, owner, revision, active state, created/expiry/revoked/last-ingestion timestamps. It contains neither token nor verifier. Active counts are computed independently of this bounded list, so older keys cannot evade admission. The source has at most four active keys, including finite-overlap keys.

`POST /v1/credentials` requires signed provisioning authority:

```json
{
  "action": "issue",
  "app": "restaurant",
  "environment": "production",
  "service": "api",
  "owner": "restaurant-operations",
  "revision": 1,
  "reason": "Approved source-only ingestion credential"
}
```

`revision` is the current service revision. The collector generates a high-entropy token, stores only its SHA-256 verifier, bumps the service revision and returns `data.credential` plus the one-time `data.token`. This token only ingests for that exact service/application/environment.

For an OpenTelemetry Collector that forwards many services, issue a services credential instead: `services` (a list of registered services, or `"*"` for every service of the scope, later ones included) in place of `service`, with the environment's `revision` from `GET /v1/registrations`. It sends traces only; each listed service must be registered and under its four-key cap, which counts this credential too. Issuance bumps the environment revision. See [OTLP ingest](otlp.md#credentials).

```json
{
  "action": "rotate",
  "app": "restaurant",
  "environment": "production",
  "id": "0123456789abcdef01234567",
  "revision": 1,
  "overlapSeconds": 60,
  "reason": "Routine ingestion credential rotation"
}
```

For rotate/revoke, the revision belongs to the credential. Rotation returns a new one-time token and new metadata; the previous key's revision advances and its deadline is bounded by `overlapSeconds` (0–900 seconds) and any existing expiry. A zero overlap revokes it immediately. Install the new token in the source's secret manager during the overlap. Node clients can call `client.updateCredential(newToken)` without recreating the client or discarding pending packet identities; future attempts use the new key. An attempt that ignores its abort after `timeoutMs` no longer holds the transport slot: the next attempt uses the new key, and the late answer is ignored. While four such calls are outstanding, export pauses until one settles or 60 seconds after the oldest timed out (see [export transport](typescript-sdk.md)).

```json
{
  "action": "revoke",
  "app": "restaurant",
  "environment": "production",
  "id": "0123456789abcdef01234567",
  "revision": 2,
  "reason": "New credential verified; retire previous key"
}
```

Revocation takes effect on subsequent authorization and ingestion, including credentials cached before request-body parsing. Authorized recovery can revoke a known read/admin key ID too: scoped operators cannot revoke a broader multi-scope or installation credential. Revoking a read key closes its existing SSE connections on the next bounded signal/heartbeat revalidation. Read/admin credentials cannot be rotated or issued online.

## Calling the API from your own admin gateway

An admin gateway in your own application can call the online management API with an admin credential. The collector itself exposes `POST /v1/registrations`, `POST /v1/credentials`, `POST /v1/metric-definitions` and `PATCH /v1/diagnostics` for mutations, and `GET /v1/registrations`, `GET /v1/credentials`, `GET /v1/metric-definitions` and `GET /v1/diagnostics` for metadata. See [diagnostic policy, expiry and applied evidence](diagnostic-sampling.md). The gateway is responsible for authenticating its own users, deciding who may manage monitoring, and keeping the collector admin and actor secrets server-side. It sends the exact strict collector body with Bearer admin authorization and the signed actor headers described above, and returns the collector response.

Issuance/rotation returns a one-time source ingestion token; the API consumer must transfer it directly to the source secret manager and avoid logs, URLs and persistent browser storage. A lost issuance response requires metadata inspection followed by deliberate rotation or revocation, rather than blind retry. Read-only collector credentials remain separate from administrative credentials. The SSE change stream provides invalidation; callers refetch current revisions before submitting mutations.

Registration, source policy, issuance, rotation and revocation audits retain actor, reason, revision and safe before/after metadata. Raw credentials and verifiers are excluded. See [OpenAPI](openapi.json) for the complete strict schemas and [HTTP ingestion](http-integration.md) for non-Node sources.
