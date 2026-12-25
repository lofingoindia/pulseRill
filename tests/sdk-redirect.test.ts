// #156 redirects never carry SDK trace headers or baggage off the allowed
// origins; #157 an async onError never crashes the host; #158 an async
// publicEndpoint classifier fails closed; #50 export recovers after hung calls.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { MonitorClient, TraceTrust, type MonitorOptions } from "../sdk/index.js";

const token = "hm_" + "1".repeat(24) + "." + "a".repeat(43);
const parent = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
const incoming = {
  traceparent: parent,
  tracestate: "vendor=x",
  baggage: "tenant.id=acme-internal,user.email=alice%40corp",
};

type Seen = { path: string; method: string; body: string; headers: IncomingHttpHeaders };
type Route = (path: string, body: string) => { status: number; location?: string } | undefined;

/** A server that records each request and answers per `route` (default 200 "ok"). */
async function server(route: Route = () => undefined) {
  const seen: Seen[] = [];
  const http = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push({ path: request.url!, method: request.method!, body, headers: request.headers });
    const answer = route(request.url!, body);
    if (answer?.location) response.setHeader("location", answer.location);
    response.writeHead(answer?.status ?? 200).end(answer ? "redirect" : `ok ${request.url}`);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  return {
    origin,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

function client(extra: Partial<MonitorOptions> = {}) {
  const spans: { kind: string; attributes: Record<string, unknown>; links?: unknown[]; traceId: string }[] = [];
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
      return new Response("{}");
    },
    ...extra,
  });
  return { monitor, spans };
}

const traceHeaders = ["traceparent", "tracestate", "baggage"] as const;
const carried = (seen: Seen) => traceHeaders.filter((name) => seen.headers[name] !== undefined);

test("a cross-origin redirect from an allowlisted origin carries no trace headers or baggage", async () => {
  const third = await server();
  const internal = await server((path) =>
    path === "/go" ? { status: 302, location: `${third.origin}/landing` } : undefined,
  );
  const { monitor, spans } = client({ propagateTo: [internal.origin] });
  try {
    const response = await monitor.span(
      "order",
      "server",
      () =>
        monitor.fetch(
          `${internal.origin}/go`,
          { headers: { "x-tenant": "t1", authorization: "Bearer secret" } },
          { operation: "call", dependency: "b" },
        ),
      { incoming },
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok /landing");
    assert.equal(response.redirected, true);
    assert.equal(response.url, `${third.origin}/landing`);
    assert.deepEqual(carried(internal.seen[0]), ["traceparent", "tracestate", "baggage"]);
    assert.equal(internal.seen[0].headers.baggage, incoming.baggage);
    // The third party gets the caller's own headers, minus authorization as
    // Node's fetch drops it cross-origin, and nothing the SDK added.
    assert.deepEqual(carried(third.seen[0]), []);
    assert.equal(third.seen[0].headers["x-tenant"], "t1");
    assert.equal(third.seen[0].headers.authorization, undefined);
    await monitor.flush();
    const clientSpan = spans.find((span) => span.kind === "client")!;
    assert.equal(clientSpan.attributes["http.response.status_code"], 200);
  } finally {
    await monitor.shutdown();
    await internal.close();
    await third.close();
  }
});

test("redirect hops keep trace context on the first origin and baggage only on propagateTo origins, never re-adding it", async () => {
  const outside = await server((path) =>
    path === "/back" ? { status: 307, location: `${allowed.origin}/end` } : undefined,
  );
  const allowed = await server((path) =>
    path === "/next" ? { status: 301, location: `${outside.origin}/back` } : undefined,
  );
  const first = await server((path) =>
    path === "/a"
      ? { status: 302, location: "/b" }
      : path === "/b"
        ? { status: 308, location: `${allowed.origin}/next` }
        : undefined,
  );
  // `first` is reached with propagate: true but is not on the allowlist.
  const { monitor } = client({ propagateTo: [allowed.origin] });
  try {
    await monitor.span(
      "order",
      "server",
      async () =>
        (await monitor.fetch(`${first.origin}/a`, {}, { operation: "call", dependency: "b", propagate: true })).text(),
      { incoming },
    );
    assert.deepEqual(first.seen.map((seen) => [seen.path, carried(seen)]), [
      ["/a", ["traceparent", "tracestate"]],
      ["/b", ["traceparent", "tracestate"]],
    ]);
    assert.deepEqual(allowed.seen.map((seen) => [seen.path, carried(seen)]), [
      ["/next", ["traceparent", "tracestate"]],
      // Back on an allowlisted origin after a third party: nothing is re-added.
      ["/end", []],
    ]);
    assert.deepEqual(outside.seen.map((seen) => [seen.path, carried(seen)]), [["/back", []]]);
  } finally {
    await monitor.shutdown();
    await Promise.all([first.close(), allowed.close(), outside.close()]);
  }
});

test("SDK redirect following matches Node's fetch for method, body, headers, limits and errors", async () => {
  const target = await server((path) => {
    const [, kind, rest] = path.split("/");
    if (kind === "loop") return { status: 302, location: "/loop" };
    if (kind === "bad") return { status: 302, location: "ftp://example.test/x" };
    if (kind === "none") return { status: 302 };
    // UTF-8 bytes, as a server sends them; Node's header API takes latin1.
    if (kind === "utf") return { status: 302, location: Buffer.from("/café", "utf8").toString("latin1") };
    if (kind === "creds") return { status: 302, location: "http://user:pass@127.0.0.1:1/x" };
    const status = Number(kind);
    return Number.isFinite(status) && rest !== "done"
      ? { status, location: `/${kind}/done` }
      : undefined;
  });
  const { monitor } = client({ propagateTo: [target.origin] });
  type Outcome = { status?: number; redirected?: boolean; url?: string; error?: string; hops: [string, string, string, string | undefined][] };
  const outcome = async (call: () => Promise<Response>): Promise<Outcome> => {
    target.seen.length = 0;
    const result: Outcome = { hops: [] };
    try {
      const response = await call();
      await response.text();
      Object.assign(result, { status: response.status, redirected: response.redirected, url: response.url });
    } catch (error) {
      result.error = `${(error as Error).name}: ${(error as Error).message}`;
    }
    result.hops = target.seen.map((seen) => [seen.path, seen.method, seen.body, seen.headers["content-type"]]);
    return result;
  };
  const cases: [string, RequestInit][] = [
    ["/302/a", { method: "POST", body: "x=1", headers: { "content-type": "text/plain" } }],
    ["/301/a", { method: "POST", body: "x=1", headers: { "content-type": "text/plain" } }],
    ["/303/a", { method: "PUT", body: "x=1", headers: { "content-type": "text/plain" } }],
    ["/307/a", { method: "POST", body: "x=1", headers: { "content-type": "text/plain" } }],
    ["/308/a", { method: "PATCH", body: new URLSearchParams({ a: "1" }) }],
    ["/302/a", { method: "DELETE" }],
    ["/300/a", {}],
    ["/none", {}],
    ["/loop", {}],
    ["/bad", {}],
    ["/utf", {}],
    ["/creds", {}],
    // Untyped callers: fetch stringifies the method.
    ["/302/a", { method: { toString: () => "get" } as unknown as string }],
  ];
  try {
    for (const [path, init] of cases) {
      const native = await outcome(() => fetch(`${target.origin}${path}`, init));
      const sdk = await outcome(() =>
        monitor.span("order", "server", () => monitor.fetch(`${target.origin}${path}`, init, { operation: "call", dependency: "b" }), { incoming }),
      );
      assert.deepEqual(sdk, native, path);
    }
    // A streamed body cannot be resent on a 307: both reject the same way.
    const stream = () => ({
      method: "POST",
      body: new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("s")), c.close()) }),
      duplex: "half",
    }) as RequestInit;
    const native = await outcome(() => fetch(`${target.origin}/307/a`, stream()));
    const sdk = await outcome(() =>
      monitor.span("order", "server", () => monitor.fetch(`${target.origin}/307/a`, stream(), { operation: "call", dependency: "b" }), { incoming }),
    );
    assert.equal(native.error, "TypeError: fetch failed");
    assert.deepEqual(sdk, native);
  } finally {
    await monitor.shutdown();
    await target.close();
  }
});

test("a redirect to a URL that is not http(s) is refused, as Node's fetch refuses it", async () => {
  const targets = ["data:text/plain,injected", "file:///etc/hostname", "blob:nodedata:x", "about:blank"];
  const internal = await server((path) => ({ status: 302, location: targets[Number(path.slice(1))] }));
  const { monitor } = client();
  try {
    for (const [i, target] of targets.entries()) {
      const url = `${internal.origin}/${i}`;
      await assert.rejects(fetch(url), TypeError, target);
      await assert.rejects(
        monitor.span("order", "server", () =>
          monitor.fetch(url, {}, { operation: "call", dependency: "b", propagate: true }),
        ),
        (error: Error) =>
          error instanceof TypeError &&
          (error.cause as Error).message === "redirect location is not http(s)",
        target,
      );
    }
    // The SDK followed these redirects itself: its headers were sent.
    assert.ok(internal.seen.filter((_, i) => i % 2).every((seen) => seen.headers.traceparent));
  } finally {
    await monitor.shutdown();
    await internal.close();
  }
});

test("a Request with its own body is sent untouched, so its redirect stays native", async () => {
  const third = await server();
  const internal = await server(() => ({ status: 307, location: `${third.origin}/x` }));
  const { monitor } = client({ propagateTo: [internal.origin] });
  try {
    const response = await monitor.span(
      "order",
      "server",
      () =>
        monitor.fetch(
          new Request(`${internal.origin}/a`, { method: "POST", body: "rb" }) as unknown as string,
          {},
          { operation: "call", dependency: "b" },
        ),
      { incoming },
    );
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(carried(internal.seen[0]), []);
    assert.deepEqual([third.seen[0].method, third.seen[0].body, carried(third.seen[0])], ["POST", "rb", []]);
  } finally {
    await monitor.shutdown();
    await internal.close();
    await third.close();
  }
});

test("redirect: manual and caller-owned traceparent keep the native behavior", async () => {
  const third = await server();
  const internal = await server(() => ({ status: 302, location: `${third.origin}/x` }));
  const { monitor } = client({ propagateTo: [internal.origin] });
  try {
    await monitor.span("order", "server", async () => {
      const manual = await monitor.fetch(`${internal.origin}/a`, { redirect: "manual" }, { operation: "call", dependency: "b" });
      assert.equal(manual.status, 302);
      await manual.text();
      // The caller owns propagation: the SDK adds nothing and fetch follows natively.
      const own = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`;
      const followed = await monitor.fetch(`${internal.origin}/b`, { headers: { traceparent: own } }, { operation: "call", dependency: "b" });
      assert.equal(followed.status, 200);
      await followed.text();
    }, { incoming });
    assert.equal(third.seen.length, 1);
    assert.equal(third.seen[0].headers.traceparent, `00-${"c".repeat(32)}-${"d".repeat(16)}-01`);
    assert.equal(third.seen[0].headers.baggage, undefined);
  } finally {
    await monitor.shutdown();
    await internal.close();
    await third.close();
  }
});

test("a frozen Response after a redirect is returned without throwing", async () => {
  const realFetch = globalThis.fetch;
  let hops = 0;
  globalThis.fetch = (async () =>
    Object.freeze(
      ++hops === 1
        ? new Response(null, { status: 302, headers: { location: "/next" } })
        : new Response("ok"),
    )) as typeof fetch;
  const { monitor } = client({ propagateTo: ["http://127.0.0.1:9"] });
  try {
    const response = await monitor.span(
      "order",
      "server",
      () => monitor.fetch("http://127.0.0.1:9/a", {}, { operation: "call", dependency: "b" }),
      { incoming },
    );
    assert.equal(response.status, 200);
    assert.equal(hops, 2);
  } finally {
    globalThis.fetch = realFetch;
    await monitor.shutdown();
  }
});

test("after SDK-followed redirects, type, redirected and their clones match Node's fetch", async () => {
  const other = await server((path) =>
    path === "/back" ? { status: 302, location: `${home.origin}/end` } : undefined,
  );
  const home = await server((path) =>
    path === "/cross"
      ? { status: 302, location: `${other.origin}/x` }
      : path === "/same"
        ? { status: 302, location: "/y" }
        : path === "/loop"
          ? { status: 302, location: `${other.origin}/back` }
          : undefined,
  );
  const { monitor } = client({ propagateTo: [home.origin] });
  const shape = async (response: Response) => {
    const copy = response.clone();
    const copy2 = copy.clone();
    const result = [response.type, response.redirected, copy.type, copy.redirected, copy2.type, copy2.redirected];
    await Promise.all([response.text(), copy.text(), copy2.text()]);
    return result;
  };
  try {
    for (const path of ["/cross", "/same", "/loop", "/plain"]) {
      const native = await shape(await fetch(`${home.origin}${path}`));
      const sdk = await shape(
        await monitor.span("order", "server", () => monitor.fetch(`${home.origin}${path}`, {}, { operation: "call", dependency: "b" }), { incoming }),
      );
      assert.deepEqual(sdk, native, path);
    }
  } finally {
    await monitor.shutdown();
    await home.close();
    await other.close();
  }
});

test("publicEndpoint must be a boolean or a function: a string such as \"true\" is refused", () => {
  for (const value of ["true", "false", 1, 0, null, {}])
    assert.throws(
      () => client({ publicEndpoint: value as unknown as boolean }),
      /publicEndpoint must be true, false or a function/,
      String(value),
    );
  for (const value of [true, false, () => true, undefined])
    assert.doesNotThrow(() => client({ publicEndpoint: value }).monitor.shutdown());
});

test("a per-span publicEndpoint that is not exactly false counts as public", async () => {
  for (const publicEndpoint of ["false", 0, null, ""] as unknown as boolean[]) {
    const { monitor, spans } = client();
    await monitor.span("order", "server", async () => undefined, { incoming, publicEndpoint });
    await monitor.flush();
    const [server] = spans.filter((span) => span.kind === "server");
    assert.notEqual(server.traceId, "a".repeat(32), String(publicEndpoint));
    assert.equal(server.links?.length, 1, String(publicEndpoint));
    await monitor.shutdown();
  }
});

test("a Proxy around an SDK-followed response can still read and call clone", async () => {
  const home = await server((path) => (path === "/a" ? { status: 302, location: "/b" } : undefined));
  const { monitor } = client({ propagateTo: [home.origin] });
  try {
    const response = await monitor.span("order", "server", () => monitor.fetch(`${home.origin}/a`, {}, { operation: "call", dependency: "b" }), { incoming });
    const wrapped = new Proxy(response, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const copy = wrapped.clone();
    assert.equal(wrapped.redirected, true);
    assert.deepEqual([copy.redirected, await copy.text(), await wrapped.text()], [true, "ok /b", "ok /b"]);
  } finally {
    await monitor.shutdown();
    await home.close();
  }
});

test("mode: same-origin sends the proof on the first hop only and trace context on each (#191)", async () => {
  const home = await server((path) => (path.startsWith("/a") ? { status: 307, location: "/b" } : undefined));
  const identity = { app: "shop", environment: "test" };
  const key = "k".repeat(64);
  const traceTrust = new TraceTrust(
    { ...identity, service: "api" },
    { destinations: [{ service: "b", origin: home.origin, key }] },
  );
  const { monitor } = client({ propagateTo: [home.origin], traceTrust });
  const call = (input: string | Request, init?: RequestInit) =>
    monitor.span("order", "server", () => monitor.fetch(input as string, init, { operation: "call", dependency: "b" }), { incoming });
  try {
    for (const response of [
      await call(`${home.origin}/a`, { mode: "same-origin", method: "POST", body: "x" }),
      await call(new Request(`${home.origin}/a`, { mode: "same-origin" })),
    ]) {
      assert.equal(response.redirected, true);
      assert.equal(await response.text(), "ok /b");
    }
    assert.deepEqual(
      home.seen.map(({ path, method, body, headers }) => [path, method, body, "x-monitor-trace-proof" in headers, !!headers.traceparent, !!headers.baggage]),
      [
        ["/a", "POST", "x", true, true, true],
        ["/b", "POST", "x", false, true, true],
        ["/a", "GET", "", true, true, true],
        ["/b", "GET", "", false, true, true],
      ],
    );
    // A one-time body cannot be resent on a 307: untouched, like in any other mode.
    const own = await call(new Request(`${home.origin}/a`, { mode: "same-origin", method: "POST", body: "y" }));
    assert.equal(await own.text(), "ok /b");
    assert.deepEqual(home.seen.slice(4).map((seen) => [seen.body, carried(seen), "x-monitor-trace-proof" in seen.headers]), [
      ["y", [], false],
      ["y", [], false],
    ]);
  } finally {
    await monitor.shutdown();
    await home.close();
  }
});

test("mode: same-origin keeps Node's refusal of a cross-origin redirect", async () => {
  const reason = (error: Error) => `${error.message}: ${(error.cause as Error).message}`;
  const third = await server();
  const internal = await server(() => ({ status: 302, location: `${third.origin}/x` }));
  const { monitor } = client({ propagateTo: [internal.origin] });
  try {
    const native = await fetch(`${internal.origin}/a`, { mode: "same-origin" }).then(() => "ok", reason);
    const sdk = await monitor
      .span("order", "server", () => monitor.fetch(`${internal.origin}/a`, { mode: "same-origin" }, { operation: "call", dependency: "b" }), { incoming })
      .then(() => "ok", reason);
    const viaRequest = await monitor
      .span("order", "server", () => monitor.fetch(new Request(`${internal.origin}/b`, { mode: "same-origin" }) as unknown as string, undefined, { operation: "call", dependency: "b" }), { incoming })
      .then(() => "ok", reason);
    assert.notEqual(native, "ok");
    assert.equal(sdk, native);
    assert.equal(viaRequest, native);
    assert.equal(third.seen.length, 0);
  } finally {
    await monitor.shutdown();
    await internal.close();
    await third.close();
  }
});

// Node 22's fetch never settles a "no-cors" request redirected to another origin.
test("mode: no-cors is sent untouched, so a cross-origin redirect stays opaque", { skip: Number(process.versions.node.split(".")[0]) < 24 }, async () => {
  const third = await server();
  const internal = await server(() => ({ status: 302, location: `${third.origin}/x` }));
  const { monitor } = client({ propagateTo: [internal.origin] });
  try {
    const shape = async (response: Response) => [response.status, response.type, await response.text()];
    const native = await shape(await fetch(`${internal.origin}/a`, { mode: "no-cors" }));
    const sdk = await shape(
      await monitor.span("order", "server", () => monitor.fetch(`${internal.origin}/a`, { mode: "no-cors" }, { operation: "call", dependency: "b" }), { incoming }),
    );
    assert.deepEqual(sdk, native);
    assert.equal(native[1], "opaque");
    assert.deepEqual(carried(internal.seen[1]), []);
  } finally {
    await monitor.shutdown();
    await internal.close();
    await third.close();
  }
});

/** Collects unhandled rejections while `work` runs and for a few turns after. */
async function unhandledDuring(work: () => Promise<unknown>) {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await work();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return seen;
}

test("a rejecting async onError never reaches the host process", async () => {
  let calls = 0;
  const { monitor } = client({
    onError: async () => {
      calls++;
      throw new Error("alerting failed");
    },
    transport: async () => {
      throw new Error("collector down");
    },
  });
  const unhandled = await unhandledDuring(async () => {
    monitor.heartbeat("Healthy", "connected");
    await monitor.flush();
  });
  assert.ok(calls >= 1);
  assert.deepEqual(unhandled, []);
  await monitor.shutdown();
});

test("an async publicEndpoint classifier fails closed and its rejection is swallowed", async () => {
  for (const publicEndpoint of [
    async () => false,
    async () => {
      throw new Error("classifier failed");
    },
  ] as unknown as NonNullable<MonitorOptions["publicEndpoint"]>[]) {
    const { monitor, spans } = client({ publicEndpoint });
    const unhandled = await unhandledDuring(async () => {
      const response = await monitor.request("/order", async () => new Response("ok"))(
        new Request("http://127.0.0.1/order", { headers: incoming }),
      );
      assert.equal(response.status, 200);
      await monitor.flush();
    });
    assert.deepEqual(unhandled, []);
    const [server] = spans.filter((span) => span.kind === "server");
    // A new root with one link to the caller, never a continued trace.
    assert.notEqual(server.traceId, "a".repeat(32));
    assert.equal(server.links?.length, 1);
    await monitor.shutdown();
  }
});

test("export resumes after the transport hangs on more calls than the abandoned cap", async () => {
  let calls = 0;
  let now = performance.now();
  const realNow = performance.now;
  performance.now = () => now;
  const { monitor } = client({
    timeoutMs: 100,
    onError: () => {},
    // Calls 1-4 never settle and ignore their abort; later calls answer.
    transport: () => (++calls <= 4 ? new Promise(() => {}) : Promise.resolve(new Response("{}"))),
  });
  const send = async () => {
    monitor.updateCredential(token); // clears the failure cooldown
    monitor.heartbeat("Healthy", "connected");
    await monitor.flush();
  };
  try {
    for (let i = 0; i < 6; i++) {
      await send();
      now += 1000;
    }
    // Four hung calls: export waits on them, as before.
    assert.equal(calls, 4);
    assert.equal(monitor.stats().abandonedTransports, 4);
    assert.equal(monitor.stats().transportBlocked, true);
    // A minute after the oldest was given up on, export tries again.
    now += 60000;
    assert.equal(monitor.stats().transportBlocked, false);
    await send();
    assert.ok(calls > 4, `calls ${calls}`);
    assert.equal(monitor.stats().abandonedTransports, 3);
    for (let i = 0; i < 6; i++) {
      await send();
      now += 120000;
    }
    assert.equal(monitor.stats().pending, 0);
    assert.equal(monitor.stats().transportBlocked, false);
    assert.ok(monitor.stats().abandonedTransports <= 3);
  } finally {
    performance.now = realNow;
    await monitor.shutdown();
  }
});

test("an async errorResult never marks a span failed and its rejection never reaches the host (#173)", async () => {
  type Seen = { name?: string; status?: { code: string } };
  const statusOf = async (errorResult: (value: number) => boolean | string) => {
    const { monitor, spans } = client({ sampleRate: 1 });
    const unhandled = await unhandledDuring(async () => {
      assert.equal(
        await monitor.span("work", "internal", async () => 7, {
          errorResult: errorResult as (value: number) => boolean,
        }),
        7,
      );
      await monitor.flush();
    });
    const span = (spans as Seen[]).find((item) => item.name === "work");
    await monitor.shutdown();
    assert.ok(span, "the span is recorded");
    return { unhandled, code: span.status?.code };
  };
  // Control: a synchronous answer does mark the span.
  assert.equal((await statusOf(() => "server_error")).code, "error");
  for (const errorResult of [
    async () => "server_error",
    async () => {
      throw new Error("classifier failed");
    },
  ] as unknown as ((value: number) => boolean)[]) {
    const { unhandled, code } = await statusOf(errorResult);
    assert.deepEqual(unhandled, []);
    assert.equal(code, undefined, "a promise is not an error answer");
  }
});
