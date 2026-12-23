# PulseRill Console

**Every service. One clear view.**

React 19 / TypeScript / Vite web console for PulseRill. Production serves the compiled assets and the Console APIs from the collector's own Fastify runtime and SQLite WAL store; no separate web server is needed.

## Run locally

Install Node.js 24 (24.12 or later in the 24.x line) and npm. From the repository root:

```sh
npm ci
npm run build:sdk
npm run build
cd console
npm ci
npm run build
export HM_HOST=127.0.0.1
export HM_PORT=4207
export HM_DATA_DIR="$PWD/.local/data"
export HM_CONSOLE_ORIGIN=http://127.0.0.1:4207
npm run bootstrap
npm start
```

Bootstrap prompts for a local Owner username and hidden permanent password, and creates the data directory's private `.console-private` folder with mode `0700`. Open [PulseRill locally](http://127.0.0.1:4207), sign in, enroll an authenticator and save the recovery codes once. Create an application/environment, then use Services → Add service.

The example uses port 4207 so it does not clash with a collector already running on the standard port 4187; change `HM_PORT` and `HM_CONSOLE_ORIGIN` together. Bootstrap and runtime must use the same absolute `HM_DATA_DIR`; keep it outside source control and readable only by the operator account. Use a fresh data directory and never point it at a directory that another running collector owns. There is no `.env` loader in this entry point, so set the variables in the shell or your process supervisor, and never put secrets in a Vite `VITE_*` variable. Stop the process with Ctrl+C before recovery, another store maintenance command or changing its data directory.

### Vite hot-reload development

With port 4187 free, start the collector with the Console origin set to the Vite port:

```sh
export HM_HOST=127.0.0.1
export HM_PORT=4187
export HM_DATA_DIR="$PWD/.local/dev-data"
export HM_CONSOLE_ORIGIN=http://127.0.0.1:4188
npm run bootstrap
npm start
```

In a second terminal, in `console/`, run `npm run dev` and open [the Vite development Console](http://127.0.0.1:4188). Vite binds only 127.0.0.1:4188 and proxies `/console` to 127.0.0.1:4187, so the configured Console origin must be 4188 for browser mutations. To return to production-style assets on 4187, stop Vite and the collector, set `HM_CONSOLE_ORIGIN=http://127.0.0.1:4187`, rebuild and start again; existing sessions may need a new login.

## Guides

- [Architecture](docs/architecture.md)
- [Owner bootstrap, authentication and recovery](docs/authentication.md)
- [Service registration and SDK onboarding](docs/onboarding.md)
- [Credential management](docs/credentials.md)
- [Monitoring settings and API map](docs/settings-api.md)
- [Troubleshooting](docs/troubleshooting.md)
- [UI rules](docs/ui-rules.md) and [dashboard appearance](docs/design/theme-foundation.md)
- [Console tests](docs/testing.md)

## Commands

`npm run typecheck`, `npm run lint`, `npm test`, `npm run test:e2e`, `npm run build`, `npm run format`.

End-to-end tests on Linux: run `npx playwright install chromium` once (add `--with-deps` on a fresh host for the system libraries), then `npm run build && npm run test:e2e`. The harness serves the built `dist/`, so build first. Playwright's bundled Chromium is the default; set `CHROMIUM_PATH` (or `PULSERILL_E2E_BROWSER`) to use another Chromium-based browser, and `PULSERILL_E2E_PORT` to move the test server off port 4197. Run one spec with `npx playwright test tests/browser/<spec>.ts`.

For design work, `npm run build && npm run demo -- 4300` starts a disposable collector and Console with clearly synthetic fixture telemetry (never point it at a real data directory). With it running, `npm run demo:screenshots -- <outDir> [desktop|tablet|mobile|all] [light|dark]` captures every page and `npm run demo:login-pixels -- <dir> [compareDir]` captures or compares the Login page.

All ten monitoring sections and Account & security are connected to actual collector/session APIs. Ingest keys can be issued, rotated with overlap, disabled and re-enabled, revoked and hidden, and a whole source can be suspended. See [credential management](docs/credentials.md).
