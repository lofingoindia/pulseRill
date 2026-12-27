# Quickstart: self-host PulseRill and see your first trace in 10 minutes

This takes a Linux host from nothing to a trace of an Express (or Next.js) request, with a child span, in the PulseRill Console. Copy each block as it is. It uses the native Node.js SDK; to send OpenTelemetry traces instead, follow the [OpenTelemetry walkthrough](opentelemetry-tracing.md) after step 1.

You need Linux on amd64 with Docker Engine 25 or later and its Compose plugin, `git`, Node 24 (24.12 or later) and npm, and ports 80 and 443 free. Your application itself may run on Node 22.3 or later. The full list is in [deploy/README.md](../deploy/README.md#requirements).

## 1. Install the server

```sh
git clone https://github.com/lofingoindia/pulseRill.git
cd pulseRill/deploy
./pulserill.sh install localhost
```

No release is tagged yet, so this installs the current `main` branch. Once [Releases](https://github.com/lofingoindia/pulseRill/releases) lists a version, check it out before installing (`git checkout v<version>`): `install` uses the image of the checkout's version. It asks for the Owner's user name and a password of 12 or more characters, starts PulseRill behind Caddy and waits until both are healthy. If the release image is not on the host yet, it first builds it from this checkout, which takes a few minutes. `localhost` runs everything on this machine; on a server, give a DNS name that points at it instead, and Caddy gets a real certificate on ports 80 and 443.

With `localhost`, Caddy signs the certificate with its own local certificate authority, so the browser warns about it and Node does not trust it. Copy that authority's certificate out for Node (still in `deploy/`):

```sh
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ~/pulserill-local-ca.crt
```

With a real domain, skip this and leave out `NODE_EXTRA_CA_CERTS` below.

## 2. Sign in and create the service

Open `https://localhost` (or `https://<your domain>`).

1. Sign in as the Owner. Scan the QR code with an authenticator app, enter its six-digit code and store the ten recovery codes offline. MFA codes are time-based, so the host clock must be right.
2. **Applications → Create application.** Display name `Shop` (identity `shop`), first environment `production`, an audit reason of at least 10 characters, then **Create application**.
3. **Services → Add service.** Service name `hello-api`, **Continue**. Keep the integration profile **Node.js API** and choose **Create service**, then **Generate ingest key**.
4. Copy the block labelled *Source environment*. It holds the ingest token and is shown only once:

   ```sh
   MONITOR_URL=https://localhost
   MONITOR_INGEST_TOKEN=hm_...
   MONITOR_APP=shop
   MONITOR_ENVIRONMENT=production
   MONITOR_SERVICE=hello-api
   MONITOR_INSTANCE=hello-api-1
   ```

Built-in metrics need no registration: the HTTP metrics arrive labeled with your route templates, the method and the status class, with no route list to keep up to date.


## 3. Install the SDK

The SDK is not on the npm registry: build its archive in the checkout from step 1, then install it by path. In `pulseRill/` (not `deploy/`):

```sh
npm ci --ignore-scripts && npm run build:sdk && npm pack ./sdk   # writes pulserill-sdk-<version>.tgz
```

Then create the app and install Express and the archive. Replace `/path/to/` with the checkout's path and `<version>` with the version `npm pack` printed:

```sh
mkdir ~/hello-api && cd ~/hello-api && npm init -y
npm install express
npm install /path/to/pulserill-sdk-<version>.tgz
```

Save the *Source environment* block from step 2 as `~/hello-api/.env`. Never put the token in client-side code.

## 4. Add the SDK to your app

### Express

One client per process, and one line on the top-level app, before the routes. Save as `server.mjs`:

```js
import express from "express";
import { MonitorClient } from "@pulserill/sdk";

const monitor = new MonitorClient({
  endpoint: process.env.MONITOR_URL,
  token: process.env.MONITOR_INGEST_TOKEN,
  app: process.env.MONITOR_APP,
  environment: process.env.MONITOR_ENVIRONMENT,
  service: process.env.MONITOR_SERVICE,
  instance: process.env.MONITOR_INSTANCE,
  onError: (event) => console.warn("pulserill:", event),
});
monitor.heartbeat("Healthy", "process_alive");
setInterval(() => monitor.heartbeat("Healthy", "process_alive"), 60000).unref();

const app = express();
app.use(monitor.middleware()); // on the top-level app, before the routes

app.get("/hello/:name", async (req, res) => {
  // A child span of the request's server span.
  const greeting = await monitor.span("hello.greet", "internal", async () => `Hello, ${req.params.name}`);
  res.json({ greeting });
});

const server = app.listen(3000, () => console.log("listening on http://localhost:3000"));
process.on("SIGTERM", () => server.close(async () => { await monitor.shutdown(); process.exit(0); }));
```

Start it (leave out `NODE_EXTRA_CA_CERTS` with a real domain):

```sh
NODE_EXTRA_CA_CERTS=~/pulserill-local-ca.crt node --env-file=.env server.mjs
```

Register the middleware on the top-level app, not inside a mounted router or sub-app: there it cannot see the mount's parameters, leaves those routes unnamed and warns once (`PULSERILL_SDK_MOUNTED_MIDDLEWARE`). Routers mounted after it are fine. More in [web frameworks](web-frameworks.md#express-4-and-5).

### Next.js

In an App Router project (`npx create-next-app@latest` sets up the `@/` import alias used below), install the archive as in step 3 and save the *Source environment* block as `.env` in the project. Route handlers run in the Node.js runtime (the default; the SDK does not run in the Edge runtime). Keep the one client on `globalThis`, since Next.js can load a module more than once:

```ts
// lib/monitor.ts
import { MonitorClient } from "@pulserill/sdk";
const shared = globalThis as { pulserill?: MonitorClient };
export const monitor = (shared.pulserill ??= start());
function start() {
  const monitor = new MonitorClient({
    endpoint: process.env.MONITOR_URL!,
    token: process.env.MONITOR_INGEST_TOKEN!,
    app: process.env.MONITOR_APP!,
    environment: process.env.MONITOR_ENVIRONMENT!,
    service: process.env.MONITOR_SERVICE!,
    instance: process.env.MONITOR_INSTANCE!,
  });
  const report = () => monitor.heartbeat("Healthy", "process_alive");
  report();
  setInterval(report, 60000).unref();
  return monitor;
}
```

Wrap each route handler in `monitor.request()`, with the file's path as the route:

```ts
// app/api/hello/[name]/route.ts
import type { NextRequest } from "next/server";
import { monitor } from "@/lib/monitor";
export const GET = monitor.request(
  "/api/hello/[name]",
  async (request: NextRequest, { params }: { params: Promise<{ name: string }> }) => {
    const { name } = await params;
    const greeting = await monitor.span("hello.greet", "internal", async () => `Hello, ${name}`);
    return Response.json({ greeting });
  },
);
```

Next.js reads `.env` itself; start it with `NODE_EXTRA_CA_CERTS=~/pulserill-local-ca.crt npm run dev` for `localhost`. Pages Router API routes, Server Actions and what is not wrapped are in [web frameworks](web-frameworks.md#nextjs).

## 5. Sampling and production settings

The defaults suit a first run. Before production, look at these `MonitorClient` options (all in [the SDK guide](typescript-sdk.md)):

- **`sampleRate`** (default `1`, every trace): the share of new traces to keep, 0 to 1. Sampling is parent-based: a request that arrives with a `traceparent` follows the caller's decision, so a trace is kept or dropped whole across services. The collector can lower it further, never raise it.
- **Trace quotas.** Each app may start 6000 new traces a minute (`HM_MAX_TRACES_PER_MINUTE`, about 100 a second) and store 2000 spans a second per app and environment (`HM_MAX_SPANS_PER_SECOND`). Past that the collector refuses each new trace whole, with its later spans, and keeps the traces it already has whole, so a stored trace keeps its server span, except past twice the span window, after a collector restart, when an app and environment refuses more distinct traces than the collector remembers, or for a span that ends after its trace was last refused and arrives more than the maximum span age later (5 minutes for trace protocol v2, `HM_OTLP_MAX_SPAN_AGE_SECONDS` for OTLP), when the id is forgotten ([error codes](error-codes.md)). The SDK counts the refused spans in `stats().rejectedSpans` and reports them to `onError` as `rejected` with status 200; nothing is retried. The collector logs a `trace_quota_drops` warning at most once a minute per app, environment and quota, and `GET /v1/capacity` reports the dropped spans and traces of the last 24 hours (`traces.dropped`). To keep that loss from happening at random, the SDK also caps the traces it starts: **`maxTracesPerSecond`** (default 100 per process, `Infinity` for no cap) leaves new traces past the cap unsampled as whole traces, before any span is recorded or sent, and counts them in `stats().rootCapDropped`; a request that continues a caller's sampled `traceparent` is never capped. With several instances per app, keep instances × `maxTracesPerSecond` (or requests a second × `sampleRate`) under about 100, or raise the quotas in [configuration](configuration.md). Storage is the other limit: each app's traces have a share of the storage budget, and when it is full the oldest traces are removed first, healthy ones before failed ones. At the Docker defaults (4 GiB) one app keeps the full 48 hours at about 10 traces a second and about 5 hours at 100; at the collector's own default (512 MiB) about 6.6 hours at 10 a second ([trace share](storage-capacity.md#trace-share-and-size-based-trace-retention)). Lower `sampleRate` or raise the budget to keep more.
- **`maxSeries`** (default 200, 1 to 1000): the metric series one client keeps. `middleware()` labels at most `maxSeries / 8` routes (25 by default); later routes share the route label `other` in the HTTP metrics, while their spans keep the real route. The SDK says so once, through `onError` as `{ kind: "rejected", code: "route_limit" }` (nothing is dropped) or, without `onError`, as a `PULSERILL_SDK_ROUTE_LIMIT` warning. The collector also limits series per service (`HM_MAX_SERIES`, default 200).
- **`onError`**: receives `{ kind, status?, code? }` for every export failure: `rejected` (dropped for good, such as a wrong token), `throttled`, `unavailable`, `timeout` or `expired`. Without it, the SDK warns once per distinct failure (`PULSERILL_SDK_EXPORT`). Send it to your logs.
- **`compression: "gzip"`** when the collector is on another host: trace packets become about 7 to 12 times smaller, so they use less traffic and are less likely to time out on a slow link. It costs some CPU in the app and in the collector, so leave it unset (the default) when both run on the same host.
- **`publicEndpoint: true`** for a service the internet calls directly: it starts a new trace instead of continuing a caller's `traceparent`, so outsiders cannot choose your trace ids or force sampling ([web frameworks](web-frameworks.md#incoming-traceparent-continued-by-default)).
- Call `await monitor.shutdown()` on graceful shutdown, as in the Express example, so the last spans are sent.

## 6. Verify the first trace

```sh
curl http://localhost:3000/hello/world
```

The SDK sends the first trace about a second after its first span, and from then on every 15 seconds (`flushMs`), so at low traffic a later trace shows up to about 15 seconds after the request. Then open **Traces** in the Console with `shop` / `production` selected: the trace's root is the server span `GET /hello/:name` from `hello-api`, with `hello.greet` as its child. **Services → hello-api** turns healthy with the first heartbeat, and its HTTP metrics (`http.requests` by route, method and outcome) arrive with the same flushes.

For Next.js, request `http://localhost:3000/api/hello/world` instead: the root span is `GET /api/hello/[name]`. That service turns healthy after this first request, which loads `lib/monitor.ts` and starts its heartbeat.

## 7. Troubleshooting

Watch the app's log: every failure reaches `onError` (or a one-time `PULSERILL_SDK_EXPORT` warning) with the HTTP status and the collector's [error code](error-codes.md).

| What you see | Cause and fix |
| --- | --- |
| `{ kind: "rejected", status: 401, code: "unauthorized" }` | Wrong, revoked or mistyped token. Copy `MONITOR_INGEST_TOKEN` again, or issue a new key in **Services → hello-api → Ingest keys → Issue key**. |
| `{ kind: "rejected", code: "metric_refused", message }`, or a `PULSERILL_SDK_METRIC` warning | `monitor.record()` got a name that is not a built-in metric, or a label that is not allowed; `message` names the metric. Only those samples are dropped. Record a `custom.*` metric with `bindCustom()` after defining it (see [custom metrics](custom-metrics.md)). |
| `{ kind: "rejected", code: "span_refused", message }`, or a `PULSERILL_SDK_SPAN` warning | `monitor.span()` got an empty name or an unknown kind, often a variable that was not set. The work ran, but without a span. |
| `Custom metric is not enabled locally` or `Custom metric requires approved fixed labels` thrown by `bindCustom()` | The metric has no enabled definition in the client's `customDefinitions`, or the labels are not exactly the ones it approves. Pass the definition the collector returned. |
| `{ kind: "rejected", status: 422, code: "metric_not_registered" }` | `customDefinitions` holds a metric the collector has no definition for in this service, for example one copied from another environment. The whole metrics packet is dropped. Define it on the collector first. |
| `{ kind: "rejected", status: 200, code: "label_not_registered", rejectedLabels: [...] }` | A custom metric was recorded with a label value that the app's `customDefinitions` lists but the collector's definition does not. Only those samples are dropped; `rejectedLabels` names the metric, label and value. Add the value to the collector's definition. |
| `{ kind: "rejected", status: 200, code: "unknown_metric" }` | The SDK is newer than the collector and sent a built-in metric that the collector does not know. Only those samples are dropped. Upgrade the collector. |
| `endpoint must use https://; plain http:// is allowed for 127.0.0.1, localhost and [::1], or with allowInsecureHttp: true` | A plain `http://` endpoint on another host, such as a Docker service name. Use HTTPS, or set `allowInsecureHttp: true` on a private network only: the token then travels unencrypted. |
| `{ kind: "unavailable", code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }` or another TLS code | Node does not trust the server's certificate (Caddy's local authority, or your own). Start Node with `NODE_EXTRA_CA_CERTS` pointing at that certificate, as in step 4. |
| `{ kind: "rejected", status: 422, code: "timestamp_window" }`, or MFA codes always fail | The clock is off. Metrics must end no more than 5 seconds ahead of the collector's clock and start within the last 5 minutes; spans ending more than 60 seconds ahead are dropped (`clock_skew`). Synchronise the clock (`timedatectl` should show `System clock synchronized: yes`). |
| `{ kind: "rejected", status: 200 }` with a trace quota code, or `{ kind: "throttled", status: 429, code: "trace_quota" }` from an older collector | Over the trace quota; see step 5. |
| No trace after a request | Wait the 15-second flush. A request the SDK did not sample is not stored as a trace (see `sampleRate` and `maxTracesPerSecond`). If only 404s show up, the middleware is registered after the routes: Express never runs it for a route registered earlier. Move `app.use(monitor.middleware())` above them. |
| Database spans show `db.system.name: other_sql` | `operation()` or `beginOperation()` got no `engine` label. Pass one, such as `{ engine: "postgresql" }`. |
| A manual span starts a new trace instead of joining the caller's | `middleware()` and `request()` continue an incoming `traceparent` by themselves. A server span you start yourself with `monitor.span(name, "server", work, { root: true })` continues it only with `incoming: request.headers` (a `Headers`, a header object or a `traceparent` string). |
