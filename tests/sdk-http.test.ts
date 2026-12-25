// #182 server spans never export raw IDs in url.path; #179 the Express /
// node:http middleware and Next.js-style route handlers.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { once } from "node:events";
import { connect } from "node:net";
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { MonitorClient, TraceTrust, scrubPath, type ExportErrorEvent, type MonitorOptions, type NodeRequest } from "../sdk/index.js";

const token = "hm_" + "1".repeat(24) + "." + "a".repeat(43);
const parentTrace = "a".repeat(32);
const parent = `00-${parentTrace}-${"b".repeat(16)}-01`;

type Span = {
  name: string;
  kind: string;
  traceId: string;
  parentId?: string;
  spanId: string;
  status?: { code: string; message?: string };
  attributes: Record<string, unknown>;
  links?: { traceId: string }[];
};
type Metric = { name: string; labels?: Record<string, string>; value?: number; count?: number };

function client(extra: Partial<MonitorOptions> = {}) {
  const spans: Span[] = [];
  const metrics: Metric[] = [];
  const monitor = new MonitorClient({
    app: "shop",
    environment: "test",
    service: "api",
    instance: "node-1",
    endpoint: "http://127.0.0.1:1",
    token,
    timers: false,
    sampleRate: 1,
    transport: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.spans) spans.push(...body.spans);
      if (body.metrics) metrics.push(...body.metrics);
      return new Response("{}");
    },
    ...extra,
  });
  return { monitor, spans, metrics };
}

/** A node:http server whose handler runs behind the middleware. */
async function serve(
  middleware: (req: NodeRequest, res: ServerResponse, next?: () => void) => void,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const http = createServer((req, res) => middleware(req, res, () => handler(req, res)));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

const uuid = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

test("scrubPath replaces route parameters by name and ID-like segments by {id}", () => {
  assert.equal(scrubPath("/orders/42/items"), "/orders/{id}/items");
  assert.equal(scrubPath(`/tenants/${uuid}`), "/tenants/{id}");
  assert.equal(scrubPath(`/tenants/${uuid.toUpperCase()}`), "/tenants/{id}");
  // A UUID with no letters is not a long token, but still an ID.
  assert.equal(scrubPath("/tenants/12345678-1234-1234-1234-123456789012"), "/tenants/{id}");
  assert.equal(scrubPath("/blobs/0123456789abcdef"), "/blobs/{id}");
  // 15 hex letters is a word, not an ID.
  assert.equal(scrubPath("/blobs/abcdefabcdefabc"), "/blobs/abcdefabcdefabc");
  // #182: order and invoice numbers, phone numbers, customer tokens, encoded
  // digits and a ;param suffix are IDs too.
  for (const id of [
    "order-12345",
    "INV-2024-0042",
    "+15551234567",
    "555-123-4567",
    "cus_NffrFeUfNV2Hib",
    "%31%32%33",
    "42;jsessionid=abc",
    ";jsessionid=abc",
    "QmFzZTY0VXJsVG9rZW5XaXRob3V0RGlnaXRz",
  ])
    assert.equal(scrubPath(`/x/${id}/y`), "/x/{id}/y", id);
  // Short words with a digit or two stay readable.
  for (const word of ["v2", "oauth2", "i18n", "mp3", "user-settings", "getUserPreferences"])
    assert.equal(scrubPath(`/x/${word}`), `/x/${word}`, word);
  assert.equal(scrubPath("/invite/aB3dE5gH7jK9mN1pQ3sT"), "/invite/{id}");
  // Long words without digits, and short versions, stay readable.
  assert.equal(scrubPath("/api/v2/notifications-preferences"), "/api/v2/notifications-preferences");
  assert.equal(scrubPath("/users/alice@example.com/x"), "/users/{id}/x");
  assert.equal(scrubPath("/users/alice%40example.com/x"), "/users/{id}/x");
  assert.equal(scrubPath("/"), "/");
  assert.equal(scrubPath("/a//b/"), "/a//b/");
  // A route with the same shape names every parameter, ID-like or not.
  assert.equal(
    scrubPath("/tenants/acme/orders/42", "/tenants/[tenant]/orders/[id]"),
    "/tenants/[tenant]/orders/[id]",
  );
  assert.equal(scrubPath("/tenants/acme/orders/42", "/tenants/:tenant/orders/:id"), "/tenants/:tenant/orders/:id");
  assert.equal(scrubPath("/files/acme", "/files/{name}"), "/files/{name}");
  assert.equal(scrubPath("/files/acme", "/files/*"), "/files/*");
  // A parameter inside a segment, and Express 5's optional part.
  assert.equal(scrubPath("/user-jane/profile", "/user-:name/profile"), "/user-:name/profile");
  assert.equal(scrubPath("/users/jane", "/users{/:id}"), "/users{/:id}");
  assert.equal(scrubPath("/Orders/42", "/orders/:id"), "/orders/:id");
  // The template's own words are kept, also when they look like IDs (#198).
  assert.equal(scrubPath("/reports/2024/42", "/reports/2024/:id"), "/reports/2024/:id");
  assert.equal(scrubPath("/oauth2-authorization-callback", "/oauth2-authorization-callback"), "/oauth2-authorization-callback");
  // A route of another shape (a catch-all, a trailing slash) is sent as is.
  assert.equal(scrubPath("/docs/acme/secret", "/docs/[...slug]"), "/docs/[...slug]");
  assert.equal(scrubPath("/files/acme/secret-name", "/files/*splat"), "/files/*splat");
  assert.equal(scrubPath("/orders/jane-doe/", "/orders/:id"), "/orders/:id");
});

test("scrubPath removes matrix parameters, with and without a route (#214)", () => {
  for (const [path, expected] of [
    ["/cart;jsessionid=8F3A", "/cart"],
    ["/account;token=eyJhbGci/items;v=1", "/account/items"],
    ["/cart%3Btoken=secret", "/cart"],
    ["/cart%3btoken=secret/x", "/cart/x"],
    ["/orders/42;v=1", "/orders/{id}"],
    ["/orders/%34%32;v=1", "/orders/{id}"],
    ["/a;b=1;c=2/", "/a/"],
    ["/;jsessionid=8F3A", "/{id}"],
  ])
    assert.equal(scrubPath(path), expected, path);
  assert.equal(scrubPath("/cart;token=secret/7", "/cart/:id"), "/cart/:id");
  assert.equal(scrubPath("/cart/7;token=secret", "/cart/:id"), "/cart/:id");
  assert.equal(scrubPath("/cart;token=secret", "/cart"), "/cart");
});

test("matrix parameters never reach a span or a metric label (#214)", async () => {
  const { monitor, spans, metrics } = client({ urlPath: (path) => path });
  const raw = await serve(monitor.middleware({ route: (req) => req.url }), (_req, res) => res.end("ok"));
  const app = frameworks[0][1]() as ExpressApp;
  const router = (frameworks[0][1] as unknown as { Router: () => ExpressApp }).Router();
  router.get("/items/:id", (_req: unknown, res: ServerResponse) => res.end("ok"));
  app.use(monitor.middleware());
  // RegExp mounts keep the path as it matched.
  app.use(/^\/shop[^/]*/, router);
  app.use(/^\/t-(\w+)[^/]*/, router);
  const mounted = await listen(app.listen(0, "127.0.0.1") as Server);
  const handler = monitor.request("/account", async () => new Response("ok"));
  try {
    await (await fetch(`${raw.origin}/u/john%2Esmith;v=SECRET/cart;token=SECRET`)).text();
    await (await fetch(`${mounted.origin}/shop;token=SECRET/items/7;v=SECRET`)).text();
    await (await fetch(`${mounted.origin}/t-acme;token=SECRET/items/7`)).text();
    await handler(new Request("https://shop.test/account;token=SECRET"));
    await settle();
    await monitor.flush();
    assert.deepEqual(
      spans.map((span) => [span.name, span.attributes["http.route"], span.attributes["url.path"]]),
      [
        ["GET /u/john%2Esmith/cart", "/u/john%2Esmith/cart", "/u/john%2Esmith/cart"],
        ["GET /shop/items/:id", "/shop/items/:id", "/shop/items/{id}"],
        ["GET /t-:0/items/:id", "/t-:0/items/:id", "/t-acme/items/{id}"],
        ["GET /account", "/account", "/account"],
      ],
    );
    assert.ok(metrics.some((metric) => metric.labels?.route === "/u/john%2Esmith/cart"));
    assert.ok(!JSON.stringify({ spans, metrics }).includes("SECRET"));
  } finally {
    await monitor.shutdown();
    await raw.close();
    await mounted.close();
  }
});

test("request() exports url.path with route parameters named, never the query or raw IDs", async () => {
  const { monitor, spans } = client();
  try {
    const handler = monitor.request("/tenants/:tenant/orders/:id", async () => new Response("ok"));
    await handler(new Request(`https://shop.test/tenants/acme/orders/42?token=secret`));
    // A route the path does not match by shape: IDs only.
    const other = monitor.request("/docs/[...slug]", async () => new Response("ok"));
    await other(new Request(`https://shop.test/docs/${uuid}/intro`));
    await monitor.flush();
    assert.equal(spans[0].attributes["url.path"], "/tenants/:tenant/orders/:id");
    assert.equal(spans[0].attributes["http.route"], "/tenants/:tenant/orders/:id");
    assert.equal(spans[1].attributes["url.path"], "/docs/[...slug]");
    assert.ok(!JSON.stringify(spans).includes("intro"));
    assert.ok(!JSON.stringify(spans).includes("acme"));
    assert.ok(!JSON.stringify(spans).includes("secret"));
    assert.ok(!JSON.stringify(spans).includes(uuid));
  } finally {
    await monitor.shutdown();
  }
});

test("urlPath false leaves url.path out; a hook decides it and fails closed", async () => {
  const seen: [string, string | undefined][] = [];
  const cases: [MonitorOptions["urlPath"], unknown][] = [
    [false, undefined],
    [
      (path, route) => {
        seen.push([path, route]);
        return path.toUpperCase();
      },
      "/ORDERS/{id}",
    ],
    // #195: a hook's answer loses its query, fragment and IDs.
    [(path) => `${path}?token=SECRET&e=a%40b`, "/orders/{id}"],
    [() => "/users/jane@example.com#frag", "/users/{id}"],
    [() => undefined, undefined],
    [() => 42 as unknown as string, undefined],
    [
      () => {
        throw new Error("hook failed");
      },
      undefined,
    ],
  ];
  for (const [urlPath, expected] of cases) {
    const { monitor, spans } = client({ urlPath });
    try {
      const handler = monitor.request("/orders/:id", async () => new Response("ok"));
      const response = await handler(new Request("https://shop.test/orders/42?q=1"));
      assert.equal(response.status, 200);
      await monitor.flush();
      assert.equal(spans.length, 1);
      assert.equal(spans[0].attributes["url.path"], expected);
      assert.equal(spans[0].attributes["url.scheme"], "https");
    } finally {
      await monitor.shutdown();
    }
  }
  // The hook gets the raw path (never the query) and the route.
  assert.deepEqual(seen, [["/orders/42", "/orders/:id"]]);
  for (const urlPath of ["raw", true, null])
    assert.throws(() => client({ urlPath: urlPath as never }), /urlPath must be false or a function/);
});

test("request() passes a Next.js route handler's context through and takes a sync handler", async () => {
  const { monitor, spans } = client();
  try {
    type Context = { params: Promise<{ id: string }> };
    const GET = monitor.request("/api/orders/[id]", async (request: Request, context: Context) => {
      const { id } = await context.params;
      return Response.json({ id, method: request.method });
    });
    const response = await GET(new Request("https://shop.test/api/orders/7"), {
      params: Promise.resolve({ id: "7" }),
    });
    assert.deepEqual(await response.json(), { id: "7", method: "GET" });
    // A NextRequest-style subclass keeps its own type in the handler.
    class AppRequest extends Request {
      readonly tenant = "t1";
    }
    const POST = monitor.request("/api/tenant", async (request: AppRequest) => new Response(request.tenant));
    assert.equal(await (await POST(new AppRequest("https://shop.test/api/tenant"))).text(), "t1");
    const HEAD = monitor.request("/health", () => new Response(null, { status: 204 }));
    assert.equal((await HEAD(new Request("https://shop.test/health"))).status, 204);
    await monitor.flush();
    assert.deepEqual(
      spans.map((span) => [span.name, span.attributes["url.path"]]),
      [
        ["GET /api/orders/[id]", "/api/orders/[id]"],
        ["GET /api/tenant", "/api/tenant"],
        ["GET /health", "/health"],
      ],
    );
  } finally {
    await monitor.shutdown();
  }
});

test("request() hands back any handler result or error unchanged and records it as a failure", async () => {
  const { monitor, spans, metrics } = client();
  const getter = { get: () => { throw new Error("getter"); } };
  const unreadable = Object.defineProperty({}, "status", getter);
  const failure = Object.defineProperties({}, { name: getter, code: getter });
  try {
    const handler = monitor.request("/x", async (request) => {
      if (request.method === "DELETE") throw failure;
      return (request.method === "PUT" ? unreadable : undefined) as never;
    });
    const call = (method: string) => handler(new Request("http://shop.test/x", { method }));
    assert.equal(await call("GET"), undefined);
    assert.equal(await call("PUT"), unreadable);
    await assert.rejects(call("DELETE"), (error) => error === failure);
    assert.equal(monitor.stats().dropped, 0);
    await monitor.flush();
    assert.deepEqual(spans.map((span) => span.status?.message), ["server_error", "server_error", "failed"]);
    assert.deepEqual(
      metrics.filter((metric) => metric.name === "http.requests").map((metric) => metric.labels?.outcome),
      ["server_error", "server_error", "server_error"],
    );
    assert.equal(metrics.find((metric) => metric.name === "http.active")?.value, 0);
  } finally {
    await monitor.shutdown();
  }
});

test("span() reads the attributes object when the span ends", async () => {
  const { monitor, spans } = client();
  try {
    const attributes: Record<string, string> = {};
    await monitor.span(
      "orders.sync",
      "internal",
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        attributes["app.batch"] = "late";
      },
      { attributes },
    );
    await monitor.flush();
    assert.equal(spans[0].attributes["app.batch"], "late");
  } finally {
    await monitor.shutdown();
  }
});

test("an attributes object reused after its span ended exports each span's own values", async () => {
  const { monitor, spans } = client();
  try {
    const attributes = { "order.id": 0 };
    for (attributes["order.id"] = 1; attributes["order.id"] < 3; attributes["order.id"]++) {
      await monitor.span("async", "internal", async () => {}, { attributes });
      monitor.spanSync("sync", "internal", () => {}, attributes as never);
    }
    await monitor.flush();
    assert.deepEqual(spans.map((span) => span.attributes["order.id"]), [1, 1, 2, 2]);
  } finally {
    await monitor.shutdown();
  }
});

test("an AbortSignal timeout is a timeout and a refused fetch is unavailable", async () => {
  const { monitor, spans } = client();
  const silent = await serve(monitor.middleware(), () => {});
  const closed = await serve(monitor.middleware(), () => {});
  await closed.close();
  const names = { operation: "read", dependency: "stock" };
  try {
    const timeout = async () => {
      const signal = AbortSignal.timeout(5);
      await once(signal, "abort");
      signal.throwIfAborted();
    };
    await assert.rejects(monitor.span("wait", "internal", timeout), { name: "TimeoutError" });
    await assert.rejects(monitor.fetch(silent.origin, { signal: AbortSignal.timeout(20) }, names));
    await assert.rejects(monitor.fetch(closed.origin, {}, names));
    // A library's TimeoutError that keeps the socket's code is still a timeout.
    const wrapped = Object.assign(new Error(), { name: "TimeoutError", code: "ECONNRESET" });
    await assert.rejects(monitor.span("wrapped", "internal", async () => Promise.reject(wrapped)));
    // A synchronous span classifies its failure like any other.
    const refused = Object.assign(new Error(), { code: "ECONNREFUSED" });
    const fail = (error: Error) => () => {
      throw error;
    };
    assert.throws(() => monitor.spanSync("sync.refused", "client", fail(refused)), refused);
    assert.throws(() => monitor.spanSync("sync.wrapped", "client", fail(wrapped)), wrapped);
    assert.throws(() => monitor.spanSync("sync.other", "client", fail(new TypeError())), TypeError);
    await monitor.flush();
    assert.deepEqual(
      spans
        .filter((span) => span.kind !== "server")
        .map((span) => [span.status?.message, span.attributes["error.type"]]),
      [
        ["timeout", "TimeoutError"],
        ["timeout", "TimeoutError"],
        ["unavailable", "ECONNREFUSED"],
        ["timeout", "ECONNRESET"],
        ["unavailable", "ECONNREFUSED"],
        ["timeout", "ECONNRESET"],
        ["failed", "TypeError"],
      ],
    );
  } finally {
    await silent.close();
    await monitor.shutdown();
  }
});

test("middleware: a server span per request that continues an incoming traceparent by default", async () => {
  const { monitor, spans, metrics } = client();
  let childTrace: string | undefined;
  const app = await serve(
    monitor.middleware({ route: () => "/orders/:id" }),
    (_req, res) => {
      // The handler runs inside the server span.
      void monitor.span("orders.load", "internal", async () => {
        childTrace = "inside";
      });
      setTimeout(() => res.writeHead(201).end("made"), 5);
    },
  );
  try {
    const response = await fetch(`${app.origin}/orders/42?secret=1`, {
      method: "POST",
      headers: { traceparent: parent },
    });
    assert.equal(response.status, 201);
    assert.equal(await response.text(), "made");
    assert.equal(childTrace, "inside");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    const server = spans.find((span) => span.kind === "server")!;
    const child = spans.find((span) => span.name === "orders.load")!;
    assert.equal(server.name, "POST /orders/:id");
    assert.equal(server.traceId, parentTrace);
    assert.equal(server.parentId, "b".repeat(16));
    assert.equal(server.status, undefined);
    assert.equal(server.attributes["http.route"], "/orders/:id");
    assert.equal(server.attributes["url.path"], "/orders/:id");
    assert.equal(server.attributes["url.scheme"], "http");
    assert.equal(server.attributes["http.response.status_code"], 201);
    assert.equal(server.attributes["http.request.method"], "POST");
    assert.equal(child.traceId, parentTrace);
    assert.equal(child.parentId, server.spanId);
    assert.ok(!JSON.stringify(spans).includes("secret"));
    const requests = metrics.filter((metric) => metric.name === "http.requests");
    assert.deepEqual(
      requests.map((metric) => metric.labels?.route),
      ["/orders/:id"],
    );
    // Every request that started has ended.
    assert.equal(metrics.filter((metric) => metric.name === "http.active").at(-1)?.value, 0);
  } finally {
    await monitor.shutdown();
    await app.close();
  }
});

test("middleware publicEndpoint links an incoming traceparent instead of continuing it", async () => {
  for (const [options, extra] of [
    [{ publicEndpoint: true }, {}],
    [{}, { publicEndpoint: true }],
    [{}, { publicEndpoint: (request: { url: string }) => new URL(request.url).pathname.startsWith("/public") }],
  ] as const) {
    const { monitor, spans } = client(extra as Partial<MonitorOptions>);
    const app = await serve(monitor.middleware(options), (_req, res) => res.end("ok"));
    try {
      await (await fetch(`${app.origin}/public/x`, { headers: { traceparent: parent } })).text();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await monitor.flush();
      assert.equal(spans.length, 1);
      assert.notEqual(spans[0].traceId, parentTrace);
      assert.equal(spans[0].parentId, undefined);
      assert.deepEqual(spans[0].links?.map((link) => link.traceId), [parentTrace]);
    } finally {
      await monitor.shutdown();
      await app.close();
    }
  }
  // A per-middleware false trusts the caller even when the client says public.
  const { monitor, spans } = client({ publicEndpoint: true });
  const app = await serve(monitor.middleware({ publicEndpoint: false }), (_req, res) => res.end("ok"));
  try {
    await (await fetch(`${app.origin}/x`, { headers: { traceparent: parent } })).text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    assert.equal(spans[0].traceId, parentTrace);
  } finally {
    await monitor.shutdown();
    await app.close();
  }
  assert.throws(() => client().monitor.middleware({ publicEndpoint: "yes" as never }), /publicEndpoint/);
  assert.throws(() => client().monitor.middleware({ route: "/x" as never }), /route must be a function/);
});

test("middleware reads Express's matched route and scrubs the mount path's IDs", async () => {
  const { monitor, spans, metrics } = client();
  const app = await serve(monitor.middleware(), (req, res) => {
    // The order in which Express 4 and 5 assign these: the mount layer's
    // params, the router's baseUrl, a router middleware's empty params, the
    // route, the route's own params (a value that also is a mount literal),
    // the route again, then baseUrl restored before the error handler.
    const express = req as unknown as Record<string, unknown>;
    express.params = { tenant: "acme" };
    express.baseUrl = "/tenants/acme/shops/123";
    express.params = {};
    express.route = { path: "/orders/:id" };
    express.params = { id: "shops" };
    express.route = { path: "/orders/:id" };
    express.baseUrl = "";
    res.writeHead(500).end("boom");
  });
  // A 404 inside a mounted router: parameters seen, no route.
  const noRoute = await serve(monitor.middleware(), (req, res) => {
    Object.assign(req, { params: { tenant: "acme-corp" }, baseUrl: "/tenants/acme-corp" });
    res.writeHead(404).end();
  });
  try {
    await (await fetch(`${app.origin}/tenants/acme/shops/123/orders/9`)).text();
    await (await fetch(`${noRoute.origin}/tenants/acme-corp/nowhere/55`)).text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    const [failed, missing] = spans;
    assert.equal(failed.name, "GET /tenants/:tenant/shops/{id}/orders/:id");
    assert.equal(failed.attributes["http.route"], "/tenants/:tenant/shops/{id}/orders/:id");
    assert.equal(failed.attributes["url.path"], "/tenants/:tenant/shops/{id}/orders/:id");
    assert.deepEqual(failed.status, { code: "error", message: "server_error" });
    assert.equal(failed.attributes["error.type"], "500");
    // No matched route: the method alone, no path (#182), 404 is not an error.
    assert.equal(missing.name, "GET");
    assert.equal("http.route" in missing.attributes, false);
    assert.equal("url.path" in missing.attributes, false);
    assert.ok(!JSON.stringify(spans).includes("acme"));
    assert.equal(missing.status, undefined);
    const errors = metrics.filter((metric) => metric.name === "http.errors");
    assert.deepEqual(errors.map((metric) => metric.labels?.route), ["/tenants/:tenant/shops/{id}/orders/:id"]);
  } finally {
    await monitor.shutdown();
    await app.close();
    await noRoute.close();
  }
});

test("middleware: a response the server destroys with an error is an error; a client that goes away is not (#197)", async () => {
  const { monitor, spans, metrics } = client();
  const app = await serve(monitor.middleware({ route: () => "/slow" }), (req, res) => {
    if (req.url === "/slow?wait") return; // the client leaves before any answer
    res.writeHead(200);
    res.write("partial");
    // The server's own failure, and a client that leaves an open stream.
    if (req.url === "/slow?fail") setTimeout(() => res.destroy(Object.assign(new Error("upstream broke"), { code: "EUPSTREAM" })), 5);
  });
  try {
    await fetch(`${app.origin}/slow?fail`)
      .then((response) => response.text())
      .catch(() => {});
    const stream = new AbortController();
    const reader = (await fetch(`${app.origin}/slow`, { signal: stream.signal })).body!.getReader();
    await reader.read();
    stream.abort();
    const waiting = new AbortController();
    setTimeout(() => waiting.abort(), 10);
    await fetch(`${app.origin}/slow?wait`, { signal: waiting.signal }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    await monitor.flush();
    assert.equal(spans.length, 3);
    const [failed, left, gone] = spans;
    assert.equal(gone.attributes["pulserill.aborted"], true);
    assert.equal("http.response.status_code" in gone.attributes, false);
    assert.equal(gone.status, undefined);
    assert.equal(failed.status?.code, "error");
    assert.equal(failed.attributes["error.type"], "EUPSTREAM");
    assert.equal(left.status, undefined);
    assert.equal(left.attributes["pulserill.aborted"], true);
    assert.equal(left.attributes["http.response.status_code"], 200);
    assert.equal("error.type" in left.attributes, false);
    // Only the server's failure is an http.errors sample; both are requests.
    const total = (name: string) =>
      metrics.filter((metric) => metric.name === name).reduce((sum, metric) => sum + (metric.value ?? metric.count ?? 0), 0);
    assert.equal(total("http.errors"), 1);
    assert.equal(total("http.requests"), 3);
    // Outcome is the status class; a client gone before any answer is its own error.
    assert.deepEqual(
      metrics
        .filter((metric) => metric.name === "http.requests")
        .map((metric) => metric.labels?.outcome)
        .sort(),
      ["client_error", "server_error", "success"],
    );
  } finally {
    await monitor.shutdown();
    await app.close();
  }
});

test("middleware rethrows a synchronous throw from the next handler", async () => {
  const { monitor } = client();
  const middleware = monitor.middleware();
  const listeners: (() => void)[] = [];
  const response = {
    statusCode: 200,
    writableFinished: false,
    once: (_event: string, listener: () => void) => listeners.push(listener),
  };
  assert.throws(
    () =>
      middleware({ headers: {}, url: "/x" }, response, () => {
        throw new Error("handler failed");
      }),
    /handler failed/,
  );
  for (const listener of listeners) listener();
  await monitor.shutdown();
});

test("middleware continues a proven internal call in HMAC mode and only links an unproven one", async () => {
  const key = "k".repeat(64);
  const { monitor, spans } = client({
    traceTrust: new TraceTrust(
      { app: "shop", environment: "test", service: "api" },
      { peers: [{ service: "web", key }] },
    ),
  });
  const app = await serve(monitor.middleware({ route: () => "/work" }), (_req, res) => res.end("ok"));
  try {
    const sender = new TraceTrust(
      { app: "shop", environment: "test", service: "web" },
      { destinations: [{ service: "api", origin: app.origin, key }] },
    );
    const proof = sender.signHttp(`${app.origin}/work`, "GET", "api", parent)!;
    assert.ok(proof);
    await (
      await fetch(`${app.origin}/work`, {
        headers: proof,
      })
    ).text();
    await (await fetch(`${app.origin}/work`, { headers: { traceparent: parent } })).text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    assert.equal(spans.length, 2);
    assert.equal(spans[0].traceId, parentTrace);
    assert.notEqual(spans[1].traceId, parentTrace);
    assert.deepEqual(spans[1].links?.map((link) => link.traceId), [parentTrace]);
  } finally {
    await monitor.shutdown();
    await app.close();
  }
});

test("a second middleware on the same request only calls next", async () => {
  const { monitor, spans } = client();
  const outer = monitor.middleware({ route: () => "/outer" });
  const inner = monitor.middleware({ route: () => "/inner", publicEndpoint: true });
  const app = await serve(outer, (req, res) => inner(req, res, () => res.end("ok")));
  try {
    assert.equal(await (await fetch(`${app.origin}/x`)).text(), "ok");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    assert.deepEqual(spans.map((span) => span.name), ["GET /outer"]);
  } finally {
    await monitor.shutdown();
    await app.close();
  }
});

test("middleware names a mount parameter that shares its name with the route's", async () => {
  const { monitor, spans } = client();
  // Express order for app.use("/t/:id", router) with router.get("/orders/:id"),
  // where the route's value is also a second name for the mount's value.
  const app = await serve(monitor.middleware(), (req, res) => {
    const express = req as unknown as Record<string, unknown>;
    express.params = { id: "acme-corp" };
    express.baseUrl = "/t/acme-corp";
    express.route = { path: "/orders/:id" };
    express.params = { id: "7", owner: "acme-corp" };
    express.route = { path: "/orders/:id" };
    res.end("ok");
  });
  try {
    await (await fetch(`${app.origin}/t/acme-corp/orders/7`)).text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    assert.equal(spans[0].name, "GET /t/:id/orders/:id");
    assert.equal(spans[0].attributes["url.path"], "/t/:id/orders/:id");
    assert.ok(!JSON.stringify(spans).includes("acme"));
  } finally {
    await monitor.shutdown();
    await app.close();
  }
});

test("a urlPath function gets the raw path of an unrouted request", async () => {
  const seen: string[] = [];
  const { monitor, spans } = client({
    urlPath: (path) => {
      seen.push(path);
      return "/custom";
    },
  });
  const app = await serve(monitor.middleware(), (req, res) => {
    Object.assign(req, { params: { tenant: "acme-corp" }, baseUrl: "/tenants/acme-corp" });
    res.writeHead(404).end();
  });
  try {
    await (await fetch(`${app.origin}/tenants/acme-corp/nothing`)).text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    assert.deepEqual(seen, ["/tenants/acme-corp/nothing"]);
    assert.equal(spans[0].attributes["url.path"], "/custom");
  } finally {
    await monitor.shutdown();
    await app.close();
  }
});

test("middleware names the mount when a router.param callback ends the response", async () => {
  const { monitor, spans, metrics } = client();
  // Express order for app.use("/t/:tenant", router) with router.param("id")
  // answering 404 before router.get("/orders/:id") runs: the router sets the
  // route, assigns its parameters, and the route never sets itself again.
  const app = await serve(monitor.middleware(), (req, res) => {
    const express = req as unknown as Record<string, unknown>;
    express.params = { tenant: "acme-corp" };
    express.baseUrl = "/t/acme-corp";
    express.route = { path: "/orders/:id" };
    express.params = { id: "jane-doe" };
    res.writeHead(404).end();
  });
  try {
    await (await fetch(`${app.origin}/t/acme-corp/orders/jane-doe`)).text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    assert.equal(spans[0].name, "GET /t/:tenant/orders/:id");
    assert.equal(spans[0].attributes["url.path"], "/t/:tenant/orders/:id");
    const exported = JSON.stringify({ spans, metrics });
    assert.ok(!exported.includes("acme") && !exported.includes("jane"));
  } finally {
    await monitor.shutdown();
    await app.close();
  }
});

// Real frameworks: the assignments Express makes, not a simulation of them.
const require = createRequire(import.meta.url);
type Handler = (...args: any[]) => unknown;
type ExpressApp = Handler & { use: Handler; get: Handler; listen: Handler };
type Express = (() => ExpressApp) & { Router: (options?: object) => ExpressApp & { param: Handler } };
const frameworks: [string, Express][] = [
  ["Express 5", require("express")],
  ["Express 4", require("express4")],
];

async function listen(server: Server) {
  if (!server.listening) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

for (const [name, express] of frameworks)
  test(`${name}: routes named by mount position; no raw tenant, customer or order value is exported (#182, #194)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    app.use(monitor.middleware());
    // mergeParams: each layer of the tenant router also carries `tenant`.
    const tenant = express.Router({ mergeParams: true });
    const orders = express.Router();
    orders.get("/:id", (_req: unknown, res: ServerResponse) => res.end("ok"));
    orders.get("/:id/fail", () => {
      throw new Error("boom");
    });
    tenant.use("/orders", orders);
    tenant.param("customer", (_req: unknown, res: ServerResponse & { status: Handler }, next: Handler, value: string) =>
      value === "maria-garcia" ? (res.statusCode = 404, res.end()) : next(),
    );
    tenant.get("/customers/:customer", (_req: unknown, res: ServerResponse) => res.end("ok"));
    app.use("/tenants/:tenant", tenant);
    app.use((_error: unknown, _req: unknown, res: ServerResponse, _next: unknown) => {
      res.statusCode = 500;
      res.end("failed");
    });
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    const paths = [
      "/tenants/acme/orders/7",
      "/tenants/orders/orders/5", // a value equal to an inner mount's word, inherited through mergeParams
      "/tenants/tenants/orders/7", // a value equal to its own mount's word
      "/tenants/acme/orders/7/fail", // the error handler sees baseUrl restored
      "/tenants/acme/customers/maria-garcia", // router.param answers first
      "/nope/maria-garcia/order-12345", // Express's 404
    ];
    try {
      for (const path of paths) await (await fetch(server.origin + path)).text();
      await settle();
      await monitor.flush();
      assert.deepEqual(
        spans.map((span) => [span.name, span.attributes["url.path"], span.attributes["http.response.status_code"]]),
        [
          ["GET /tenants/:tenant/orders/:id", "/tenants/:tenant/orders/:id", 200],
          // Inherited and own values cannot be told apart: a wrong name, never the raw value.
          ["GET /tenants/:tenant/:tenant/:id", "/tenants/:tenant/:tenant/:id", 200],
          ["GET /tenants/:tenant/orders/:id", "/tenants/:tenant/orders/:id", 200],
          ["GET /tenants/:tenant/orders/:id/fail", "/tenants/:tenant/orders/:id/fail", 500],
          ["GET /tenants/:tenant/customers/:customer", "/tenants/:tenant/customers/:customer", 404],
          ["GET", undefined, 404],
        ],
      );
      assert.equal("http.route" in spans[5].attributes, false);
      const exported = JSON.stringify({ spans, metrics });
      for (const raw of ["acme", "maria", "12345", "nope"]) assert.ok(!exported.includes(raw), raw);
      assert.deepEqual(
        [...new Set(metrics.filter((metric) => metric.name === "http.requests").map((metric) => metric.labels?.route))].sort(),
        ["/tenants/:tenant/:tenant/:id", "/tenants/:tenant/customers/:customer", "/tenants/:tenant/orders/:id", "/tenants/:tenant/orders/:id/fail", "unmatched"],
      );
    } finally {
      await monitor.shutdown();
      await server.close();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: a client that left before the middleware ran is recorded and leaves no request active`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    // A session lookup that outlives the client: "close" comes before the middleware.
    app.use(async (_req: unknown, res: ServerResponse, next: Handler) => {
      leaving.destroy();
      if (!res.destroyed) await once(res, "close");
      next();
    });
    app.use(monitor.middleware());
    const answered = new Promise<void>((resolve) =>
      app.get("/orders/:id", (_req: unknown, res: ServerResponse) => {
        res.end();
        resolve();
      }),
    );
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    const leaving = connect(Number(new URL(server.origin).port), "127.0.0.1");
    leaving.write("GET /orders/7 HTTP/1.1\r\nHost: shop.test\r\n\r\n");
    try {
      await answered;
      await settle();
      await monitor.flush();
      assert.deepEqual(
        spans.map((span) => [span.name, span.attributes["pulserill.aborted"], span.status]),
        [["GET /orders/:id", true, undefined]],
      );
      const values = Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]));
      assert.equal(values["http.requests"], 1);
      assert.equal(values["http.active"], 0);
    } finally {
      await monitor.shutdown();
      await server.close();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: HTTP metrics need no route registration: templates, method and status class; CORS preflight and 404 as "unmatched", routes past the cap as "other" (#180)`, async () => {
    const events: ExportErrorEvent[] = [];
    const { monitor, spans, metrics } = client({ onError: (event) => void events.push(event) });
    const app = express() as ExpressApp & { options: Handler; post: Handler };
    app.use(monitor.middleware());
    // The cors package's preflight handler, on Express's catch-all path.
    app.options(name === "Express 4" ? "*" : "/{*splat}", (_req: unknown, res: ServerResponse) => {
      res.statusCode = 204;
      res.end();
    });
    app.get("/orders/:id", (req: { params: { id: string } }, res: ServerResponse) => {
      res.statusCode = req.params.id === "missing" ? 404 : 200;
      res.end();
    });
    app.post("/orders", (_req: unknown, res: ServerResponse) => {
      res.statusCode = 500;
      res.end();
    });
    for (let i = 0; i < 50; i++) app.get(`/r${i}`, (_req: unknown, res: ServerResponse) => res.end());
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      const send = (method: string, path: string) =>
        fetch(server.origin + path, {
          method,
          headers: method === "OPTIONS" ? { origin: "https://shop.example", "access-control-request-method": "POST" } : {},
        }).then((response) => response.arrayBuffer());
      await send("OPTIONS", "/orders/42");
      await send("GET", "/orders/42");
      await send("GET", "/orders/missing");
      await send("POST", "/orders");
      await send("GET", "/no/such/page/7");
      for (let i = 0; i < 50; i++) await send("GET", `/r${i}`);
      await settle();
      await monitor.flush();
      const requests = metrics.filter((metric) => metric.name === "http.requests");
      const count = (labels: Record<string, string>) =>
        requests
          .filter((metric) => JSON.stringify(metric.labels) === JSON.stringify(labels))
          .reduce((sum, metric) => sum + (metric.value ?? 0), 0);
      assert.equal(count({ route: "unmatched", method: "OPTIONS", outcome: "success" }), 1);
      assert.equal(count({ route: "/orders/:id", method: "GET", outcome: "success" }), 1);
      assert.equal(count({ route: "/orders/:id", method: "GET", outcome: "client_error" }), 1);
      assert.equal(count({ route: "/orders", method: "POST", outcome: "server_error" }), 1);
      assert.equal(count({ route: "unmatched", method: "GET", outcome: "client_error" }), 1);
      // 25 templates fit (maxSeries / 8): /orders/:id, /orders and r0..r22; r23..r49 share "other".
      assert.equal(count({ route: "/r22", method: "GET", outcome: "success" }), 1);
      assert.equal(count({ route: "/r23", method: "GET", outcome: "success" }), 0);
      assert.equal(count({ route: "other", method: "GET", outcome: "success" }), 27);
      assert.equal(requests.length, 29);
      const errors = metrics.filter((metric) => metric.name === "http.errors");
      assert.deepEqual(errors.map((metric) => [metric.labels, metric.value]), [[{ route: "/orders", method: "POST" }, 1]]);
      assert.ok(
        metrics
          .filter((metric) => metric.name !== "http.active")
          .every((metric) => typeof metric.labels?.route === "string" && /^(\/orders(\/:id)?|\/r\d+|unmatched|other)$/.test(metric.labels.route)),
      );
      // The cap is reported once through onError, and nothing else failed.
      assert.deepEqual(events.map((event) => [event.kind, event.code]), [["rejected", "route_limit"]]);
      assert.match(events[0].message ?? "", /at most 25 routes.*"other"/);
      // Spans keep the real template: only metric labels are capped.
      assert.equal(spans.find((span) => span.name === "GET /r49")?.attributes["http.route"], "/r49");
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

test("without onError, the route label cap is one process warning", async () => {
  const warnings: Error[] = [];
  const listener = (warning: Error) => void warnings.push(warning);
  process.on("warning", listener);
  const { monitor } = client({ maxSeries: 8 });
  const app = frameworks[0][1]() as ExpressApp;
  app.use(monitor.middleware());
  for (const path of ["/a", "/b", "/c"]) app.get(path, (_req: unknown, res: ServerResponse) => res.end());
  const server = await listen(app.listen(0, "127.0.0.1") as Server);
  try {
    for (const path of ["/a", "/b", "/c"]) await fetch(server.origin + path).then((response) => response.arrayBuffer());
    await settle();
    await new Promise((resolve) => setImmediate(resolve));
    const capped = warnings.filter((warning) => (warning as { code?: string }).code === "PULSERILL_SDK_ROUTE_LIMIT");
    assert.equal(capped.length, 1);
    assert.match(capped[0].message, /at most 1 route \(/);
  } finally {
    await server.close();
    process.off("warning", listener);
    await monitor.shutdown();
  }
});

test("request(): HTTP metrics carry the method and status class (#180)", async () => {
  const { monitor, metrics } = client();
  const handler = monitor.request("/carts/:id", async (request) =>
    new Response(null, { status: request.method === "DELETE" ? 409 : 200 }),
  );
  await handler(new Request("http://shop.test/carts/9"));
  await handler(new Request("http://shop.test/carts/9", { method: "DELETE" }));
  await handler(new Request("http://shop.test/carts/9", { method: "PROPFIND" }));
  const failing = monitor.request("/boom", async () => {
    throw new Error("down");
  });
  await assert.rejects(failing(new Request("http://shop.test/boom", { method: "POST" })));
  await monitor.flush();
  assert.deepEqual(
    metrics.filter((metric) => metric.name === "http.requests").map((metric) => metric.labels),
    [
      { route: "/carts/:id", method: "GET", outcome: "success" },
      { route: "/carts/:id", method: "DELETE", outcome: "client_error" },
      { route: "/carts/:id", outcome: "success" },
      { route: "/boom", method: "POST", outcome: "server_error" },
    ],
  );
  assert.deepEqual(
    metrics.filter((metric) => metric.name === "http.errors").map((metric) => [metric.labels, metric.value]),
    [[{ route: "/boom", method: "POST" }, 1]],
  );
  await monitor.shutdown();
});

for (const [name, express] of frameworks)
  test(`${name}: mount values stay named in large apps, repeated names and compound segments; nothing raw leaks (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    app.use(monitor.middleware());
    // 70 routers entered and left before the route: many params assignments at changing mount paths.
    for (let i = 0; i < 70; i++) {
      const filler = express.Router();
      filler.use((_req: unknown, _res: unknown, next: Handler) => next());
      app.use("/t/:tenant", filler);
    }
    const tenant = express.Router();
    tenant.get("/orders/:id", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/t/:tenant", tenant);
    const outer = express.Router();
    const inner = express.Router();
    inner.get("/x", (_req: unknown, res: ServerResponse) => res.end());
    outer.use("/:name", inner);
    app.use("/n/:name", outer);
    const region = express.Router();
    region.get("/x/:id", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/:tenant-:region", region);
    const person = express.Router();
    person.get("/y", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/u/:first.:last", person);
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      for (const path of ["/t/acme-corp/orders/7", "/n/jane/jane/x", "/acme-eu/x/7", "/u/jane.doe/y", "/0-europe/x/8"])
        await fetch(server.origin + path).then((response) => response.arrayBuffer());
      await settle();
      await monitor.flush();
      assert.deepEqual(
        spans.map((span) => span.attributes["http.route"]),
        // A one-character value is left as it is: too short to place safely inside a segment.
        ["/t/:tenant/orders/:id", "/n/:name/:name/x", "/:tenant-:region/x/:id", "/u/:first.:last/y", "/0-:region/x/:id"],
      );
      const exported = JSON.stringify({ spans, metrics });
      for (const raw of ["acme", "jane", "doe", "-eu", "europe"]) assert.equal(exported.includes(raw), false, raw);
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: a server that closes the response (an error after the headers, a server timeout) fails the request; it is no client abort (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express() as ExpressApp & { use: Handler };
    app.use(monitor.middleware());
    app.get("/stream", (_req: unknown, res: ServerResponse, next: Handler) => {
      res.writeHead(200);
      res.write("partial");
      setTimeout(() => next(new Error("upstream broke")), 5); // finalhandler destroys the socket
    });
    app.get("/hang", () => {});
    app.get("/kill", (req: IncomingMessage) => req.socket.destroy(new Error("handler gave up")));
    const server = app.listen(0, "127.0.0.1") as Server;
    server.setTimeout(100);
    const running = await listen(server);
    try {
      await fetch(running.origin + "/stream").then((response) => response.text()).catch(() => {});
      await fetch(running.origin + "/hang").then((response) => response.text()).catch(() => {});
      await fetch(running.origin + "/kill").then((response) => response.text()).catch(() => {});
      await settle();
      await monitor.flush();
      assert.equal(spans.length, 3);
      for (const span of spans) {
        assert.equal(span.status?.code, "error", span.name);
        assert.equal("pulserill.aborted" in span.attributes, false, span.name);
      }
      const total = (metric: string) =>
        metrics.filter((entry) => entry.name === metric).reduce((sum, entry) => sum + (entry.value ?? 0), 0);
      assert.equal(total("http.errors"), 3);
      const requests = metrics.filter((entry) => entry.name === "http.requests");
      assert.deepEqual([...new Set(requests.map((entry) => entry.labels?.outcome))], ["server_error"]);
      assert.equal(total("http.requests"), 3);
    } finally {
      await running.close();
      await monitor.shutdown();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: middleware inside a mounted router or sub-app exports no route; the mount value never leaks (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    const sub = express();
    sub.use(monitor.middleware());
    sub.get("/orders/:id", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/t/:tenant", sub);
    const router = express.Router();
    router.use(monitor.middleware());
    router.get("/orders/:id", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/r/:tenant", router);
    // As a route handler inside a mounted router.
    const handler = express.Router();
    handler.get("/orders/:id", monitor.middleware(), (_req: unknown, res: ServerResponse) => res.end());
    app.use("/h/:tenant", handler);
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      for (const path of ["/t/globex/orders/7", "/r/initech/orders/8", "/h/umbrella/orders/9"])
        await fetch(server.origin + path).then((response) => response.arrayBuffer());
      await settle();
      await monitor.flush();
      assert.equal(spans.length, 3);
      for (const span of spans) assert.equal(span.attributes["http.route"], undefined, span.name);
      const exported = JSON.stringify({ spans, metrics });
      for (const raw of ["globex", "initech", "umbrella"]) assert.equal(exported.includes(raw), false, raw);
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: a middleware mounted on a path at the top level keeps its routes (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    app.use("/api", monitor.middleware());
    app.use("/t/:tenant", monitor.middleware());
    app.get("/api/orders/:id", (_req: unknown, res: ServerResponse) => res.end());
    const items = express.Router();
    items.get("/items/:id", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/api", items);
    const tenant = express.Router();
    tenant.get("/orders/:id", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/t/:tenant", tenant);
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      for (const path of ["/api/orders/7", "/api/items/8", "/t/globex/orders/9"])
        await fetch(server.origin + path).then((response) => response.arrayBuffer());
      await settle();
      await monitor.flush();
      assert.deepEqual(
        spans.map((span) => span.attributes["http.route"]),
        ["/api/orders/:id", "/api/items/:id", "/t/:tenant/orders/:id"],
      );
      assert.equal(JSON.stringify({ spans, metrics }).includes("globex"), false);
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: wildcard mounts and replaced req.params fail closed (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    app.use(monitor.middleware());
    const wild = express.Router();
    wild.get("/", (_req: unknown, res: ServerResponse) => res.end());
    app.use(name === "Express 4" ? "/w/*" : "/w/*rest", wild);
    app.use("/del", (req: { params?: unknown }, _res: unknown, next: Handler) => {
      delete req.params;
      next();
    });
    const hidden = express.Router();
    hidden.get("/x", (_req: unknown, res: ServerResponse) => res.end());
    app.use("/del/t/:tenant", hidden);
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      for (const path of ["/w/acme-corp/secret-name", "/del/t/acme-corp/x"])
        await fetch(server.origin + path).then((response) => response.arrayBuffer());
      await settle();
      await monitor.flush();
      assert.equal(spans.length, 2);
      for (const span of spans) assert.equal(span.attributes["http.route"], undefined, span.name);
      const exported = JSON.stringify({ spans, metrics });
      for (const raw of ["acme", "secret"]) assert.equal(exported.includes(raw), false, raw);
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: an optional parameter keeps its route; the label drops only the ? (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    app.use(monitor.middleware());
    const lang = name === "Express 4" ? "/:lang?/products/:id" : "{/:lang}/products/:id";
    app.get(lang, (_req: unknown, res: ServerResponse) => res.end());
    app.get("/articles/:id", (_req: unknown, res: ServerResponse) => res.end());
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      for (const path of ["/en/products/5", "/articles/6"])
        await fetch(server.origin + path).then((response) => response.arrayBuffer());
      await settle();
      await monitor.flush();
      assert.deepEqual(
        spans.map((span) => span.attributes["http.route"]),
        [lang, "/articles/:id"],
      );
      assert.deepEqual(
        metrics.filter((metric) => metric.name === "http.requests").map((metric) => metric.labels?.route),
        [lang.replace("?", ""), "/articles/:id"],
      );
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: mounts nested deeper than 32 levels leave the route unnamed; no value leaks (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    app.use(monitor.middleware());
    const levels = 34;
    let deepest = express.Router();
    deepest.get("/end", (_req: unknown, res: ServerResponse) => res.end());
    for (let i = levels - 1; i >= 1; i--) {
      const parent = express.Router();
      parent.use("/:p", deepest);
      deepest = parent;
    }
    app.use("/:p", deepest);
    const path = "/zq".repeat(levels) + "/end"; // short values: a leaked route would still fit a label
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      await fetch(server.origin + path).then((response) => response.arrayBuffer());
      await settle();
      await monitor.flush();
      assert.equal(spans.length, 1);
      assert.equal(spans[0].attributes["http.route"], undefined);
      assert.equal(JSON.stringify({ spans, metrics }).includes("zq"), false);
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: a client that resets the connection is an abort, not a server error (review of #201)`, async () => {
    const { monitor, spans, metrics } = client();
    const app = express();
    app.use(monitor.middleware());
    let started!: () => void;
    const streaming = new Promise<void>((resolve) => (started = resolve));
    app.get("/feed", (_req: unknown, res: ServerResponse) => {
      res.writeHead(200);
      res.write("first");
      started();
      const tick = setInterval(() => res.write("more"), 5);
      res.on("close", () => clearInterval(tick));
    });
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      const { port } = new URL(server.origin);
      const socket = connect(Number(port), "127.0.0.1");
      socket.write("GET /feed HTTP/1.1\r\nHost: x\r\n\r\n");
      socket.resume();
      await streaming;
      await new Promise((resolve) => setTimeout(resolve, 20));
      socket.resetAndDestroy();
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await monitor.flush();
      assert.equal(spans.length, 1);
      assert.equal(spans[0].attributes["pulserill.aborted"], true);
      assert.equal(spans[0].status, undefined);
      assert.equal(metrics.some((metric) => metric.name === "http.errors"), false);
    } finally {
      await server.close();
      await monitor.shutdown();
    }
  });

test("a full series budget keeps room for the SDK's own drop count", async () => {
  const { monitor, metrics } = client({ maxSeries: 8 });
  for (let i = 0; i < 8; i++) await monitor.request(`/r${i}`, async () => new Response("ok"))(new Request(`http://shop.test/r${i}`));
  await monitor.flush();
  const names = metrics.map((metric) => metric.name);
  assert.equal(names.filter((metric) => !metric.startsWith("sdk.")).length, 6);
  assert.ok(names.includes("sdk.dropped"), names.join());
  await monitor.shutdown();
});

test("a copy of a watched request's descriptors still reads and writes params and route", () => {
  const { monitor } = client();
  const request = { method: "GET", url: "/", headers: {}, params: { id: "1" }, route: undefined } as unknown as NodeRequest;
  const response = Object.assign(new (require("node:events").EventEmitter)(), { statusCode: 200 }) as unknown as ServerResponse;
  monitor.middleware()(request, response, () => {});
  const { params, route } = Object.getOwnPropertyDescriptors(request);
  const copy = Object.defineProperties({}, { params: params!, route: route! } as PropertyDescriptorMap) as { params: unknown; route: unknown };
  assert.doesNotThrow(() => copy.params);
  copy.params = { id: "2" };
  copy.route = { path: "/x" };
  assert.deepEqual(copy.params, { id: "2" });
  assert.deepEqual(copy.route, { path: "/x" });
});

test("Connect and node:http: no route means no url.path; a route option is cleaned like a template (#182, #195)", async () => {
  const connect = require("connect") as () => Handler & { use: Handler };
  const { monitor, spans, metrics } = client();
  const plain = connect();
  plain.use(monitor.middleware());
  plain.use("/users", (_req: unknown, res: ServerResponse) => res.end("ok"));
  // The node:http docs' mistake: a raw URL as the route.
  const routed = connect();
  routed.use(monitor.middleware({ route: (req) => req.originalUrl }));
  routed.use((_req: unknown, res: ServerResponse) => res.end("ok"));
  const seen: string[] = [];
  const hooked = client({
    urlPath: (path) => {
      seen.push(path);
      return undefined;
    },
  }).monitor;
  const a = await listen(createServer(plain));
  const b = await listen(createServer(routed));
  const c = await serve(hooked.middleware(), (_req, res) => res.end("ok"));
  try {
    await (await fetch(`${a.origin}/users/john.smith/orders/order-12345`)).text();
    await (await fetch(`${a.origin}/x/%31%32%33/42;jsessionid=abc`)).text();
    await (await fetch(`${b.origin}/u/42?session=abc`)).text();
    // A protocol-relative target is a path, not a host.
    await new Promise<void>((resolve, reject) =>
      request(`${c.origin}//tenants/acme/orders/1`, { path: "//tenants/acme/orders/1" }, (res) => {
        res.resume();
        res.on("end", resolve);
      }).on("error", reject).end(),
    );
    await settle();
    await monitor.flush();
    assert.deepEqual(
      spans.map((span) => [span.name, span.attributes["http.route"], span.attributes["url.path"]]),
      [
        ["GET", undefined, undefined],
        ["GET", undefined, undefined],
        ["GET /u/{id}", "/u/{id}", "/u/{id}"],
      ],
    );
    const exported = JSON.stringify({ spans, metrics });
    for (const raw of ["john", "12345", "%31", "jsessionid", "session", "u/42", "x/123"]) assert.ok(!exported.includes(raw), raw);
    assert.ok(metrics.some((metric) => metric.labels?.route === "/u/{id}"));
    await hooked.flush();
    assert.deepEqual(seen, ["//tenants/acme/orders/1"]);
  } finally {
    await monitor.shutdown();
    await hooked.shutdown();
    await a.close();
    await b.close();
    await c.close();
  }
});

for (const [name, express] of frameworks)
  test(`${name}: a client closing a stream is no server error, and a stream past five minutes keeps its span (#197)`, async () => {
    const { monitor, spans, metrics } = client();
    const realNow = performance.now.bind(performance);
    let shift = 0;
    const app = express();
    app.use(monitor.middleware());
    app.get("/events/:channel", (_req: unknown, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: hello\n\n");
    });
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    try {
      performance.now = () => realNow() + shift;
      const stream = new AbortController();
      const reader = (await fetch(`${server.origin}/events/orders`, { signal: stream.signal })).body!.getReader();
      await reader.read();
      shift = 6 * 60_000; // the client leaves six minutes later
      stream.abort();
      await settle();
      performance.now = realNow;
      await monitor.flush();
      assert.equal(spans.length, 1);
      const [span] = spans as (Span & { durationMs: number })[];
      assert.equal(span.name, "GET /events/:channel");
      assert.equal(span.status, undefined);
      assert.equal(span.attributes["pulserill.aborted"], true);
      assert.equal(span.attributes["http.response.status_code"], 200);
      assert.ok(span.durationMs >= 360_000, String(span.durationMs));
      assert.equal(monitor.stats().dropped, 0);
      assert.equal(metrics.filter((metric) => metric.name === "http.errors").length, 0);
      assert.equal(metrics.filter((metric) => metric.name === "http.requests").length, 1);
    } finally {
      performance.now = realNow;
      await monitor.shutdown();
      await server.close();
    }
  });

test("a urlPath or route callback that rejects never reaches the host: defaults are used and each failure is reported once (#173)", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const events: ExportErrorEvent[] = [];
  // Typed as synchronous; JS code (or a cast) can still pass an async function.
  const { monitor, spans, metrics } = client({
    onError: (event) => void events.push(event),
    urlPath: (async () => {
      throw new Error("urlPath failed");
    }) as never,
  });
  const app = await serve(
    monitor.middleware({
      route: (async () => {
        throw new Error("route failed");
      }) as never,
    }),
    (_req, res) => res.end("ok"),
  );
  try {
    for (let i = 0; i < 2; i++) assert.equal(await (await fetch(`${app.origin}/orders/42`)).text(), "ok");
    const handler = monitor.request("/orders/:id", async () => new Response("ok"));
    assert.equal((await handler(new Request("https://shop.test/orders/42"))).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    // Every span is exported, without url.path; the middleware's route is "unmatched".
    assert.equal(spans.length, 3);
    for (const span of spans) assert.equal(span.attributes["url.path"], undefined);
    const routes = new Set(metrics.filter((metric) => metric.name === "http.requests").map((metric) => metric.labels?.route));
    assert.deepEqual([...routes].sort(), ["/orders/:id", "unmatched"]);
    assert.ok(!JSON.stringify(spans).includes("/orders/42"));
    // One report per callback, and nothing else failed.
    assert.deepEqual(
      events.map((event) => [event.kind, event.code, /^PulseRill (\w+) callback returned a promise/.exec(event.message ?? "")?.[1]]).sort(),
      [
        ["rejected", "callback_failed", "route"],
        ["rejected", "callback_failed", "urlPath"],
      ],
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await monitor.shutdown();
    await app.close();
  }
});

test("without onError, a urlPath or route callback that throws is one process warning per callback (#173)", async () => {
  const warnings: Error[] = [];
  const listener = (warning: Error) => void warnings.push(warning);
  process.on("warning", listener);
  const { monitor, spans } = client({
    urlPath: () => {
      throw new Error("urlPath failed");
    },
  });
  const app = await serve(
    monitor.middleware({
      route: () => {
        throw new Error("route failed");
      },
    }),
    (_req, res) => res.end("ok"),
  );
  try {
    for (let i = 0; i < 2; i++) await (await fetch(`${app.origin}/orders/42`)).text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.flush();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(spans.length, 2);
    const failed = warnings.filter((warning) => (warning as { code?: string }).code === "PULSERILL_SDK_CALLBACK");
    assert.deepEqual(failed.map((warning) => /^PulseRill (\w+) callback threw/.exec(warning.message)?.[1]).sort(), ["route", "urlPath"]);
  } finally {
    process.off("warning", listener);
    await monitor.shutdown();
    await app.close();
  }
});

test("a request getter that throws leaves no request active, in request() and the middleware", async () => {
  const { monitor, metrics } = client();
  try {
    const handler = monitor.request("/x", async () => new Response("ok"));
    const broken = {
      get method(): string {
        throw new Error("getter failed");
      },
      url: "https://shop.test/x",
      headers: new Headers(),
    } as unknown as Request;
    await assert.rejects(handler(broken), /getter failed/);
    const middleware = monitor.middleware();
    const response = { statusCode: 200, writableFinished: false, once: () => {} };
    assert.throws(
      () =>
        middleware(
          {
            headers: {},
            get url(): string {
              throw new Error("getter failed");
            },
          },
          response,
          () => {},
        ),
      /getter failed/,
    );
    assert.equal((await handler(new Request("https://shop.test/x"))).status, 200);
    await monitor.flush();
    assert.equal(metrics.filter((metric) => metric.name === "http.active").at(-1)?.value, 0);
  } finally {
    await monitor.shutdown();
  }
});

/** Sends one raw request line, which fetch and node:http would normalize. */
async function sendRaw(origin: string, target: string, host = "shop.test") {
  const socket = connect(Number(new URL(origin).port), "127.0.0.1");
  socket.end(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\ntraceparent: ${parent}\r\nConnection: close\r\n\r\n`);
  let answer = "";
  for await (const chunk of socket) answer += chunk;
  return Number(answer.split(" ")[1]);
}

for (const [name, express] of [["node:http", undefined], ...frameworks] as [string, Express | undefined][])
  test(`${name}: a publicEndpoint function sees the path the server routes on`, async () => {
    const seen: string[] = [];
    const { monitor, spans } = client({
      publicEndpoint: (request) => {
        seen.push(request.url);
        return !new URL(request.url).pathname.startsWith("/internal/");
      },
    });
    let server: Awaited<ReturnType<typeof listen>>;
    if (express) {
      const app = express();
      app.use(monitor.middleware());
      app.get(/.*/, (_req: unknown, res: ServerResponse) => res.end("ok"));
      server = await listen(app.listen(0, "127.0.0.1") as Server);
    } else server = await serve(monitor.middleware(), (_req, res) => res.end("ok"));
    // target, whether the caller's trace is continued, the URL the function gets
    const cases: [string, boolean, string | undefined, string?][] = [
      ["/internal/a?b=1", true, "http://shop.test/internal/a?b=1"],
      ["/public/a", false, "http://shop.test/public/a"],
      ["//internal/a", false, "http://shop.test//internal/a"],
      ["//public/internal/a", false, "http://shop.test//public/internal/a"],
      ["///internal/a", false, "http://shop.test///internal/a"],
      ["/INTERNAL/a", false, "http://shop.test/INTERNAL/a"],
      ["/internal/a", true, "http://shop.test/internal/a", "shop.test/x?y="],
      ["/internal/a", true, "http://localhost/internal/a", "not a host"],
      ["/internal/a?next=/../b", true, "http://shop.test/internal/a?next=/../b"],
      ["/internal/.well-known/a..b", true, "http://shop.test/internal/.well-known/a..b"],
      // URL parsing would name another path than the router's: public, unasked.
      ["/public/../internal/a", false, undefined],
      ["/public/%2E%2e/internal/a", false, undefined],
      ["/public/..\\internal/a", false, undefined],
      ["/public/..", false, undefined],
      ["http:///public/internal/a", false, undefined],
      ["http://other.test;/internal/a", false, undefined],
      ["http://user@other.test/internal/a", false, undefined],
      ["http://other.test:99999/internal/a", false, undefined],
      ["http://other.test/internal/a", true, "http://other.test/internal/a"],
    ];
    try {
      for (const [target, , , host] of cases) assert.equal(await sendRaw(server.origin, target, host), 200, target);
      await settle();
      await monitor.flush();
      assert.equal(spans.length, cases.length);
      assert.deepEqual(seen, cases.flatMap(([, , url]) => url ?? []));
      assert.deepEqual(
        spans.map((span, i) => [cases[i][0], span.traceId === parentTrace, span.links?.[0]?.traceId]),
        cases.map(([target, joined]) => [target, joined, joined ? undefined : parentTrace]),
      );
    } finally {
      await monitor.shutdown();
      await server.close();
    }
  });

for (const [name, express] of frameworks)
  test(`${name}: a target with no usable URL is public, also to a function that lists the public paths`, async () => {
    const { monitor, spans } = client({
      publicEndpoint: (request) => new URL(request.url).pathname.toLowerCase().startsWith("/public/"),
    });
    const app = express();
    const routed: string[] = [];
    app.use(monitor.middleware());
    app.get("/public/x", (_req: unknown, res: ServerResponse) => (routed.push("/public/x"), res.end("ok")));
    app.get("/other", (_req: unknown, res: ServerResponse) => res.end("ok"));
    const server = await listen(app.listen(0, "127.0.0.1") as Server);
    const targets = ["/public/x", "//public/x", "/PUBLIC/x", "http://h:99999/public/x", "http://h:x/public/x", "http://[::1/public/x", "http://a%/public/x", "http:///public/x", "http://h/public/x"];
    try {
      const answers = [];
      for (const target of targets) answers.push(await sendRaw(server.origin, target));
      assert.equal(await sendRaw(server.origin, "/other"), 200);
      await settle();
      await monitor.flush();
      // Whatever the route served is public; a target that reached no route may be either.
      spans.slice(0, -1).forEach((span, i) => {
        if (span.attributes["http.response.status_code"] === 200) assert.notEqual(span.traceId, parentTrace, span.name + " " + i);
      });
      assert.ok(routed.length >= 4, String(answers));
      assert.equal(spans.at(-1)!.traceId, parentTrace);
    } finally {
      await monitor.shutdown();
      await server.close();
    }
  });

test("Fastify: the documented hook names requests by the matched route and keeps child spans inside", async () => {
  const section = readFileSync("docs/web-frameworks.md", "utf8").split("\n## Fastify\n")[1];
  const code = section.match(/```ts\n([\s\S]*?)```/)![1];
  const { monitor, spans, metrics } = client();
  const app = Fastify();
  new Function("monitor", "app", code)(monitor, app);
  await app.register(
    async (v1) => {
      v1.get("/orders/:id", () => monitor.span("load order", "internal", async () => "ok"));
      v1.get("/files/*", async () => "ok");
    },
    { prefix: "/v1" },
  );
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    for (const path of ["/v1/orders/acme-7", "/v1/files/secret.txt", "/nowhere/acme-7"])
      await (await fetch(origin + path)).text();
  } finally {
    await app.close();
    await monitor.shutdown();
  }
  const servers = spans.filter((span) => span.kind === "server");
  assert.deepEqual(servers.map((span) => span.name).sort(), ["GET", "GET /v1/files/*", "GET /v1/orders/:id"]);
  const child = spans.find((span) => span.name === "load order")!;
  assert.equal(child.parentId, servers.find((span) => span.name === "GET /v1/orders/:id")!.spanId);
  assert.deepEqual(
    [...new Set(metrics.filter((metric) => metric.name === "http.requests").map((metric) => metric.labels?.route))].sort(),
    ["/v1/files/*", "/v1/orders/:id", "unmatched"],
  );
  assert.doesNotMatch(JSON.stringify([spans, metrics]), /acme|secret/);
});
