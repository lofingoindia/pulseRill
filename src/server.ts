import { historyEvents, historyRuntime, historyStart } from "./history.js";
import type { Identity as HistoryIdentity } from "./protocol.js";
import { registerGatewayControl } from "./gateway-control.js";
import { readMetrics } from "./trace-metrics.js";
import { refreshTraceHealth } from "./trace-health.js";
import { traceRuntime } from "./trace-runtime.js";
import { ClickHouseError } from "./clickhouse.js";
import Fastify, {
  LogController,
  type FastifyRequest,
  type FastifyInstance,
} from "fastify";
import { z } from "zod";
import { backfillMetricStorage, storageCapacity } from "./storage-capacity.js";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { createServer, type Server } from "node:http";
import { Socket } from "node:net";
import {
  configuration,
  consoleStreamLimit,
  type Configuration,
} from "./config.js";
import { Store, permits, type Credential, type Incident } from "./store.js";
import { evaluateHealth, serviceEvidence } from "./health.js";
import { verifyActor } from "./actor.js";
import { MinuteLimiter, clientKey } from "./rate-limit.js";
import { responseData } from "./responses.js";
import {
  queueQuerySchema,
  queueDetailQuerySchema,
  queueList,
  queueDetail,
} from "./queues.js";
import {
  samplingAcknowledgment,
  diagnosticView,
  changeDiagnostics,
  expireDiagnostics,
} from "./diagnostics.js";
import {
  changeRegistration,
  registrationView,
  changeCredential,
  credentialMetadata,
  managementScope,
} from "./management.js";
import {
  code,
  captureReasonSchema,
  queryLabelsSchema,
  metricsSchema,
  queuesSchema,
  heartbeatSchema,
  eventsSchema,
  tracesPacketSchema,
  settingsMutationSchema,
  diagnosticMutationSchema,
  customMutationSchema,
  registrationMutationSchema,
  credentialMutationSchema,
  spanKindV2,
  MonitorError,
  type Registration,
  type Scope,
} from "./protocol.js";
import { serviceMap } from "./service-map.js";
import { traceList, traceRead } from "./trace-read.js";
import { traceDetail } from "./trace-detail.js";
import { decodedBody, otlpOperation, registerOtlp } from "./otlp.js";
import { isOtlpExport, otlpFailure, otlpRetryAfter } from "./otlp-wire.js";

const querySchema = z
  .object({
    app: code,
    environment: code,
    service: code.optional(),
    instance: code.optional(),
    metric: z.string().max(64).optional(),
    ...queryLabelsSchema.shape,
    kind: z
      .enum(["server", "client", "database", "worker", "internal"])
      .optional(),
    boundary: z.enum(["public", "internal", "local", "legacy"]).optional(),
    captureReason: captureReasonSchema.optional(),
    aggregate: z.enum(["1", "all", "route"]).optional(),
    downsample: z.literal("1").optional(),
    compare: z.literal("previous").optional(),
    event: code.optional(),
    severity: z.enum(["info", "warning", "critical"]).optional(),
    error: z
      .enum(["timeout", "unavailable", "server_error", "failed"])
      .optional(),
    from: z
      .string()
      .regex(/^\d{1,13}$/)
      .optional(),
    to: z
      .string()
      .regex(/^\d{1,13}$/)
      .optional(),
    limit: z
      .string()
      .regex(/^\d{1,4}$/)
      .optional(),
    cursor: z
      .string()
      .regex(/^\d{1,16}(?:\.\d{1,6})?(?::[a-f0-9]{32})?$/)
      .optional(),
    status: z.enum(["open", "resolved", "all"]).optional(),
  })
  .strict();
type InputQuery = z.infer<typeof querySchema>;
/** GET /v1/traces adds trace-level filters to the shared query. */
const traceQuerySchema = querySchema.extend({
  // open, resolved and all are the incident vocabulary of the shared query and
  // are ignored here; error lists traces with at least one error span.
  status: z.enum(["open", "resolved", "all", "error"]).optional(),
  rootName: z.string().min(1).max(512).optional(),
  minDurationMs: z
    .string()
    .regex(/^\d{1,10}$/)
    .optional(),
  spanKind: spanKindV2.optional(),
  attributeKey: z.string().min(1).max(128).optional(),
  attributeValue: z.string().min(1).max(2048).optional(),
});
const eventQuerySchema = querySchema
  .omit({ cursor: true, instance: true })
  .extend({
    cursor: z
      .string()
      .regex(/^\d{1,16}:\d{1,16}$/)
      .optional(),
  });
const paramSchema = z.object({ id: z.string().min(1).max(96) }).strict();
const responseSchema = {
  type: "object",
  properties: {
    data: {},
    sequence: { type: "integer" },
    nextCursor: {
      type: ["string", "null"],
      description:
        "Null at the end. While it is set, a page can be short or empty and more entries can follow.",
    },
  },
  required: ["data", "sequence"],
  additionalProperties: false,
};
const errorSchema = {
  type: "object",
  properties: { error: { type: "string" } },
  required: ["error"],
  additionalProperties: false,
};
const capacityFields = [
  "dailyLimitBytes",
  "requestedDailyBytes",
  "seriesDailyBytes",
  "instances",
  "seriesFit",
];
// 409 custom_storage_reservation for one definition also says what fits.
const conflictSchema = {
  ...errorSchema,
  properties: {
    ...errorSchema.properties,
    capacity: {
      type: "object",
      properties: Object.fromEntries(
        capacityFields.map((key) => [key, { type: "integer" }]),
      ),
      required: capacityFields,
      additionalProperties: false,
    },
  },
};
// The route that admits a custom definition. A metrics packet drops custom
// entries that do not fit instead.
const capacityRoutes = new Set(["POST /v1/metric-definitions"]);
type Client = {
  credential: Credential;
  /** Opened by the installed Console for one signed-in user. */
  console: boolean;
  authorization: string;
  scope: Scope;
  send: (event: string, value: unknown) => boolean;
  close: () => void;
};

export async function createMonitor(
  options: {
    config?: Configuration;
    store?: Store;
    timers?: boolean;
    logger?: boolean;
    mountConsole?: (app: FastifyInstance, store: Store) => Promise<void>;
    transport?: { secret: string; settled: (id: string) => void };
    /** The clock of the per-minute request limits; tests hold it still. */
    rateLimitNow?: () => number;
  } = {},
) {
  const config = options.config ?? configuration(),
    store = options.store ?? new Store(config);
  // What is said before the log exists is logged as soon as it does.
  const early: Parameters<Store["warn"]>[] = [];
  store.warn = (...line) => { early.push(line); };
  const gateway = await traceRuntime(store).catch(error=>{store.close();throw error;});
  const history = store.memoryTraces ? undefined : await historyRuntime(store).catch(async error => {
    await gateway.close();
    store.close();
    throw error;
  });
  // An outage may have ended just before this start, and the first copy of the
  // history can take long: an open trace incident resolves only on a full
  // window of evidence.
  if (history) store.tracesLostAt = Date.now();
  const app = Fastify<Server>({
    ...(options.transport
      ? {
          trustProxy: "127.0.0.1",
          serverFactory: (handler) => createServer({
            // The only clients are the front and the Console's stream relay in
            // this process. Both time their requests and streams themselves; a
            // timer here would be overdue after a long storage stall and close
            // a connection that holds a request.
            keepAliveTimeout: 0,
            headersTimeout: 0,
            requestTimeout: 0,
          }, (request, response) => {
            const transport = options.transport!;
            if (request.headers["x-pulserill-transport"] !== transport.secret) {
              response.writeHead(403, { "content-type": "application/json" });
              response.end('{"error":"transport_denied"}');
              return;
            }
            const id = request.headers["x-pulserill-request"];
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              if (typeof id === "string") transport.settled(id);
            };
            response.once("finish", finish);
            // The network owner returns the slot when the answer starts. This
            // report is for an answer lost on the way there: non-stream routes
            // write headers only after their storage work is done, so a close
            // after headers must still return the slot. A route that writes
            // headers before its storage work ends must settle on its own.
            response.once("close", () => {
              if (response.headersSent) finish();
            });
            const deadline = request.headers["x-pulserill-deadline"];
            if (typeof deadline === "string" && Number(deadline) < Date.now()) {
              if (isOtlpExport(request.method ?? "", request.url ?? "")) {
                const failure = otlpFailure(
                  request.headers["content-type"],
                  503,
                  "storage_not_started",
                );
                response.writeHead(503, failure.headers);
                response.end(failure.body);
                return;
              }
              response.writeHead(503, { "content-type": "application/json" });
              response.end('{"error":"storage_not_started"}');
              return;
            }
            handler(request, response);
          }),
        }
      : {}),
    logger:
      options.logger === false
        ? false
        : {
            level: "info",
            redact: [
              "req.headers.authorization",
              "req.headers.cookie",
              "req.body",
              "res.headers.set-cookie",
            ],
            serializers: {
              req: () => ({}),
              err: () => ({
                type: "CollectorError",
                message: "collector_failure",
                stack: "",
              }),
            },
          },
    logController: new LogController({ disableRequestLogging: true }),
    requestTimeout: 10000,
    connectionTimeout: 15000,
    bodyLimit: config.bodyBytes,
    forceCloseConnections: true,
    onProtoPoisoning: "error",
    onConstructorPoisoning: "error",
    ajv: {
      customOptions: {
        removeAdditional: false,
        coerceTypes: false,
        useDefaults: false,
      },
    },
  });
  const credentials = new WeakMap<FastifyRequest, Credential>(),
    // Requests the installed Console signed for an enabled Console user.
    consoleActors = new WeakSet<FastifyRequest>(),
    clients = new Set<Client>();
  if (options.transport)
    // The front has applied Node's limit of 1000 header lines, then added its
    // own: a second limit here would cut those off. It bounds its connections
    // too, and must not lose one it has already written a request to.
    app.server.maxHeadersCount = 0;
  else app.server.maxConnections = config.maxConnections;
  // Trace quota drops (#224), already limited to one line a minute per scope
  // and reason.
  store.warn = (fields, message) => app.log.warn(fields, message);
  for (const line of early) store.warn(...line);
  if (config.softLimited)
    app.log.warn(
      { softBytes: config.softBytes, hardBytes: config.hardBytes },
      "HM_STORAGE_SOFT_MB is above 70% of HM_STORAGE_HARD_MB; 70% is used",
    );
  if (process.env.HM_MAX_TRACES_PER_MINUTE)
    app.log.warn("HM_MAX_TRACES_PER_MINUTE has no effect any more; use HM_MAX_SPANS_PER_SECOND");
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  if (options.timers !== false) loopDelay.enable();
  let cpuStart = process.cpuUsage(),
    sampleStart = performance.now(),
    busyStart = performance.eventLoopUtilization();
  let runtime: {
    cpuPercent: number | null;
    /** How busy the thread that owns storage was: near 100, it is the limit. */
    storageBusyPercent: number | null;
    eventLoopP95Ms: number | null;
    measuredAt: number | null;
  } = {
    cpuPercent: null,
    storageBusyPercent: null,
    eventLoopP95Ms: null,
    measuredAt: null,
  };
  const sampleRuntime = () => {
    const elapsed = performance.now() - sampleStart,
      cpu = process.cpuUsage(cpuStart);
    runtime = {
      cpuPercent: (cpu.user + cpu.system) / (elapsed * 10),
      storageBusyPercent:
        performance.eventLoopUtilization(busyStart).utilization * 100,
      eventLoopP95Ms: Number.isFinite(loopDelay.mean)
        ? loopDelay.percentile(95) / 1e6
        : null,
      measuredAt: Date.now(),
    };
    cpuStart = process.cpuUsage();
    sampleStart = performance.now();
    busyStart = performance.eventLoopUtilization();
    loopDelay.reset();
  };
  // Authenticated requests are counted per credential (and per signed Console
  // principal). Failed authentication is counted per client address group so
  // token guessing is slowed without ever limiting valid credentials by IP.
  const credentialRates = new MinuteLimiter(100000, options.rateLimitNow),
    traceRates = new MinuteLimiter(100000, options.rateLimitNow),
    failedAuthRates = new MinuteLimiter(10000, options.rateLimitNow);
  const routes: {
    method: string;
    path: string;
    role: string;
    schema: Record<string, unknown>;
  }[] = [];
  let stopped = false,
    lastPublished = store.sequence(),
    lastWarning = 0,
    lastEvaluated = performance.now();
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (stopped) throw new MonitorError(503, "shutting_down");
    const path = request.routeOptions.url;
    if (process.env.HM_GATEWAY_SECRET && path?.startsWith("/internal/gateway/")) return;
    if (path === "/healthz" || path === "/readyz") return;
    // No matched route: answer the fixed 404 here, before the body is read or
    // parsed, so a mistyped path is not reported as a credential error and an
    // anonymous request costs no parsing.
    if (path === undefined)
      return reply.code(404).send({ error: "not_found" });
    // Only a trusted mount callback can designate independently authenticated routes.
    if (
      options.mountConsole &&
      (request.routeOptions.config as { pulserill?: boolean }).pulserill
    )
      return;
    // Valid credentials are never limited by address. A failed authentication
    // is counted per client address group, and a group over its budget gets 429
    // instead of 401. Tokens carry ~256 random bits, so letting a correct token
    // through a locked group reveals nothing an attacker could guess.
    const failedAuth = (error: unknown) => {
      if (error instanceof MonitorError && error.statusCode === 401) {
        const count = failedAuthRates.hit(clientKey(request.ip));
        if (count > config.requestsPerMinute * 10)
          return new MonitorError(429, "rate_limit");
      }
      return error;
    };
    let credential: Credential;
    try {
      credential = store.authenticate(request.headers.authorization);
    } catch (error) {
      throw failedAuth(error);
    }
    let rateKey = credential.id;
    if (
      options.mountConsole &&
      request.method === "GET" &&
      credential.spec.role === "read" &&
      credential.spec.owner === "pulserill-reader" &&
      request.headers["x-monitor-actor"]
    ) {
      let assertion: ReturnType<typeof verifyActor>;
      try {
        assertion = verifyActor(
          config.actorKey,
          credential,
          "GET",
          request.url,
          null,
          request.headers,
        );
      } catch (error) {
        // A bad actor assertion is limited per credential like any request.
        if (credentialRates.hit(credential.id) > config.requestsPerMinute)
          throw new MonitorError(429, "rate_limit");
        throw error;
      }
      const userId = assertion.actor.startsWith("console:")
        ? assertion.actor.slice(8)
        : "";
      if (
        !store.one(
          "SELECT id FROM console_users WHERE id=? AND enabled=1",
          userId,
        )
      ) {
        if (credentialRates.hit(credential.id) > config.requestsPerMinute)
          throw new MonitorError(429, "rate_limit");
        throw new MonitorError(403, "actor_assertion_invalid");
      }
      consoleActors.add(request);
      // The installed in-process Console authenticates and rate-limits each
      // user itself, then reads through app.inject. Such a request has no
      // network socket, which no outside client can fake, so it is not
      // limited again here. A signed request that arrives over the network is
      // limited per principal instead of on one shared installed allowance.
      if (!(request.raw.socket instanceof Socket)) {
        credentials.set(request, credential);
        return;
      }
      rateKey += ":" + assertion.actor;
    }
    if (request.method === "POST" && credential.spec.role === "ingest" &&
        (path === "/v1/traces" || path === "/v1/ingest/traces")) {
      if (traceRates.hit(credential.id) > config.traceRequestsPerMinute)
        throw new MonitorError(429, "rate_limit");
      credentials.set(request, credential);
      return;
    }
    if (credentialRates.hit(rateKey) > config.requestsPerMinute)
      throw new MonitorError(429, "rate_limit");
    credentials.set(request, credential);
  });
  app.setErrorHandler((error, _request, reply) => {
    const safe = error instanceof MonitorError ? error
      : error instanceof ClickHouseError
        ? error.limit ? new MonitorError(413, "query_limit") : new MonitorError(503, "clickhouse_unavailable", undefined, 1)
        : null;
    // Rate limits reopen at the next minute.
    if (
      safe &&
      ["rate_limit", "ingest_quota", "source_ingest_quota"].includes(safe.code)
    )
      reply.header("Retry-After", String(otlpRetryAfter(safe.code)));
    if (safe?.retryAfter) reply.header("Retry-After", String(safe.retryAfter));
    const statusCode =
      safe?.statusCode ??
      ((error as { statusCode?: number }).statusCode ||
        (error instanceof z.ZodError ? 422 : 503));
    if (statusCode === 503 && !reply.hasHeader("Retry-After")) reply.header("Retry-After","1");
    if (statusCode >= 500 && Date.now() - lastWarning >= 60000) {
      lastWarning = Date.now();
      app.log.warn({ code: "collector_operation_failed" });
    }
    reply.code(statusCode).send({
      error:
        safe?.code ??
        (statusCode === 413
          ? "body_limit"
          : statusCode < 500
            ? "invalid_request"
            : "collector_unavailable"),
      ...safe?.details,
    });
  });
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.routeOptions.url?.startsWith("/v1/ingest/") && [200, 413, 429].includes(reply.statusCode)) {
      reply.header("X-Monitor-Trace-Limit", String(config.maxSpansPerSecond * 60));
      reply.header("X-Monitor-Span-Limit", String(config.maxSpans));
      // An SDK sends a metric newer than 1.0 only to a collector that says so.
      reply.header("X-Monitor-Unknown-Metrics", "dropped");
    }
    return payload;
  });
  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send({ error: "not_found" });
  });
  function auth(request: FastifyRequest, role: string) {
    const credential = credentials.get(request)!;
    if (credential.spec.role !== role)
      throw new MonitorError(403, "credential_scope_denied");
    return credential;
  }
  function query(request: FastifyRequest, supplied?: InputQuery) {
    const input = supplied ?? querySchema.parse(request.query),
      credential = auth(request, "read");
    store.authorized(credential, input);
    return normalizeQuery(input);
  }
  function normalizeQuery(input: InputQuery) {
    // A later `to` (a caller's clock running ahead, or a script asking for "up
    // to tonight") means now. What a sender whose clock runs ahead dated later
    // (seconds, at most HM_TRACE_CLOCK_SKEW_MS) appears once that time comes.
    const now = Date.now(),
      to = Math.min(Number(input.to ?? now), now),
      from = Number(input.from ?? to - 3600000);
    const limit = Number(input.limit ?? Math.min(100, config.maxQueryPoints));
    if (
      to <= from ||
      to - from > config.maxQueryDays * 86400000 ||
      limit < 1 ||
      limit > config.maxQueryPoints
    )
      throw new MonitorError(422, "query_bound");
    const policy = store.policy(input).policy;
    const age = now - from;
    let resolution =
      age <= policy.minuteDays * 86400000
        ? 60000
        : age <= policy.fiveMinuteDays * 86400000
          ? 300000
          : 3600000;
    while (
      (to - from) / resolution >
        (input.downsample ? limit : config.maxQueryPoints) &&
      resolution < 3600000
    )
      resolution = resolution === 60000 ? 300000 : 3600000;
    if (
      (to - from) / resolution >
      (input.downsample ? limit : config.maxQueryPoints)
    )
      resolution = Math.max(
        3600000,
        Math.ceil(
          (to - from) /
            (input.downsample ? limit : config.maxQueryPoints) /
            3600000,
        ) * 3600000,
      );
    return {
      ...input,
      from,
      to,
      limit,
      cursor: input.cursor ? Number(input.cursor.split(":")[0]) : undefined,
      cursorId: input.cursor?.split(":")[1],
      resolution,
    };
  }
  function result(data: unknown, nextCursor?: string | null) {
    return {
      data,
      sequence: store.sequence(),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }
  function coarsen(q: ReturnType<typeof normalizeQuery>) {
    if (!q.downsample) return false;
    const maximum = Math.max(
      3600000,
      Math.ceil((q.to - q.from) / 3600000) * 7200000,
    );
    if (q.resolution >= maximum) return false;
    q.resolution = Math.min(
      maximum,
      q.resolution === 60000
        ? 300000
        : q.resolution === 300000
          ? 3600000
          : q.resolution * 2,
    );
    return true;
  }
  function route(
    method: "GET" | "POST" | "PATCH",
    path: string,
    role: string,
    schema: Record<string, unknown>,
    handler: (request: FastifyRequest) => unknown,
    /** A context with its own body parser (Content-Encoding) and body limit. */
    own?: { app: FastifyInstance; bodyLimit: number },
  ) {
    const full = {
      ...schema,
      response: {
        "200": {
          ...responseSchema,
          properties: {
            ...responseSchema.properties,
            data: responseData(path, method),
          },
        },
        "400": errorSchema,
        "401": errorSchema,
        "403": errorSchema,
        "404": errorSchema,
        "409": capacityRoutes.has(method + " " + path)
          ? conflictSchema
          : errorSchema,
        "413": errorSchema,
        ...(own ? { "415": errorSchema } : {}),
        "422": errorSchema,
        "429": errorSchema,
        "503": errorSchema,
      },
    };
    routes.push({ method, path, role, schema: full });
    (own?.app ?? app).route({
      method,
      url: path,
      ...(own ? { bodyLimit: own.bodyLimit } : {}),
      schema: full,
      handler: async (request) => {
        auth(request, role);
        return handler(request);
      },
    });
  }
  // Group commit. Every ingest packet is a FULL-synchronous commit, and the
  // storage thread runs them one at a time, so a burst of N packets costs N
  // disk flushes while cheap reads wait behind them. Packets that arrive in the
  // same event-loop turn instead share one outer transaction: each keeps its
  // own savepoint (nested Store.transaction), so a rejected packet rolls back
  // alone, and no packet is acknowledged before the shared COMMIT is durable.
  // Execution order, receipts, quotas and accounting are those of running the
  // packets one after another. Large packets make a group slow, and everything
  // else waits for its commit, so past groupMs the rest goes into the next one.
  type Pending = {
    run: () => unknown;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  };
  const pendingIngest: Pending[] = [];
  const groupLimit = 16,
    groupMs = 100;
  function commitIngestGroup() {
    const group = pendingIngest.splice(0, groupLimit);
    if (pendingIngest.length) setImmediate(commitIngestGroup);
    const outcomes: { error?: unknown; value?: unknown }[] = [];
    const started = performance.now();
    try {
      store.transaction(() => {
        for (const item of group) {
          if (outcomes.length && performance.now() - started >= groupMs) break;
          try {
            outcomes.push({ value: item.run() });
          } catch (error) {
            outcomes.push({ error });
            // SQLite aborts the whole transaction on some errors (for example
            // SQLITE_FULL or an I/O error). Then nothing in the group commits.
            if (!store.db.inTransaction) throw error;
          }
        }
      });
    } catch (error) {
      for (const item of group) item.reject(error);
      return;
    }
    const rest = group.splice(outcomes.length);
    if (rest.length && pendingIngest.unshift(...rest) === rest.length)
      setImmediate(commitIngestGroup);
    group.forEach((item, index) => {
      const outcome = outcomes[index];
      if ("error" in outcome) item.reject(outcome.error);
      else item.resolve(outcome.value);
    });
  }
  function groupCommit<T>(run: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (pendingIngest.push({ run, resolve: resolve as Pending["resolve"], reject }) === 1)
        setImmediate(commitIngestGroup);
    });
  }
  // Trace packets may be gzip-compressed (about tenfold smaller). The body is
  // inflated after authentication, and never past the trace body limit.
  const bodies = new WeakMap<FastifyRequest,Buffer>();
  let traceContext!: FastifyInstance;
  await app.register(async (context) => {
    traceContext = context;
    const parse = context.getDefaultJsonParser("error", "error");
    context.removeContentTypeParser("application/json");
    context.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (request, body, done) =>
        void decodedBody(
          body as Buffer,
          request.headers["content-encoding"],
          config.traceBodyBytes,
        ).then(
          (decoded) => { bodies.set(request,decoded); parse(request, decoded.toString("utf8"), done); },
          (error) =>
            done(
              error instanceof MonitorError
                ? error
                : new MonitorError(400, "invalid_request"),
            ),
        ),
    );
  });
  for (const [kind, schema, ingest] of [
    [
      "metrics",
      metricsSchema,
      (body: unknown, credential: Credential) =>
        store.ingestMetrics(metricsSchema.parse(body), credential),
    ],
    [
      "heartbeat",
      heartbeatSchema,
      (body: unknown, credential: Credential) =>
        store.ingestHeartbeat(heartbeatSchema.parse(body), credential),
    ],
    [
      "queues",
      queuesSchema,
      (body: unknown, credential: Credential) =>
        store.ingestQueues(queuesSchema.parse(body), credential),
    ],
    [
      "events",
      eventsSchema,
      (body: unknown, credential: Credential) =>
        store.ingestEvents(eventsSchema.parse(body), credential),
    ],
  ] as const)
    route(
      "POST",
      `/v1/ingest/${kind}`,
      "ingest",
      { body: z.toJSONSchema(schema, { target: "draft-7" }) },
      async (request) => {
        const accepted = await groupCommit(() =>
          ingest(request.body, credentials.get(request)!),
        );
        if (kind === "metrics" || kind === "events")
          await history?.confirm(kind, request.body as HistoryIdentity);
        const sampling = samplingAcknowledgment(
          store,
          request.body as Scope & { service: string },
        );
        return result({
          ...accepted,
          sampleRate: sampling.ordinaryRate,
          traceMetadataVersion: 1,
          // Trace packet versions POST /v1/ingest/traces accepts.
          traceProtocolVersions: [1, 2],
          sampling,
        });
      },
    );

  route("POST","/v1/ingest/traces","ingest",
    {body:z.toJSONSchema(tracesPacketSchema,{target:"draft-7"})},
    async request=>{
      const packet = tracesPacketSchema.parse(request.body);
      const {duplicate,rejectedSpans,rejectReasons} = await gateway.send({
        packet, credential:auth(request,"ingest"),now:Date.now(),body:bodies.get(request)!,
      });
      const sampling = samplingAcknowledgment(store,packet);
      return result({duplicate,sequence:store.sequence(),rejectedSpans,rejectReasons,
        sampleRate:sampling.ordinaryRate,traceMetadataVersion:1,traceProtocolVersions:[1,2],sampling});
    },{app:traceContext,bodyLimit:config.traceBodyBytes});

  await registerOtlp(app, {
    config,
    authorize: (request) => auth(request, "ingest"),
    ingest: (body,encoding,credential,now) => gateway.send({body,encoding,credential,now}),
    failed: (statusCode) => {
      if (statusCode >= 500 && Date.now() - lastWarning >= 60000) {
        lastWarning = Date.now();
        app.log.warn({ code: "collector_operation_failed" });
      }
    },
  });

  const queryJson = z.toJSONSchema(querySchema, { target: "draft-7" }),
    paramsJson = z.toJSONSchema(paramSchema, { target: "draft-7" });
  const queueQueryJson = z.toJSONSchema(queueQuerySchema, {
    target: "draft-7",
  });
  function authorizedQueueQuery(request: FastifyRequest) {
    const q = queueQuerySchema.parse(request.query);
    store.authorized(auth(request, "read"), q);
    return q;
  }
  route(
    "GET",
    "/v1/queues",
    "read",
    { querystring: queueQueryJson },
    (request) => {
      const page = queueList(store, authorizedQueueQuery(request));
      return result(page.data, page.nextCursor);
    },
  );
  route(
    "GET",
    "/v1/queues/:id",
    "read",
    {
      querystring: z.toJSONSchema(queueDetailQuerySchema, {
        target: "draft-7",
      }),
      params: paramsJson,
    },
    (request) =>
      result(
        queueDetail(
          store,
          authorizedQueueQuery(request),
          code.parse(paramSchema.parse(request.params).id),
        ),
      ),
  );
  function serviceView(service: Registration) {
    const state = store.one<{
      status: string;
      changed: number;
      reason: string;
    }>(
      "SELECT status,changed,reason FROM service_state WHERE app=? AND environment=? AND service=?",
      service.app,
      service.environment,
      service.service,
    );
    const { tracesLost, ...evidence } = serviceEvidence(store, service);
    void tracesLost;
    return {
      ...service,
      status:
        evidence.candidate === "Unknown"
          ? "Unknown"
          : (state?.status ?? "Unknown"),
      since: state?.changed ?? null,
      ...evidence,
    };
  }
  route("GET", "/v1/apps", "read", {}, (request) => {
    const credential = auth(request, "read");
    store.currentCredential(credential);
    if (credential.spec.authority === "installation")
      return result(
        store.all<{ app: string; environment: string; services: number }>(
          "SELECT e.app,e.id AS environment,COUNT(s.id) AS services FROM environments e LEFT JOIN services s ON s.app=e.app AND s.environment=e.id GROUP BY e.app,e.id ORDER BY e.app,e.id",
        ),
      );
    return result(
      credential.spec.scopes.map((scope) => ({
        ...scope,
        services: store.services(scope).length,
      })),
    );
  });
  for (const path of [
    "/v1/apps/:id",
    "/v1/apps/:id/services",
    "/v1/apps/:id/dependencies",
  ] as const)
    route(
      "GET",
      path,
      "read",
      { querystring: queryJson, params: paramsJson },
      (request) => {
        const q = query(request),
          id = paramSchema.parse(request.params).id;
        if (id !== q.app) throw new MonitorError(403, "scope_denied");
        const services = store.services(q);
        return result(
          path.endsWith("dependencies")
            ? services.flatMap((s) =>
                s.dependencies.map((to) => ({ from: s.service, to })),
              )
            : services.map(serviceView),
        );
      },
    );
  route(
    "GET",
    "/v1/overview",
    "read",
    { querystring: queryJson },
    (request) => {
      const q = query(request),
        services = store.services(q).map(serviceView);
      return result({
        app: q.app,
        environment: q.environment,
        services,
        storage: store.storage(),
        incidents: store.all<Incident>(
          "SELECT * FROM incidents WHERE app=? AND environment=? AND resolved IS NULL ORDER BY updated DESC LIMIT 50",
          q.app,
          q.environment,
        ),
        observedAt: Date.now(),
        externalAlertsConfigured: !!config.alertUrl,
        collector: {
          ...runtime,
          rssBytes: process.memoryUsage().rss,
          heapBytes: process.memoryUsage().heapUsed,
          uptimeSeconds: process.uptime(),
          sseClients: clients.size,
        },
      });
    },
  );
  for (const [path, types] of [
    ["/v1/services", []],
    ["/v1/databases", ["mysql", "postgresql", "clickhouse", "redis"]],
    ["/v1/workers", ["worker"]],
  ] as const)
    route("GET", path, "read", { querystring: queryJson }, (request) => {
      const q = query(request);
      return result(
        store
          .services(q)
          .filter(
            (s) =>
              (!types.length ||
                (types as readonly string[]).includes(s.type)) &&
              (!q.service || s.service === q.service),
          )
          .map(serviceView),
      );
    });
  route(
    "GET",
    "/v1/services/:id",
    "read",
    { querystring: queryJson, params: paramsJson },
    (request) => {
      const q = query(request),
        service = store.service({
          ...q,
          service: paramSchema.parse(request.params).id,
        });
      if (!service) throw new MonitorError(404, "service_not_found");
      return result(serviceView(service));
    },
  );
  route("GET", "/v1/metrics", "read", { querystring: queryJson }, async (request) => {
    const q = query(request);
    q.limit = Number(
      (request.query as InputQuery).limit ?? config.maxQueryPoints,
    );
    const answer = await readMetrics(store,q,()=>coarsen(q));
    return result({
      resolution: q.resolution,
      from: q.from,
      to: q.to,
      aggregation: q.aggregate ?? "series",
      ...answer,
      ...(q.downsample
        ? { downsampling: "counter_histogram_sum_gauge_last_per_instance" }
        : {}),
      missing: "absent",
      percentiles: "bucket_estimates",
    });
  });
  route(
    "GET",
    "/v1/availability",
    "read",
    { querystring: queryJson },
    (request) => {
      const q = query(request);
      let rows: unknown[];
      while (true) {
        rows = store.all(
          `SELECT app,environment,service,${q.resolution} AS resolution,(bucket/${q.resolution})*${q.resolution} AS bucket,SUM(healthy) AS healthy,SUM(degraded) AS degraded,SUM(down) AS down,SUM(unknown) AS unknown,SUM(idle) AS idle,SUM(samples) AS samples FROM availability WHERE app=? AND environment=? AND resolution=? AND bucket>=? AND bucket<?` +
            (q.service ? " AND service=?" : "") +
            ` GROUP BY app,environment,service,(bucket/${q.resolution}) ORDER BY bucket LIMIT ?`,
          q.app,
          q.environment,
          Math.min(q.resolution, 3600000),
          q.from,
          q.to,
          ...(q.service ? [q.service] : []),
          q.limit + 1,
        );
        if (rows.length <= q.limit) break;
        if (!coarsen(q)) throw new MonitorError(413, "query_point_limit");
      }
      return result(rows);
    },
  );
  route(
    "GET",
    "/v1/events",
    "read",
    { querystring: z.toJSONSchema(eventQuerySchema, { target: "draft-7" }) },
    async (request) => {
      const q = query(request, eventQuerySchema.parse(request.query)),
        limit = Math.min(q.limit, 100);
      if (
        q.cursorId &&
        (!Number.isSafeInteger(q.cursor) ||
          !Number.isSafeInteger(Number(q.cursorId)))
      )
        throw new MonitorError(422, "query_bound");
      const filters = [
        "app=?",
        "environment=?",
        "measured>=?",
        "measured<?",
        "(measured<? OR (measured=? AND id<?))",
      ];
      const params: (string | number)[] = [
        q.app,
        q.environment,
        q.from,
        q.to,
        q.cursor ?? Number.MAX_SAFE_INTEGER,
        q.cursor ?? Number.MAX_SAFE_INTEGER,
        q.cursorId ? Number(q.cursorId) : Number.MAX_SAFE_INTEGER,
      ];
      for (const [field, value] of [
        ["service", q.service],
        ["code", q.event],
        ["severity", q.severity],
      ] as const)
        if (value) {
          filters.push(`${field}=?`);
          params.push(value);
        }
      const rows = history ? await historyEvents(store,q,limit+1) : store.all<{ id: number; measured: number }>(
        `SELECT id,app,environment,service,measured,received,code,severity,duration FROM events WHERE ${filters.join(" AND ")} ORDER BY measured DESC,id DESC LIMIT ?`,
        ...params,
        limit + 1,
      );
      return result(
        rows.slice(0, limit),
        rows.length > limit
          ? `${rows[limit - 1].measured}:${rows[limit - 1].id}`
          : null,
      );
    },
  );
  route(
    "GET",
    "/v1/incidents",
    "read",
    { querystring: queryJson },
    (request) => {
      const q = query(request),
        limit = Math.min(q.limit, 100);
      const rows = store.all<Incident>(
        "SELECT * FROM incidents WHERE app=? AND environment=? AND opened>=? AND opened<? AND id<?" +
          (q.status === "open"
            ? " AND resolved IS NULL"
            : q.status === "resolved"
              ? " AND resolved IS NOT NULL"
              : "") +
          (q.service ? " AND service=?" : "") +
          " ORDER BY id DESC LIMIT ?",
        q.app,
        q.environment,
        q.from,
        q.to,
        q.cursor ?? Number.MAX_SAFE_INTEGER,
        ...(q.service ? [q.service] : []),
        limit + 1,
      );
      return result(
        rows.slice(0, limit),
        rows.length > limit ? String(rows[limit - 1].id) : null,
      );
    },
  );
  route(
    "GET",
    "/v1/incidents/:id",
    "read",
    { querystring: queryJson, params: paramsJson },
    (request) => {
      const q = query(request),
        id = Number(paramSchema.parse(request.params).id);
      const row = store.one<Incident>(
        "SELECT * FROM incidents WHERE app=? AND environment=? AND id=?",
        q.app,
        q.environment,
        id,
      );
      if (!row) throw new MonitorError(404, "incident_not_found");
      return result({
        ...row,
        timeline: store.all(
          "SELECT at,code,actor,reason FROM incident_events WHERE incident=? ORDER BY id DESC LIMIT 100",
          id,
        ),
        alerts: store.all(
          "SELECT event,attempts,delivered,outcome FROM alerts WHERE incident=? ORDER BY id DESC LIMIT 20",
          id,
        ),
        externalAlertsConfigured: !!config.alertUrl,
      });
    },
  );
  route(
    "POST",
    "/v1/incidents/:id/acknowledge",
    "admin",
    {
      querystring: queryJson,
      params: paramsJson,
      body: z.toJSONSchema(
        z.object({ reason: z.string().min(10).max(240) }).strict(),
        { target: "draft-7" },
      ),
    },
    (request) => {
      const input = querySchema.parse(request.query),
        credential = auth(request, "admin");
      store.authorized(credential, input);
      const id = Number(paramSchema.parse(request.params).id);
      const row = store.one<Incident>(
        "SELECT * FROM incidents WHERE app=? AND environment=? AND id=?",
        input.app,
        input.environment,
        id,
      );
      if (!row) throw new MonitorError(404, "incident_not_found");
      const actor = verifyActor(
        config.actorKey,
        credential,
        "POST",
        request.url,
        request.body,
        request.headers,
      );
      store.transaction(() => {
        if (
          store.one("SELECT nonce FROM actor_nonces WHERE nonce=?", actor.nonce)
        )
          throw new MonitorError(409, "assertion_replayed");
        // The record keeps its first acknowledger, and an acknowledgment
        // never follows the resolution.
        if (row.resolved !== null)
          throw new MonitorError(409, "incident_resolved");
        if (row.acknowledged !== null)
          throw new MonitorError(409, "incident_acknowledged");
        store.run(
          "INSERT INTO actor_nonces VALUES(?,?)",
          actor.nonce,
          Date.now() + 120000,
        );
        store.run(
          "UPDATE incidents SET acknowledged=?,actor=? WHERE id=?",
          Date.now(),
          actor.actor,
          id,
        );
        store.run(
          "INSERT INTO incident_events(incident,at,code,actor,reason) VALUES(?,?,'acknowledged',?,?)",
          id,
          Date.now(),
          actor.actor,
          (request.body as { reason: string }).reason,
        );
        store.bump();
      });
      return result({ acknowledged: true });
    },
  );
  function traceQuery(request: FastifyRequest) {
    const { status, rootName, minDurationMs, spanKind, attributeKey, attributeValue, ...shared } =
      traceQuerySchema.parse(request.query);
    const q = query(request, shared);
    return {
      ...q,
      limit: Math.min(q.limit, 100),
      status, rootName, spanKind, attributeKey, attributeValue,
      minDurationMs: minDurationMs === undefined ? undefined : Number(minDurationMs),
    };
  }
  route(
    "GET",
    "/v1/traces",
    "read",
    { querystring: z.toJSONSchema(traceQuerySchema, { target: "draft-7" }) },
    async (request) => {
      const page = await traceRead(() => traceList(store, traceQuery(request)));
      return result(page.data, page.nextCursor);
    },
  );
  route(
    "GET",
    "/v1/service-map",
    "read",
    { querystring: z.toJSONSchema(traceQuerySchema, { target: "draft-7" }) },
    async (request) => result(await traceRead(() => serviceMap(store, traceQuery(request)))),
  );
  route(
    "GET",
    "/v1/traces/:id",
    "read",
    { querystring: queryJson, params: paramsJson },
    async (request) => {
      const q = query(request),
        id = paramSchema.parse(request.params).id;
      if (!/^[a-f0-9]{32}$/.test(id))
        throw new MonitorError(422, "invalid_trace_id");
      const trace = await traceRead(()=>traceDetail(store,q,id));
      if (!trace.spans.length && !trace.partial) throw new MonitorError(404, "trace_not_found");
      return result(trace);
    },
  );
  // The capacity report says where the history starts, if ClickHouse answers.
  const findHistoryStart = async (scope: Scope) => {
    if (history && !store.clickhouseUnavailable)
      await historyStart(store, scope).catch(() => undefined);
  };
  route("GET", "/v1/settings", "read", { querystring: queryJson }, async (request) => {
    const q = query(request);
    await findHistoryStart(q);
    return result({
      ...store.settings(q),
      externalAlertsConfigured: !!config.alertUrl,
    });
  });
  const capacityQuery = z.object({ app: code, environment: code }).strict();
  route(
    "GET",
    "/v1/capacity",
    "read",
    { querystring: z.toJSONSchema(capacityQuery, { target: "draft-7" }) },
    async (request) => {
      const scope = capacityQuery.parse(request.query);
      store.authorized(auth(request, "read"), scope);
      await findHistoryStart(scope);
      return result(storageCapacity(store, scope));
    },
  );
  route(
    "GET",
    "/v1/diagnostics",
    "read",
    { querystring: queryJson },
    (request) => {
      const q = query(request);
      if (!q.service)
        throw new MonitorError(422, "diagnostic_service_required");
      return result(diagnosticView(store, { ...q, service: q.service }));
    },
  );
  route(
    "PATCH",
    "/v1/diagnostics",
    "admin",
    { body: z.toJSONSchema(diagnosticMutationSchema, { target: "draft-7" }) },
    (request) => {
      const body = diagnosticMutationSchema.parse(request.body),
        credential = auth(request, "admin");
      managementScope(store, credential, body);
      const actor = verifyActor(
        config.actorKey,
        credential,
        "PATCH",
        "/v1/diagnostics",
        request.body,
        request.headers,
      );
      return result(changeDiagnostics(store, body, actor));
    },
  );
  route(
    "GET",
    "/v1/metric-definitions",
    "read",
    { querystring: queryJson },
    (request) => {
      const scope = query(request);
      return result({
        definitions: store.customDefinitions(scope, scope.service),
        bounds: {
          maxDefinitionsPerService: config.maxCustomDefinitions,
          maxDefinitionsPerApp: config.maxAppCustomDefinitions,
          maxSeriesPerMetric: config.maxCustomSeries,
          maxSamplesPerMinute: config.maxCustomSamplesPerMinute,
          maxDailyBytes: config.maxCustomDailyBytes,
          appReservedBytes: Math.floor(
            (config.softBytes * 0.7) / config.maxApps,
          ),
        },
      });
    },
  );
  route(
    "POST",
    "/v1/metric-definitions",
    "admin",
    { body: z.toJSONSchema(customMutationSchema, { target: "draft-7" }) },
    (request) => {
      const body = customMutationSchema.parse(request.body);
      const credential = auth(request, "admin");
      managementScope(store, credential, body.definition);
      const assertion = verifyActor(
        config.actorKey,
        credential,
        "POST",
        "/v1/metric-definitions",
        request.body,
        request.headers,
      );
      return result(
        store.changeCustomDefinition(body, assertion.actor, assertion.nonce),
      );
    },
  );
  route(
    "GET",
    "/v1/settings/audit",
    "read",
    { querystring: queryJson },
    (request) => {
      const q = query(request),
        limit = Math.min(q.limit, 100);
      const rows = store.all<{ id: number; before: string; after: string }>(
        "SELECT * FROM audit WHERE app=? AND environment=? AND id<? ORDER BY id DESC LIMIT ?",
        q.app,
        q.environment,
        q.cursor ?? Number.MAX_SAFE_INTEGER,
        limit + 1,
      );
      return result(
        rows.slice(0, limit).map((row) => ({
          ...row,
          before: JSON.parse(row.before),
          after: JSON.parse(row.after),
        })),
        rows.length > limit ? String(rows[limit - 1].id) : null,
      );
    },
  );
  route(
    "PATCH",
    "/v1/settings",
    "admin",
    { body: z.toJSONSchema(settingsMutationSchema, { target: "draft-7" }) },
    (request) => {
      const body = settingsMutationSchema.parse(request.body),
        credential = auth(request, "admin");
      store.authorized(credential, body);
      const assertion = verifyActor(
        config.actorKey,
        credential,
        "PATCH",
        "/v1/settings",
        request.body,
        request.headers,
      );
      return result(
        store.changeSettings(
          body,
          body.revision,
          body.policy,
          body.reason,
          assertion.actor,
          assertion.nonce,
        ),
      );
    },
  );

  route(
    "GET",
    "/v1/registrations",
    "read",
    { querystring: queryJson },
    (request) => result(registrationView(store, query(request))),
  );
  route(
    "GET",
    "/v1/credentials",
    "read",
    { querystring: queryJson },
    (request) => {
      const scope = query(request);
      return result(credentialMetadata(store, scope, scope.service));
    },
  );
  route(
    "POST",
    "/v1/registrations",
    "admin",
    { body: z.toJSONSchema(registrationMutationSchema, { target: "draft-7" }) },
    (request) => {
      const body = registrationMutationSchema.parse(request.body);
      const credential = auth(request, "admin");
      managementScope(store, credential, body);
      const actor = verifyActor(
        config.actorKey,
        credential,
        "POST",
        "/v1/registrations",
        request.body,
        request.headers,
      );
      return result(changeRegistration(store, credential, body, actor));
    },
  );
  route(
    "POST",
    "/v1/credentials",
    "admin",
    { body: z.toJSONSchema(credentialMutationSchema, { target: "draft-7" }) },
    (request) => {
      const body = credentialMutationSchema.parse(request.body);
      const credential = auth(request, "admin");
      managementScope(store, credential, body);
      const actor = verifyActor(
        config.actorKey,
        credential,
        "POST",
        "/v1/credentials",
        request.body,
        request.headers,
      );
      return result(changeCredential(store, credential, body, actor));
    },
  );

  function publish(event: string = "change") {
    const sequence = store.sequence();
    if (event === "change" && sequence === lastPublished) return;
    lastPublished = sequence;
    for (const client of clients) {
      try {
        const current = store.authenticate(client.authorization);
        if (current.spec.role !== "read" || !permits(current, client.scope))
          throw new Error();
      } catch {
        client.close();
        continue;
      }
      client.send(event, { sequence, at: Date.now(), clickhouse: store.clickhouseStatus });
    }
  }
  routes.push({
    method: "GET",
    path: "/v1/stream",
    role: "read",
    schema: { querystring: queryJson },
  });
  app.get(
    "/v1/stream",
    // A HEAD request would open a stream nobody reads.
    { exposeHeadRoute: false, schema: { querystring: queryJson } },
    async (request, reply) => {
      const q = query(request),
        credential = auth(request, "read");
      // The Console relays its users' streams over the installed reader
      // credential and caps them per user and per session itself, so its
      // signed streams are not held to the per-credential cap. Together they
      // may only fill `consoleStreamLimit`, leaving slots for direct readers.
      const relayed = consoleActors.has(request);
      if (
        clients.size >= config.maxSseClients ||
        (relayed
          ? [...clients].filter((c) => c.console).length >=
            consoleStreamLimit(config.maxSseClients)
          : [...clients].filter(
              (c) => !c.console && c.credential.id === credential.id,
            ).length >= 10)
      )
        throw new MonitorError(429, "stream_limit");
      // SSE has an explicit five-minute lifetime, bounded buffers and ongoing
      // authority checks. Its 15-second heartbeat cannot race the ordinary
      // 15-second idle-socket timer, especially during durable storage work.
      reply.raw.setTimeout(0);
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "private, no-cache, no-store, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      let closed = false;
      const client: Client = {
        credential,
        console: relayed,
        authorization: request.headers.authorization!,
        scope: q,
        send(event, value) {
          if (closed) return false;
          // Never retain a per-viewer event queue: latest snapshots reconcile dropped changes.
          if (reply.raw.writableLength > 16384) {
            client.close();
            return false;
          }
          reply.raw.write(
            `id: ${store.sequence()}\nevent: ${event}\ndata: ${JSON.stringify(value)}\n\n`,
          );
          return true;
        },
        close() {
          if (closed) return;
          closed = true;
          clients.delete(client);
          clearTimeout(rotation);
          reply.raw.end();
        },
      };
      const rotation = setTimeout(() => client.close(), 300000);
      rotation.unref();
      reply.raw.on("close", () => client.close());
      clients.add(client);
      client.send("snapshot", { sequence: store.sequence(), at: Date.now(), clickhouse: store.clickhouseStatus });
    },
  );
  if (process.env.HM_GATEWAY_SECRET) await registerGatewayControl(app,store);
  app.get("/healthz", async () => ({ status: stopped ? "stopping" : "alive" }));
  app.get("/readyz", async (_request, reply) => {
    const storage = store.storage();
    const unavailable =
      stopped ||
      storage.failure ||
      !gateway.ready() || history?.ready() === false ||
      storage.pressure === "hard" ||
      // Outages would go unnoticed; far above one slow maintenance pass.
      (options.timers !== false && performance.now() - lastEvaluated > 120000);
    if (unavailable) reply.code(503);
    return { status: unavailable ? "unavailable" : "ready" };
  });
  const openapi = () => {
    const paths: Record<string, unknown> = {};
    for (const route of routes) {
      const schema = route.schema;
      const path = route.path.replace(/:([a-zA-Z]+)/g, "{$1}");
      const parameters: unknown[] = [];
      for (const [location, field] of [
        ["query", "querystring"],
        ["path", "params"],
      ] as const) {
        const object = schema[field] as
          | { properties?: Record<string, unknown>; required?: string[] }
          | undefined;
        for (const [name, value] of Object.entries(object?.properties ?? {}))
          parameters.push({
            name,
            in: location,
            required: object?.required?.includes(name) ?? false,
            schema: value,
          });
      }
      paths[path] = {
        ...((paths[path] as object) ?? {}),
        [route.method.toLowerCase()]: {
          operationId:
            route.method.toLowerCase() +
            route.path.replace(/[^a-zA-Z0-9]/g, "_"),
          security: [{ bearerAuth: [] }],
          "x-credential-role": route.role,
          parameters,
          ...(schema.body
            ? {
                requestBody: {
                  required: true,
                  content: { "application/json": { schema: schema.body } },
                },
              }
            : {}),
          responses:
            route.path === "/v1/stream"
              ? {
                  "200": {
                    description:
                      "SSE snapshot/change/heartbeat events; refetch scoped snapshot on reconnect",
                    content: {
                      "text/event-stream": { schema: { type: "string" } },
                    },
                  },
                }
              : Object.fromEntries(
                  Object.entries(
                    schema.response as Record<string, unknown>,
                  ).map(([status, response]) => [
                    status,
                    {
                      description:
                        status === "200"
                          ? "Authorized bounded result"
                          : "Safe error code",
                      content: { "application/json": { schema: response } },
                    },
                  ]),
                ),
        },
      };
    }
    paths["/v1/traces"] = {
      ...((paths["/v1/traces"] as object) ?? {}),
      post: otlpOperation,
    };
    paths["/healthz"] = {
      get: {
        security: [],
        responses: { "200": { description: "Process liveness" } },
      },
    };
    paths["/readyz"] = {
      get: {
        security: [],
        responses: {
          "200": { description: "Storage ready and health evaluation running" },
          "503": { description: "Collector unavailable" },
        },
      },
    };
    return {
      openapi: "3.1.0",
      info: { title: "PulseRill", version: "2.0.0" },
      components: {
        securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
      },
      paths,
    };
  };
  route("GET", "/v1/openapi", "read", {}, () => result(openapi()));
  const timers: ReturnType<typeof setInterval>[] = [];
  if (options.timers !== false) {
    const guarded = (fn: () => unknown) => {
      try {
        fn();
      } catch {
        if (Date.now() - lastWarning >= 60000) {
          lastWarning = Date.now();
          app.log.warn({ code: "collector_maintenance_failed" });
        }
      }
    };
    let evaluating = false;
    const evaluate = async () => {
      if (evaluating) return;
      evaluating = true;
      try {
        await refreshTraceHealth(store);
        if (stopped) return;
        sampleRuntime();
        evaluateHealth(store);
        lastEvaluated = performance.now();
        publish("heartbeat");
      } catch {
        if (!stopped) app.log.warn({code:"health_evaluation_failed"});
      } finally { evaluating = false; }
    };
    timers.push(
      setInterval(
        () =>
          guarded(() => {
            expireDiagnostics(store);
            backfillMetricStorage(store);
            publish();
          }),
        1000,
      ),
    );
    timers.push(
      setInterval(()=>void evaluate(),15000),
    );
    // Counted in ticks: after the clock is turned back, a deadline on it would
    // not come until the old time returned.
    let maintenanceWait = 0,
      idlePasses = 0,
      changes: number | undefined;
    const totalChanges = () =>
      store.one<{ changes: number }>("SELECT total_changes() AS changes")!
        .changes;
    timers.push(
      setInterval(
        () =>
          guarded(() => {
            if (maintenanceWait-- > 0) return;
            // Nothing was written since a pass that found nothing to do, so
            // another would only write and flush its own marker. What expires
            // with time alone waits for the ninth, within ten seconds.
            if (idlePasses < 8 && totalChanges() === changes) {
              idlePasses++;
              maintenanceWait = 10;
              return;
            }
            idlePasses = 0;
            changes = undefined;
            const { pending, pressure, deletedRows } = store.cleanup();
            // Just over a second, or, with work pending, one tick without a pass,
            // so that slow passes do not run back to back.
            maintenanceWait = pending ? 1 : 10;
            if (!pending && !pressure && !deletedRows) changes = totalChanges();
          }),
        100,
      ),
    );
    for (const timer of timers) timer.unref();
  }
  app.addHook("preClose", async () => {
    stopped = true;
    loopDelay.disable();
    for (const timer of timers) clearInterval(timer);
    for (const client of clients) client.close();
  });
  app.addHook("onClose", async () => {try {await history?.close(); await gateway.close();} finally { store.close(); }});
  try {
    if (options.mountConsole) await options.mountConsole(app, store);
    await app.ready();
  } catch (error) {
    // Setup owns these resources even when no runtime is returned to its caller.
    await app.close();
    throw error;
  }
  return {
    app,
    store,
    openapi,
    publish,
    evaluate: (now?: number) => evaluateHealth(store, now),
    close: () => app.close(),
  };
}
