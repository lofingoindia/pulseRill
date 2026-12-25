import type { FastifyInstance } from "fastify";
import type { Store } from "../../../src/store.js";
import { MonitorError, scopeSchema } from "../../../src/protocol.js";
import { MinuteLimiter, clientKey } from "../../../src/rate-limit.js";
import { z } from "zod";
import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { migrateConsole } from "./schema.js";
import { requireOwnSecrets, type Secrets } from "./secrets.js";
import { Identity } from "../auth/identity.js";
import { mountAuth, consoleRoute } from "../auth/routes.js";
import { Gateway } from "../gateway/collector.js";
import { mountStream } from "../sessions/stream.js";
import { ExpectedError } from "../../../src/expected-error.js";

export async function mountConsole(
  app: FastifyInstance,
  store: Store,
  options: {
    secrets: Secrets;
    origin: string;
    staticDir: string;
    streamLifetimeMs?: number;
    /** Most failed-login rows kept before the oldest are evicted. */
    attemptCapacity?: number;
  },
) {
  const url = URL.canParse(options.origin) ? new URL(options.origin) : null;
  if (
    !url ||
    url.origin !== options.origin ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      ))
  )
    throw new ExpectedError(
      "Console requires HTTPS or explicit loopback origin",
    );
  if (store.config.actorKey !== options.secrets.actorKey)
    throw new ExpectedError(
      "Console actor key must match installed collector actor key",
    );
  migrateConsole(store);
  // A first bootstrap that was cut short can leave its secrets behind.
  if (!store.one("SELECT 1 FROM console_users LIMIT 1"))
    throw new ExpectedError(
      "The Console has no Owner yet; run the trusted local bootstrap while the collector is stopped",
    );
  requireOwnSecrets(store, options.secrets);
  const identity = new Identity(
    store,
    Buffer.from(options.secrets.encryptionKey, "base64url"),
    options.origin,
    options.attemptCapacity,
  );
  const gateway = new Gateway(app, store, identity, options.secrets);
  // Per signed-in user when the request carries a fully verified session
  // (password and MFA), otherwise per client address group (IPv6 by /64), so
  // users behind one NAT or /64 do not share a budget while forged, expired or
  // MFA-pending cookies still count against the address. An MFA-pending
  // session proves only the password, so it must not spend the user's budget.
  // The key set is bounded by LRU eviction, so many distinct clients never
  // lock everyone out.
  // One open screen makes about 60 API requests a minute, so a user's budget
  // covers about ten. Page and asset loads of a user count apart, or a few
  // loads with an empty cache would use up the data's budget.
  const rates = new MinuteLimiter(3000);
  app.addHook("onRequest", async (request, reply) => {
    if (!(request.routeOptions.config as { pulserill?: boolean }).pulserill)
      return;
    reply.headers({
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    });
    if (url.protocol === "https:")
      reply.header("Strict-Transport-Security", "max-age=31536000");
    let key = "ip:" + clientKey(request.ip),
      limit = 300;
    try {
      const { id } = identity.read(request, true).user,
        api = request.routeOptions.url?.startsWith("/console/");
      key = (api ? "user:" : "pages:") + id;
      limit = 600;
    } catch {
      // No fully verified session: keep the address key.
    }
    if (rates.hit(key) > limit)
      throw new MonitorError(429, "console_rate_limit");
  });
  mountAuth(app, identity);
  mountStream(app, identity, options.secrets, options.streamLifetimeMs);
  app.get("/console/api/catalog", consoleRoute, async (request) =>
    gateway.catalog(identity.read(request).user),
  );
  app.get("/console/api/:resource", consoleRoute, async (request) =>
    gateway.read(
      z.object({ resource: z.string() }).parse(request.params).resource,
      request,
      identity.read(request).user,
    ),
  );
  app.get("/console/api/:resource/:id", consoleRoute, async (request) => {
    const params = z
      .object({ resource: z.string(), id: z.string() })
      .parse(request.params);
    return gateway.read(
      params.resource,
      request,
      identity.read(request).user,
      params.id,
    );
  });
  app.post("/console/api/:resource", consoleRoute, async (request) =>
    gateway.mutate(
      z.object({ resource: z.string() }).parse(request.params).resource,
      request.body,
      identity.mutation(request).user,
    ),
  );
  app.post("/console/onboarding", consoleRoute, async (request) =>
    gateway.onboarding(request.body, identity.mutation(request).user),
  );
  app.post("/console/metadata", consoleRoute, async (request) =>
    gateway.metadata(request.body, identity.mutation(request).user),
  );
  app.post(
    "/console/incidents/:id/acknowledge",
    consoleRoute,
    async (request) => {
      const { user } = identity.mutation(request);
      const selection = scopeSchema.parse(request.query);
      identity.scope(user, selection);
      const body = z
        .object({ reason: z.string().trim().min(10).max(240) })
        .strict()
        .parse(request.body);
      const id = z
        .object({ id: z.string().regex(/^\d{1,16}$/) })
        .parse(request.params).id;
      return gateway.call(
        `/v1/incidents/${id}/acknowledge?${new URLSearchParams(selection)}`,
        "POST",
        user,
        body,
      );
    },
  );
  const root = resolve(options.staticDir),
    index = join(root, "index.html");
  if (existsSync(index)) {
    const mime: Record<string, string> = {
      js: "text/javascript",
      css: "text/css",
      svg: "image/svg+xml",
      woff2: "font/woff2",
    };
    // Builds change hashed filenames while the server may still be running.
    // Resolve public assets per request so a rebuild cannot fall into collector auth.
    app.get<{ Params: { filename: string } }>(
      "/assets/:filename",
      consoleRoute,
      async (request, reply) => {
        const { filename } = request.params;
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(filename))
          throw new MonitorError(404, "console_asset_not_found");
        let content: Buffer;
        try {
          content = readFileSync(join(root, "assets", filename));
        } catch (error) {
          if (
            ["ENOENT", "ENOTDIR", "EISDIR"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          )
            throw new MonitorError(404, "console_asset_not_found");
          throw error;
        }
        return reply
          .type(mime[filename.split(".").at(-1)!] ?? "application/octet-stream")
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .send(content);
      },
    );
    app.get("/favicon.svg", consoleRoute, async (_request, reply) =>
      reply.type("image/svg+xml").send(readFileSync(join(root, "favicon.svg"))),
    );
    for (const path of [
      "/",
      "/login",
      "/setup",
      "/overview",
      "/applications",
      "/applications/:id",
      "/services",
      "/services/:id",
      "/databases",
      "/queues",
      "/performance",
      "/traces",
      "/traces/:id",
      "/incidents",
      "/incidents/:id",
      "/integrations",
      "/settings",
      "/account",
    ])
      app.get(path, consoleRoute, async (_request, reply) =>
        reply.type("text/html").send(readFileSync(index)),
      );
  }
  return { identity, gateway };
}
