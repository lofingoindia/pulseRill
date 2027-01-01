import type { Admission } from "./trace-admission.js";
import type { Operations } from "./trace-operations.js";
import { topology } from "./trace-cluster.js";
import Fastify, { LogController, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Configuration } from "./config.js";
import { ExpectedError } from "./expected-error.js";
import { gatewayAuthorization, type GatewayCounters } from "./gateway-control.js";
import { frontLogger, listenQuietly } from "./log.js";
import { decodedBody, registerOtlp } from "./otlp.js";
import { otlpRetryAfter } from "./otlp-wire.js";
import { code, credentialSchema, MonitorError, registrationSchema, tracesPacketSchema } from "./protocol.js";
import { clientKey, MinuteLimiter } from "./rate-limit.js";
import type { Credential } from "./store.js";
import { type Drop, type TraceGateway, type TraceInput, unavailable } from "./trace-ingest.js";
import { GatewayKeys } from "./trace-policy.js";
import type { GatewaySettings } from "./trace-settings.js";
import { createTraceGateway } from "./trace-writer.js";

const integer = z.number().int().nonnegative();
const rate = z.number().min(0).max(1);
const snapshot = z.object({
  partial: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(100000),
  replicas: z.array(z.array(z.string())),
  maxSpansPerSecond: integer.min(1).max(10_000_000),
  gatewayCount: integer.min(1).max(1024),
  at: integer, sequence: integer, blocked: z.boolean(), ratios: z.record(z.string().regex(/^\d+$/), z.record(code, rate)),
  keys: z.array(z.object({
    id: z.string().regex(/^[a-f0-9]{24}$/), verifier: z.string().regex(/^[a-f0-9]{64}$/),
    expires: integer.nullable(), revoked_at: z.null(),
    spec: credentialSchema.refine(spec => spec.role === "ingest" && spec.scopes.length === 1),
  })),
  sources: z.array(z.object({
    service: registrationSchema, enabled: z.boolean(), days: integer.min(1).max(90),
    sampling: z.object({
      revision: integer, ordinaryRate: rate, diagnosticRate: rate.nullable(),
      expiresAt: integer.nullable(), serverTime: integer, maxDurationSeconds: integer,
    }),
  })),
});

export function gatewayControl(env = process.env) {
  const authorization = gatewayAuthorization(env.HM_GATEWAY_SECRET);
  let base: string;
  try {
    const url = new URL(env.HM_CONTROL_URL ?? "");
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
        url.search || url.hash) throw Error();
    base = url.origin + "/internal/gateway/";
  } catch { throw new ExpectedError("HM_CONTROL_URL must be an HTTPS origin without credentials"); }
  return async (body?: GatewayCounters, lookup?: Operations | Admission) => {
    const path = lookup ? ("token" in lookup ? "admission" : "operations") : body ? "counters" : "settings";
    const response = await fetch(base + path, {
      method: lookup || body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(lookup ? 250 : 4000),
      headers: lookup || body ? { authorization, "content-type": "application/json" } : { authorization },
      body: JSON.stringify(lookup ?? body),
    });
    if (!response.ok || body) {
      await response.body?.cancel();
      if (!response.ok) throw unavailable();
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) throw unavailable();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 64 * 1024 ** 2) {
        await reader.cancel();
        throw unavailable();
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  };
}

type Report = GatewayCounters["reports"][number];

// Retain only aggregate counts, never payloads, API keys or trace IDs. Bound
// recovery work and memory even during a control-plane outage.
class Counters {
  readonly reports = new Map<string, Report & { grouped: Map<string, Drop> }>();
  private groups = 0;
  add(result: Awaited<ReturnType<TraceGateway["send"]>>) {
    if (result.duplicate) return;
    const { app, credential } = result;
    let record = this.reports.get(credential);
    if (!record) {
      if (this.reports.size >= 10000) return;
      this.reports.set(credential, record = {
        app, credential, stored: 0, rejectedSpans: 0, drops: [], grouped: new Map(),
      });
    }
    record.stored += result.stored;
    record.rejectedSpans += result.rejectedSpans;
    for (const drop of result.drops) {
      const key = drop.environment + "/" + drop.service + "/" + drop.reason;
      let group = record.grouped.get(key);
      if (!group) {
        if (this.groups >= 20000) continue;
        record.grouped.set(key, group = { ...drop, spans: 0, traces: 0 });
        this.groups++;
      }
      group.spans += drop.spans;
      group.traces += drop.traces;
    }
  }

  *pages(limit: number, overflow: GatewayCounters["overflow"]): Generator<GatewayCounters> {
    let page: GatewayCounters = { reports: [], overflow: [] };
    let bytes = 64;
    for (const item of overflow) {
      if (bytes + 200 > limit) {
        yield page;
        page = { reports: [], overflow: [] };
        bytes = 64;
      }
      page.overflow.push(item);
      bytes += 200;
    }
    for (const record of this.reports.values()) {
      const drops = [...record.grouped.values()];
      for (let i = 0; i === 0 || i < drops.length; i += 8) {
        const report = {
          app: record.app, credential: record.credential, drops: drops.slice(i, i + 8),
          stored: i ? 0 : record.stored, rejectedSpans: i ? 0 : record.rejectedSpans,
        };
        const size = Buffer.byteLength(JSON.stringify(report)) + 1;
        if (bytes + size > limit || page.reports.length === 512) {
          yield page;
          page = { reports: [], overflow: [] };
          bytes = 64;
        }
        page.reports.push(report);
        bytes += size;
      }
    }
    if (page.reports.length || page.overflow.length) yield page;
  }
}

export async function createGatewayServer(
  config: Configuration,
  control = gatewayControl(),
  gateway = createTraceGateway(config, async request => {
    const response = await control(undefined, request);
    return z.object({ names: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(1000) }).parse(response).names;
  }, async input => {
    const response = await control(undefined, input);
    return z.object({
      original: z.object({cutoff:integer,oldest:z.number().int(),denied:z.string().max(64000),ratio:rate.nullish()}).nullable(),
    }).parse(response).original;
  }),
) {
  const app = Fastify({
    logger: frontLogger,
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: config.trustedProxies.length ? [...config.trustedProxies] : false,
    bodyLimit: config.traceBodyBytes, requestTimeout: 10000, connectionTimeout: 15000,
    http: { headersTimeout: 10000, connectionsCheckingInterval: 2000 },
    forceCloseConnections: true, onProtoPoisoning: "error", onConstructorPoisoning: "error",
  });
  app.server.maxConnections = config.maxConnections;
  const keys = new GatewayKeys();
  const failedAuth = new MinuteLimiter(10000), traceRates = new MinuteLimiter(100000);
  let lastWarning = 0;
  let current: GatewaySettings | undefined;
  const byId = new Map<string, GatewaySettings["keys"][number]>();
  const samplingBySource = new Map<string, GatewaySettings["sources"][number]["sampling"]>();
  const sourceKey = (s: { app: string; environment: string; service: string }) =>
    s.app + "/" + s.environment + "/" + s.service;
  let refreshing = false, flushing = false;
  let counters = new Counters();
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const data = snapshot.parse(await control());
      const layout = topology();
      if (layout.replicated !== Boolean(data.replicas.length) ||
          (layout.replicated && layout.shards.some((group,index) =>
            group.some(url => !url || !data.replicas[index]?.includes(url))))) throw unavailable();
      const now = Date.now();
      if (data.at > now + 5000 || data.at < (current?.at ?? 0)) throw unavailable();
      data.at = Math.min(now, data.at);
      gateway.refresh(data);
      keys.refresh(data.keys, data.at, config.gatewayTtlMs);
      byId.clear();
      for (const key of data.keys) byId.set(key.id, key);
      samplingBySource.clear();
      for (const source of data.sources) samplingBySource.set(sourceKey(source.service), source.sampling);
      current = data;
    } catch {
      app.log.warn("gateway_settings_unavailable");
    } finally { refreshing = false; }
  };
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    const pending = counters;
    counters = new Counters();
    try {
      // Reports are best effort. Replaying a response lost after commit
      // would inflate sampling demand, so never retry an ambiguous batch.
      const pages = pending.pages(Math.min(config.bodyBytes, 65536), gateway.takeOverflow().map(item => ({ ...item, stored: 0 as const })));
      for (const page of pages) await control(page);
    } catch {
      app.log.warn("gateway_counters_unavailable");
    } finally { flushing = false; }
  };
  const authorize = (request: FastifyRequest): Credential => {
    const key = keys.lookup(request.headers.authorization, Date.now());
    if (key === "expired") throw unavailable();
    if (!key) {
      if (failedAuth.hit(clientKey(request.ip)) > 10 * config.requestsPerMinute)
        throw new MonitorError(429, "rate_limit", undefined, 60);
      throw new MonitorError(401, "unauthorized");
    }
    return key;
  };
  async function send(input: TraceInput) {
    const result = await gateway.send(input);
    counters.add(result);
    return result;
  }
  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const path = request.routeOptions.url;
    if (path === "/healthz" || path === "/readyz") return;
    if (path !== "/v1/traces" && path !== "/v1/ingest/traces")
      return reply.code(404).send({ error: "not_found" });
    if (traceRates.hit(authorize(request).id) > config.traceRequestsPerMinute)
      throw new MonitorError(429, "rate_limit", undefined, otlpRetryAfter("rate_limit"));
  });
  app.setErrorHandler((error, _request, reply) => {
    const safe = error instanceof MonitorError ? error : undefined;
    const status = safe?.statusCode ?? (error instanceof z.ZodError ? 422 :
      (error as { statusCode?: number }).statusCode ?? 503);
    if (status >= 500 || status === 429) reply.header("retry-after", String(safe?.retryAfter ?? 1));
    reply.code(status).send({ error: safe?.code ?? (status === 413 ? "body_limit" :
      status < 500 ? "invalid_request" : "collector_unavailable") });
  });
  app.get("/healthz", async () => ({ status: "alive" }));
  app.get("/readyz", async (_request, reply) => {
    if (!current || current.blocked || Date.now() >= current.at + config.gatewayTtlMs)
      return reply.code(503).send({ status: "unavailable" });
    return { status: "ready" };
  });
  const bodies = new WeakMap<FastifyRequest, Buffer>();
  const parse = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) =>
    void decodedBody(body as Buffer, request.headers["content-encoding"], config.traceBodyBytes).then(
      decoded => {
        bodies.set(request, decoded);
        parse(request, decoded.toString("utf8"), done);
      },
      error => done(error instanceof MonitorError ? error : new MonitorError(400, "invalid_request")),
    ));
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.routeOptions.url === "/v1/ingest/traces" && [200, 413, 429].includes(reply.statusCode)) {
      reply.header("X-Monitor-Trace-Limit", String((current?.maxSpansPerSecond ?? config.maxSpansPerSecond) * 60));
      reply.header("X-Monitor-Span-Limit", String(config.maxSpans));
      reply.header("X-Monitor-Unknown-Metrics", "dropped");
    }
    return payload;
  });
  app.post("/v1/ingest/traces", async request => {
    const packet = tracesPacketSchema.parse(request.body);
    const credential = authorize(request);
    const source = samplingBySource.get(sourceKey(packet));
    const { duplicate, rejectedSpans, rejectReasons } = await send({
      packet, credential, now: Date.now(), body: bodies.get(request)!,
    });
    const sampling = { ...source!, serverTime: Date.now() };
    if (sampling.expiresAt !== null && sampling.expiresAt <= sampling.serverTime) {
      sampling.diagnosticRate = null;
      sampling.expiresAt = null;
    }
    const sequence = current!.sequence;
    return {
      sequence, data: {
        sequence, duplicate, rejectedSpans, rejectReasons, sampling,
        sampleRate: sampling.ordinaryRate, traceMetadataVersion: 1, traceProtocolVersions: [1, 2],
      },
    };
  });
  await registerOtlp(app, {
    config, authorize,
    ingest: (body, encoding, credential, now) => {
      // Recheck revocation after asynchronous decompression as well.
      const key = byId.get(credential.id);
      if (!key || (key.expires !== null && key.expires <= Date.now())) throw new MonitorError(401, "unauthorized");
      return send({ body, encoding, credential: key, now: Math.max(now, Date.now()) });
    },
    failed: status => {
      if (status >= 500 && Date.now() >= lastWarning + 60000) {
        lastWarning = Date.now();
        app.log.warn("gateway_write_unavailable");
      }
    },
  });
  await refresh();
  const poll = setInterval(refresh, 5000);
  const report = setInterval(flush, 10000);
  app.addHook("onClose", async () => {
    clearInterval(poll);
    clearInterval(report);
    await flush();
  });
  return { app, refresh, flush, close: () => app.close() };
}

export async function startGateway(config: Configuration) {
  const server = await createGatewayServer(config);
  try {
    await listenQuietly(server.app, { host: config.host, port: config.port });
    return server;
  } catch (error) {
    await server.close();
    throw error;
  }
}
