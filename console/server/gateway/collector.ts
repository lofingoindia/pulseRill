import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { actorSignature } from "../../../src/actor.js";
import {
  MonitorError,
  code,
  scopeSchema,
  registrationMutationSchema,
  credentialMutationSchema,
  customMutationSchema,
  diagnosticMutationSchema,
  settingsMutationSchema,
  registrationSchema,
} from "../../../src/protocol.js";
import { permits, type Store } from "../../../src/store.js";
import type { Identity, User } from "../auth/identity.js";
import type { Secrets } from "../integration/secrets.js";
import { profileRegistration } from "../../src/lib/registration.js";
import { audit } from "../integration/schema.js";
import { serviceEvidence } from "../../../src/health.js";
import { changeRegistration } from "../../../src/management.js";
const advancedRegistrationSchema = registrationSchema
  .pick({
    metricNames: true,
    labels: true,
    dependencies: true,
    expectedCadenceSeconds: true,
    queues: true,
    diagnostics: true,
  })
  .partial()
  .strict();

const readResources = [
  "overview",
  "services",
  "databases",
  "workers",
  "metrics",
  "availability",
  "incidents",
  "events",
  "traces",
  "service-map",
  "settings",
  "capacity",
  "registrations",
  "credentials",
  "metric-definitions",
  "diagnostics",
  "queues",
  "audit",
  "dependencies",
] as const;
const query = scopeSchema
  .extend({
    service: code.optional(),
    instance: code.optional(),
    metric: z.string().max(64).optional(),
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
    cursor: z.string().max(1024).optional(),
    status: z.enum(["open", "resolved", "all"]).optional(),
    aggregate: z.enum(["1", "all", "route"]).optional(),
    downsample: z.literal("1").optional(),
    compare: z.literal("previous").optional(),
    event: code.optional(),
    severity: z.enum(["info", "warning", "critical"]).optional(),
    route: z.string().max(160).optional(),
    method: z
      .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
      .optional(),
    outcome: z
      .enum(["success", "client_error", "server_error", "timeout", "failed"])
      .optional(),
    operation: code.optional(),
    stage: code.optional(),
    dependency: code.optional(),
    engine: code.optional(),
    queue: code.optional(),
    vhost: z.union([code, z.literal("")]).optional(),
    kind: z
      .enum(["server", "client", "database", "worker", "internal"])
      .optional(),
    boundary: z.enum(["public", "internal", "local", "legacy"]).optional(),
    error: z
      .enum(["timeout", "unavailable", "server_error", "failed"])
      .optional(),
    captureReason: z
      .enum(["sampled", "diagnostic", "error", "slow", "legacy"])
      .optional(),
  })
  .strict();
/** GET /v1/traces adds trace-level filters; same limits as the collector. */
const traceQuery = query.extend({
  attributeKey: z.string().min(1).max(128).optional(),
  attributeValue: z.string().min(1).max(2048).optional(),
  status: z.enum(["open", "resolved", "all", "error"]).optional(),
  rootName: z.string().min(1).max(512).optional(),
  minDurationMs: z
    .string()
    .regex(/^\d{1,10}$/)
    .optional(),
  spanKind: z
    .enum(["internal", "server", "client", "producer", "consumer"])
    .optional(),
});
export class Gateway {
  private readonly reads = new Map<
    string,
    { at: number; value: unknown; bytes: number }
  >();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly historyReads = new Map<string, Promise<unknown>>();
  private readonly traceReads = new Map<string, Promise<unknown>>();
  private readGeneration = 0;
  private readSequence = -1;
  private readBytes = 0;
  private invalidateReads() {
    this.reads.clear();
    this.readBytes = 0;
    this.readGeneration++;
  }
  private catalogHealth: {
    at: number;
    sequence: number;
    values: Map<string, Record<string, number>>;
  } | null = null;
  constructor(
    readonly app: FastifyInstance,
    readonly store: Store,
    readonly identity: Identity,
    readonly secrets: Secrets,
  ) {}
  async call(
    path: string,
    method: "GET" | "POST" | "PATCH",
    user: User,
    body?: unknown,
  ) {
    const token =
      method === "GET" ? this.secrets.readToken : this.secrets.adminToken;
    const credential = this.store.authenticate("Bearer " + token);
    if (credential.spec.role !== (method === "GET" ? "read" : "admin"))
      throw new MonitorError(503, "console_authority_unavailable");
    const headers: Record<string, string> = {
      authorization: "Bearer " + token,
    };
    {
      const assertion = {
        actor: `console:${user.id}`,
        timestamp: Date.now(),
        nonce: randomBytes(16).toString("hex"),
      };
      Object.assign(headers, {
        "x-monitor-actor": assertion.actor,
        "x-monitor-time": String(assertion.timestamp),
        "x-monitor-nonce": assertion.nonce,
        "x-monitor-signature": actorSignature(
          this.secrets.actorKey,
          credential.id,
          method,
          path,
          method === "GET" ? null : body,
          assertion,
        ),
      });
    }
    if (method === "GET") {
      const sequence = this.store.sequence();
      if (sequence !== this.readSequence) {
        this.invalidateReads();
        this.readSequence = sequence;
      }
    }
    const generation = this.readGeneration;
    // Do not coalesce a request after accepted telemetry with an older read.
    const requestKey = credential.id + "\n" + generation + "\n" + path;
    const cached = method === "GET" ? this.reads.get(requestKey) : undefined;
    if (cached && Date.now() - cached.at < (path === "/v1/apps" ? 30000 : 1000))
      return structuredClone(cached.value);
    const traces = /^\/v1\/(?:traces|service-map)(?:[/?]|$)/.test(path);
    const history = /^\/v1\/(?:metrics|events)(?:[/?]|$)/.test(path);
    const inFlight = traces ? this.traceReads : history ? this.historyReads : this.inFlight;
    const pending = method === "GET" ? inFlight.get(requestKey) : undefined;
    if (pending) return structuredClone(await pending);
    const send = async () => {
      const response = await this.app.inject({
        method,
        url: path,
        headers,
        ...(body === undefined
          ? {}
          : {
              payload: JSON.stringify(body),
              headers: { ...headers, "content-type": "application/json" },
            }),
      });
      const value = response.json();
      if (response.statusCode !== 200)
        throw new MonitorError(
          response.statusCode,
          value.error ?? "collector_unavailable",
        );
      return value;
    };
    if (method !== "GET") {
      const value = await send();
      this.invalidateReads();
      return value;
    }
    if (inFlight.size >= (traces ? 4 : history ? 12 : 32))
      throw new MonitorError(429, "console_read_capacity");
    const operation = send();
    inFlight.set(requestKey, operation);
    try {
      const value = await operation;
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (generation === this.readGeneration && bytes <= 262144) {
        const old = this.reads.get(requestKey);
        if (old) {
          this.readBytes -= old.bytes;
          this.reads.delete(requestKey);
        }
        while (this.reads.size >= 128 || this.readBytes + bytes > 2097152) {
          const key = this.reads.keys().next().value!;
          this.readBytes -= this.reads.get(key)!.bytes;
          this.reads.delete(key);
        }
        this.reads.set(requestKey, { at: Date.now(), value, bytes });
        this.readBytes += bytes;
      }
      return structuredClone(value);
    } finally {
      inFlight.delete(requestKey);
    }
  }
  selection(request: FastifyRequest, user: User, schema = query) {
    const selection = schema.parse(request.query);
    this.identity.scope(user, selection);
    return selection;
  }
  async catalog(user: User) {
    const upstream = await this.call("/v1/apps", "GET", user);
    const allowed = (
      upstream.data as { app: string; environment: string; services: number }[]
    ).filter((scope) => {
      try {
        this.identity.scope(user, scope);
        return true;
      } catch {
        return false;
      }
    });
    const credential = this.store.authenticate(
      "Bearer " + this.secrets.readToken,
    );
    const applications = this.store
      .all<{ id: string; display_name: string; revision: number }>(
        "SELECT id,display_name,revision FROM apps ORDER BY id",
      )
      .filter(
        (app) =>
          allowed.some((scope) => scope.app === app.id) ||
          (user.role === "Owner" &&
            credential.spec.authority === "installation"),
      );
    const sequence = this.store.sequence();
    if (
      !this.catalogHealth ||
      Date.now() - this.catalogHealth.at >= 30000 ||
      (this.catalogHealth.sequence !== sequence &&
        Date.now() - this.catalogHealth.at >= 5000) ||
      allowed.some(
        (value) =>
          !this.catalogHealth!.values.has(`${value.app}/${value.environment}`),
      )
    ) {
      const values = new Map<string, Record<string, number>>();
      for (const scope of allowed) {
        const counts: Record<string, number> = {};
        for (const source of this.store.services(scope)) {
          const evidence = serviceEvidence(this.store, source);
          const state = this.store.one<{ status: string }>(
            "SELECT status FROM service_state WHERE app=? AND environment=? AND service=?",
            source.app,
            source.environment,
            source.service,
          );
          const status =
            evidence.candidate === "Unknown"
              ? "Unknown"
              : (state?.status ?? "Unknown");
          counts[status] = (counts[status] ?? 0) + 1;
        }
        values.set(`${scope.app}/${scope.environment}`, counts);
      }
      this.catalogHealth = { at: Date.now(), sequence, values };
    }
    return {
      data: {
        scopes: allowed.map((value) => ({
          ...value,
          health:
            this.catalogHealth!.values.get(
              `${value.app}/${value.environment}`,
            ) ?? {},
          healthAt: this.catalogHealth!.at,
        })),
        applications,
      },
      sequence: upstream.sequence,
    };
  }
  async read(
    resource: string,
    request: FastifyRequest,
    user: User,
    id?: string,
  ) {
    if (!(readResources as readonly string[]).includes(resource))
      throw new MonitorError(404, "not_found");
    const selection = this.selection(
      request,
      user,
      (resource === "traces" || resource === "service-map") && !id ? traceQuery : query,
    );
    if (Object.hasOwn(selection, "attributeKey") !== Object.hasOwn(selection, "attributeValue"))
      throw new MonitorError(422, "attribute_pair_required");
    let path =
      resource === "audit"
        ? "/v1/settings/audit"
        : resource === "dependencies"
          ? `/v1/apps/${encodeURIComponent(selection.app)}/dependencies`
          : `/v1/${resource}`;
    if (id) {
      if (!["services", "traces", "incidents", "queues"].includes(resource))
        throw new MonitorError(404, "not_found");
      path +=
        "/" +
        encodeURIComponent(
          z
            .string()
            .regex(/^[a-zA-Z0-9._:-]{1,96}$/)
            .parse(id),
        );
    }
    const response = await this.call(
      path + "?" + new URLSearchParams(selection),
      "GET",
      user,
    );
    if (resource === "services" || resource === "registrations") {
      const descriptions = this.store.all<{
        service: string;
        description: string;
        revision: number;
      }>(
        "SELECT service,description,revision FROM console_service_metadata WHERE app=? AND environment=?",
        selection.app,
        selection.environment,
      );
      response.metadata = descriptions;
    }
    return response;
  }
  async mutate(resource: string, input: unknown, user: User) {
    const schemas = {
      registrations: registrationMutationSchema,
      credentials: credentialMutationSchema,
      "metric-definitions": customMutationSchema,
      diagnostics: diagnosticMutationSchema,
      settings: settingsMutationSchema,
    };
    if (!Object.hasOwn(schemas, resource))
      throw new MonitorError(404, "not_found");
    const body = schemas[resource as keyof typeof schemas].parse(input);
    const scope = "definition" in body ? body.definition : body;
    this.identity.scope(user, scope);
    if (
      resource === "registrations" &&
      "kind" in body &&
      (body.kind === "application" || body.kind === "environment") &&
      user.role !== "Owner"
    )
      throw new MonitorError(403, "role_denied");
    if (
      resource === "credentials" &&
      "action" in body &&
      body.action === "issue"
    )
      body.owner = user.username;
    // Scope-check credential target itself; a mismatched browser id must not reach broader installed authority.
    if (resource === "credentials" && "id" in body) {
      const target = this.store.one<{ spec: string }>(
        "SELECT spec FROM credentials WHERE id=?",
        body.id,
      );
      const spec = target ? JSON.parse(target.spec) : null;
      if (
        !spec ||
        spec.role !== "ingest" ||
        spec.scopes.length !== 1 ||
        !spec.scopes.some(
          (allowed: { app: string; environment: string }) =>
            allowed.app === scope.app &&
            allowed.environment === scope.environment,
        )
      )
        throw new MonitorError(404, "credential_not_found");
    }
    return this.call(
      `/v1/${resource}`,
      resource === "settings" || resource === "diagnostics" ? "PATCH" : "POST",
      user,
      body,
    );
  }
  async onboarding(input: unknown, user: User) {
    const body = scopeSchema
      .extend({
        name: z.string().trim().min(1).max(80),
        description: z.string().trim().max(1000).default(""),
        profile: z
          .enum([
            "api",
            "worker",
            "mysql",
            "postgresql",
            "clickhouse",
            "redis",
            "rabbitmq",
            "bullmq",
            "jobs",
          ])
          .default("api"),
        routes: z
          .array(
            z
              .string()
              .regex(/^\/[a-zA-Z0-9/:._-]*$/)
              .max(160),
          )
          .max(100)
          .default(["/health"]),
        advanced: advancedRegistrationSchema.optional(),
        queue: code.optional(),
        vhost: code.optional(),
        queueRole: z
          .enum(["producer", "consumer", "observer"])
          .default("observer"),
      })
      .strict()
      .parse(input);
    this.identity.scope(user, body);

    const messaging = ["rabbitmq", "bullmq", "jobs"].includes(body.profile);
    if (messaging && !body.queue)
      throw new MonitorError(422, "reviewed_queue_required");
    if (body.vhost && body.profile !== "rabbitmq")
      throw new MonitorError(422, "invalid_queue_vhost");
    const registration = registrationSchema.parse(profileRegistration(body));
    const id = registration.service;
    const credential = this.store.authenticate(
      "Bearer " + this.secrets.adminToken,
    );
    return this.store.transaction(() => {
      const result = changeRegistration(
        this.store,
        credential,
        {
          kind: "service",
          app: body.app,
          environment: body.environment,
          revision: 0,
          reason: "Console operator approved integration profile",
          registration,
        },
        { actor: `console:${user.id}`, nonce: randomBytes(16).toString("hex") },
      );
      this.store.run(
        "INSERT INTO console_service_metadata VALUES(?,?,?,?,1,?)",
        body.app,
        body.environment,
        id,
        body.description,
        Date.now(),
      );
      audit(
        this.store,
        user.id,
        "service_metadata_created",
        `${body.app}/${body.environment}/${id}`,
      );
      this.store.bump();
      this.invalidateReads();
      return { data: result, sequence: this.store.sequence(), service: id };
    });
  }
  metadata(input: unknown, user: User) {
    const body = scopeSchema
      .extend({
        service: code,
        description: z.string().trim().max(1000),
        revision: z.number().int().min(0),
        reason: z.string().trim().min(10).max(240),
      })
      .strict()
      .parse(input);
    this.identity.scope(user, body);
    const credential = this.store.authenticate(
      "Bearer " + this.secrets.adminToken,
    );
    if (
      credential.spec.role !== "admin" ||
      !permits(credential, body) ||
      !this.store.service(body)
    )
      throw new MonitorError(404, "service_not_found");
    return this.store.transaction(() => {
      const row = this.store.one<{ revision: number }>(
        "SELECT revision FROM console_service_metadata WHERE app=? AND environment=? AND service=?",
        body.app,
        body.environment,
        body.service,
      );
      if ((row?.revision ?? 0) !== body.revision)
        throw new MonitorError(409, "revision_conflict");
      this.store.run(
        "INSERT INTO console_service_metadata VALUES(?,?,?,?,?,?) ON CONFLICT(app,environment,service) DO UPDATE SET description=excluded.description,revision=excluded.revision,changed=excluded.changed",
        body.app,
        body.environment,
        body.service,
        body.description,
        body.revision + 1,
        Date.now(),
      );
      audit(
        this.store,
        user.id,
        "service_metadata_changed",
        `${body.app}/${body.environment}/${body.service}`,
        { revision: body.revision + 1, reason: body.reason },
      );
      this.store.bump();
      this.invalidateReads();
      return {
        data: { revision: body.revision + 1 },
        sequence: this.store.sequence(),
      };
    });
  }
}
