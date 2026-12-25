import type { MonitorClient } from "./index.js";
import type { AdapterSnapshot } from "./adapters.js";
import type { Capability } from "./types.js";
import { endpointBase } from "./transport.js";
import {
  queueLabels,
  recordQueueObservation,
  type QueueObservation,
} from "./queues.js";

const families = {
  rabbitmq_connections: "broker_connections",
  rabbitmq_channels: "broker_channels",
  rabbitmq_global_messages_received_total: "broker_published_total",
  rabbitmq_global_messages_confirmed_total: "broker_confirmed_total",
  rabbitmq_global_messages_delivered_total: "broker_delivered_total",
  rabbitmq_global_messages_redelivered_total: "broker_redelivered_total",
  rabbitmq_global_messages_dead_lettered_expired_total:
    "broker_dead_lettered_total",
  rabbitmq_global_messages_dead_lettered_maxlen_total:
    "broker_dead_lettered_total",
  rabbitmq_global_messages_dead_lettered_rejected_total:
    "broker_dead_lettered_total",
  rabbitmq_global_messages_dead_lettered_delivery_limit_total:
    "broker_dead_lettered_total",
  rabbitmq_alarms_free_disk_space_watermark: "disk_alarm",
  rabbitmq_alarms_memory_used_watermark: "memory_alarm",
} as const;
const maximumBytes = 262144;
/** Aggregate endpoint only. Per-object queue/vhost/connection labels are discarded. */
export function parseRabbitMetrics(text: string): Capability[] {
  if (Buffer.byteLength(text) > maximumBytes)
    throw Error("Rabbit metrics response limit");
  const totals = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("rabbitmq_")) continue;
    const match =
      /^(rabbitmq_[a-z0-9_]+)(?:\{([^{}]*)\})? ([+\-0-9.eE]+)(?: [0-9]+)?$/.exec(
        line,
      );
    if (
      !match ||
      !Object.hasOwn(families, match[1]) ||
      (match[2] &&
        !/^(?:(?:protocol|queue_type)="[a-zA-Z0-9_.-]+"(?:,|$))*$/.test(
          match[2],
        ))
    )
      continue;
    const number = Number(match[3]);
    if (!Number.isFinite(number) || number < 0 || number > 1e15) continue;
    const name = families[match[1] as keyof typeof families];
    const sum = (totals.get(name) ?? 0) + number;
    if (sum <= 1e15) totals.set(name, sum);
  }
  return [...new Set(Object.values(families))].map((name) => ({
    name,
    source: "server",
    state: totals.has(name) ? "available" : "unsupported",
    ...(totals.has(name) ? { value: totals.get(name), unit: "count" } : {}),
  }));
}
export type RabbitSnapshot = AdapterSnapshot & {
  observedAt: number;
  queues: QueueObservation[];
};
export type RabbitProbeOptions = {
  /**
   * Existing operator-configured aggregate endpoint; this adapter never enables
   * plugins. `https://`, or plain `http://` on loopback (or with
   * `allowInsecureHttp`); a path prefix such as a management `path_prefix` is kept.
   */
  metricsUrl?: string;
  managementUrl?: string;
  /** Management-only credentials. They are never sent to the metrics endpoint. */
  username?: string;
  password?: string;
  /** Exact resources, at most five. Management GETs are used because aggregate metrics cannot identify queues. */
  queues?: readonly {
    name: string;
    alias: string;
    vhost: string;
    vhostAlias: string;
    terminal?: boolean;
  }[];
  /**
   * Allow plain `http://` URLs on non-loopback hosts (private networks). The
   * Management credentials then travel unencrypted. Default false.
   */
  allowInsecureHttp?: boolean;
  intervalSeconds?: number;
  timeoutMs?: number;
  /** Fetch-compatible function; the global `fetch` by default. */
  transport?: RabbitProbeTransport;
};
/** The part of `fetch` the RabbitMQ probe uses. The global `fetch` satisfies it. */
export type RabbitProbeTransport = (
  url: string,
  init: {
    headers: Record<string, string>;
    signal: AbortSignal;
    redirect: "error";
  },
) => Promise<{
  ok: boolean;
  status: number;
  body: {
    getReader(): {
      read(): Promise<
        { done: true; value?: Uint8Array } | { done: false; value: Uint8Array }
      >;
      cancel(): Promise<void>;
      releaseLock(): void;
    };
    cancel(): Promise<void>;
  } | null;
}>;
const numeric = (value: unknown) =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 1e15
    ? value
    : undefined;
const capability = (
  name: string,
  value: unknown,
  source: Capability["source"] = "server",
): Capability => {
  const number = numeric(value);
  return {
    name,
    source,
    state: number === undefined ? "unavailable" : "available",
    ...(number === undefined ? {} : { value: number, unit: "count" }),
  };
};
function endpoint(
  value: string | undefined,
  option: string,
  allowInsecureHttp: boolean,
) {
  return value ? endpointBase(value, option, allowInsecureHttp) : undefined;
}
/** Serial, finite, conservative probes. Endpoint failures mean Unknown, never fabricated broker failure. */
export function rabbitmqAdapter(options: RabbitProbeOptions) {
  const insecure = options.allowInsecureHttp === true;
  const metrics = endpoint(options.metricsUrl, "metricsUrl", insecure),
    management = endpoint(options.managementUrl, "managementUrl", insecure);
  const queues = (options.queues ?? []).map((queue, index) => {
    queueLabels({
      engine: "rabbitmq",
      queue: queue.alias,
      vhost: queue.vhostAlias,
    });
    if (
      ![queue.name, queue.vhost].every(
        (value) =>
          typeof value === "string" &&
          value.length > 0 &&
          value.length <= 160 &&
          !/[\r\n]/.test(value),
      )
    )
      throw Error(
        `Invalid Rabbit probe resource: queues[${index}].name and queues[${index}].vhost must be 1-160 characters without line breaks`,
      );
    return Object.freeze({ ...queue });
  });
  if (
    queues.length > 5 ||
    new Set(queues.map((queue) => queue.vhostAlias + ":" + queue.alias))
      .size !== queues.length
  )
    throw Error("Rabbit probe queue limit or duplicate alias");
  const interval = options.intervalSeconds ?? 30,
    timeout = options.timeoutMs ?? 2000;
  if (!Number.isSafeInteger(interval) || interval < 30 || interval > 3600)
    throw Error(
      "Invalid Rabbit probe bound: intervalSeconds must be an integer from 30 to 3600",
    );
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 5000)
    throw Error(
      "Invalid Rabbit probe bound: timeoutMs must be an integer from 100 to 5000",
    );
  if (
    management &&
    (!options.username || !options.password || /[\r\n:]/.test(options.username))
  )
    throw Error("Rabbit Management requires separate credentials");
  const managementHeaders: Record<string, string> =
    options.username && options.password
      ? {
          Authorization:
            "Basic " +
            Buffer.from(options.username + ":" + options.password).toString(
              "base64",
            ),
        }
      : {};
  const transport: RabbitProbeTransport = options.transport ?? fetch;
  let busy = false,
    nextAt = 0,
    cached: RabbitSnapshot | undefined;
  const unknownQueues = (
    observedAt: number,
    state: Capability["state"],
  ): QueueObservation[] =>
    queues.map((queue) => ({
      engine: "rabbitmq",
      queue: queue.alias,
      vhost: queue.vhostAlias,
      observedAt,
      capabilities: [
        ...[
          "ready",
          "unacknowledged",
          "consumers",
          ...(queue.terminal ? ["terminal_ready"] : []),
        ].map((name): Capability => ({ name, state, source: "queue" })),
        { name: "oldest_message_age", state: "unsupported", source: "queue" },
      ],
    }));
  async function read(
    url: string,
    path: string,
    signal: AbortSignal,
    json = false,
  ) {
    if (signal.aborted) throw Error("probe_timeout");
    const response = await transport(url + path, {
      headers:
        url === management && path.startsWith("/api/") ? managementHeaders : {},
      signal,
      redirect: "error",
    });
    if (!response.ok && response.status !== 503) {
      await response.body?.cancel();
      return { status: response.status, data: undefined };
    }
    const reader = response.body?.getReader();
    if (!reader) throw Error("Missing Rabbit response");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > maximumBytes || signal.aborted)
          throw Error("Rabbit response limit or timeout");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const text = Buffer.concat(chunks, bytes).toString("utf8");
    return {
      status: response.status,
      data: json ? (JSON.parse(text) as Record<string, unknown>) : text,
    };
  }
  return async (): Promise<RabbitSnapshot> => {
    if (cached && performance.now() < nextAt) return cached;
    if (busy)
      return (
        cached ?? {
          status: "Unknown",
          reason: "probe_busy",
          observedAt: Date.now(),
          durationMs: 0,
          capabilities: [
            { name: "connectivity", state: "unavailable", source: "probe" },
          ],
          queues: unknownQueues(Date.now(), "unavailable"),
        }
      );
    const observedAt = Date.now(),
      start = performance.now(),
      controller = new AbortController();
    nextAt = start + interval * 1000;
    busy = true;
    const snapshot: RabbitSnapshot = {
      status: "Unknown",
      reason: "not_configured",
      observedAt,
      durationMs: 0,
      capabilities: [],
      queues: unknownQueues(
        observedAt,
        management ? "unavailable" : "not_configured",
      ),
    };
    const expired = new Promise<void>((accept) =>
      controller.signal.addEventListener("abort", () => accept(), {
        once: true,
      }),
    );
    const timer = setTimeout(() => controller.abort(), timeout);
    const work = async () => {
      try {
        if (metrics) {
          try {
            const result = await read(metrics, "/metrics", controller.signal);
            if (
              result.status === 200 &&
              result.data &&
              typeof result.data === "string"
            ) {
              const values = parseRabbitMetrics(result.data);
              snapshot.capabilities.push(...values);
              if (values.some((value) => value.state === "available")) {
                snapshot.status = "Healthy";
                snapshot.reason = "connected";
              }
            } else
              snapshot.capabilities.push({
                name: "broker_statistics",
                state:
                  result.status === 401 || result.status === 403
                    ? "permission_denied"
                    : "unsupported",
                source: "server",
              });
          } catch {
            snapshot.capabilities.push({
              name: "broker_statistics",
              state: "unavailable",
              source: "server",
            });
          }
        } else
          snapshot.capabilities.push({
            name: "broker_statistics",
            state: "not_configured",
            source: "server",
          });
        if (management) {
          const connected = await read(
            management,
            "/api/health/checks/protocol-listener/amqp",
            controller.signal,
            true,
          );
          if (
            connected.status === 200 &&
            (connected.data as Record<string, unknown>)?.status === "ok"
          ) {
            snapshot.status = "Healthy";
            snapshot.reason = "connected";
            snapshot.capabilities.push(capability("connectivity", 1, "probe"));
          } else if (
            connected.status === 503 &&
            (connected.data as Record<string, unknown>)?.status === "failed"
          ) {
            snapshot.status = "Down";
            snapshot.reason = "amqp_listener_unavailable";
            snapshot.capabilities.push(capability("connectivity", 0, "probe"));
          } else
            snapshot.capabilities.push({
              name: "connectivity",
              state:
                connected.status === 401 || connected.status === 403
                  ? "permission_denied"
                  : "unsupported",
              source: "probe",
            });
          for (const [index, queue] of queues.entries()) {
            const result = await read(
              management,
              `/api/queues/${encodeURIComponent(queue.vhost)}/${encodeURIComponent(queue.name)}?columns=messages_ready,messages_unacknowledged,consumers,state`,
              controller.signal,
              true,
            );
            const data = result.data as Record<string, unknown> | undefined;
            const state: Capability["state"] =
              result.status === 401 || result.status === 403
                ? "permission_denied"
                : "unavailable";
            snapshot.queues[index] = {
              engine: "rabbitmq",
              queue: queue.alias,
              vhost: queue.vhostAlias,
              observedAt,
              capabilities: [
                ...(data
                  ? [
                      capability("ready", data.messages_ready, "queue"),
                      capability(
                        "unacknowledged",
                        data.messages_unacknowledged,
                        "queue",
                      ),
                      capability("consumers", data.consumers, "queue"),
                      ...(queue.terminal
                        ? [
                            capability(
                              "terminal_ready",
                              data.messages_ready,
                              "queue",
                            ),
                          ]
                        : []),
                    ]
                  : [
                      "ready",
                      "unacknowledged",
                      "consumers",
                      ...(queue.terminal ? ["terminal_ready"] : []),
                    ].map((name): Capability => ({
                      name,
                      state,
                      source: "queue",
                    }))),
                {
                  name: "oldest_message_age",
                  state: "unsupported",
                  source: "queue",
                },
              ],
            };
          }
        } else if (queues.length)
          snapshot.capabilities.push({
            name: "queue_statistics",
            state: "not_configured",
            source: "queue",
          });
        if (
          snapshot.capabilities.some(
            (value) =>
              ["disk_alarm", "memory_alarm"].includes(value.name) &&
              (value.value ?? 0) > 0,
          ) &&
          snapshot.status !== "Down"
        ) {
          snapshot.status = "Degraded";
          snapshot.reason = "broker_alarm";
        }
      } catch {
        snapshot.reason = controller.signal.aborted
          ? "probe_timeout"
          : "probe_failed";
        if (snapshot.status !== "Down") snapshot.status = "Unknown";
      } finally {
        busy = false;
      }
    };
    // Guard remains busy until the actual transport settles, even if it ignores AbortSignal.
    const operation = work();
    await Promise.race([operation, expired]);
    clearTimeout(timer);
    if (controller.signal.aborted) {
      cached = {
        status: "Unknown",
        reason: "probe_timeout",
        observedAt,
        durationMs: performance.now() - start,
        capabilities: [
          { name: "connectivity", state: "unavailable", source: "probe" },
        ],
        queues: unknownQueues(observedAt, "unavailable"),
      };
    } else {
      snapshot.durationMs = performance.now() - start;
      cached = snapshot;
    }
    return cached;
  };
}
const emitted = new WeakMap<MonitorClient, WeakSet<RabbitSnapshot>>();
export function recordRabbitSnapshot(
  client: MonitorClient,
  snapshot: RabbitSnapshot,
) {
  let seen = emitted.get(client);
  if (!seen) {
    seen = new WeakSet();
    emitted.set(client, seen);
  }
  if (seen.has(snapshot)) return;
  seen.add(snapshot);
  for (const value of snapshot.capabilities) {
    if (
      Object.values(families).includes(
        value.name as (typeof families)[keyof typeof families],
      ) &&
      value.state === "available" &&
      value.value !== undefined
    )
      client.record(
        `queue.${value.name}` as keyof typeof import("./metrics.js").catalog,
        value.value,
        { engine: "rabbitmq" },
      );
  }
  for (const queue of snapshot.queues) recordQueueObservation(client, queue);
}
