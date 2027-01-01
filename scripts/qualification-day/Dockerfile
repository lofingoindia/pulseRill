# syntax=docker/dockerfile:1
# A qualification image, not a deployment: PulseRill, its ClickHouse, a load
# generator and the checks in one container, for a host that runs single
# containers. Build it from the repository root; see docs/clickhouse-qualification.md.
ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY console/package.json console/package-lock.json ./console/
RUN npm ci --ignore-scripts && npm ci --ignore-scripts --prefix console
COPY . .
RUN npm run build && npm run build --prefix console && npm prune --omit=dev --ignore-scripts

FROM clickhouse/clickhouse-server:26.8.78.4
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app/package.json /app/
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY --from=build /app/console/package.json /app/console/
COPY --from=build /app/console/dist /app/console/dist
COPY --from=build /app/console/dist-server /app/console/dist-server
COPY deploy/clickhouse-config.xml /etc/clickhouse-server/config.d/pulserill.xml
COPY deploy/clickhouse-users.xml /etc/clickhouse-server/users.d/pulserill.xml
COPY scripts/qualification-day/run.mjs /app/qualification/run.mjs
RUN mkdir -p /qa && chown clickhouse:clickhouse /qa && chmod 700 /qa
USER clickhouse
WORKDIR /app/console
VOLUME /qa
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "/app/qualification/run.mjs"]
