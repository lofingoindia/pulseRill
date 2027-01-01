# Architecture

## Runtime and boundaries

```text
Browser → HTTPS reverse proxy → public Fastify network loop
                                         ↓ bounded admission/private loopback
                                 one storage-owning worker
                                 ├─ static Vite build
                                 ├─ Console identity and session routes
                                 ├─ scoped Console API gateway
                                 ├─ scoped Console SSE → loopback collector SSE
                                 └─ unchanged collector /v1 routes
                                         ↓
                                  existing Store / SQLite WAL
```

`server/main.ts` creates `createStorageRuntime`. Its sole worker creates the existing `createMonitor` application, mounts Console before ready, and owns Store, authentication, sessions, scoped queries, probes and alerts. The public network loop has finite fair admission and bounded caller waiting; database-dependent reads still require the owner to make progress. A timed-out mutation reports an unknown outcome, not rollback. Worker failure fails the service closed and requires a whole-process restart. See [storage and recovery boundaries](../../docs/storage-retention.md). Compiled server output lives in `dist-server`; Vite assets live in `dist`. No mandatory second frontend service, new database, Redis or authentication server exists.

Public `/assets/:filename` requests resolve a validated filename inside the build's
assets directory on each request. A frontend rebuild can introduce new hashed
filenames without restarting the server; missing assets return 404. Index and
Login assets are public, while Console APIs retain session authentication and
collector APIs retain bearer authentication.

The tiny opt-in mount seam in `../src/server.ts` accepts a trusted callback. Only routes registered by code with Console route configuration bypass the collector bearer hook. They have their own session/CSRF/scope guard. Browser headers or query fields cannot designate a route as Console. Collector `/v1/*` bearer checks retain existing behavior.

## Identity and storage

`server/integration/schema.ts` adds versioned Console tables through the existing Store connection and transaction wrapper: users, sessions, attempts, security audit and service descriptions. Console schema version is separate from collector `PRAGMA user_version`; unknown Console versions fail closed. Descriptions have a composite foreign key to the owned service.

Offline bootstrap/recovery opens Store only after its existing process ownership guard. It cannot become a concurrent writer alongside the live collector. Runtime identity and telemetry share the authorized writer.

Password verifiers use asynchronous salted scrypt. TOTP secrets are AES-GCM encrypted with user-specific associated data; recovery codes and session identifiers are hashed. Encryption and collector credentials live in a locally restricted secret file outside HTTP static roots.

## Gateway and installed authority

The browser has a Console session, never a collector read/admin token or actor signing key. Gateway read paths and exact query fields are allowlisted. Each request checks the operator's immutable server-side role and app/environment scope. Existing installed collector authority is an additional bound.

Mutations validate existing V2 schemas, require the existing verified session, derive `console:<user-id>` and sign the existing collector actor assertion. They do not prompt for password or MFA again. Session expiry, Origin/CSRF and role/scope checks remain enforced. Credential IDs are checked against the requested scope before forwarding. Viewer cannot mutate; only Owner creates applications/environments or manages Console operators.

Metadata writes verify operator scope, installed admin authority, service ownership and revision. Onboarding registers the source and persists its description inside the existing shared Store transaction, retaining atomic rollback on a metadata failure.

## Frontend and updates

Feature routes are lazy loaded. Shared primitives cover typed tables, skeleton/error/stale states, capability states, ephemeral copy/reveal and native accessible dialogs. uPlot provides bounded time series with accessible evidence tables; null gaps remain gaps.

Filters live in URL state. Cache identity includes resource, scope and semantic filters, so foreign-scope data clears immediately; moving preset times refresh the current view without destroying open controls. No mutation is automatically retried.

One visible-tab EventSource connects per session. Server validates the session, enabled operator, current scopes and read authority on every frame and at five-second intervals. Streams rotate by 295 seconds and close during Fastify preClose. Invalidation frames contain a sequence, a timestamp and the state of ClickHouse only. Browser coalesces refreshes at ten seconds, counted from the page's first reads, retries disconnections with 1–30 second backoff, pauses hidden tabs and refreshes freshness/capacity every 30 seconds.

## Operational limits

Authentication has bounded password-hash concurrency, attempt buckets, users and sessions. SSE permits at most ten Console streams and one per session, bounded 16 KiB buffers and slow-reader disconnects. Queries inherit collector row/time/retention bounds. There is no SQL, SSH or arbitrary command feature.

Filesystem access belongs only to trusted bootstrap and static serving modules. Browser code stores only display density; auth credentials remain server-side or ephemeral one-time component state.
