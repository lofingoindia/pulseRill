import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  Plus,
  Boxes,
  Layers,
  Search,
  ArrowUpRight,
  ArrowLeft,
  ChevronRight,
  Check,
  Clock3,
  RefreshCw,
} from "lucide-react";
import { useScope, useResource, useServices } from "../../hooks/data";
import { useAuth } from "../auth/context";
import { useAction } from "../../hooks/action";
import type { Registry } from "../../api/types";
import {
  PageHeading,
  Panel,
  Dialog,
  Reason,
  Submit,
  Empty,
  DataState,
  Notice,
  Skeleton,
} from "../../components/ui";
import { serviceId } from "../../lib/profiles";
import { ServiceTable } from "../../components/service-table";
import { date } from "../../lib/metrics";
import { queryWith } from "../../lib/navigation";
import { HealthSummary } from "../../components/health-summary";
import "../../styles/pages/applications.css";
import { Tooltip } from "../../components/tooltip";
import { Field, Form } from "../../components/form";

export default function ApplicationsPage() {
  const {
      catalog,
      catalogError,
      catalogRefresh,
      scope,
      params,
      service: selectedService,
    } = useScope(),
    { session } = useAuth(),
    action = useAction(),
    { id } = useParams(),
    navigate = useNavigate();
  const [dialog, setDialog] = useState<"application" | "environment" | null>(
      null,
    ),
    [name, setName] = useState(""),
    [identity, setIdentity] = useState(""),
    [identityEdited, setIdentityEdited] = useState(false),
    [createdIdentity, setCreatedIdentity] = useState<string | null>(null),
    [search, setSearch] = useState("");
  const application = catalog?.applications.find((value) => value.id === id);
  const environments =
    catalog?.scopes.filter((value) => value.app === id) ?? [];
  const environment = environments.find(
    (value) =>
      value.environment === scope.environment && value.app === scope.app,
  );
  const ready = Boolean(id && application && environment);
  const services = useServices(),
    dependencies = useResource<{ from: string; to: string }[]>(
      "dependencies",
      {},
      ready,
    ),
    registry = useResource<Registry>("registrations", {}, ready);
  const owner = session?.user.role === "Owner";
  const canRegister = session?.user.role !== "Viewer";
  const applicationUrl = (app: string, env?: string) =>
    `/applications/${encodeURIComponent(app)}?${queryWith(params, { app, environment: env, service: undefined })}`;
  const selectEnvironment = (app: string, env?: string) =>
    navigate(applicationUrl(app, env));
  const open = (kind: "application" | "environment") => {
    setName("");
    setIdentity("");
    setIdentityEdited(false);
    setCreatedIdentity(null);
    setDialog(kind);
  };
  const applications = catalog?.applications ?? [];
  const totalServices =
    catalog?.scopes.reduce((sum, value) => sum + value.services, 0) ?? 0;
  const values = applications.filter((value) =>
    `${value.display_name} ${value.id}`
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  const identityPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
  const identityInvalid = identity !== "" && !identityPattern.test(identity);
  const currentEnvironment = (value: { app: string; environment: string }) =>
    value.app === scope.app && value.environment === scope.environment;
  return (
    <div className="applications-page">
      {catalogError && (
        <Notice tone="error">
          <span>
            {catalogError.message}{" "}
            {catalog && "Showing the last available catalog."}
          </span>{" "}
          <button className="text-button" onClick={() => void catalogRefresh()}>
            <RefreshCw size={14} /> Retry catalog
          </button>
        </Notice>
      )}
      {!id && (
        <>
          <PageHeading
            title="Applications"
            description={
              catalog && applications.length
                ? `${applications.length} ${applications.length === 1 ? "application" : "applications"} · ${catalog.scopes.length} ${catalog.scopes.length === 1 ? "environment" : "environments"} · ${totalServices} ${totalServices === 1 ? "service" : "services"}`
                : "Group services by product and the environments they run in."
            }
            action={
              owner &&
              applications.length > 0 && (
                <button
                  className="button primary"
                  onClick={() => open("application")}
                >
                  <Plus size={16} /> Create application
                </button>
              )
            }
          />
          {applications.length > 0 && (
            <div className="applications-toolbar">
              <label className="search application-search">
                <Search size={16} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Search applications"
                  placeholder="Search by name or identity"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              {search && (
                <span className="application-search-count" role="status">
                  {values.length} of {applications.length} matching
                </span>
              )}
            </div>
          )}
          <div className="application-grid">
            {values.map((app) => {
              const scopes = catalog!.scopes.filter(
                (value) => value.app === app.id,
              );
              const health = scopes.reduce<Record<string, number>>(
                (counts, value) => {
                  for (const [status, count] of Object.entries(
                    value.health ?? {},
                  ))
                    counts[status] = (counts[status] ?? 0) + count;
                  return counts;
                },
                {},
              );
              const serviceCount = scopes.reduce(
                (sum, value) => sum + value.services,
                0,
              );
              const attention = (health.Down ?? 0) + (health.Degraded ?? 0);
              const firstEnvironment =
                scopes.find(currentEnvironment) ??
                scopes.find((value) => value.environment === "production") ??
                scopes[0];
              const observedAt = Math.max(
                0,
                ...scopes.map((value) => value.healthAt ?? 0),
              );
              return (
                <article
                  className={`application-card ${app.id === scope.app ? "selected" : ""}`}
                  key={app.id}
                >
                  <div className="application-card-heading">
                    <span className="application-icon" aria-hidden="true">
                      <Boxes size={18} />
                    </span>
                    <div>
                      <h2>
                        <Link
                          to={applicationUrl(
                            app.id,
                            firstEnvironment?.environment,
                          )}
                        >
                          {app.display_name}
                        </Link>
                      </h2>
                      <p className="mono">{app.id}</p>
                    </div>
                    {app.id === scope.app && (
                      <span className="application-current">Current</span>
                    )}
                  </div>
                  {scopes.some((value) => value.services > 0) ? (
                    <div className="application-card-health">
                      <span
                        className={`application-card-state ${attention ? "attention" : "ok"}`}
                      >
                        {attention
                          ? `${attention} ${attention === 1 ? "service needs" : "services need"} attention`
                          : `${serviceCount} ${serviceCount === 1 ? "service" : "services"}`}
                      </span>
                      <HealthSummary counts={health} />
                    </div>
                  ) : (
                    <p className="application-setup-note">
                      {scopes.length
                        ? "Ready to connect your first service."
                        : "Add an environment to start monitoring."}
                    </p>
                  )}
                  <div
                    className="application-environment-links"
                    aria-label={`${app.display_name} environments`}
                  >
                    {scopes.slice(0, 3).map((value) => (
                      <Tooltip
                        key={value.environment}
                        content={`${value.services} ${value.services === 1 ? "service" : "services"}`}
                      >
                        <Link
                          to={applicationUrl(app.id, value.environment)}
                          aria-label={`${value.environment}, ${value.services} ${value.services === 1 ? "service" : "services"}`}
                        >
                          <Layers size={13} aria-hidden="true" />
                          <span>{value.environment}</span>
                          <small>{value.services}</small>
                        </Link>
                      </Tooltip>
                    ))}
                    {scopes.length > 3 && (
                      <Link
                        className="application-more-environments"
                        to={applicationUrl(
                          app.id,
                          firstEnvironment?.environment,
                        )}
                        aria-label={`View all ${scopes.length} environments`}
                      >
                        +{scopes.length - 3} more
                      </Link>
                    )}
                    {!scopes.length && (
                      <Link to={applicationUrl(app.id)}>
                        {owner ? "Set up environment" : "View application"}
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                  {observedAt > 0 && (
                    <div className="application-card-snapshot">
                      <Clock3 size={12} aria-hidden="true" />
                      <span>Health updated {date(observedAt)}</span>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
          {catalog && applications.length > 0 && !values.length && (
            <div className="panel">
              <Empty
                title="No matching applications"
                icon={<Search size={20} />}
                action={
                  <button
                    className="button secondary"
                    onClick={() => setSearch("")}
                  >
                    Clear search
                  </button>
                }
              >
                Try another name or application identity.
              </Empty>
            </div>
          )}
          {catalog && !applications.length && (
            <section className="application-empty panel">
              <Empty
                title={
                  owner
                    ? "Create your first application"
                    : "No applications available"
                }
                icon={<Boxes size={20} />}
                action={
                  owner && (
                    <button
                      className="button primary"
                      onClick={() => open("application")}
                    >
                      <Plus size={16} /> Create application
                    </button>
                  )
                }
              >
                {owner
                  ? "Group your services by application, then choose where they run."
                  : "Ask an Owner to create an application or grant access to its environments."}
              </Empty>
              {owner && (
                <ol className="application-setup-steps">
                  <li>
                    <span>1</span>
                    <strong>Application and environment</strong>
                    <small>For example restaurant / production.</small>
                  </li>
                  <li>
                    <span>2</span>
                    <strong>Register a service</strong>
                    <small>Pick a profile and issue an ingest key.</small>
                  </li>
                  <li>
                    <span>3</span>
                    <strong>Receive monitoring data</strong>
                    <small>Health appears with the first heartbeat.</small>
                  </li>
                </ol>
              )}
            </section>
          )}
        </>
      )}
      {!catalog && !catalogError && (
        <>
          {!id && <PageHeading title="Applications" />}
          <div
            className="application-grid application-loading"
            aria-label="Loading applications"
            aria-busy="true"
          >
            {[1, 2, 3].map((key) => (
              <div className="application-card" key={key}>
                <Skeleton />
              </div>
            ))}
          </div>
        </>
      )}
      {id && catalog && !application && (
        <>
          <PageHeading title="Applications" />
          <div className="panel">
            <Empty
              title="Application unavailable"
              action={
                <Link
                  className="button secondary"
                  to={`/applications?${queryWith(params)}`}
                >
                  Back to applications
                </Link>
              }
            >
              This application is not available to your account.
            </Empty>
          </div>
        </>
      )}
      {id && application && (
        <>
          <PageHeading
            back={
              <Link
                className="back-link"
                to={`/applications?${queryWith(params)}`}
              >
                <ArrowLeft size={14} /> All applications
              </Link>
            }
            title={application.display_name}
            description={
              <>
                <span className="mono">{application.id}</span> ·{" "}
                {environments.length}{" "}
                {environments.length === 1 ? "environment" : "environments"}
              </>
            }
            action={
              <>
                {owner && (
                  <button
                    className="button secondary"
                    onClick={() => open("environment")}
                  >
                    <Plus size={15} /> Add environment
                  </button>
                )}
                {canRegister && ready && (
                  <Link
                    className="button primary"
                    to={`/services?${params.toString()}`}
                  >
                    <Plus size={15} /> Register service
                  </Link>
                )}
              </>
            }
          />
          <div className="application-workspace">
            <aside
              className="application-environment-rail panel"
              aria-label="Application environments"
            >
              <div className="application-environment-heading">
                <h2>Environments</h2>
                <span>{environments.length}</span>
              </div>
              <nav
                className="application-environment-nav"
                aria-label="Choose environment"
              >
                {environments.map((value) => {
                  const unhealthy =
                    (value.health?.Down ?? 0) + (value.health?.Degraded ?? 0);
                  return (
                    <Link
                      key={value.environment}
                      to={applicationUrl(application.id, value.environment)}
                      aria-current={
                        currentEnvironment(value) ? "true" : undefined
                      }
                    >
                      <Layers size={15} aria-hidden="true" />
                      <span>
                        {value.environment}
                        <small>
                          {value.services}{" "}
                          {value.services === 1 ? "service" : "services"}
                        </small>
                      </span>
                      {unhealthy > 0 && (
                        <Tooltip
                          focusable
                          content={`${unhealthy} ${unhealthy === 1 ? "service needs" : "services need"} attention`}
                        >
                          <span
                            className="env-attention"
                            aria-label={`${unhealthy} need attention`}
                          >
                            {unhealthy}
                          </span>
                        </Tooltip>
                      )}
                      {currentEnvironment(value) ? (
                        <Check size={15} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={15} aria-hidden="true" />
                      )}
                    </Link>
                  );
                })}
              </nav>
              {!environments.length && (
                <p className="application-setup-note">No environments yet.</p>
              )}
            </aside>
            <div className="application-evidence">
              {!ready ? (
                <div className="panel">
                  <Empty
                    icon={<Layers size={20} />}
                    title={
                      environments.length
                        ? "Choose an environment"
                        : "Set up your first environment"
                    }
                    action={
                      owner &&
                      !environments.length && (
                        <button
                          className="button primary"
                          onClick={() => open("environment")}
                        >
                          <Plus size={15} /> Add environment
                        </button>
                      )
                    }
                  >
                    {environments.length
                      ? "Select an environment to view its services and health."
                      : owner
                        ? "Add an environment such as production or staging to start connecting services."
                        : "Ask an Owner to add an environment."}
                  </Empty>
                </div>
              ) : (
                <>
                  <div className="application-scope-bar">
                    <span className="application-environment-name">
                      <Layers size={15} aria-hidden="true" />
                      {scope.environment}
                    </span>
                    {environment!.services > 0 && (
                      <HealthSummary counts={environment!.health ?? null} />
                    )}
                    <nav aria-label="Environment monitoring">
                      <Link to={`/incidents?${params.toString()}`}>
                        Incidents <ArrowUpRight size={13} />
                      </Link>
                      <Link to={`/performance?${params.toString()}`}>
                        Performance <ArrowUpRight size={13} />
                      </Link>
                    </nav>
                  </div>
                  <Panel title="Services" className="application-services">
                    <DataState state={services}>
                      {services.value?.data.length ? (
                        <ServiceTable services={services.value.data} />
                      ) : (
                        <Empty
                          icon={<Boxes size={20} />}
                          title={
                            selectedService
                              ? "No matching services"
                              : "This environment has no services"
                          }
                          action={
                            selectedService ? (
                              <button
                                className="button secondary"
                                onClick={() =>
                                  selectEnvironment(
                                    application.id,
                                    scope.environment,
                                  )
                                }
                              >
                                Show all services
                              </button>
                            ) : (
                              canRegister && (
                                <Link
                                  className="button secondary"
                                  to={`/services?${params.toString()}`}
                                >
                                  Register a service
                                </Link>
                              )
                            )
                          }
                        >
                          {selectedService
                            ? "Clear the service filter to see the whole environment."
                            : canRegister
                              ? "Connect your first source to see service health and reporting here."
                              : "Ask an Owner or Operator to register a service."}
                        </Empty>
                      )}
                    </DataState>
                  </Panel>
                  <Panel
                    title="Dependencies"
                    className="application-dependencies"
                    aside={
                      <span>
                        {dependencies.value
                          ? `${dependencies.value.data.length} declared`
                          : ""}
                      </span>
                    }
                  >
                    <DataState state={dependencies}>
                      {dependencies.value?.data.length ? (
                        <ul className="dependency-list">
                          {dependencies.value.data.map((value) => (
                            <li key={`${value.from}/${value.to}`}>
                              <Link
                                to={`/services/${value.from}?${params.toString()}`}
                              >
                                {value.from}
                              </Link>
                              <span className="dependency-arrow">
                                depends on
                              </span>
                              <Link
                                to={`/services/${value.to}?${params.toString()}`}
                              >
                                {value.to}
                              </Link>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="panel-note">
                          No dependencies declared. Add them in each
                          service&rsquo;s settings.
                        </p>
                      )}
                    </DataState>
                    <details className="evidence-details application-revisions">
                      <summary>Registration details</summary>
                      <DataState state={registry}>
                        <p>
                          Application revision{" "}
                          {registry.value?.data.application?.revision ?? "—"} ·
                          Environment revision{" "}
                          {registry.value?.data.environment?.revision ?? "—"}.
                          Declared dependencies describe intent; they do not
                          prove observed traffic.
                        </p>
                      </DataState>
                    </details>
                  </Panel>
                </>
              )}
            </div>
          </div>
        </>
      )}
      {dialog && (
        <Dialog
          title={
            dialog === "application" ? "Create application" : "Add environment"
          }
          onClose={() => setDialog(null)}
          className="application-dialog"
        >
          <p className="application-form-intro">
            {dialog === "application"
              ? "An application groups related services. You'll also create its first environment, such as production."
              : `Environments separate where ${application?.display_name ?? "this application"} runs, such as staging and production. Each has its own services, keys and policy.`}
          </p>
          {dialog === "application" && createdIdentity && (
            <Notice>Application saved. Finish creating its environment.</Notice>
          )}
          <Form
            onSubmit={async (event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const identity = createdIdentity ?? String(form.get("identity"));
              if (dialog === "application") {
                if (!createdIdentity) {
                  const created = await action.run(
                    "/console/api/registrations",
                    {
                      kind: "application",
                      app: identity,
                      environment: String(form.get("environment")),
                      displayName: name,
                      revision: 0,
                      reason: form.get("reason"),
                    },
                    undefined,
                    false,
                  );
                  if (!created) return;
                  setCreatedIdentity(identity);
                }
                const environment = String(form.get("environment"));
                const result = await action.run(
                  "/console/api/registrations",
                  {
                    kind: "environment",
                    app: identity,
                    environment,
                    displayName: environment,
                    revision: 0,
                    reason: form.get("reason"),
                  },
                  undefined,
                  `Application ${name || identity} created`,
                );
                if (result) {
                  void selectEnvironment(identity, environment);
                  setDialog(null);
                }
              } else {
                const result = await action.run(
                  "/console/api/registrations",
                  {
                    kind: "environment",
                    app: application?.id ?? scope.app,
                    environment: identity,
                    displayName: name,
                    revision: 0,
                    reason: form.get("reason"),
                  },
                  undefined,
                  `Environment ${identity} added`,
                );
                if (result) {
                  void selectEnvironment(
                    application?.id ?? scope.app,
                    identity,
                  );
                  setDialog(null);
                }
              }
            }}
          >
            <Field label="Display name">
              <input
                value={name}
                disabled={dialog === "application" && Boolean(createdIdentity)}
                onChange={(event) => {
                  setName(event.target.value);
                  if (!identityEdited)
                    setIdentity(serviceId(event.target.value));
                }}
                required
                maxLength={80}
              />
            </Field>
            <Field
              label="Immutable identity"
              hint="Used in SDK configuration and access scopes. It can't be changed later."
              error={
                identityInvalid &&
                "Start with a letter or digit; then use letters, digits, dots, dashes, underscores or colons."
              }
            >
              <input
                name="identity"
                disabled={dialog === "application" && Boolean(createdIdentity)}

                value={identity}
                onChange={(event) => {
                  setIdentity(event.target.value);
                  setIdentityEdited(true);
                }}
                required
                pattern="[a-zA-Z0-9][a-zA-Z0-9._:\-]{0,95}"
                data-format="Start with a letter or digit; then letters, digits, . _ : or -."
              />
            </Field>
            {dialog === "application" && (
              <Field
                label="First environment"
                hint="You can add staging or other environments later."
              >
                <input
                  name="environment"

                  required
                  defaultValue="production"
                  pattern="[a-zA-Z0-9][a-zA-Z0-9._:\-]{0,95}"
                  data-format="Start with a letter or digit; then letters, digits, . _ : or -."
                  readOnly={Boolean(createdIdentity)}
                />
              </Field>
            )}
            <Reason />
            <div className="form-actions">
              <button
                className="button secondary"
                type="button"
                onClick={() => setDialog(null)}
                disabled={action.pending}
              >
                Cancel
              </button>
              <Submit pending={action.pending}>
                Create{" "}
                {createdIdentity && dialog === "application"
                  ? "environment"
                  : dialog}
              </Submit>
            </div>
          </Form>
        </Dialog>
      )}
    </div>
  );
}
