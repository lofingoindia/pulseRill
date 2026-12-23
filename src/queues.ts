import { createHash } from "node:crypto";
import { z } from "zod";
import {
  code,
  MonitorError,
  type Scope,
  type QueueBatch,
  type Registration,
  type queueIntegrationSchema,
} from "./protocol.js";
import type { Store } from "./store.js";

type Integration = z.infer<typeof queueIntegrationSchema>;
const tuple = (
  service: string,
  identity: { engine: string; queue: string; vhost?: string },
) => [service, identity.engine, identity.queue, identity.vhost ?? ""];
export const queueQuerySchema = z
  .object({
    app: code,
    environment: code,
    service: code.optional(),
    instance: code.optional(),
    engine: code.optional(),
    queue: code.optional(),
    vhost: z.union([code, z.literal("")]).optional(),
    limit: z
      .string()
      .regex(/^\d{1,2}$/)
      .optional(),
    cursor: z
      .string()
      .max(1024)
      .regex(/^q1_[A-Za-z0-9_-]+$/)
      .optional(),
  })
  .strict();
type QueueQuery = z.infer<typeof queueQuerySchema>;
export const queueDetailQuerySchema = queueQuerySchema.omit({
  limit: true,
  cursor: true,
});

export function recordQueueBatch(
  store: Store,
  batch: QueueBatch,
  source: Registration,
  now: number,
) {
  const seen = new Set<string>();
  for (const observation of batch.queues) {
    const key = JSON.stringify(tuple(source.service, observation));
    const registered = source.queues?.find(
      (entry) => JSON.stringify(tuple(source.service, entry)) === key,
    );
    if (!registered) throw new MonitorError(422, "queue_not_registered");
    if (
      seen.has(key) ||
      new Set(observation.capabilities.map((capability) => capability.name))
        .size !== observation.capabilities.length ||
      observation.capabilities.some(
        (capability) =>
          !registered.capabilities.includes(capability.name) ||
          (capability.state !== "available" && capability.value !== undefined),
      ) ||
      observation.observedAt > batch.end + 5000 ||
      observation.observedAt < now - 86400000
    )
      throw new MonitorError(422, "invalid_queue_observation");
    seen.add(key);
    store.run(
      "INSERT INTO queue_latest VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(app,environment,service,instance,boot,engine,queue,vhost) DO UPDATE SET measured=excluded.measured,received=excluded.received,capabilities=excluded.capabilities WHERE excluded.measured>queue_latest.measured",
      batch.app,
      batch.environment,
      batch.service,
      batch.instance,
      batch.boot,
      observation.engine,
      observation.queue,
      observation.vhost ?? "",
      observation.observedAt,
      now,
      JSON.stringify(observation.capabilities),
    );
  }
}

function view(
  store: Store,
  scope: Scope,
  service: string,
  integration: Integration,
  cadence: number,
  instance?: string,
  now = Date.now(),
) {
  const freshnessMs =
    Math.max(store.policy(scope).policy.staleSeconds, cadence * 2) * 1000;
  const latest = store.one<{
    instance: string;
    boot: string;
    measured: number;
    received: number;
    capabilities: string;
  }>(
    "SELECT instance,boot,measured,received,capabilities FROM queue_latest WHERE app=? AND environment=? AND service=? AND engine=? AND queue=? AND vhost=?" +
      (instance ? " AND instance=?" : "") +
      " ORDER BY measured DESC,received DESC,instance,boot LIMIT 1",
    scope.app,
    scope.environment,
    service,
    integration.engine,
    integration.queue,
    integration.vhost ?? "",
    ...(instance ? [instance] : []),
  );
  const capabilities = latest
    ? (
        JSON.parse(
          latest.capabilities,
        ) as QueueBatch["queues"][number]["capabilities"]
      ).filter((capability) =>
        integration.capabilities.includes(capability.name),
      )
    : [];
  const missingCapabilities = integration.capabilities.filter(
    (name) => !capabilities.some((capability) => capability.name === name),
  );
  const fresh = latest ? now - latest.measured <= freshnessMs : false;
  const identity = { app: scope.app, environment: scope.environment };
  return {
    ...identity,
    service,
    ...integration,
    freshnessMs,
    observationState: !latest ? "unobserved" : fresh ? "observed" : "stale",
    coverage: !latest
      ? "unobserved"
      : missingCapabilities.length
        ? "partial"
        : "reported",
    missingCapabilities,
    current: latest
      ? {
          instance: latest.instance,
          boot: latest.boot,
          measuredAt: latest.measured,
          receivedAt: latest.received,
          fresh,
          evidence: "source_reported",
          capabilities: capabilities.map((capability) =>
            !fresh && capability.state === "available"
              ? { ...capability, state: "stale" as const }
              : capability,
          ),
        }
      : null,
    historyQuery: {
      ...identity,
      service,
      engine: integration.engine,
      queue: integration.queue,
      vhost: integration.vhost ?? "",
      ...(instance ? { instance } : {}),
    },
    aggregation: "latest_observer_never_summed",
  };
}

export function queueList(store: Store, input: unknown, now = Date.now()) {
  const q = queueQuerySchema.parse(input),
    limit = Number(q.limit ?? 10);
  if (limit < 1 || limit > Math.min(20, store.config.maxQueryPoints))
    throw new MonitorError(422, "query_bound");
  const context = createHash("sha256")
    .update(
      JSON.stringify([
        q.app,
        q.environment,
        q.service ?? "",
        q.instance ?? "",
        q.engine ?? "",
        q.queue ?? "",
        q.vhost ?? "",
      ]),
    )
    .digest("hex");
  let after: string[] | undefined;
  if (q.cursor) {
    try {
      const raw = Buffer.from(q.cursor.slice(3), "base64url");
      if (raw.toString("base64url") !== q.cursor.slice(3)) throw Error();
      const decoded = z
        .tuple([
          z.literal(context),
          z.tuple([code, code, code, z.union([code, z.literal("")])]),
        ])
        .parse(JSON.parse(raw.toString("utf8")));
      after = decoded[1];
    } catch {
      throw new MonitorError(422, "invalid_queue_cursor");
    }
  }
  const columns = [
    "s.id",
    "json_extract(q.value,'$.engine')",
    "json_extract(q.value,'$.queue')",
    "COALESCE(json_extract(q.value,'$.vhost'),'')",
  ];
  const where = ["s.app=?", "s.environment=?"],
    params: (string | number)[] = [q.app, q.environment];
  for (const [key, column] of [
    ["service", columns[0]],
    ["engine", columns[1]],
    ["queue", columns[2]],
    ["vhost", columns[3]],
  ] as const)
    if (q[key] !== undefined) {
      where.push(column + "=?");
      params.push(q[key]!);
    }
  if (after) {
    where.push(`(${columns.join(",")})>(?,?,?,?)`);
    params.push(...after);
  }
  const rows = store.all<{
    service: string;
    integration: string;
    cadence: number;
  }>(
    `SELECT s.id AS service,q.value AS integration,json_extract(s.config,'$.expectedCadenceSeconds') AS cadence FROM services s JOIN json_each(s.config,'$.queues') q WHERE ${where.join(" AND ")} ORDER BY ${columns.join(",")} LIMIT ?`,
    ...params,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  return {
    data: page.map((row) =>
      view(
        store,
        q,
        row.service,
        JSON.parse(row.integration) as Integration,
        row.cadence,
        q.instance,
        now,
      ),
    ),
    nextCursor:
      rows.length > limit
        ? "q1_" +
          Buffer.from(
            JSON.stringify([
              context,
              tuple(page.at(-1)!.service, JSON.parse(page.at(-1)!.integration)),
            ]),
          ).toString("base64url")
        : null,
  };
}

export function queueDetail(
  store: Store,
  input: unknown,
  queue: string,
  now = Date.now(),
) {
  const q = queueDetailQuerySchema.parse(input);
  if (!q.service || !q.engine || (q.queue !== undefined && q.queue !== queue))
    throw new MonitorError(422, "queue_identity_required");
  const source = store.service({ ...q, service: q.service });
  const integration = source?.queues?.find(
    (entry) =>
      entry.engine === q.engine &&
      entry.queue === queue &&
      (entry.vhost ?? "") === (q.vhost ?? ""),
  );
  if (!source || !integration) throw new MonitorError(404, "queue_not_found");
  return view(
    store,
    q,
    source.service,
    integration,
    source.expectedCadenceSeconds,
    q.instance,
    now,
  );
}
