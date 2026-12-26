import { Select } from "../../components/select";
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Plus,
  Search,
  Server,
  ArrowRight,
  SlidersHorizontal,
  ClipboardCheck,
  Code2,
  X,
} from "lucide-react";
import { useScope, useResource, useServices } from "../../hooks/data";
import { useAuth } from "../auth/context";
import type { Registry } from "../../api/types";
import {
  DataState,
  Empty,
  PageHeading,
  Status,
  Table,
} from "../../components/ui";
import { SourceIcon } from "../../components/source-icon";
import { Freshness } from "../../components/service-table";
import { num } from "../../lib/metrics";
import { healthLabel } from "../../lib/labels";
import { Onboarding } from "./onboarding";
import { connectionState } from "./connection";
import "../../styles/pages/services.css";
import { Tooltip } from "../../components/tooltip";

const statuses = ["Down", "Degraded", "Unknown", "Idle", "Healthy"] as const;

export default function ServicesPage() {
  const { scope, params, update } = useScope(),
    { session } = useAuth(),
    [add, setAdd] = useState(false),
    services = useServices(),
    registry = useResource<Registry>("registrations"),
    q = params.get("q") ?? "",
    type = params.get("type") ?? "",
    health = params.get("health") ?? "";
  const sources = services.value?.data ?? [];
  const values = sources.filter(
    (value) =>
      (!type || value.type === type) &&
      (!health || value.status === health) &&
      `${value.displayName} ${value.service}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const filtered = Boolean(q || type || health);
  const canAdd = session?.user.role !== "Viewer";
  const readyToAdd = Boolean(scope.app && registry.value?.data.environment);
  const counts = sources.reduce<Record<string, number>>((result, value) => {
    result[value.status] = (result[value.status] ?? 0) + 1;
    return result;
  }, {});
  const registrationFor = (service: string) =>
    registry.value?.data.services.find((item) => item.service === service);
  return (
    <div className="workspace-page services-page">
      <PageHeading
        title="Services"
        description={
          services.value
            ? `${num(sources.length)} registered in ${scope.app || "this application"} / ${scope.environment || "—"}`
            : "Every registered source and its current health."
        }
        action={
          canAdd &&
          (readyToAdd ? (
            <button className="button primary" onClick={() => setAdd(true)}>
              <Plus size={16} /> Add service
            </button>
          ) : (
            // A disabled button gets no hover or focus, so the hint sits on
            // a focusable wrapper.
            <Tooltip focusable content="Select an environment first">
              <span className="disabled-hint">
                <button className="button primary" disabled>
                  <Plus size={16} /> Add service
                </button>
              </span>
            </Tooltip>
          ))
        }
      />
      {sources.length > 0 && (
        <div className="toolbar service-toolbar">
          <label className="search">
            <Search size={16} aria-hidden="true" />
            <input
              aria-label="Search services"
              placeholder="Search by name or identity"
              value={q}
              onChange={(event) => update({ q: event.target.value })}
            />
          </label>
          <Select
            aria-label="Type"
            adornment="Type"
            value={type}
            onChange={(event) => update({ type: event.target.value })}
          >
            <option value="">All</option>
            {[...new Set(sources.map((value) => value.type))]
              .sort()
              .map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
          </Select>
          <div
            className="health-filter"
            role="group"
            aria-label="Filter by health"
          >
            {statuses
              .filter((status) => counts[status])
              .map((status) => (
                <button
                  key={status}
                  type="button"
                  className={`health-chip ${status.toLowerCase()}`}
                  aria-pressed={health === status}
                  onClick={() =>
                    update({ health: health === status ? "" : status })
                  }
                >
                  <span className="status-dot" aria-hidden="true" />
                  {healthLabel(status)}
                  <strong>{counts[status]}</strong>
                </button>
              ))}
          </div>
          {filtered && (
            <button
              type="button"
              className="text-button clear-filters"
              onClick={() => update({ q: "", type: "", health: "" })}
            >
              <X size={14} /> Clear
            </button>
          )}
          <span className="muted source-count" aria-live="polite">
            {filtered
              ? `${values.length} of ${sources.length}`
              : `${values.length}`}{" "}
            {sources.length === 1 ? "service" : "services"}
          </span>
        </div>
      )}
      <DataState state={services}>
        {values.length ? (
          <section
            className="panel service-inventory"
            aria-label="Registered services"
          >
            <Table
              caption="Registered services"
              rows={values}
              rowKey={(value) => value.service}
              columns={[
                {
                  title: "Service",
                  render: (value) => {
                    const description = registry.value?.metadata?.find(
                      (item) => item.service === value.service,
                    )?.description;
                    return (
                      <Tooltip content={description || null}>
                        <Link
                          className="service-link"
                          to={`/services/${value.service}?${params.toString()}`}
                        >
                          <span className="service-icon">
                            <SourceIcon type={value.type} size={16} />
                          </span>
                          <span>
                            <strong>{value.displayName}</strong>
                            <small>
                              {value.service} · {value.type}
                            </small>
                          </span>
                        </Link>
                      </Tooltip>
                    );
                  },
                },
                {
                  title: "Health",
                  render: (value) => <Status value={value.status} />,
                },
                {
                  title: "Connection",
                  render: (value) => {
                    const state = connectionState(
                      value,
                      registrationFor(value.service),
                    );
                    return (
                      <span className={`source-connection ${state.key}`}>
                        <state.icon size={14} aria-hidden="true" />
                        {state.label}
                      </span>
                    );
                  },
                },
                {
                  title: "Last data",
                  render: (value) => <Freshness service={value} />,
                },
                {
                  title: "Error rate (last\u00a05\u00a0min)",
                  render: (value) =>
                    value.signals.errorRate == null
                      ? "—"
                      : num(value.signals.errorRate * 100, "%"),
                },
                {
                  title: "p95 (last\u00a05\u00a0min)",
                  render: (value) => num(value.signals.p95, " ms"),
                },
                {
                  title: "Instances",
                  render: (value) => (
                    <span>
                      {num(value.coverage.reportingInstances)}
                      <span className="muted">
                        {" "}
                        / {num(value.coverage.observedInstances)}
                      </span>
                    </span>
                  ),
                },
                {
                  title: "Depends on",
                  render: (value) =>
                    value.dependencies.length ? (
                      <span className="dependency-list">
                        {value.dependencies.map((dependency) => (
                          <Link
                            key={dependency}
                            className="tag"
                            to={`/services/${dependency}?${params.toString()}`}
                          >
                            {dependency}
                          </Link>
                        ))}
                      </span>
                    ) : (
                      <span className="muted">—</span>
                    ),
                },
              ]}
            />
          </section>
        ) : filtered ? (
          <section className="panel" aria-label="Registered services">
            <Empty
              title="No matching services"
              icon={<Search size={20} />}
              action={
                <button
                  className="button secondary"
                  onClick={() => update({ q: "", type: "", health: "" })}
                >
                  Clear filters
                </button>
              }
            >
              Nothing matches these filters. Try another name, type or health.
            </Empty>
          </section>
        ) : (
          <section className="panel services-empty">
            <Empty
              title="Connect your first service"
              icon={<Server size={20} />}
              action={
                !scope.app ? (
                  <Link className="button primary" to="/applications">
                    Set up an application <ArrowRight size={16} />
                  </Link>
                ) : canAdd ? (
                  <button
                    className="button primary"
                    disabled={!readyToAdd}
                    onClick={() => setAdd(true)}
                  >
                    <Plus size={16} />
                    Add service
                  </button>
                ) : undefined
              }
            >
              {!scope.app
                ? "Select or create an application and environment first."
                : canAdd
                  ? "Register a service, issue an ingest key and install the SDK. Health appears with the first heartbeat."
                  : "Ask an Owner or Admin to register a service in this environment."}
            </Empty>
            {scope.app && canAdd && (
              <ol className="source-steps" aria-label="How to connect">
                <li>
                  <SlidersHorizontal size={16} aria-hidden="true" />
                  <span>
                    <strong>Choose a profile</strong>
                    <small>API, worker, database, queue or jobs</small>
                  </span>
                </li>
                <li>
                  <ClipboardCheck size={16} aria-hidden="true" />
                  <span>
                    <strong>Register</strong>
                    <small>Approve routes, metrics and labels</small>
                  </span>
                </li>
                <li>
                  <Code2 size={16} aria-hidden="true" />
                  <span>
                    <strong>Connect the SDK</strong>
                    <small>Issue a key and verify first data</small>
                  </span>
                </li>
              </ol>
            )}
          </section>
        )}
      </DataState>
      {add && (
        <Onboarding
          key={`${scope.app}/${scope.environment}`}
          onClose={() => setAdd(false)}
        />
      )}
    </div>
  );
}
