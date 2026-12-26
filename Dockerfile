# syntax=docker/dockerfile:1
# One image, one process: the Console server runs the collector and the Console.
# The base is pinned to a multi-arch index digest (linux/amd64 and linux/arm64).
ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV npm_config_fund=false npm_config_audit=false npm_config_update_notifier=false
# better-sqlite3 ships prebuilt linux-x64/arm64 binaries, so no install script
# or compiler toolchain is needed.
COPY package.json package-lock.json ./
COPY console/package.json console/package-lock.json ./console/
RUN npm ci --ignore-scripts && npm ci --ignore-scripts --prefix console
COPY . .
RUN npm run build && npm run build --prefix console \
  && npm prune --omit=dev --ignore-scripts \
  # Fail the build, not the deployment, if the native SQLite binding cannot load.
  && node -e "const D=require('better-sqlite3'); new D(':memory:').prepare('select 1').get()" \
  # The Console server resolves zod from the root install; its pin must match.
  && node -e "const r=require('./package.json').dependencies.zod, c=require('./console/package.json').dependencies.zod; if (r!==c) { console.error('zod pins differ: root '+r+', console '+c); process.exit(1) }"
# The image label must name the version that is actually inside.
ARG PULSERILL_VERSION=unknown
RUN node -e "const v=require('./package.json').version; if (process.argv[1]!=='unknown' && process.argv[1]!==v) { console.error('PULSERILL_VERSION '+process.argv[1]+' differs from package.json '+v); process.exit(1) }" "$PULSERILL_VERSION"

FROM ${NODE_IMAGE}
# Identity of this build. scripts/build-image.sh passes the source revision;
# the version always comes from package.json (checked in the build stage).
ARG PULSERILL_VERSION=unknown
ARG PULSERILL_REVISION=unknown
LABEL org.opencontainers.image.title="PulseRill" \
      org.opencontainers.image.description="Self-hosted monitoring and tracing: collector and Console in one container" \
      org.opencontainers.image.source="https://github.com/lofingoindia/pulseRill" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${PULSERILL_VERSION}" \
      org.opencontainers.image.revision="${PULSERILL_REVISION}"
ENV NODE_ENV=production \
    HM_DATA_DIR=/data \
    HM_HOST=0.0.0.0 \
    HM_PORT=4187
# Application files stay root-owned and read-only to the service user.
COPY --from=build /app/package.json /app/
COPY --from=build /app/LICENSE /app/console/src/assets/Inter-LICENSE.txt /app/licenses/
COPY --from=build /app/node_modules /app/node_modules
# Offline operator CLI (dist/src/operator.js) and the SDK modules it imports.
COPY --from=build /app/dist/src /app/dist/src
COPY --from=build /app/dist/sdk /app/dist/sdk
# The Console's browser libraries are already bundled into console/dist; at run
# time its server needs only zod, fastify and better-sqlite3 from the root.
COPY --from=build /app/console/package.json /app/console/
COPY --from=build /app/console/dist /app/console/dist
COPY --from=build /app/console/dist-server /app/console/dist-server
# A new named volume is initialised from this directory, so it starts owned by
# the non-root service user. A bind mount must be chowned to 1000:1000.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
WORKDIR /app/console
VOLUME /data
EXPOSE 4187
# Liveness of the public listener, which answers without asking the storage
# worker. It is healthy from the moment the listener opens, also while a schema
# migration or an integrity check runs; /readyz says when storage is ready.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.HM_PORT||4187)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Binding beyond loopback still requires HM_TLS_PROXY=1, set by the deployment
# next to its TLS proxy (see deploy/compose.yaml).
CMD ["node", "dist-server/console/server/main.js"]
