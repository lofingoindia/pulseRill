import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Registration } from "../src/api/types.js";
import { sdkSnippet } from "../src/lib/sdk-snippet.js";

// #186: the HTTP snippets must wrap the owner's handler, never replace it, and
// use the SDK's own integrations (Express/node:http middleware, one-line
// request() route handlers) rather than hand-written glue.
const source = {
  app: "shop",
  environment: "production",
  service: "orders-api",
  type: "api",
  labels: { route: ["/orders/:id"] },
} as unknown as Registration;
const frameworks = ["Fetch", "Express", "Fastify"] as const;

for (const framework of frameworks)
  test(`the ${framework} snippet wraps the existing handler instead of replacing it`, () => {
    const snippet = sdkSnippet(source, framework);
    assert.doesNotMatch(snippet, /"OK"/);
    // No hand-built Request, header copying or response-event glue.
    assert.doesNotMatch(snippet, /new Request\(|new Response\(|new Headers\(/);
    assert.doesNotMatch(snippet, /\.once\("(finish|close)"/);
    assert.doesNotMatch(snippet, /https?:\/\/(127\.0\.0\.1|localhost)/);
    assert.match(snippet, /existingOwnerHandler/);
    if (framework === "Fetch") {
      // The SDK's one-line form; Next.js's { params } pass through request().
      assert.match(
        snippet,
        /export const GET = monitor\.request\("\/orders\/:id", existingOwnerHandler\);$/,
      );
      return;
    }
    assert.doesNotMatch(snippet, /monitor\.request\(/);
    const route = snippet.indexOf(
      `app.get("/orders/:id", existingOwnerHandler);`,
    );
    assert.ok(route > 0, "the owner's route is registered unchanged");
    const attach =
      framework === "Express"
        ? snippet.indexOf("app.use(monitor.middleware());")
        : snippet.indexOf(
            `app.addHook("onRequest", (request, reply, done) => {`,
          );
    assert.ok(
      attach > 0 && attach < route,
      "the middleware is attached before the routes",
    );
    if (framework === "Fastify") {
      assert.match(
        snippet,
        /traced\(request\.raw, reply\.raw, \(\) => done\(\)\);/,
      );
      assert.match(
        snippet,
        /routes\.set\(request\.raw, request\.routeOptions\.url\)/,
      );
    }
  });

const root = fileURLToPath(new URL("../../", import.meta.url));
// Minimal stand-ins for what the snippet expects to already exist. Express
// ships no types (@types/express is not installed), so its types are modelled
// on @types/express's handler (Request extends IncomingMessage, NextFunction
// takes any error).
const preludes: Record<
  string,
  { framework: (typeof frameworks)[number]; prelude: string; check?: string }
> = {
  fetch: {
    framework: "Fetch",
    prelude: `declare function existingOwnerHandler(request: Request): Promise<Response>;\n`,
    check: `\nexport const checked: (request: Request) => Promise<Response> = GET;\n`,
  },
  next: {
    framework: "Fetch",
    prelude: `declare class NextRequest extends Request { readonly nextUrl: URL }
type Context = { params: Promise<{ id: string }> };
declare function existingOwnerHandler(request: NextRequest, context: Context): Promise<Response>;
`,
    // Next.js checks the exported handler's type: NextRequest and { params } survive.
    check: `\nexport const checked: (request: NextRequest, context: Context) => Promise<Response> = GET;\n`,
  },
  express: {
    framework: "Express",
    prelude: `import type { IncomingMessage, ServerResponse } from "node:http";
type ExpressRequest = IncomingMessage & {
  originalUrl: string;
  baseUrl: string;
  route: any;
  params: Record<string, string>;
  get(name: string): string | undefined;
};
type NextFunction = (err?: any) => void;
type RequestHandler = (req: ExpressRequest, res: ServerResponse, next: NextFunction) => unknown;
declare const app: {
  use(...handlers: RequestHandler[]): void;
  get(path: string, ...handlers: RequestHandler[]): void;
};
declare const existingOwnerHandler: RequestHandler;
`,
  },
  fastify: {
    framework: "Fastify",
    prelude: `import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
const app = Fastify();
declare function existingOwnerHandler(request: FastifyRequest, reply: FastifyReply): Promise<unknown>;
`,
  },
};

test("every HTTP snippet typechecks against the SDK and the framework's types", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulserill-snippet-"));
  try {
    const files = Object.entries(preludes).map(
      ([name, { framework, prelude, check }]) => {
        const file = join(dir, `${name}.mts`);
        writeFileSync(
          file,
          prelude + sdkSnippet(source, framework) + (check ?? ""),
        );
        return file;
      },
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2023", "DOM"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["node"],
          typeRoots: [join(root, "console/node_modules/@types")],
          paths: {
            "@pulserill/sdk": [join(root, "sdk/index.ts")],
            fastify: [join(root, "node_modules/fastify/fastify.d.ts")],
          },
        },
        files,
      }),
    );
    try {
      execFileSync(
        process.execPath,
        [join(root, "console/node_modules/typescript/bin/tsc"), "-p", dir],
        { encoding: "utf8" },
      );
    } catch (error) {
      assert.fail((error as { stdout?: string }).stdout || String(error));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Span = {
  name: string;
  spanId: string;
  parentId?: string;
  attributes: Record<string, unknown>;
  status?: { code: string };
};
type SnippetRun = {
  monitor: {
    flush(): Promise<void>;
    shutdown(): Promise<void>;
    span<T>(name: string, kind: string, work: () => Promise<T>): Promise<T>;
    activeHttp: number;
  };
  bodies: { url: string; body: { spans?: Span[] } }[];
};

// Sends raw bytes so the Host header can be one fetch would refuse to send.
function rawGet(port: number, text: string) {
  return new Promise<string>((resolve, reject) => {
    let reply = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    socket.on("data", (chunk) => (reply += chunk.toString("latin1")));
    socket.on("end", () => resolve(reply));
    socket.on("error", reject);
  });
}

/**
 * Writes `header` + the rendered snippet as a module (SDK from source, spans
 * captured in memory) and imports it. `header` defines `app` and the owner's
 * `existingOwnerHandler`, as the snippet expects.
 */
async function loadSnippet<T>(dir: string, framework: string, header: string) {
  // The owner also has a POST route, registered after the snippet like the GET.
  const footer = `\napp.post(${JSON.stringify("/orders/:id")}, existingOwnerHandler);\n`;
  Object.assign(process.env, {
    MONITOR_URL: "http://127.0.0.1:9/",
    MONITOR_INGEST_TOKEN: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
    MONITOR_APP: "shop",
    MONITOR_ENVIRONMENT: "production",
    MONITOR_SERVICE: "orders-api",
    MONITOR_INSTANCE: "orders-api-1",
  });
  const snippet = sdkSnippet(source, framework);
  const instance = "instance: process.env.MONITOR_INSTANCE!,";
  assert.ok(
    snippet.includes(instance) && snippet.includes(`from "@pulserill/sdk"`),
  );
  const file = join(dir, `${framework.toLowerCase()}-run.mts`);
  writeFileSync(
    file,
    `export const bodies: unknown[] = [];
const capture = async (url: string, init: { body: string }) => {
  bodies.push({ url, body: JSON.parse(init.body) });
  return new Response(null, { status: 202 });
};
` +
      header +
      snippet
        .replace(
          `from "@pulserill/sdk"`,
          `from ${JSON.stringify(pathToFileURL(join(root, "sdk/index.ts")).href)}`,
        )
        .replace(
          instance,
          `${instance}\n  transport: capture as never, timers: false, allowInsecureHttp: true,`,
        ) +
      footer +
      "\nexport { monitor };\n",
  );
  return (await import(pathToFileURL(file).href)) as SnippetRun & T;
}

// The owner's handlers, shared by both runtime tests: JSON, a stream the
// client abandons, a throw, and a child span. `body` reads the parsed body.
const ownerBehaviour = `
function ownerAnswer(params: { id: string }, query: { mode?: string }, raw: any, send: (stream: unknown) => void, body?: unknown) {
  if (query.mode === "throw") throw new Error("owner failed");
  if (query.mode === "child")
    return monitor.span("owner.work", "internal", async () => ({ id: params.id, body }));
  if (query.mode !== "stream") return { id: params.id };
  const stream = new Readable({ read() {} });
  stream.push("first");
  // The client goes away mid-stream; the owner's stream ends only afterwards.
  raw.once("close", () => setImmediate(() => stream.push(null)));
  send(stream);
  return undefined;
}
`;

/** Drives a server built from a snippet and checks the spans it exported. */
async function exercise(run: SnippetRun, address: string) {
  const port = Number(new URL(address).port);
  const ok = await fetch(`${address}/orders/42?secret=1`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { id: "42" });

  // A malformed Host: the owner still answers, and the SDK still traces it.
  const bad = await rawGet(
    port,
    "GET /orders/7 HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n",
  );
  assert.match(bad, /^HTTP\/1\.1 200 /);
  assert.match(bad, /\{"id":"7"\}/);

  // The owner's error is answered by the framework and recorded as an error.
  const thrown = await fetch(`${address}/orders/8?mode=throw`);
  assert.equal(thrown.status, 500);
  await thrown.arrayBuffer();

  // A span the owner starts after the body is parsed is the server span's child.
  const child = await fetch(`${address}/orders/10?mode=child`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quantity: 2 }),
  });
  assert.deepEqual(await child.json(), { id: "10", body: { quantity: 2 } });

  // A client that aborts mid-stream still ends the span. Leaving is not a
  // server error: the span keeps the status already sent and is marked aborted.
  const abort = new AbortController();
  const streamed = await fetch(`${address}/orders/9?mode=stream`, {
    signal: abort.signal,
  });
  await streamed.body!.getReader().read();
  abort.abort();
  for (let i = 0; i < 200 && run.monitor.activeHttp !== 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(run.monitor.activeHttp, 0);

  await run.monitor.flush();
  const spans = run.bodies
    .filter((b) => b.url.includes("traces"))
    .flatMap((b) => b.body.spans ?? []);
  const server = spans.filter((span) => span.name !== "owner.work");
  assert.deepEqual(
    server.map((span) => [
      span.name,
      span.attributes["http.response.status_code"],
    ]),
    [
      ["GET /orders/:id", 200],
      ["GET /orders/:id", 200],
      ["GET /orders/:id", 500],
      ["POST /orders/:id", 200],
      ["GET /orders/:id", 200],
    ],
  );
  // Named by the route template; the raw path and query never leave.
  for (const span of server) {
    assert.equal(span.attributes["http.route"], "/orders/:id");
    assert.equal(span.attributes["url.path"], "/orders/:id");
  }
  assert.equal(server[0].status?.code, undefined);
  assert.equal(server[2].status?.code, "error");
  assert.equal(server[4].status?.code, undefined);
  assert.equal(server[4].attributes["pulserill.aborted"], true);
  for (const span of server.slice(0, 4))
    assert.equal(span.attributes["pulserill.aborted"], undefined);
  const work = spans.find((span) => span.name === "owner.work");
  assert.equal(work?.parentId, server[3].spanId);
}

test("the Fastify snippet runs the owner's handler and ends every span on a real server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pulserill-fastify-"));
  const run = await loadSnippet<{
    app: { listen(options: object): Promise<string>; close(): Promise<void> };
  }>(
    dir,
    "Fastify",
    `import Fastify from ${JSON.stringify(pathToFileURL(join(root, "node_modules/fastify/fastify.js")).href)};
import { Readable } from "node:stream";
// Keep-alive connections fetch leaves open would hold close() until Fastify's 72 s timeout.
export const app = Fastify({ forceCloseConnections: true });
${ownerBehaviour}
async function existingOwnerHandler(req: any, reply: any) {
  return ownerAnswer(req.params, req.query, reply.raw, (stream) => reply.send(stream), req.body);
}
`,
  );
  try {
    await exercise(run, await run.app.listen({ port: 0, host: "127.0.0.1" }));
  } finally {
    await run.app.close();
    await run.monitor.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Express is a root devDependency; run `npm ci` at the repository root.
const expressEntry = join(root, "node_modules/express/package.json");
test(
  "the Express snippet runs the owner's routes and ends every span on a real server",
  {
    skip: existsSync(expressEntry)
      ? false
      : "express is not installed in the root node_modules (run npm ci at the repository root); the typecheck above still covers the snippet",
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulserill-express-"));
    const run = await loadSnippet<{
      app: { listen(port: number, host: string, ready: () => void): Server };
    }>(
      dir,
      "Express",
      `import { createRequire } from "node:module";
import { Readable } from "node:stream";
const express = createRequire(${JSON.stringify(expressEntry)})("express");
export const app = express();
app.set("env", "test"); // no stack traces from the default error handler
${ownerBehaviour}
const json = express.json();
async function existingOwnerHandler(req: any, res: any, next: any) {
  json(req, res, async (error?: unknown) => {
    if (error) return next(error);
    try {
      const answer = await ownerAnswer(req.params, req.query, res, (stream: any) => stream.pipe(res), req.body);
      if (answer !== undefined) res.json(answer);
    } catch (thrown) {
      next(thrown);
    }
  });
}
`,
    );
    const server = await new Promise<Server>((resolve) => {
      const listening = run.app.listen(0, "127.0.0.1", () =>
        resolve(listening),
      );
    });
    try {
      const { port } = server.address() as { port: number };
      await exercise(run, `http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await run.monitor.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
