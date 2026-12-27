# Monitor Express, Fastify, Next.js and Node HTTP servers

One `MonitorClient` per process, created once at startup. Each request then gets a `server` span (OpenTelemetry HTTP conventions: `http.route`, `http.request.method`, `http.response.status_code`, `url.path`, `url.scheme`) and the `http.requests`, `http.errors`, `http.duration`, `http.timeouts` and `http.active` metrics. Spans started inside the handler (`span`, `operation`, `fetch`, queue adapters) are its children.

Where you create the client, also report the process's health at once and then every 60 seconds, as in [Next.js](#nextjs) below and in the [quickstart](quickstart.md#4-add-the-sdk-to-your-app). Requests alone do not make a service Healthy, and one heartbeat alone turns Unknown after about two minutes.

## Express (4 and 5)

```ts
import express from "express";
import { monitor } from "./monitor.js"; // your one MonitorClient

const app = express();
app.use(monitor.middleware()); // before the routes
app.get("/orders/:id", async (req, res) => res.json(await readOrder(req.params.id)));
```

**Register the middleware before every route and router you want traced.** Express runs layers in the order they were registered, so a route above `app.use(monitor.middleware())` answers without it: no span, no HTTP metrics and no warning, since the SDK never sees the request. With the middleware last, only 404s are recorded. Putting a health check above it on purpose is a simple way to leave that route out.

The route is the one Express matched: the router's mount path plus `req.route.path`, such as `/tenants/:tenant/orders/:id`. Express gives the mount path only as values (`/tenants/acme`), so the middleware names each mount value that Express assigned as a parameter (`req.params`) at its own position in that mount, with nested routers, router middleware and sub-apps registered after it, replaces other ID-like segments by `{id}`, and keeps the rest as sent. A literal segment that happens to equal a parameter value keeps its name (`/tenants/tenants/orders/7` under `/tenants/:tenant` gives `/tenants/:tenant/orders/:id`), and a value inside a compound segment is named too (`/:tenant-:region`). One case gets a wrong name: in a router with `mergeParams: true`, a value that equals the word of an inner mount. With `/orders` mounted inside `/tenants/:tenant`, a tenant called `orders` turns `/tenants/orders/orders/5` into `/tenants/:tenant/:tenant/:id`, a route of its own in traces and metrics. The value itself is never exported. Express exposes neither a mount's pattern nor which parameters were inherited, so the SDK cannot tell the two apart; if your values can equal route words, pass the `route` option. Whenever a mount value cannot be placed, the request gets **no route** (and so no `url.path`, and the `unmatched` label) rather than a route with a value in it: mounts nested more than 32 deep, a wildcard mount (`/files/*`), a value that spans several segments, and code that deletes or replaces `req.params`. A RegExp mount path is kept as it matched (ID-like segments aside, and cut at a `;`, even one the mount's own pattern declares), so give such a mount a `route` option. Register the middleware on the top-level app, on all paths or on a prefix (`app.use("/api", monitor.middleware())`): inside a mounted router or sub-app it cannot see that mount's values, so routes there are left out and the SDK warns once (`PULSERILL_SDK_MOUNTED_MIDDLEWARE`). An Express 4 optional parameter keeps its `?` in the span route (`/:lang?/products/:id`); the metric label leaves out only the `?`. To set the route yourself, pass `route`; it is called when the response finishes, and its result is cut at `?` or `#` and scrubbed like a path. Scrubbing removes only ID-like segments and `;name=value` (matrix) parameters, so a name such as `john.smith` stays: return a template, never `req.url`:

```ts
app.use(monitor.middleware({ route: (req) => routeFor(req) }));
```

A request that no route with a string path matched (a 404, a CORS preflight answered by `app.options("*")`, a RegExp or array route) has no `http.route` and its span name is the method alone. Without a route there is no template to check a path against, so its span has **no `url.path`** unless the `urlPath` hook returns one (the hook gets the raw path; its result is cut at `?` and ID-scrubbed). A matched route that calls `next()` keeps its route, whatever answers after it.

The span ends when the response finishes. 5xx answers and a response the server closes early (destroyed with an error, an error after the headers were sent, a server timeout) are errors, 504 also counts as a timeout, 4xx are not errors. A client that goes away first (a closed tab, an abandoned long poll, a stream the browser closes) is not a server error: the span is kept with `pulserill.aborted: true` and the status already sent, if any; its `outcome` label is that status's class, or `client_error` when the client left before any status was sent. The same holds when it left while an earlier async middleware (a session lookup) was still running: the request is recorded as soon as this middleware runs, with its route if the router matches it at once. Over HTTP/2 a client that goes away first is not told apart: the span has no `pulserill.aborted` and carries the response's status at that moment (200 by default). A stream may last up to one hour and keep its span; a longer one is not exported and is counted in `stats().dropped`.

### HTTP metrics need no route list

`http.requests` carries `route`, `method` (the seven standard methods; others get no method label) and `outcome` (`success`, `client_error`, `server_error`, `timeout`: the status class). `http.errors`, `http.timeouts` and `http.duration` carry `route` and `method`. So a service needs no route registered by hand:

- `route` is the matched template, `unmatched` or `other`; with the `route` option it is what you return, cut and ID-scrubbed.
- Requests with no route, and catch-all routes such as `OPTIONS *`, `/*splat` or `(.*)` (they match every path and name no endpoint), share the route label `unmatched`.
- One `middleware()` labels at most `maxSeries / 8` distinct routes (25 by default), since each route takes several series (status classes, methods, four metric names); later routes share `other`, and the SDK says so once: through `onError` (`kind: "rejected"`, `code: "route_limit"`, nothing dropped) or, without `onError`, as a warning (`PULSERILL_SDK_ROUTE_LIMIT`). Their spans keep the real route. Two of the `maxSeries` series stay free for `sdk.dropped` and `sdk.flush_failed`, so a full budget still reports what it dropped (unless `maxSeries` is below 8).

Any metrics the collector still refuses are reported through `onError` (a `rejected` event with the reason and, for an unregistered label, the label and value), never only counted.

## Fastify

Run the middleware on the raw request in an `onRequest` hook, before the routes, and pass it the route Fastify matched. The routes stay as they are:

```ts
const routes = new WeakMap();
const traced = monitor.middleware({ route: (req) => routes.get(req) });
app.addHook("onRequest", (request, reply, done) => {
  if (request.routeOptions.url) routes.set(request.raw, request.routeOptions.url);
  traced(request.raw, reply.raw, () => done());
});
```

Spans and metrics are named by the full template, plugin prefixes included, such as `GET /v1/orders/:id`. A request that matches no route is `unmatched`, and its path is not exported. Spans started in the handler are children of the request's span.

## Node `http` and Connect

The middleware takes `(req, res, next)` and calls `next` inside the request's span. Register it once per request: on a request it already traces, a second `middleware()` only calls `next`. For a plain `node:http` server, pass the handler as `next`. Connect and plain `node:http` have no router the middleware can read, so every request is `unmatched`, with no `http.route` or `url.path`, until you say which route it is. Return a template, never `req.url`:

```ts
const traced = monitor.middleware({ route: (req) => templateOf(req.method, req.url) }); // e.g. "/orders/:id"
createServer((req, res) => traced(req, res, () => handle(req, res)));
```

## Next.js

Create the client once per server process and keep it on `globalThis`: Next.js can load a shared module more than once (separate bundles, development reloads), and each copy would otherwise make its own client:

```ts
// lib/monitor.ts
import { MonitorClient } from "@pulserill/sdk";
const shared = globalThis as { pulserill?: MonitorClient };
export const monitor = (shared.pulserill ??= start());
function start() {
  const monitor = new MonitorClient({ /* ... */ });
  const report = () => monitor.heartbeat("Healthy", "process_alive");
  report();
  setInterval(report, 60000).unref();
  return monitor;
}
```

Route handlers (`app/**/route.ts`) are one line each. The route is the file's path; `request()` passes Next.js's `{ params }` through and accepts `NextRequest` and synchronous handlers. Type the handler's arguments, as Next.js checks the exported handler's type:

```ts
// app/api/orders/[id]/route.ts
import type { NextRequest } from "next/server";
import { monitor } from "@/lib/monitor";
export const GET = monitor.request(
  "/api/orders/[id]",
  async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    return Response.json(await readOrder(id));
  },
);
```

The `request()` span and `http.duration` end when the handler returns its `Response`, not when the body has been sent. A streamed body (a `ReadableStream`, server-sent events, an AI answer) is therefore not included: a stream that takes a second after a handler that returns at once is recorded as about a millisecond, and an error while streaming is not seen. To time the streaming work itself, record it in its own span or metric.

Pages Router API routes (`pages/api/**`) receive Node's `req` and `res`, so they use the middleware. Return a promise that settles with your handler, so Next.js waits for the response and still sees its errors:

```ts
import type { NextApiRequest, NextApiResponse } from "next";
const traced = monitor.middleware({ route: () => "/api/orders/[id]" });
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  return new Promise<void>((resolve, reject) =>
    traced(req, res, () => ordersHandler(req, res).then(resolve, reject)),
  );
}
```

Server Actions have no request object to wrap. Run the action's body in a root server span (any name of 1 to 512 characters):

```ts
"use server";
export async function createOrder(form: FormData) {
  return monitor.span("orders.create", "server", () => saveOrder(form), { root: true });
}
```

Page renders and React Server Components are not wrapped by the SDK. Use the SDK in the route handlers, API routes and actions they call; for whole-page traces, use [Next.js's own OpenTelemetry spans](https://nextjs.org/docs/app/guides/open-telemetry) instead of the SDK and [export them over OTLP](otlp.md#from-an-opentelemetry-sdk). This has [not been run against a Next.js app here](otlp.md#nextjs). Route handlers, API routes and actions run in the Node.js runtime (the default); the SDK does not run in the Edge runtime.

## Incoming `traceparent`: continued by default

| Setting | An incoming `traceparent` is | Use for |
| --- | --- | --- |
| default (`publicEndpoint` unset or `false`) | continued: the server span joins the caller's trace and follows its sampled flag | services called by your own services, and anything behind a gateway that sets or strips `traceparent` |
| `publicEndpoint: true` on the client | linked: a new trace starts and the caller's trace is a span link; its baggage is never adopted | a service that only serves the internet |
| `publicEndpoint: (request) => boolean` on the client | linked when the function returns anything but `false` (a throw or a promise counts as public) | one service with both public and internal routes |
| `middleware({ publicEndpoint })` | overrides the client's setting for that middleware | an app whose middleware serves only public or only internal traffic; for both in one app, use the client's function |
| `traceTrust` with peers | continued only with a valid HMAC proof from a known peer, otherwise linked | internal calls across networks you do not control |

The middleware checks HMAC proofs against the URL it sees: the socket's scheme and the `Host` header. Behind a proxy that terminates TLS, rewrites the host or removes a path prefix, set the `TraceTrust` option [`publicUrl`](trace-trust.md#behind-a-reverse-proxy) to the URL callers use; without it those calls are linked, not continued.

**In a `publicEndpoint` function, never decide by the host in `request.url`.** That URL is built from the request's `Host` header, which the client chooses: anyone can send `Host: internal.example` and pass a host check, and so have their trace id and sampled flag trusted. Decide by the path, naming the internal paths and treating everything else as public (`(request) => !new URL(request.url).pathname.startsWith("/internal/")`), since Express matches paths without regard to letter case and a list of public paths would miss some spellings. Or decide by a header that your own proxy always sets or strips. If public and internal traffic differ only by host, use `publicEndpoint: true`, or `traceTrust` for the internal callers.

The default follows OpenTelemetry (ParentBased sampling): your services' traces join up with no extra setup. On a route the internet can reach, though, any caller can choose the trace id and force sampling on, so set `publicEndpoint` for it. See [trace trust](trace-trust.md).

## What is exported

`url.path` never includes the query string. With a route it is the route (`/orders/42` with route `/orders/:id` exports `/orders/:id`). A span without a route has no `url.path`, because no template says which segments are names. A `urlPath` answer, a `route` option's answer and an Express mount path have their ID-like segments replaced by `{id}`. ID-like means: all digits or four digits anywhere (`ord-2024-17`), UUIDs, hex of 16 characters or more, anything with `@`, 16 characters or more with letters and digits, and 24 characters or more with upper and lower case; `%` escapes are looked through. Matrix parameters (`;name=value`, also with an escaped `%3B`) are always removed: `/cart;jsessionid=8F3A` exports `/cart`. Short words with a digit (`v2`, `oauth2`, `mp3`) stay. This is a guess from the segment's form, so it also hides some fixed words: `/reports/2024` becomes `/reports/{id}` and `/oauth2-authorization-callback` becomes `/{id}`. The path given to `app.get()` or `request()` is never changed this way. To keep such a word in a `route` answer, spell it as a parameter (`/reports/:year`). Set the client option `urlPath: false` to leave `url.path` out, or `urlPath: (path, route) => string | undefined` to decide it (it also runs without a route; its result is cut at `?`/`#` and ID-scrubbed); `scrubPath(path)` is exported for use in your own hook. The `urlPath` and middleware `route` callbacks must return their answer synchronously: one that throws or returns a promise never reaches your app; the span gets no `url.path` (failing closed), or the route label `unmatched`, and the first failure of each is reported through `onError` (code `callback_failed`) or one warning. Headers, cookies, bodies and baggage are never exported.
