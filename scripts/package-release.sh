#!/usr/bin/env bash
# Packages a release from a clean checkout into .local/release/<version>/:
#   pulserill-<version>-linux-amd64.tar.gz     docker save of pulserill:<version>
#   pulserill-sdk-<sdk version>.tgz      npm pack of sdk/ (dist, package.json, README, LICENSE)
#   *.sha256                                    one checksum file per artifact
#   manifest.json                               versions, commit, image ID, checksums
# Only linux/amd64 is packaged: arm64 is not qualified.
#   scripts/package-release.sh [extra docker build args, passed to build-image.sh]
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(node -p 'require("./package.json").version')"
sdk_version="$(node -p 'require("./sdk/package.json").version')"
commit="$(git rev-parse HEAD)"
if ! git diff --quiet HEAD -- || [ -n "$(git ls-files --others --exclude-standard)" ]; then
  echo "Refusing to package a release from a dirty checkout" >&2
  exit 1
fi
[ "$(docker version --format '{{.Server.Arch}}')" = amd64 ] || { echo "Package on a linux/amd64 host" >&2; exit 1; }
out=".local/release/$version"
rm -rf "$out"
mkdir -p "$out"

scripts/build-image.sh "$@" >/dev/null
image="pulserill:$version"
labels="$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.version"}} {{index .Config.Labels "org.opencontainers.image.revision"}}')"
[ "$labels" = "$version $commit" ] || { echo "Image labels '$labels' do not match $version $commit" >&2; exit 1; }
docker save "$image" | gzip -n > "$out/pulserill-$version-linux-amd64.tar.gz"

rm -rf sdk/dist # or the archive keeps the output of source files removed since
npm run -s build:sdk >/dev/null
npm pack ./sdk --pack-destination "$out" --silent >/dev/null
sdk="pulserill-sdk-$sdk_version.tgz"
[ -f "$out/$sdk" ] || { echo "SDK package $sdk was not produced" >&2; exit 1; }

(cd "$out" && for f in "pulserill-$version-linux-amd64.tar.gz" "$sdk"; do sha256sum "$f" > "$f.sha256"; done)
# shellcheck disable=SC2016 # JavaScript, not shell, expands these
node -e '
const [out, version, sdkVersion, commit, image, sdk] = process.argv.slice(1);
const { readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const sum = (f) => readFileSync(`${out}/${f}.sha256`, "utf8").split(" ")[0];
const archive = `pulserill-${version}-linux-amd64.tar.gz`;
writeFileSync(`${out}/manifest.json`, JSON.stringify({
  product: "pulserill", version, commit, platform: "linux/amd64",
  image: { tag: image, id: execFileSync("docker", ["image", "inspect", image, "--format", "{{.Id}}"]).toString().trim(), archive, sha256: sum(archive) },
  sdk: { name: "@pulserill/sdk", version: sdkVersion, package: sdk, sha256: sum(sdk) },
}, null, 2) + "\n");
' "$out" "$version" "$sdk_version" "$commit" "$image" "$sdk"
cat "$out/manifest.json"
