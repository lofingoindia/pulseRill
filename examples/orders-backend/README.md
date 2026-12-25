# Orders backend (SDK example and qualification workload)

A small orders API built only on Node built-ins (`node:http`, `node:sqlite`, so Node 22.13 or later) and the PulseRill SDK, installed from its package archive the way any backend installs it:

```sh
npm run build:sdk && npm pack ./sdk          # in the PulseRill repository: pulserill-sdk-<version>.tgz
cd my-copy-of-orders-backend
npm install /path/to/pulserill-sdk-<version>.tgz
MONITOR_URL=https://monitor.example.com MONITOR_INGEST_TOKEN=hm_... \
MONITOR_APP=shop MONITOR_ENVIRONMENT=production node server.mjs
```

Register the source first: app `shop`, service `orders-api`, type `api`, metrics `http.requests`, `http.errors`, `http.duration`, `http.active`, `http.timeouts`, `db.operations`, `db.failures`, `db.duration`, `worker.processed`, `worker.failed`, `worker.duration`, `process.rss`, `process.heap`, `process.uptime`, `process.cpu_ms`, `process.event_loop_ms`, `process.event_loop_max_ms`, `sdk.dropped` and `sdk.flush_failed` (the five `process.*` metrics come from `runtimeMetrics`; the SDK itself records `sdk.dropped` and `sdk.flush_failed` in the next metrics window after it drops a packet or a flush fails), `route` labels `/orders`, `/orders/:id`, `/slow` and `/fail`, and `operation` labels `orders.insert`, `orders.select` and `orders.fulfil`. Database and job work is recorded as the standard `db.query` and `worker.run` spans with the operation as a label, so the default diagnostic span names apply. `scripts/docker-qualification/backend-e2e.sh` shows a complete registration (it also lists `worker.active`, which nothing in this example records). Without `MONITOR_URL` the service runs with no SDK at all.

Routes: `POST /orders` (`{"item":"tea","quantity":2}`, optional `id` for idempotent retries) creates an order and schedules a background fulfilment job; `GET /orders/:id` reads it; `GET /slow` takes 200 ms; `GET /fail` always fails with 500; `GET /stats` returns business counts and the SDK's own `stats()`.
