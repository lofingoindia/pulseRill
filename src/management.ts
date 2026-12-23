import {
  credentialMutationSchema,
  registrationMutationSchema,
  validateQueueRegistration,
  MonitorError,
  type Scope,
} from "./protocol.js";
import type { Store, Credential } from "./store.js";

type Actor = { actor: string; nonce: string };
type Application = {
  id: string;
  display_name: string;
  revision: number;
  created_at: number;
  changed: number;
};
type Environment = {
  app: string;
  id: string;
  display_name: string;
  revision: number;
  created: number;
  changed: number;
};
type CredentialRow = {
  id: string;
  spec: string;
  created_at: number;
  revision: number;
  expires_at: number | null;
  revoked_at: number | null;
  disabled_at: number | null;
  hidden_at: number | null;
  last_used: number | null;
};

export function managementScope(
  store: Store,
  credential: Credential,
  scope: Scope,
) {
  store.authorized(credential, scope);
  if (credential.spec.role !== "admin")
    throw new MonitorError(403, "credential_scope_denied");
}
function authority(store: Store, credential: Credential, scope: Scope) {
  managementScope(store, credential, scope);
  if (credential.spec.role !== "admin" || credential.spec.provisioning !== true)
    throw new MonitorError(403, "provisioning_authority_required");
}
function audit(
  store: Store,
  scope: Scope,
  actor: Actor,
  reason: string,
  revision: number,
  kind: string,
  before: unknown,
  after: unknown,
  now: number,
) {
  if (store.one("SELECT nonce FROM actor_nonces WHERE nonce=?", actor.nonce))
    throw new MonitorError(409, "assertion_replayed");
  store.run("INSERT INTO actor_nonces VALUES(?,?)", actor.nonce, now + 120000);
  store.run(
    "INSERT INTO audit(app,environment,at,actor,reason,before,after,revision,kind) VALUES(?,?,?,?,?,?,?,?,?)",
    scope.app,
    scope.environment,
    now,
    actor.actor,
    reason,
    JSON.stringify(before ?? null),
    JSON.stringify(after),
    revision,
    kind,
  );
  store.bump();
}
export function registrationView(store: Store, scope: Scope) {
  return {
    bounds: {
      maxApps: store.config.maxApps,
      maxServices: store.config.maxServices,
      maxEnvironments: store.config.maxEnvironments,
      maxSeries: store.config.maxSeries,
      maxInstances: store.config.maxInstances,
      maxBatchesPerMinute: store.config.requestsPerMinute,
      maxPointsPerMinute: store.config.maxAppPointsPerMinute,
    },
    application:
      store.one<Application>("SELECT * FROM apps WHERE id=?", scope.app) ??
      null,
    environment:
      store.one<Environment>(
        "SELECT * FROM environments WHERE app=? AND id=?",
        scope.app,
        scope.environment,
      ) ?? null,
    services: store.services(scope).map((registration) => {
      const metadata = store.one<{
        revision: number;
        created: number;
        changed: number;
      }>(
        "SELECT revision,created,changed FROM services WHERE app=? AND environment=? AND id=?",
        scope.app,
        scope.environment,
        registration.service,
      )!;
      return {
        ...registration,
        ...metadata,
        policy: store.sourcePolicy(registration).policy,
      };
    }),
  };
}
export function changeRegistration(
  store: Store,
  credential: Credential,
  input: unknown,
  actor: Actor,
  now = Date.now(),
) {
  const body = registrationMutationSchema.parse(input);
  authority(store, credential, body);
  store.ensureStorage(body.kind !== "policy" || body.policy.enabled, 65536);
  return store.transaction(() => {
    const view = registrationView(store, body);
    let before: unknown, after: unknown;
    if (body.kind === "application") {
      before = view.application;
      if ((view.application?.revision ?? 0) !== body.revision)
        throw new MonitorError(409, "revision_conflict");
      if (
        !view.application &&
        store.one<{ count: number }>("SELECT COUNT(*) AS count FROM apps")!
          .count >= store.config.maxApps
      )
        throw new MonitorError(409, "app_limit");
      store.run(
        "INSERT INTO apps(id,created_at,display_name,revision,changed) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,revision=excluded.revision,changed=excluded.changed",
        body.app,
        now,
        body.displayName,
        body.revision + 1,
        now,
      );
      after = registrationView(store, body).application;
    } else if (body.kind === "environment") {
      if (!view.application) throw new MonitorError(404, "unknown_app");
      before = view.environment;
      if ((view.environment?.revision ?? 0) !== body.revision)
        throw new MonitorError(409, "revision_conflict");
      if (
        !view.environment &&
        store.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM environments WHERE app=?",
          body.app,
        )!.count >= store.config.maxEnvironments
      )
        throw new MonitorError(409, "environment_limit");
      if (
        !view.environment &&
        store.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM environments",
        )!.count >= store.config.maxServices
      )
        throw new MonitorError(409, "environment_limit");
      store.run(
        "INSERT INTO environments VALUES(?,?,?,?,?,?) ON CONFLICT(app,id) DO UPDATE SET display_name=excluded.display_name,revision=excluded.revision,changed=excluded.changed",
        body.app,
        body.environment,
        body.displayName,
        body.revision + 1,
        now,
        now,
      );
      after = registrationView(store, body).environment;
    } else {
      if (!view.environment) throw new MonitorError(404, "unknown_environment");
      const service =
        body.kind === "service" ? body.registration.service : body.service;
      const current = view.services.find(
        (source) => source.service === service,
      );
      before = current ?? null;
      if ((current?.revision ?? 0) !== body.revision)
        throw new MonitorError(409, "revision_conflict");
      if (body.kind === "service") {
        const registration = body.registration;
        validateQueueRegistration(registration);
        if (
          registration.app !== body.app ||
          registration.environment !== body.environment
        )
          throw new MonitorError(403, "source_scope_denied");
        if (current && current.type !== registration.type)
          throw new MonitorError(409, "service_type_immutable");
        const all = new Map(
          store
            .services(body)
            .map((source) => [source.service, source.dependencies]),
        );
        all.set(service, registration.dependencies);
        for (const dependency of registration.dependencies)
          if (!all.has(dependency))
            throw new MonitorError(422, "unknown_dependency");
        const visited = new Set<string>();
        const visit = (id: string, path: Set<string>) => {
          if (path.has(id)) throw new MonitorError(422, "dependency_cycle");
          if (visited.has(id)) return;
          const next = new Set(path).add(id);
          for (const dependency of all.get(id) ?? []) visit(dependency, next);
          visited.add(id);
        };
        visit(service, new Set());
        if (!current) store.register(registration);
        else
          store.run(
            "UPDATE services SET config=? WHERE app=? AND environment=? AND id=?",
            JSON.stringify(registration),
            body.app,
            body.environment,
            service,
          );
      } else {
        if (!current) throw new MonitorError(404, "unknown_source");
        const policy = body.policy;
        if (
          policy.maxSeries > store.config.maxSeries ||
          policy.maxInstances > store.config.maxInstances ||
          policy.maxBatchesPerMinute > store.config.requestsPerMinute ||
          policy.maxPointsPerMinute > store.config.maxAppPointsPerMinute
        )
          throw new MonitorError(422, "source_policy_bound");
        store.run(
          "UPDATE services SET policy=? WHERE app=? AND environment=? AND id=?",
          JSON.stringify(policy),
          body.app,
          body.environment,
          service,
        );
      }
      store.run(
        "UPDATE services SET revision=?,changed=? WHERE app=? AND environment=? AND id=?",
        body.revision + 1,
        now,
        body.app,
        body.environment,
        service,
      );
      after = registrationView(store, body).services.find(
        (source) => source.service === service,
      )!;
    }
    audit(
      store,
      body,
      actor,
      body.reason,
      body.revision + 1,
      "registration",
      before,
      after,
      now,
    );
    return registrationView(store, body);
  });
}
function metadata(row: CredentialRow, now: number) {
  const spec = JSON.parse(row.spec) as Credential["spec"];
  const eligible =
    row.revoked_at === null &&
    row.hidden_at === null &&
    (row.expires_at === null || row.expires_at > now);
  return {
    id: row.id,
    role: spec.role,
    scopes: spec.scopes,
    ...(spec.service ? { service: spec.service } : {}),
    ...(spec.services ? { services: spec.services } : {}),
    authority: spec.authority ?? "scoped",
    owner: spec.owner,
    created: row.created_at,
    revision: row.revision,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    disabledAt: row.disabled_at,
    hiddenAt: row.hidden_at,
    eligible,
    lastUsed: row.last_used,
    active: eligible && row.disabled_at === null,
  };
}
const credentialColumns =
  "id,spec,created_at,revision,expires_at,revoked_at,disabled_at,hidden_at,last_used";
/**
 * Unexpired ingest credentials that can send for one source: its own and
 * every services credential that lists it (or "*"). At most 4, so the cap
 * bounds every token that can write for the source, whatever its kind.
 */
function activeCredentials(
  store: Store,
  scope: Scope,
  service: string,
  now: number,
) {
  return store.one<{ count: number }>(
    "SELECT COUNT(*) AS count FROM credentials WHERE json_extract(spec,'$.role')='ingest' AND json_extract(spec,'$.scopes[0].app')=? AND json_extract(spec,'$.scopes[0].environment')=? AND (json_extract(spec,'$.service')=? OR EXISTS(SELECT 1 FROM json_each(spec,'$.services') WHERE value IN (?,'*'))) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)",
    scope.app,
    scope.environment,
    service,
    service,
    now,
  )!.count;
}
/** The registered services a services credential lists ("*": all of them). */
function listedServices(store: Store, scope: Scope, spec: Credential["spec"]) {
  return spec.services === "*"
    ? store.services(scope).map((registration) => registration.service)
    : (spec.services ?? []);
}
export function credentialMetadata(
  store: Store,
  scope: Scope,
  service?: string,
  now = Date.now(),
) {
  const rows = store.all<CredentialRow>(
    `SELECT ${credentialColumns} FROM credentials WHERE hidden_at IS NULL AND json_extract(spec,'$.role')='ingest' AND json_extract(spec,'$.scopes[0].app')=? AND json_extract(spec,'$.scopes[0].environment')=?${service ? " AND json_extract(spec,'$.service')=?" : ""} ORDER BY created_at DESC,id DESC LIMIT 101`,
    scope.app,
    scope.environment,
    ...(service ? [service] : []),
  );
  return {
    credentials: rows.slice(0, 100).map((row) => metadata(row, now)),
    truncated: rows.length > 100,
  };
}
export function changeCredential(
  store: Store,
  credential: Credential,
  input: unknown,
  actor: Actor,
  now = Date.now(),
) {
  const body = credentialMutationSchema.parse(input);
  authority(store, credential, body);
  store.ensureStorage(false, 65536);
  return store.transaction(() => {
    let before: unknown = null;
    let previous: ReturnType<typeof metadata> | null = null;
    let token: string | undefined, id: string;
    if (body.action === "issue" && body.services) {
      // A services (Collector) credential: traces only, for the listed
      // services. Issued against the environment's revision; each listed
      // source keeps its credential cap.
      if (body.service)
        throw new MonitorError(422, "credential_services_invalid");
      const environment = registrationView(store, body).environment;
      if (!environment) throw new MonitorError(404, "unknown_scope");
      if (environment.revision !== body.revision)
        throw new MonitorError(409, "revision_conflict");
      const spec = {
        role: "ingest" as const,
        scopes: [{ app: body.app, environment: body.environment }],
        services: body.services,
        owner: body.owner,
      };
      for (const service of listedServices(store, body, spec)) {
        if (!store.service({ ...body, service }))
          throw new MonitorError(404, "unknown_source");
        if (activeCredentials(store, body, service, now) >= 4)
          throw new MonitorError(409, "source_credential_limit");
      }
      ({ token, id } = store.issue(spec, now));
      store.run(
        "UPDATE environments SET revision=revision+1,changed=? WHERE app=? AND id=?",
        now,
        body.app,
        body.environment,
      );
    } else if (body.action === "issue") {
      if (!body.service) throw new MonitorError(422, "ingest_scope_required");
      const source = { ...body, service: body.service };
      if (!store.service(source))
        throw new MonitorError(404, "unknown_source");
      if (store.sourcePolicy(source).revision !== body.revision)
        throw new MonitorError(409, "revision_conflict");
      const active = activeCredentials(store, body, body.service, now);
      if (active >= 4) throw new MonitorError(409, "source_credential_limit");
      const issued = store.issue(
        {
          role: "ingest",
          scopes: [{ app: body.app, environment: body.environment }],
          service: body.service,
          owner: body.owner,
        },
        now,
      );
      token = issued.token;
      id = issued.id;
      store.run(
        "UPDATE services SET revision=revision+1,changed=? WHERE app=? AND environment=? AND id=?",
        now,
        body.app,
        body.environment,
        body.service,
      );
    } else {
      const row = store.one<CredentialRow>(
        `SELECT ${credentialColumns} FROM credentials WHERE id=?`,
        body.id,
      );
      if (!row || row.hidden_at !== null)
        throw new MonitorError(404, "credential_not_found");
      const spec = JSON.parse(row.spec) as Credential["spec"];
      if (
        ["disable", "enable", "hide"].includes(body.action) &&
        (spec.role !== "ingest" ||
          (!spec.service && !spec.services) ||
          spec.scopes.length !== 1 ||
          spec.scopes[0].app !== body.app ||
          spec.scopes[0].environment !== body.environment)
      )
        throw new MonitorError(404, "credential_not_found");
      if (
        spec.authority !== "installation" &&
        !spec.scopes.some(
          (scope) =>
            scope.app === body.app && scope.environment === body.environment,
        )
      )
        throw new MonitorError(404, "credential_not_found");
      if (
        credential.spec.authority !== "installation" &&
        (spec.authority === "installation" ||
          !spec.scopes.every((target) =>
            credential.spec.scopes.some(
              (scope) =>
                scope.app === target.app &&
                scope.environment === target.environment,
            ),
          ))
      )
        throw new MonitorError(403, "credential_scope_denied");
      if (row.revision !== body.revision)
        throw new MonitorError(409, "revision_conflict");
      before = metadata(row, now);
      id = row.id;
      if (body.action === "rotate") {
        if (spec.role !== "ingest")
          throw new MonitorError(422, "ingest_rotation_required");
        if (!metadata(row, now).active)
          throw new MonitorError(409, "credential_inactive");
        // A source credential is not renewed for a disabled source. A
        // services credential is checked per source at ingest instead
        // (source_disabled), so one disabled source does not block it. The
        // credential cap holds for every source it can send for.
        if (
          spec.service &&
          !store.sourcePolicy({ ...body, service: spec.service }).policy
            .enabled
        )
          throw new MonitorError(403, "source_disabled");
        if (
          body.overlapSeconds > 0 &&
          (spec.service ? [spec.service] : listedServices(store, body, spec)).some(
            (service) => activeCredentials(store, body, service, now) >= 4,
          )
        )
          throw new MonitorError(409, "source_credential_limit");
        store.run(
          "UPDATE credentials SET revision=revision+1,expires_at=?,revoked_at=? WHERE id=?",
          Math.min(
            row.expires_at ?? Infinity,
            now + body.overlapSeconds * 1000,
          ),
          body.overlapSeconds === 0 ? now : null,
          row.id,
        );
        previous = metadata(
          store.one<CredentialRow>(
            `SELECT ${credentialColumns} FROM credentials WHERE id=?`,
            row.id,
          )!,
          now,
        );
        const issued = store.issue(spec, now);
        id = issued.id;
        token = issued.token;
      } else if (body.action === "disable" || body.action === "enable") {
        if (!metadata(row, now).eligible)
          throw new MonitorError(409, "credential_inactive");
        if ((row.disabled_at !== null) === (body.action === "disable"))
          throw new MonitorError(409, "credential_state_conflict");
        store.run(
          "UPDATE credentials SET revision=revision+1,disabled_at=? WHERE id=?",
          body.action === "disable" ? now : null,
          row.id,
        );
      } else if (body.action === "hide") {
        if (
          row.revoked_at === null &&
          (row.expires_at === null || row.expires_at > now)
        )
          throw new MonitorError(409, "credential_not_obsolete");
        store.run(
          "UPDATE credentials SET revision=revision+1,hidden_at=? WHERE id=?",
          now,
          row.id,
        );
      } else
        store.run(
          "UPDATE credentials SET revision=revision+1,revoked_at=? WHERE id=?",
          now,
          row.id,
        );
    }
    const after = metadata(
      store.one<CredentialRow>(
        `SELECT ${credentialColumns} FROM credentials WHERE id=?`,
        id,
      )!,
      now,
    );
    const result = { credential: after, previous };
    audit(
      store,
      body,
      actor,
      body.reason,
      body.revision + 1,
      "credential",
      before,
      { ...result, action: body.action },
      now,
    );
    return { ...result, ...(token ? { token } : {}) };
  });
}
