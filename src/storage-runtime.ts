import Fastify, {
  LogController,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  Agent,
  maxHeaderSize,
  request as httpRequest,
  type ClientRequest,
} from "node:http";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { EventEmitter } from "node:events";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { configuration, type Configuration } from "./config.js";
import type { StorageWorkerOptions } from "./storage-worker.js";
import type { StartupWork } from "./store.js";
import { frontLogger, listenQuietly } from "./log.js";
import { isOtlpExport, otlpFailure } from "./otlp-wire.js";

type Work = {
  id: string;
  request: FastifyRequest;
  reply: FastifyReply;
  payload: Buffer;
  bytes: number;
  /** The caller's address: its socket no longer has one once it is closed. */
  ip: string;
  state: "queued" | "running" | "settled";
  detached: boolean;
  responseStarted?: boolean;
  /** An OTLP export (POST /v1/traces). */
  otlp: boolean;
  /** An OTLP export or a native trace packet; see limits.traceWrites. */
  traceWrite: boolean;
  readPool?: "traces" | "history";
  /** A console password check; see limits.auth. */
  auth: boolean;
  timer: ReturnType<typeof setTimeout>;
  upstream?: ClientRequest;
};
/**
 * Console routes that check or hash a password. The check runs on the
 * libuv thread pool and can wait up to 10 s in the console's password pool,
 * so these never hold the storage slots that ingest and reads share (#204).
 * Their body limit is the console's own (64 KiB).
 */
const authRoutes = [
  ["POST", "/console/auth/login"],
  ["POST", "/console/auth/permanent-password"],
  ["POST", "/console/auth/password"],
  ["POST", "/console/auth/users"],
  ["PATCH", "/console/auth/users/:id"],
] as const;
const hopHeaders = new Set([
  "connection",
  // Answered by the public listener; the private one would refuse an unknown
  // expectation itself (417).
  "expect",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** By the matched route: the URL can spell the same path in other ways. */
const isExport = (request: FastifyRequest) =>
  isOtlpExport(request.method, request.routeOptions.url ?? request.url);

/** The path as the storage owner's router reads it: decoded, without the query. */
function routedPath(request: FastifyRequest) {
  const path = request.url.split(/[?#]/, 1)[0];
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

type StartupPhase = "initializing" | "migrating" | "checking";
type StartupLog = (fields: object, message: string) => void;
/** Fixed budget for ordinary storage initialisation, and the heartbeat period
 * of longer startup work. */
export const startupLimits = Object.freeze({
  initMs: 10000,
  heartbeatMs: 15000,
});
const seconds = (ms: number) => Math.round(ms / 100) / 10;

/**
 * Resolves with the storage worker's port once it is ready. Initialisation
 * has a fixed budget (initMs). A schema migration, or the integrity check
 * after an unclean shutdown, can take minutes on a large database; the worker
 * reports each as it begins, and their time counts against their own bound
 * instead (workMs, HM_STORAGE_STARTUP_TIMEOUT_S), so a hung worker still
 * fails. While they run, a heartbeat is logged.
 */
export function awaitStorageStartup(
  worker: EventEmitter,
  limits: { initMs: number; workMs: number; heartbeatMs: number },
  report: {
    log: { info: StartupLog; error: StartupLog };
    phase: (phase: StartupPhase) => void;
    progress: () => Record<string, number>;
  },
) {
  return new Promise<number>((accept, reject) => {
    let work: Exclude<StartupWork, { phase: "done" }> | undefined,
      since = Date.now(),
      initSpent = 0,
      workSpent = 0,
      timer: ReturnType<typeof setTimeout> | undefined,
      heartbeat: ReturnType<typeof setInterval> | undefined;
    const elapsed = () => Date.now() - since;
    const name = () =>
      work?.phase === "migrating"
        ? `schema migration ${work.from} -> ${work.to}`
        : work?.phase === "copying"
          ? `copy of the database before schema migration ${work.from} -> ${work.to}`
        : work?.phase === "history" ? "ClickHouse bootstrap and SDK history import" : "integrity check";
    // Each history page can be replayed after a crash.
    const undone = () =>
      work?.phase === "migrating"
        ? "the step in progress was rolled back; finished steps are kept and the next start continues"
        : work?.phase === "history" ? "the next start resumes the import" : "the database is unchanged";
    const workTimeout = () => {
      report.log.error(
        { event: "storage_startup_work_timeout", phase: work?.phase },
        `${name()} did not finish within HM_STORAGE_STARTUP_TIMEOUT_S (${seconds(limits.workMs)} s); it was stopped and ${undone()}. Raise the limit for a very large database on a slow disk`,
      );
      fail(Error("storage_startup_timeout"));
    };
    // Closes the accounting of the current phase and starts the next one.
    const enter = (next: typeof work) => {
      const spent = elapsed();
      if (!work) initSpent += spent;
      else {
        workSpent += spent;
        report.log.info(
          {
            event: "storage_startup_work_done",
            phase: work.phase,
            durationS: seconds(spent),
          },
          `${name()} finished in ${seconds(spent)} s`,
        );
      }
      work = next;
      since = Date.now();
      // /readyz reports the copy as part of the migration it belongs to.
      report.phase(
        work?.phase === "copying" || work?.phase === "history" ? "migrating" : (work?.phase ?? "initializing"),
      );
      clearTimeout(timer);
      clearInterval(heartbeat);
      heartbeat = undefined;
      if (!work) {
        timer = setTimeout(
          () => fail(Error("storage_startup_timeout")),
          Math.max(0, limits.initMs - initSpent),
        );
        return;
      }
      timer = setTimeout(workTimeout, Math.max(0, limits.workMs - workSpent));
      heartbeat = setInterval(
        () =>
          report.log.info(
            {
              event: "storage_startup_work_progress",
              phase: work?.phase,
              elapsedS: seconds(elapsed()),
              ...report.progress(),
            },
            `${name()} still running (${seconds(elapsed())} s)`,
          ),
        limits.heartbeatMs,
      );
      report.log.info(
        {
          event: "storage_startup_work",
          ...work,
          limitS: seconds(limits.workMs - workSpent),
          ...report.progress(),
        },
        work.phase === "migrating"
          ? `migrating schema ${work.from} -> ${work.to}; this can take a few minutes on a large database`
          : work.phase === "copying"
            ? `copying the database before migrating schema ${work.from} -> ${work.to}; this can take a few minutes on a large database`
          : work.phase === "history" ? "Preparing ClickHouse tables and resuming SDK history import"
          : "checking database integrity after an unclean shutdown; this can take a few minutes on a large database",
      );
    };
    const message = (message: {
      ready?: boolean;
      port?: number;
      startup?: StartupWork;
    }) => {
      if (message.startup)
        enter(message.startup.phase === "done" ? undefined : message.startup);
      else if (message.ready && message.port) {
        finish();
        accept(message.port);
      }
    };
    const error = (cause?: unknown) => {
      if (work)
        report.log.error(
          { event: "storage_startup_work_failed", phase: work.phase },
          `${name()} failed after ${seconds(elapsed())} s; ${undone()}`,
        );
      fail(Object.assign(Error("storage_startup_failed"), { cause }));
    };
    const fail = (reason: Error) => {
      finish();
      reject(reason);
    };
    const finish = () => {
      clearTimeout(timer);
      clearInterval(heartbeat);
      worker.off("message", message);
      worker.off("error", error);
      worker.off("exit", error);
    };
    worker.on("message", message);
    worker.once("error", error);
    worker.once("exit", error);
    timer = setTimeout(
      () => fail(Error("storage_startup_timeout")),
      limits.initMs,
    );
  });
}

/**
 * Public network loop, finite admission, and exactly one storage-owning worker.
 * With `listen`, the public listener opens before storage is ready: /healthz
 * answers 200 "starting" and /readyz 503 with the startup phase until it is,
 * and every other request gets 503 storage_starting.
 */
export async function createStorageRuntime(
  options: {
    config?: Configuration;
    timers?: boolean;
    background?: boolean;
    logger?: boolean;
    mount?: StorageWorkerOptions["mount"];
    listen?: { host: string; port: number };
  } = {},
) {
  const config = options.config ?? configuration();
  const secret = randomBytes(32).toString("hex");
  const source = import.meta.url.endsWith(".ts");
  const worker = new Worker(
    new URL(
      source ? "./storage-worker.ts" : "./storage-worker.js",
      import.meta.url,
    ),
    {
      workerData: { ...options, config, secret } satisfies StorageWorkerOptions,
      // Large packets would grow the space for new objects to more than 100 MB
      // that then stay in use. Kept small, it costs about a tenth more CPU.
      // The rest of the heap keeps the limit Node gives it.
      resourceLimits: { maxYoungGenerationSizeMb: 6 },
      // Not the --import and --require options of the main thread. The header
      // limit is the public listener's doubled, so whatever that accepts plus
      // the headers added in dispatch() fits the private listener too.
      execArgv: [
        `--max-http-header-size=${2 * maxHeaderSize}`,
        ...(source ? ["--import", "tsx"] : []),
      ],
    },
  );
  const app = Fastify({
    logger: options.logger ? frontLogger : false,
    logController: new LogController({ disableRequestLogging: true }),
    // The public listener resolves the client once; the worker trusts only this
    // front and receives the result as its single X-Forwarded-For value.
    trustProxy: config.trustedProxies.length
      ? [...config.trustedProxies]
      : false,
    bodyLimit: config.bodyBytes,
    requestTimeout: 10000,
    connectionTimeout: 15000,
    // Node allows 60 s for the headers and looks for requests past either
    // deadline only every 30 s unless told otherwise.
    http: { headersTimeout: 10000, connectionsCheckingInterval: 2000 },
    forceCloseConnections: true,
  });
  app.server.maxConnections = config.maxConnections;
  // Every public answer passes here, the front's own refusals too.
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
  });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) =>
    done(null, body),
  );
  const limits = Object.freeze({
    // Room for every process of a large installation to send at once, as they
    // do after a restart or an outage; `bytes` is what bounds their memory.
    requests: 128,
    bytes: 8 * 1024 ** 2,
    // All request bodies still arriving; nobody checked their senders yet. The
    // first part of each is free, so small packets never wait on large ones;
    // HM_MAX_CONNECTIONS bounds those parts.
    uploadBytes: 16 * 1024 ** 2,
    uploadFreeBytes: 65536,
    active: 8,
    // Answers their callers are still reading. They hold no slot, but the
    // storage owner keeps each whole until its last byte is sent. Past this
    // size in all, the oldest is cut off. The part of one that counts is
    // limited, so eight of any size can be read at once with others beside.
    unreadBytes: 128 * 1024 ** 2,
    unreadAnswerBytes: 12 * 1024 ** 2,
    // Running OTLP exports and native trace packets. They spend their time
    // waiting for ClickHouse to confirm a shared insert, not in the storage
    // owner, so they hold none of its slots or queue places. As many as the
    // ingest worker takes; `traceBytes` bounds their inflated bodies.
    traceWrites: 64,
    traceBytes: 64 * 1024 ** 2,
    queueMs: 250,
    // Ingest waits longer for its slot. A sender that is refused pauses for
    // seconds, so a burst is better stored a little late than sent again. The
    // SDK gives up on an answer after 2 s.
    ingestQueueMs: 1500,
    requestMs: 5000,
    // Console password checks (authRoutes) in the storage owner at once.
    // They take no storage slot and never queue here: the console's password
    // pool queues them fairly per client network, and a check past this
    // bound gets 503 auth_busy at once. Their deadline covers the pool's
    // 10 s wait and one derivation, inside the 15 s connection timeout.
    auth: 128,
    authRequestMs: 12000,
    // Stopping: running requests get this long to finish, then the storage
    // owner this long to close. Together they fit the 9 s after which the
    // process exits anyway, inside the 10 s `docker stop` waits by default.
    drainMs: 5000,
    closeMs: 3500,
  });
  const agent = new Agent({
    keepAlive: true,
    // Only this side retires idle sockets. The storage owner's server never
    // closes one: after a stall it could close a socket this side has just
    // written a request to. That reset cannot be told apart from a lost owner
    // channel and fails the whole runtime closed.
    timeout: 3000,
    // No maxSockets: a stream, running request, password check or unread
    // answer never waits for a socket another kind holds. Each kind has its
    // own limit; for unread answers it is their size (unreadBytes).
    maxFreeSockets: 8,
  });
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let busyStart = worker.performance.eventLoopUtilization();
  /** How busy the storage worker was since the previous call, in percent. */
  const storageBusyPercent = () => {
    const now = worker.performance.eventLoopUtilization();
    const { utilization } = worker.performance.eventLoopUtilization(now, busyStart);
    busyStart = now;
    return utilization * 100;
  };
  const work = new Map<string, Work>();
  /** Started requests, open streams aside, whose caller does not have the whole answer yet. */
  const answering = new Set<Work>();
  /** The sizes of answers their callers are still reading, oldest first. */
  const unread = new Map<Work, number>();
  const queues: Work[][] = [[], [], []];
  const controls = new Map<
    string,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const activeReads = { traces: 0, history: 0 };
  let nextId = 0,
    queuedBytes = 0,
    unreadBytes = 0,
    uploading = 0,
    active = 0,
    traceWrites = 0,
    /** Trace writes queued or running, and their bytes. */
    traceHeld = 0,
    traceBytes = 0,
    authActive = 0,
    nextClass = 0;
  let backendPort = 0,
    stopping = false,
    failed = false;
  let rejected = 0,
    unknown = 0,
    queuePeak = 0,
    retainedQueuePeak = 0,
    bytePeak = 0,
    traceWritePeak = 0,
    authPeak = 0;
  /** A refusal by the front: OTLP exports get a google.rpc.Status. */
  const refuse = (
    request: FastifyRequest,
    reply: FastifyReply,
    statusCode: number,
    code: string,
  ) => {
    reply.header("Cache-Control", "no-store");
    // Ingest is always safe to send again; so is a refused trace search.
    if (statusCode === 503 && !reply.hasHeader("Retry-After") &&
        (isExport(request) || routedPath(request).startsWith("/v1/ingest/") || code === "trace_busy"))
      reply.header("Retry-After","1");
    if (!isExport(request))
      return reply.code(statusCode).send({ error: code });
    const failure = otlpFailure(request.headers["content-type"], statusCode, code);
    return reply.code(statusCode).headers(failure.headers).send(failure.body);
  };
  const uploadsFull = Object.assign(Error("storage_capacity"), { statusCode: 503 });
  // Requests the front itself refuses, such as a body over its limit.
  app.setErrorHandler((error, request, reply) => {
    if (error === uploadsFull) {
      rejected++;
      reply.header("Retry-After", "1");
      return refuse(request, reply, 503, "storage_capacity");
    }
    const statusCode = (error as { statusCode?: number }).statusCode ?? 503;
    const client = statusCode >= 400 && statusCode < 500;
    refuse(
      request,
      reply,
      client ? statusCode : 503,
      statusCode === 413 ? "body_limit" : client ? "invalid_request" : "storage_unavailable",
    );
  });
  /** Refuses a body past its free part, by when it got there: oldest first. */
  const uploads = new Set<() => void>();
  app.addHook("preParsing", (_request, reply, payload, done) => {
    let received = 0,
      held = 0;
    // Fastify's body reader listens for errors exactly while it keeps a body:
    // not for a GET request, nor once it has refused the body itself (413).
    const kept = () => payload.listenerCount("error") > 0;
    const release = () => {
      payload.off("data", count);
      uploads.delete(refuseUpload);
      uploading -= held;
      held = 0;
    };
    const refuseUpload = () => {
      release();
      // The reader drops what it has and answers with this error.
      if (kept()) payload.emit("error", uploadsFull);
    };
    const count = (chunk: Buffer) => {
      if (!kept()) return release();
      received += chunk.length;
      if (received <= limits.uploadFreeBytes) return;
      uploading += received - limits.uploadFreeBytes - held;
      held = received - limits.uploadFreeBytes;
      uploads.add(refuseUpload);
      // The oldest go first, and never this one, which just made progress: a
      // few stalled uploads cannot keep the others out.
      for (const refuseOldest of uploads) {
        if (uploading <= limits.uploadBytes) break;
        if (refuseOldest !== refuseUpload) refuseOldest();
      }
    };
    payload.on("data", count);
    payload.once("end", release);
    // Not the request's own close: once answered, an unfinished one has none.
    reply.raw.once("close", release);
    done(null, payload);
  });
  // Fastify closes the connection after refusing a body it has not read whole.
  // Closing while a reverse proxy still sends that body resets its connection,
  // and the proxy may answer its client 502, which exporters retry, instead of
  // this 413 or 503. So read and discard the rest first, but only for five
  // seconds and 8 MiB (twice the largest body the proxy passes on), then close.
  app.addHook("onSend", async (request, reply) => {
    if (reply.statusCode !== 413 && reply.statusCode !== 503) return;
    const { raw } = request;
    if (raw.complete || raw.destroyed) return;
    reply.removeHeader("connection");
    const close = () => raw.socket.destroy();
    const timer = setTimeout(close, 5000).unref();
    let discarded = 0;
    raw.on("data", (chunk: Buffer) => {
      discarded += chunk.length;
      if (discarded > 8 * 1024 ** 2) close();
    });
    raw.once("close", () => clearTimeout(timer));
    raw.resume();
  });
  const respond = (item: Work, code: string) => {
    if (!item.reply.sent && !item.reply.raw.destroyed)
      refuse(item.request, item.reply, 503, code);
    item.detached = true;
  };
  function settle(item: Work) {
    if (item.state === "settled") return;
    clearTimeout(item.timer);
    if (item.state === "queued") {
      // Deadlines/caller cancellation must unlink the backing entry immediately.
      // A stalled owner can hold all active slots, so pump() may not run for an
      // arbitrarily long time even while new requests arrive and expire.
      for (const queue of queues) {
        const index = queue.indexOf(item);
        if (index >= 0) {
          queue.splice(index, 1);
          break;
        }
      }
    }
    if (item.state === "running" && item.auth) authActive--;
    else if (item.state === "running" && item.readPool) activeReads[item.readPool]--;
    else if (item.state === "running" && item.traceWrite) traceWrites--;
    else if (item.state === "running") active--;
    item.state = "settled";
    work.delete(item.id);
    if (item.traceWrite) {
      traceHeld--;
      traceBytes -= item.bytes;
    } else queuedBytes -= item.bytes;
    pump();
  }
  /** Takes an answer off the unread ones: its caller has it, or never will. */
  function forget(item: Work) {
    unreadBytes -= unread.get(item) ?? 0;
    unread.delete(item);
  }
  // Requests a caller sends without waiting (pipelining) are answered in turn.
  // When the connection is lost, Node before 24.16 closes only the answer being
  // sent; the ones behind it would keep what they hold for good.
  app.server.on("connection", (socket) =>
    socket.once("close", () => {
      for (const { request, reply } of new Set([...work.values(), ...answering]))
        if (request.raw.socket === socket && !reply.raw.socket && !reply.raw.destroyed)
          reply.raw.destroy().emit("close");
    }),
  );
  /** Ends all work whose storage owner is gone or no longer waited for. */
  function abandon() {
    for (const item of [...work.values()]) {
      respond(
        item,
        item.state === "running" && item.request.method !== "GET"
          ? "storage_outcome_unknown"
          : "storage_unavailable",
      );
      settle(item);
    }
    for (const value of controls.values()) {
      clearTimeout(value.timer);
      value.reject(Error("storage_unavailable"));
    }
    controls.clear();
  }
  function fatal(reason: string) {
    if (failed || stopping) return;
    failed = true;
    abandon();
    // Never replace a worker inside this PID: the persisted owner is this process.
    // A supervisor must restart the whole service after a worker failure.
    app.server.emit("storageFailure", reason);
  }
  worker.on("error", () => fatal("worker_error"));
  worker.on("exit", () => {
    if (stopping) failed = true;
    else fatal("worker_exit");
  });
  worker.on("message", (message) => {
    if (message.settled) {
      const item = work.get(message.settled);
      if (item) settle(item);
    }
    if (message.id) {
      const pending = controls.get(message.id);
      if (!pending) return;
      controls.delete(message.id);
      clearTimeout(pending.timer);
      message.error
        ? pending.reject(Error(message.error))
        : pending.resolve(message.result);
    }
  });
  let phase: StartupPhase = "initializing";
  const fileBytes = (suffix: string) => {
    const path = join(config.dataDir, "monitor.sqlite" + suffix);
    return existsSync(path) ? statSync(path).size : 0;
  };
  const startup = awaitStorageStartup(
    worker,
    { ...startupLimits, workMs: config.storageStartupTimeoutS * 1000 },
    {
      log: app.log,
      phase: (next) => (phase = next),
      // Migration writes reach the WAL as it runs: its growth is the progress.
      progress: () => ({ databaseBytes: fileBytes(""), walBytes: fileBytes("-wal") }),
    },
  );
  // Observed below; a failure while the listener opens must not go unhandled.
  startup.catch(() => {});
  function pump() {
    while (!failed && !stopping) {
      let item: Work | undefined;
      for (let visited = 0; visited < queues.length; visited++) {
        const queue = queues[nextClass];
        nextClass = (nextClass + 1) % queues.length;
        while (queue.length && queue[0].state !== "queued") queue.shift();
        // The first queued request of the class that may start now.
        const index = queue.findIndex(
          (queued) =>
            queued.state === "queued" &&
            (queued.traceWrite ? traceWrites < limits.traceWrites : active < limits.active),
        );
        if (index >= 0) {
          item = queue.splice(index, 1)[0];
          break;
        }
      }
      if (!item) return;
      start(item);
    }
  }
  /** Dispatches a request, or refuses one that cannot be sent at all. */
  function start(item: Work) {
    try {
      dispatch(item);
    } catch {
      respond(item, "storage_not_started");
      settle(item);
    }
  }
  function dispatch(item: Work) {
    item.state = "running";
    answering.add(item);
    item.reply.raw.once("close", () => answering.delete(item));
    if (item.auth) authPeak = Math.max(authPeak, ++authActive);
    else if (item.readPool) activeReads[item.readPool]++;
    else if (item.traceWrite) traceWritePeak = Math.max(traceWritePeak, ++traceWrites);
    else active++;
    const requestMs = item.auth ? limits.authRequestMs : limits.requestMs;
    clearTimeout(item.timer);
    item.timer = setTimeout(() => {
      unknown += Number(
        item.request.method !== "GET" && item.request.method !== "HEAD",
      );
      respond(
        item,
        item.request.method === "GET" || item.request.method === "HEAD"
          ? "storage_timeout"
          : "storage_outcome_unknown",
      );
      // Retain the permit and immutable request until the worker settles it.
      // Closing the caller's response cannot cancel or roll back a SQLite call.
    }, requestMs);
    const headers = { ...item.request.headers };
    for (const name of Object.keys(headers))
      if (
        hopHeaders.has(name) ||
        name.startsWith("x-pulserill-") ||
        name.startsWith("x-forwarded-")
      )
        delete headers[name];
    headers["x-pulserill-transport"] = secret;
    headers["x-pulserill-request"] = item.id;
    headers["x-pulserill-deadline"] = String(Date.now() + requestMs);
    headers["x-forwarded-for"] = item.ip;
    headers["content-length"] = String(item.payload.byteLength);
    const upstream = (item.upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: backendPort,
        path: item.request.raw.url,
        method: item.request.method,
        headers,
        agent,
      },
      (response) => {
        item.responseStarted = true;
        clearTimeout(item.timer);
        // The owner answers when its storage work is done, so the permit goes
        // back now: a caller may take minutes to read a large answer.
        settle(item);
        const stream =
          response.statusCode === 200 &&
          response.headers["content-type"]?.startsWith("text/event-stream");
        // A stream has caps of its own, and stopping does not wait for it.
        if (stream) answering.delete(item);
        else {
          const bytes = Math.min(
            Number(response.headers["content-length"] ?? 0),
            limits.unreadAnswerBytes,
          );
          unread.set(item, bytes);
          unreadBytes += bytes;
          response.once("close", () => forget(item));
          for (const oldest of unread.keys()) {
            if (unreadBytes <= limits.unreadBytes || oldest === item) break;
            forget(oldest);
            // The whole connection: the answer may still wait behind another.
            oldest.request.raw.socket.destroy();
          }
        }
        if (item.detached || item.reply.raw.destroyed) {
          // The caller is gone. A stream would never end by itself.
          if (stream) response.destroy();
          else response.resume();
          return;
        }
        if (stream) {
          item.reply.raw.setTimeout(0);
          response.setTimeout(0);
          // The network owner enforces a lifetime even if the storage owner is
          // stalled. Existing shorter Console rotation and revalidation remain.
          const lifetime = setTimeout(
            () => {
              response.destroy();
              item.reply.raw.destroy();
            },
            item.request.url.split("?")[0] === "/console/stream"
              ? 295000
              : 300000,
          );
          lifetime.unref();
          response.once("close", () => clearTimeout(lifetime));
        }
        item.reply.code(response.statusCode ?? 502);
        for (const [name, value] of Object.entries(response.headers))
          if (
            value !== undefined &&
            !hopHeaders.has(name) &&
            !name.startsWith("x-pulserill-")
          )
            item.reply.header(name, value);
        item.reply.raw.once("close", () => response.destroy());
        item.reply.send(response);
      },
    ));
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      if (item.responseStarted) return;
      respond(
        item,
        item.request.method === "GET" || item.request.method === "HEAD"
          ? "storage_unavailable"
          : "storage_outcome_unknown",
      );
      // Settled: the owner is done with this request, only its answer is lost.
      if (item.state === "settled" || stopping) return;
      // Losing the private owner channel before response headers leaves its
      // execution state unknown. Fail the entire runtime closed; never enqueue
      // replacement work or wait indefinitely for a worker exit notification.
      // Whole-process restart resolves ownership; receipts resolve lost ACKs.
      fatal(
        "upstream_" +
          (/^[A-Z_]{1,32}$/.test(error.code ?? "") ? error.code : "error"),
      );
    });
    upstream.end(item.payload);
  }
  app.get("/healthz", async (_request, reply) =>
    failed || stopping
      ? reply.code(503).send({ status: "unavailable" })
      : { status: backendPort ? "alive" : "starting" },
  );
  const forward = async (
    request: FastifyRequest,
    reply: FastifyReply,
    auth = false,
  ) => {
    const { ip } = request;
    // The caller reset its connection: nobody is left to answer.
    if (!ip || reply.raw.destroyed) return reply.hijack();
    if (failed || stopping)
      return refuse(request, reply, 503, "storage_unavailable");
    if (!backendPort) {
      reply.header("Retry-After", "5");
      return refuse(request, reply, 503, "storage_starting");
    }
    const payload = Buffer.isBuffer(request.body)
      ? request.body
      : Buffer.alloc(0);
    if (auth && authActive >= limits.auth) {
      rejected++;
      reply.header("Retry-After", "1");
      return refuse(request, reply, 503, "auth_busy");
    }
    // A password check's memory is bounded by limits.auth and its 64 KiB
    // body limit, so it takes nothing from the shared budgets below.
    const traceWrite = isExport(request) || request.routeOptions.url === "/v1/ingest/traces";
    // A gzip body ends with its inflated size, and inflation stops at the limit.
    const inflated = traceWrite && payload.byteLength > 18 &&
        request.headers["content-encoding"]?.trim().toLowerCase() === "gzip"
      ? Math.min(payload.readUInt32LE(payload.byteLength - 4), config.otlpDecodedBytes)
      : 0;
    const bytes = auth
      ? 0
      : Math.max(payload.byteLength, inflated) +
        Buffer.byteLength(JSON.stringify(request.headers)) +
        1024;
    if (
      !auth &&
      (traceWrite
        ? traceHeld >= limits.requests || traceBytes + bytes > limits.traceBytes
        : work.size - authActive - traceHeld >= limits.requests ||
          queuedBytes + bytes > limits.bytes)
    ) {
      rejected++;
      if (isExport(request))
        return refuse(request, reply, 503, "storage_capacity");
      return reply
        .code(503)
        .header("Retry-After", "1")
        .send({ error: "storage_capacity" });
    }
    // Keep history fan-out (five parallel charts in Performance) independent
    // of trace detail, password checks and ordinary storage transactions.
    const resource = request.method === "GET" || request.method === "HEAD"
      ? /^\/(?:v1|console\/api)\/(traces|service-map|metrics|events)(?:\/|$)/.exec(routedPath(request))?.[1]
      : undefined;
    const readPool = !resource ? undefined :
      resource === "traces" || resource === "service-map" ? "traces" : "history";
    // One page asks for several charts at once: wait for a slot for a moment.
    const full = () => readPool && activeReads[readPool] >= (readPool === "traces" ? 4 : 12);
    for (const until = performance.now() + 2000; full() && performance.now() < until; ) await pause(25);
    if (reply.raw.destroyed) return reply.hijack();
    if (failed || stopping) return refuse(request, reply, 503, "storage_unavailable");
    if (full()) return refuse(request, reply, 503, "trace_busy");
    const item = {
      readPool,
      id: String(++nextId),
      request,
      reply,
      payload,
      bytes,
      ip,
      state: "queued",
      detached: false,
      otlp: isExport(request),
      traceWrite,
      auth,
    } as Work;
    if (auth || readPool) {
      queuedBytes += bytes;
      work.set(item.id, item);
      reply.raw.once("close", () => {
        item.detached = true;
      });
      start(item);
      return reply;
    }
    // OTLP exports are ingest: they share the ingest class with native
    // packets instead of competing with management writes.
    const ingest = routedPath(request).startsWith("/v1/ingest/") || traceWrite;
    item.timer = setTimeout(() => {
      if (item.state !== "queued") return;
      rejected++;
      // An export still queued here waits behind a busy storage owner: the
      // same answer as a full queue (503 storage_capacity, Retry-After 1),
      // so exporters retry. Other routes keep their documented code.
      respond(item, item.otlp ? "storage_capacity" : "storage_not_started");
      settle(item);
    }, ingest ? limits.ingestQueueMs : limits.queueMs);
    work.set(item.id, item);
    if (traceWrite) {
      traceHeld++;
      traceBytes += bytes;
    } else queuedBytes += bytes;
    queuePeak = Math.max(queuePeak, work.size - authActive - traceHeld);
    bytePeak = Math.max(bytePeak, queuedBytes);
    queues[ingest ? 0 : request.method === "GET" ? 1 : 2].push(item);
    retainedQueuePeak = Math.max(
      retainedQueuePeak,
      queues.reduce((sum, queue) => sum + queue.length, 0),
    );
    reply.raw.once("close", () => {
      item.detached = true;
      if (item.state === "queued") settle(item);
    });
    pump();
    return reply;
  };
  // Trace packets (protocol v2: up to 1000 spans) get their own body limit;
  // every other route keeps the generic one.
  app.post(
    "/v1/ingest/traces",
    { bodyLimit: config.traceBodyBytes },
    forward,
  );
  // OTLP/HTTP trace export: the OTLP body limit (see config.otlpDecodedBytes),
  // and its own failures (a body over the limit is refused here, before the
  // storage owner).
  app.post(
    "/v1/traces",
    { bodyLimit: config.otlpDecodedBytes },
    forward,
  );
  if (process.env.HM_GATEWAY_SECRET) {
    app.post("/internal/gateway/operations", {bodyLimit: 70000}, forward);
    app.post("/internal/gateway/admission", {bodyLimit: 70000}, forward);
  }
  for (const [method, url] of authRoutes)
    app.route({
      method,
      url,
      bodyLimit: 65536,
      handler: (request, reply) => forward(request, reply, true),
    });
  app.all("/*", forward);
  // Storage readiness is the worker's own answer once it serves.
  app.get("/readyz", async (request, reply) =>
    backendPort
      ? forward(request, reply)
      : reply
          .code(503)
          .header("Cache-Control", "no-store")
          .send(
            failed || stopping
              ? { status: "unavailable" }
              : { status: "starting", phase },
          ),
  );
  const control = (action: "snapshot" | "close") =>
    new Promise<any>((accept, reject) => {
      if (failed || (stopping && action !== "close") || controls.size >= 4) {
        reject(Error("storage_unavailable"));
        return;
      }
      const id = "control-" + ++nextId;
      // A deadline detaches the caller, not an executing control. Keep its
      // permit until the worker replies so repeated timeouts cannot grow its queue.
      const timer = setTimeout(
        () => {
          reject(Error("storage_control_timeout"));
        },
        action === "close" ? limits.closeMs : 5000,
      );
      controls.set(id, { resolve: accept, reject, timer });
      worker.postMessage({ id, action });
    });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      stopping = true;
      for (const item of [...work.values()])
        if (item.state === "queued") {
          respond(item, "storage_not_started");
          settle(item);
        }
      // Let running requests finish and their answers reach the callers: a
      // restart must not turn a write that is being stored into an unknown
      // outcome. Streams do not count; the storage owner ends them below.
      const deadline = Date.now() + limits.drainMs;
      while (!failed && (work.size || answering.size) && Date.now() < deadline)
        await pause(10);
      abandon();
      // Close SSE and the store before reporting successful stop.
      try {
        if (!failed) await control("close");
      } finally {
        agent.destroy();
        delay.disable();
        abandon();
        await worker.terminate();
        await app.close();
      }
    })());
  try {
    await app.ready();
    if (options.listen) await listenQuietly(app, options.listen);
    backendPort = await startup;
  } catch (error) {
    stopping = true;
    delay.disable();
    agent.destroy();
    // Terminating interrupts SQLite at its next step; a worker stuck in
    // native code must not keep a failed startup alive.
    await Promise.race([
      worker.terminate(),
      new Promise((resolve) => setTimeout(resolve, 10000).unref()),
    ]);
    await app.close();
    throw error;
  }
  return {
    app,
    config,
    limits,
    close,
    snapshot: async () => ({
      ...(await control("snapshot")),
      pid: process.pid,
      cpu: process.cpuUsage(),
      rss: process.memoryUsage().rss,
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
      storageBusyPercent: storageBusyPercent(),
      eventLoopP95Ms: delay.percentile(95) / 1e6,
      eventLoopP99Ms: delay.percentile(99) / 1e6,
      execution: {
        owner: "worker",
        active,
        traceWrites,
        pending: work.size,
        bytes: queuedBytes + traceBytes,
        uploading,
        unread: unreadBytes,
        queuePeak,
        retainedQueuePeak,
        bytePeak,
        traceWritePeak,
        authPeak,
        rejected,
        unknown,
        failed,
      },
    }),
  };
}
