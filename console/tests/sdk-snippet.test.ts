import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Registration } from "../src/api/types.js";
import { sdkSnippet } from "../src/lib/sdk-snippet.js";
import { MonitorClient } from "../../sdk/index.js";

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
const environment = {
  MONITOR_URL: "http://127.0.0.1:9/",
  MONITOR_INGEST_TOKEN: `hm_${"a".repeat(24)}.${"b".repeat(43)}`,
  MONITOR_APP: "shop",
  MONITOR_ENVIRONMENT: "production",
  MONITOR_SERVICE: "orders-api",
  MONITOR_INSTANCE: "orders-api-1",
};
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

// What each source type's snippet expects to exist, as a stub that also runs.
const sql = `let probes = 0;
const existingBoundedReader = async (read: string) => {
  // The second probe finds the database gone.
  if (/^(SELECT 1|PING)/.test(read) && ++probes === 2) throw new Error("connection refused");
  return [{ connected: 1 }];
};
const existingOperation = async () => {};
`;
const http = `const existingOwnerHandler = async (_request: Request) => new Response("ok");\n`;
const queue = (engine: string, vhost?: string) => ({
  queues: [{ engine, queue: "orders", ...(vhost ? { vhost } : {}) }],
});
const perType: Record<string, { source: object; prelude: string }> = {
  api: { source: { type: "api" }, prelude: http },
  http: { source: { type: "http" }, prelude: http },
  process: { source: { type: "process" }, prelude: "" },
  worker: {
    source: { type: "worker" },
    prelude: `const existingOwner = { execute: async () => {} };\n`,
  },
  job: {
    source: { type: "worker", ...queue("generic") },
    prelude: `const existingOwner = { execute: async (_job: object) => {} }, claimedJob = {};\n`,
  },
  mysql: { source: { type: "mysql" }, prelude: sql },
  postgresql: { source: { type: "postgresql" }, prelude: sql },
  clickhouse: { source: { type: "clickhouse" }, prelude: sql },
  redis: {
    source: { type: "redis" },
    prelude: sql.replace("[{ connected: 1 }]", '"PONG"'),
  },
  rabbitmq: {
    source: { type: "rabbitmq", ...queue("rabbitmq", "production") },
    prelude: `import { EventEmitter } from "node:events";
import type { RabbitChannel, RabbitMessage } from "@pulserill/sdk/rabbitmq";
const existingOwnerChannel = Object.assign(new EventEmitter(), {
  publish: () => true,
  sendToQueue: () => true,
}) as unknown as RabbitChannel;
const existingOwnerHandler = async (_message: RabbitMessage | null) => {};
`,
  },
  bullmq: {
    source: { type: "bullmq", ...queue("bullmq") },
    prelude: `import type { BullJob } from "@pulserill/sdk/bullmq";
const existingOwnerQueue = { add: async (_name: string, _data: unknown) => ({}) };
const existingOwnerProcessor = async (_job: BullJob) => {};
`,
  },
};
const typeSnippet = ({ source: type, prelude }: (typeof perType)[string]) =>
  prelude +
  sdkSnippet({ ...source, labels: {}, ...type } as unknown as Registration);
/** The quickstart's lib/monitor.ts for Next.js, as a reader copies it. */
const nextMonitor = /```ts\n(\/\/ lib\/monitor\.ts\n[\s\S]*?)```/.exec(
  readFileSync(join(root, "docs/quickstart.md"), "utf8"),
)![1];

test("every snippet typechecks against the SDK and the framework's types", () => {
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
    for (const [name, text] of [
      ...Object.entries(perType).map(
        ([name, type]) => [`type-${name}`, typeSnippet(type)] as const,
      ),
      ["next-monitor", nextMonitor] as const,
    ]) {
      const file = join(dir, `${name}.mts`);
      writeFileSync(file, text);
      files.push(file);
    }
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
            "@pulserill/sdk/*": [join(root, "sdk/*.ts")],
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

/** Runs `text` as a module on the SDK from source and collects its heartbeats
 * and its 60 second timers, which the test fires itself. */
async function heartbeats(t: TestContext, dir: string, text: string) {
  const sent: unknown[][] = [],
    timers: { run: () => unknown; unref: boolean }[] = [],
    heartbeat = MonitorClient.prototype.heartbeat,
    interval = globalThis.setInterval;
  t.mock.method(
    MonitorClient.prototype,
    "heartbeat",
    function (
      this: MonitorClient,
      ...report: Parameters<MonitorClient["heartbeat"]>
    ) {
      const dropped = this.stats().dropped;
      heartbeat.apply(this, report);
      assert.equal(this.stats().dropped, dropped, "the SDK accepts it");
      sent.push(report.slice(0, 2));
    },
  );
  t.mock.method(globalThis, "setInterval", ((
    run: () => unknown,
    ms: number,
    ...args: unknown[]
  ) => {
    if (ms !== 60_000) return interval(run, ms, ...args);
    const timer = { run, unref: false };
    timers.push(timer);
    return { unref: () => (timer.unref = true) };
  }) as typeof setInterval);
  const file = join(dir, "run.mts");
  writeFileSync(
    file,
    text
      .replace(
        /from "@pulserill\/sdk(?:\/([a-z]+))?"/g,
        (_match, entry = "index") =>
          `from ${JSON.stringify(pathToFileURL(join(root, `sdk/${entry}.ts`)).href)}`,
      )
      .replace(
        "instance: process.env.MONITOR_INSTANCE!,",
        "$& transport: (async () => new Response(null, { status: 202 })) as never, timers: false, allowInsecureHttp: true,",
      ) + (text === nextMonitor ? "" : "\nexport { monitor };\n"),
  );
  Object.assign(process.env, environment);
  const { monitor } = (await import(pathToFileURL(file).href)) as {
    monitor: MonitorClient;
  };
  t.after(() => monitor.shutdown());
  return { sent, timers, file };
}

for (const [name, type] of Object.entries(perType))
  test(`the ${name} snippet keeps reporting every 60 seconds`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pulserill-snippet-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { sent, timers } = await heartbeats(t, dir, typeSnippet(type));
    assert.equal(timers.length, 1);
    assert.equal(timers[0].unref, true, "it does not keep the process alive");
    // A failed probe is reported, not thrown into the process, and the next
    // one runs again.
    await timers[0].run();
    await timers[0].run();
    const alive = ["Healthy", "process_alive"],
      unknown = ["Unknown", "not_configured"],
      connected = ["Healthy", "connected"];
    assert.deepEqual(
      sent,
      type.prelude.includes("existingBoundedReader")
        ? [connected, ["Down", "probe_failed"], connected]
        : Array(3).fill(
            ["api", "worker", "job"].includes(name) ? alive : unknown,
          ),
    );
  });

test("a database that never answers is reported as Down every time, and each report ends before the next", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pulserill-snippet-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { sent, timers } = await heartbeats(
    t,
    dir,
    typeSnippet({
      ...perType.mysql,
      prelude: `let calls = 0;
const existingBoundedReader = () => {
  if (++calls === 1) return Promise.resolve([]);
  return new Promise<[]>(() => {});
};
const existingOperation = async () => {};
`,
    }),
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let run = 0; run < 2; run++) {
    const report = timers[0].run();
    t.mock.timers.tick(2000);
    await report;
  }
  assert.deepEqual(
    sent.map(([status]) => status),
    ["Healthy", "Down", "Down"],
  );
});

test("the quickstart's Next.js client keeps reporting, once per process", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pulserill-next-"));
  const shared = globalThis as { pulserill?: MonitorClient };
  t.after(() => {
    delete shared.pulserill;
    rmSync(dir, { recursive: true, force: true });
  });
  const { sent, timers, file } = await heartbeats(t, dir, nextMonitor);
  // Next.js can load the module again, in another bundle.
  await import(`${pathToFileURL(file).href}?again`);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].unref, true);
  timers[0].run();
  assert.deepEqual(sent, Array(2).fill(["Healthy", "process_alive"]));
});

test("the orders example keeps reporting every 60 seconds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pulserill-orders-")),
    sdk = join(dir, "node_modules/@pulserill/sdk");
  mkdirSync(sdk, { recursive: true });
  copyFileSync(
    join(root, "examples/orders-backend/server.mjs"),
    join(dir, "server.mjs"),
  );
  // A stub SDK that prints heartbeats and makes 60 seconds pass quickly.
  writeFileSync(
    join(sdk, "package.json"),
    JSON.stringify({ type: "module", exports: "./index.js" }),
  );
  writeFileSync(
    join(sdk, "index.js"),
    `const interval = globalThis.setInterval;
globalThis.setInterval = (run, ms) => interval(run, ms === 60000 ? 5 : ms);
export class MonitorClient {
  heartbeat(status, reason) { console.log("heartbeat", status, reason); }
  request(_route, handler) { return handler; }
}
`,
  );
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: dir,
    env: { ...process.env, ...environment, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    let output = "";
    // Ends when the process does, so a missing timer fails instead of hanging.
    const patience = setTimeout(() => child.kill("SIGKILL"), 10_000);
    for await (const chunk of child.stdout) {
      output += chunk;
      if (output.split("heartbeat Healthy process_alive\n").length > 3) break;
    }
    clearTimeout(patience);
    assert.match(output, /(heartbeat Healthy process_alive\n[^]*){3}/);
  } finally {
    child.kill("SIGKILL");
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
  Object.assign(process.env, environment);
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
