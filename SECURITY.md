# Security policy

## Reporting a vulnerability

Please do not report security vulnerabilities in public issues, pull requests or discussions.

Report them privately through GitHub's private vulnerability reporting: open the repository's **Security** tab, choose **Report a vulnerability** and fill in the advisory form. Only the maintainers can see the report. If you cannot use that form, open a public issue that asks the maintainers to contact you, and include no technical details in it.

Please include:

- the affected component (collector, SDK, Console, deployment files) and version or commit;
- what an attacker can do and the conditions they need;
- steps to reproduce, ideally with a minimal configuration;
- any suggested fix or mitigation.

## What to expect

The maintainers will acknowledge the report in the advisory, investigate it, and keep you informed of progress there. Once a fix is ready, it is released and the advisory is published. Reporters are credited in the advisory unless they ask not to be.

## Supported versions

Security fixes are made on the `main` branch and included in the next release. Older releases are not patched separately.

## Scope

PulseRill is designed to run behind a TLS reverse proxy on a private network, with scoped ingest, read and admin credentials. Reports about deployments that ignore the guidance in [docs/security.md](docs/security.md) and [deploy/README.md](deploy/README.md), for example exposing the collector port directly to the internet, are still welcome but may be treated as documentation issues.
