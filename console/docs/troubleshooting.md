# Troubleshooting

| Symptom                           | Resolution                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Port in use                       | Do not stop the process that holds the port. Select a free Console collector port and update HM_PORT/HM_CONSOLE_ORIGIN together                                             |
| No secret file / startup fails    | Bootstrap once in a trusted interactive terminal against the intended stopped private store. If it already has an Owner, see [When the secret file is lost](authentication.md#when-the-secret-file-is-lost) |
| Bootstrap consumed                | Use the existing Owner login or restricted local recovery; do not delete identity/secret files to repeat bootstrap                                               |
| Store already owned               | Stop only this installation's owning process before offline maintenance; never bypass its lock                                                                   |
| Origin denied                     | Use exactly the configured origin; Vite development browser requires 4188 Origin, compiled app requires its collector/external Origin                            |
| CSRF/session expired              | Sign in again; do not copy session values between browser contexts                                                                                               |
| Recent verification required      | Complete password plus MFA/recovery, then review and resubmit the preserved action                                                                               |
| No scopes in fresh installation   | Owner creates an application/environment; Admin/Viewer needs explicit permitted scope                                                                            |
| No heartbeat/metrics              | Confirm source ingest token, exact app/env/service, allowlisted metric/labels and cadence; inspect safe source transport outcome without logging tokens/payloads |
| Ingestion disabled                | Review the service source policy; all its keys are affected                                                                                                      |
| Revoked/expired key               | Generate or rotate through the real lifecycle; source re-enable cannot revive it                                                                                 |
| Unknown or stale                  | Missing/old observations remain Unknown/stale. Check source connectivity rather than force green status                                                          |
| Permission denied/unsupported     | Configure reviewed source-engine permissions/capabilities. Console cannot grant database/broker rights                                                           |
| Revision conflict                 | Close and reopen the form, review current state and explicitly submit again                                                                                      |
| Partial onboarding                | Registration may already exist; use its settings to reconcile description or issue its missing key                                                               |
| Disconnected stream               | Browser retries automatically; verify collector/proxy availability and disable SSE buffering                                                                     |
| Historical gap                    | Try an interval within retained evidence; gaps remain gaps and zero is not substituted                                                                           |
| Gauge aggregation rejected        | Choose a supported short interval and per-instance evidence                                                                                                      |
| Custom aggregation rejected       | Select the owning service; incompatible same-name math cannot be merged                                                                                          |
| Capacity unobserved               | No accepted growth basis yet; estimates are not guaranteed retention                                                                                             |
| SPA missing / 404                 | Run Console build before startup; check HM_CONSOLE_DIST and working directory                                                                                    |
| Server-held authority unavailable | Restricted local operator must reconcile installed read/admin credentials; never send a privileged token to the browser                                          |
| Cannot run browser tests          | Set CHROMIUM_PATH to installed Chromium/Edge or install Playwright Chromium; check 4195–4199 availability                                                        |
| TOTP rejected                     | Check system/authenticator clock; accepted codes are replay-protected. Use an unused recovery code for immediate re-verification                                 |

API errors display safe codes/messages and manual refresh is available. A stopped/slow collector preserves visibly stale same-scope evidence. Session revocation returns to login. Requests time out after 15 seconds; sensitive mutations are not retried automatically.

Frontend output contains no source map or collector secrets. Keep server data/secrets/log directories private; do not add them to static assets or support attachments.
