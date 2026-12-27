# Making a release

For maintainers. A release is a tag, a container image and the SDK's npm package, all made on a Linux amd64 host with Node 24, Docker and python3; there is no hosted CI. **So far neither the image nor the SDK is on a registry**: users build both from the tag, or install the archives of step 3. Steps 4 and 5 publish them and need the owner's accounts, so nothing in this repository runs them.

## 1. Prepare

1. Set the product version in `package.json` and `console/package.json` (`npm version <version> --no-git-tag-version` in each folder also updates its lock file) and in the OpenAPI `info` of `src/server.ts`, then run `npm run export:contract`.
2. The SDK has its own version, the same in `sdk/package.json` and `sdk/version.ts`. It changes when code under `sdk/` did (see [CONTRIBUTING](../CONTRIBUTING.md#pull-requests)). Update the archive name in the README's quick start and the SDK's version in `examples/messaging/package-lock.json` with it.
3. In `CHANGELOG.md`, turn "Unreleased" into the version and its date, and name the SDK version it contains.
4. Name the new version where the docs name the current release: the install steps of `README.md`, `docs/quickstart.md` and `deploy/README.md` (for the first tag, replace "No release is tagged yet" there with `git clone --branch v<version>`), the trial command of `deploy/README.md`, and `PULSERILL_IMAGE` with the comment above it in `deploy/.env.example`. `npm run check:docs-install` lists every old version number that is left, and an SDK archive name left from step 2. It does not find those sentences, nor the note under Updating in `deploy/README.md`, which the first tag also makes obsolete.

## 2. Check, commit and tag

```sh
DOCKER_LIFECYCLE=1 UPGRADE_FROM=pulserill:<previous version> bash scripts/release-check.sh
git tag -a v<version> -m "PulseRill <version>"
```

Tag the commit the checks passed on. Among other things they pack the SDK, compare the archive's files with its sources, and install and run it in a separate project (`scripts/verify-sdk-package.mjs`).

## 3. Package

```sh
bash scripts/package-release.sh
```

From a clean checkout of the tag this writes to `.local/release/<version>/`: the image archive for linux/amd64, the SDK archive, a checksum for each, and `manifest.json` with the commit and the image ID. Attach these files to the GitHub release. Publish exactly these files in the next steps; do not build again.

## 4. Publish the image

Log in to the registry first (`docker login`). `<registry>` is its name with the namespace, such as `ghcr.io/<owner>`:

```sh
cd .local/release/<version>
sha256sum -c pulserill-<version>-linux-amd64.tar.gz.sha256
docker load -i pulserill-<version>-linux-amd64.tar.gz
docker tag pulserill:<version> <registry>/pulserill:<version>
docker push <registry>/pulserill:<version>   # prints the digest; put it in the release notes
```

Never push a version again with other content. To check the result, install it on another host: `PULSERILL_IMAGE=<registry>/pulserill:<version> ./pulserill.sh install <domain>` in the tag's `deploy/` pulls it instead of building. arm64 is not qualified, so do not publish it.

Base image and Node.js security fixes reach users only with a new image, so publishing one means making a patch release for them.

## 5. Publish the SDK

Skip this when the SDK's version did not change. Once, before the first release: create the `pulserill` organisation on npmjs.com, which owns the `@pulserill` scope, and turn on two-factor authentication for its members.

From the repository root:

```sh
npm login
npm publish .local/release/<version>/pulserill-sdk-<sdk version>.tgz --dry-run   # lists the files and the target
npm publish .local/release/<version>/pulserill-sdk-<sdk version>.tgz             # asks for the second factor
npm view @pulserill/sdk version
```

The archive carries `publishConfig.access: public`, which a scoped package needs. A published version can never be replaced, and its public API then follows semantic versioning. npm's provenance statement needs a hosted CI runner, so a package published this way has none; the checksum in `manifest.json` is what ties it to the tag.

After the first publish, change the install commands of `README.md`, `docs/quickstart.md` and `docs/typescript-sdk.md` from the archive to the package name, and `scripts/check-docs-install.mjs` with them: it refuses a registry name while the package is not there.
