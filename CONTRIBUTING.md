# Contributing to PulseRill

Thanks for helping. This guide covers the local setup, the checks every change must pass and how pull requests are handled.

## Development setup

PulseRill is developed and released on Linux. You need Node.js 24 (24.12 or later in the 24.x line; `package.json` enforces `>=24.12.0 <25`), npm, Git and, for the image and release checks, Docker.

```sh
git clone https://github.com/lofingoindia/pulseRill.git
cd pulseRill
npm ci
npm run build:sdk
npm ci --ignore-scripts --prefix examples/messaging   # the root suite imports the example, which links the SDK
(cd console && npm ci)
```

To run the collector locally, copy `.env.example` to `.env`, set an absolute `HM_DATA_DIR` and a random `HM_ACTOR_KEY`, then `npm run dev`. The Console has its own instructions in [console/README.md](console/README.md).

## Running the tests

Root collector, SDK and integration suite:

```sh
npm run build:sdk
npm run typecheck
npm test
```

Console (after `npm run build:sdk` in the root: its tests use the built SDK):

```sh
cd console
npm run lint
npm run typecheck
npm test
npm run build
npx playwright install --with-deps chromium   # once
npm run test:e2e
```

Native broker, database, benchmark and soak qualifications are separate (`npm run test:interop`, `npm run test:rabbitmq`, `npm run test:bullmq`, `npm run benchmark`, `npm run qualify:*`); they run under `scripts/run-qualification.sh` and write their reports to `.local/qualification/`. See [docs/testing-and-performance.md](docs/testing-and-performance.md).

## Release checks

`scripts/release-check.sh` runs every gate a release candidate must pass, in order: the repository hygiene check, the root suite, a consumer install of the packed SDK (`scripts/verify-sdk-package.mjs`), the SDK install commands and the release versions in the docs, OpenTelemetry interoperability (`npm run test:interop`), the Console and its browser suite, the Docker image build, a native SQLite load inside the image and a store integrity check on a fresh volume. It needs Docker and python3. Run it before you ask for review on anything that touches the build, the image or the deployment:

```sh
bash scripts/release-check.sh
```

The hygiene check can also be run on its own with `npm run check:hygiene`. It fails on company or private-application names, the old project name, personal local paths, Windows drive paths, real email addresses, PowerShell or cmd code and calls and the Windows npm wrapper in tracked files. If a match is genuinely unavoidable, add the path to `scripts/hygiene-allowlist.txt` with a comment that says why.

The steps of a release, up to the container image and the SDK's npm package, are in [docs/releasing.md](docs/releasing.md).

## Pull requests

- One issue per pull request. Keep the change focused on that issue; open a separate issue for anything else you notice.
- Reference the issue in the description with `Closes #N` so it closes when the pull request merges.
- All tests must be green: the root suite, the Console lint, typecheck and tests, and the hygiene check. Say in the description which commands you ran and what they reported.
- Add or update tests for behaviour you change. A bug fix should come with a test that fails without it.
- Update the docs and `CHANGELOG.md` (under "Unreleased") when behaviour, configuration or the public SDK API changes.
- Every change to what the SDK does (any code under `sdk/`, not its comments or docs) bumps the SDK version, so two different builds never share one: raise `version` in `sdk/package.json` and `sdkVersion` in `sdk/version.ts` to the same value. The root suite fails when the two differ, but nothing detects a missing bump, so check it in review.
- Do not commit secrets, credentials, `.env` files, local data directories or raw benchmark output. Large evidence belongs outside the repository; summarise its key numbers in a markdown document instead.
- There is no hosted CI. Before opening a pull request, run the hygiene check, both suites and, for Console changes, the browser suite, and say in the pull request what you ran. Also run the Docker, broker, database or OpenTelemetry check if your change touches that part.

## Reporting bugs and security issues

Use the issue templates for bugs and feature requests. Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md), never in a public issue.

## License

PulseRill is licensed under the [Apache License 2.0](LICENSE). Unless you state otherwise, a contribution you submit is licensed under the same terms (section 5 of the license).

## Code of conduct

Everyone taking part in this project is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
