# Console qualification

## Run

Use Node.js 24 and npm. Build the existing collector first because the detached browser SDK imports its compiled output:

```sh
# from the repository root
npm ci
npm run build:sdk
npm run build
npm ci --ignore-scripts --prefix examples/messaging   # used by the root suite
npm test
cd console
npm ci
npx playwright install chromium   # add --with-deps on a fresh host
npm run typecheck
npm run lint
npm test
npm run build
npm run test:e2e
```

Typecheck covers strict frontend, server/unit contracts and browser tests. Tests create owned disposable SQLite directories, securely bootstrap actual Owners and mount the existing Fastify runtime. They do not depend on a monitored application, MySQL or network authentication. No production directory or standard collector port is used.

`static-assets.test.ts` simulates a frontend rebuild after server startup. New
JavaScript/CSS files must remain anonymously accessible, missing and traversal
paths return 404, and private Console/collector APIs continue to reject anonymous
requests. This guards against a blank Login caused by stale asset route names.

Playwright uses a single Chromium worker. Install its browser with `npx playwright install chromium`, or set `CHROMIUM_PATH` (or `PULSERILL_E2E_BROWSER`) to another compatible Chromium executable. Build before running: the harness serves `dist/`. Failure screenshots/video/traces are disabled to avoid persisting one-time credentials. Do not record authentication/enrollment/key dialogs. Dedicated safe screenshots are created after sensitive material is dismissed.

## Coverage

| Acceptance | Actual proof                                                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A          | production bootstrap core, Owner password/MFA/recovery, HttpOnly Strict cookie, dashboard/logout/private denial                                                 |
| B          | app/environment/service description, one-time issuance, detached compiled SDK over real HTTP, received heartbeat/metrics                                        |
| C          | additional key, rotation overlap old/new, revoke rejection, preserved historical metrics and non-secret metadata                                                |
| D          | accepted HTTP/database/worker/queue measurements and retained partial trace evidence                                                                            |
| E/F        | audited settings/SSE and restricted Viewer foreign app/mutation denial                                                                                          |
| G          | actual collector stop/restart on same persisted store, offline/online, session revocation, invalid UTC range                                                    |
| H          | static assets from Fastify, all pages, desktop/tablet/mobile screenshots, keyboard focus/Escape and axe checks                                                  |
| I          | source-wide suspend/re-enable distinct from revocation, description, custom byte histogram, diagnostics Start/Stop, adjacent empty interval                     |
| J          | Owner provisions scoped Viewer, permanent-password/MFA and operator disable/revocation without repeated authentication                                          |
| K          | compiled production main in owned child process, one actual collector Store/runtime, independent login, protected V2 bearer route, frontend asset secret checks |

Additional browser L proves actual SSE rotation/reconnection with no disconnect notice, alert or layout shift, and `stream.spec.ts` also counts API reads under steady telemetry (stream changes are coalesced). `feedback.spec.ts` covers the shared primitives through real pages: a rejected change raises an error toast, a selection drag ending on a dialog backdrop keeps the dialog open, and a missing view chunk after an upgrade reloads once and then offers a reload; M delays a real Fastify HTTP handler and verifies the 15-second client timeout, visible stale same-scope data and manual recovery.

Unit/integration tests cover scrypt/TOTP/replay, verified-session mutations without repeated authentication, Origin/CSRF, attempts/expiry/recovery, bootstrap consumption/live ownership, role/scope/credential-ID isolation, real SDK and reviewed native profiles, metadata/signed actor/settings revisions, histogram mathematics/gauge gaps/bounds and actual SSE revocation/rotation.

Broker and native database containers are not provisioned by Console tests; engine qualification is covered by the root qualification runs. Tests use valid retained fixture observations for UI evidence, not claims of native engine qualification.

## Artifacts and review

Playwright writes safe snapshots under `test-results/screenshots`; a later run replaces that directory. Test fixtures are isolated and explicitly documented as fixtures.

Inspect desktop/tablet/mobile overview plus applications, service controls, traces and settings. Check scrolling/overflow, axes, tooltips and tables in local time, chart tooltips and tables with the zone's name, readable labels, skeleton clearing, no fake continuous line and no clipped modal/actions. Axe catches automated rules, while Playwright proves basic keyboard behavior; neither substitutes for manual visual review.
