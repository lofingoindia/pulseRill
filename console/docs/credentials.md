# Credential management

A service's **Ingest keys** tab manages the keys of that service. It lists non-secret metadata only. Collector read and admin credentials are held by the server and never listed.

## Actions

| Action    | Effect                                                                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Issue     | Creates an additional key and advances the registration revision. A source has at most four unexpired, unrevoked keys         |
| Rotate    | Replaces an active key of an enabled source, with 0–900 seconds of overlap as the old key's expiry deadline                   |
| Disable   | Rejects ingestion with this key until it is re-enabled. A disabled key still counts toward the four-key limit                 |
| Re-enable | Restores the same key without revealing its secret. The key must be unrevoked, unexpired and visible                          |
| Revoke    | Rejects ingestion immediately and permanently                                                                                 |
| Hide      | Removes a revoked or expired key from the list. Its identifier, verifier, telemetry, receipts and audit entries are retained |

Every action needs an Owner or Admin with the scope, an audit reason and the current revision; a revision conflict asks for a refresh and is never retried automatically. Disable, re-enable and hide apply only to an ingest credential of exactly one app and environment. No key is physically deleted.

A services credential (for an OpenTelemetry Collector that forwards several services, see [OTLP ingest](../../docs/otlp.md)) counts toward the four keys of every service it lists, but is not shown in the service's tab. So a service can reach the limit with fewer than four keys listed. Rotation with overlap needs a free place, because both keys are valid during the overlap.

Verify that the replacement ingests before you revoke the old key.

## Secrets

Only issue and rotate return token material. A one-time dialog keeps it in component memory until it is closed; later metadata and audit responses cannot recover it, and the browser stores no key in `localStorage` or `sessionStorage`.

## Suspending a source

The source policy can suspend ingestion for all keys of a service and keeps their metadata and history. Lifting the suspension permits the keys that are still valid; a disabled, revoked or expired key stays rejected.
