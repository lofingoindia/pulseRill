#!/usr/bin/env bash
# Builds the release image from a clean checkout and tags it with the package
# version: pulserill:<version>. Prints the image ID and its label metadata.
#   scripts/build-image.sh [extra docker build args, e.g. --platform linux/arm64]
set -euo pipefail
cd "$(dirname "$0")/.."
# Needs only Docker: Node and git are optional on the host.
version="$(sed -n 's/^  "version": *"\([^"]*\)".*/\1/p' package.json | head -1)"
[ -n "$version" ] || { echo "No version in package.json" >&2; exit 1; }
if command -v git >/dev/null && git rev-parse --git-dir >/dev/null 2>&1; then
  revision="$(git rev-parse HEAD)"
  # deploy/ is not part of the image (.dockerignore), and operators edit it
  # (compose.yaml, .env), so it does not make a checkout dirty.
  if ! git diff --quiet HEAD -- . ':(exclude)deploy' || [ -n "$(git ls-files --others --exclude-standard -- . ':(exclude)deploy')" ]; then
    echo "Refusing to build a release image from a dirty checkout" >&2
    [ "${ALLOW_DIRTY:-}" = 1 ] || exit 1
    revision="$revision-dirty"
  fi
else
  revision=unknown # a source archive without git history
fi
docker build --build-arg PULSERILL_VERSION="$version" --build-arg PULSERILL_REVISION="$revision" \
  -t "pulserill:$version" "$@" .
docker image inspect "pulserill:$version" \
  --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.version"}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Architecture}}'
