import { Select } from "../../components/select";
import { lazy, Suspense, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, ListOrdered, Workflow } from "lucide-react";
import { useScope, useResource } from "../../hooks/data";
import type { Queue, Service, Metrics } from "../../api/types";
import {
  PageHeading,
  Panel,
  DataState,
  Empty,
  Capabilities,
  Table,
  Pager,
  Skeleton,
  Dialog,
  Status,
} from "../../components/ui";
import {
  SectionNavigation,
  SectionPanel,
  EvidenceNote,
} from "../../components/workspace";
import { ago, date, duration, kindFor, num } from "../../lib/metrics";
import { Freshness } from "../../components/service-table";
import { queryWith } from "../../lib/navigation";
import { backlog } from "../../lib/queues";
import { queueStateLabel, reasonLabel } from "../../lib/labels";
import "../../styles/pages/queues.css";
import { Tooltip } from "../../components/tooltip";
const Chart = lazy(() => import("../../components/metric-chart"));
const engines: Record<string, string> = {
  rabbitmq: "RabbitMQ",
  bullmq: "BullMQ",
  "sql-jobs": "SQL jobs",
};
export default function QueuesPage() {
  const { params, update, scope, service } = useScope(),
    engine = params.get("engine") ?? "",
    view = params.get("view") === "workers" ? "workers" : "queues",
    cursor = params.get("cursor") ?? undefined,
    queues = useResource<Queue[]>(
      "queues",
      {
        engine: engine || undefined,
        cursor,
        limit: 20,
      },
      view === "queues",
    ),
    workers = useResource<Service[]>("workers", {}, view === "workers"),
    [selection, setSelected] = useState<Pick<
      Queue,
      "app" | "environment" | "service" | "engine" | "queue" | "vhost"
    > | null>(null),
    [metric, setMetric] = useState("");
  const selected =
    selection?.app === scope.app &&
    selection.environment === scope.environment &&
    (!service || selection.service === service)
      ? (queues.value?.data.find(
          (value) =>
            value.app === selection.app &&
            value.environment === selection.environment &&
            value.service === selection.service &&
            value.engine === selection.engine &&
            value.queue === selection.queue &&
            value.vhost === selection.vhost,
        ) ?? null)
      : null;
  const chosen = metric || selected?.metrics[0] || "";
  const history = useResource<Metrics>(
    "metrics",
    {
      ...selected?.historyQuery,
      metric: chosen,
      aggregate: kindFor(chosen) === "histogram" ? "1" : undefined,
      limit: 250,
    },
    Boolean(selected?.metrics.length),
  );
  return (
    <div className="workspace-page queues-page">
      <PageHeading
        title="Queues & Workers"
        description="Backlog and broker state for each queue, and the health of the workers that process them."
      />
      <SectionNavigation
        id="queue-sections"
        label="Queue and worker sections"
        value={view}
        items={[
          { value: "queues", label: "Queues" },
          { value: "workers", label: "Workers" },
        ]}
        onChange={(value) => {
          setSelected(null);
          update({ view: value });
        }}
      />
      <SectionPanel id="queue-sections" value={view}>
        {view === "queues" && (
          <>
            <div className="page-toolbar">
              <label className="inline-field">
                Engine
                <Select
                  aria-label="Queue engine"
                  value={engine}
                  onChange={(event) => {
                    setSelected(null);
                    update({ engine: event.target.value });
                  }}
                >
                  <option value="">All engines</option>
                  <option value="rabbitmq">RabbitMQ</option>
                  <option value="bullmq">BullMQ</option>
                  <option value="sql-jobs">SQL jobs</option>
                </Select>
              </label>
              <span className="muted toolbar-hint">
                Values are the latest snapshot. History follows the selected
                time range.
              </span>
            </div>
            <Panel
              title="Queues"
              aside={
                queues.value && (
                  <span>
                    {queues.value.data.length}{" "}
                    {queues.value.data.length === 1 ? "queue" : "queues"}
                    {cursor ? " on this page" : ""}
                  </span>
                )
              }
            >
              <DataState state={queues}>
                {queues.value?.data.length ? (
                  <Table
                    caption="Registered queues"
                    rows={queues.value.data}
                    rowKey={(value) =>
                      `${value.service}/${value.engine}/${value.queue}/${value.vhost ?? ""}`
                    }
                    columns={[
                      {
                        title: "Queue",
                        render: (value) => (
                          <button
                            className="queue-open"
                            aria-haspopup="dialog"
                            onClick={() => {
                              setSelected(value);
                              setMetric("");
                            }}
                          >
                            <span className="queue-icon" aria-hidden="true">
                              <ListOrdered size={15} />
                            </span>
                            <span>
                              <strong>{value.displayName}</strong>
                              <small className="mono">
                                {value.queue}
                                {value.vhost ? ` · ${value.vhost}` : ""}
                              </small>
                            </span>
                          </button>
                        ),
                      },
                      {
                        title: "Engine",
                        render: (value) => (
                          <span className="tag">
                            {engines[value.engine] ?? value.engine}
                          </span>
                        ),
                      },
                      {
                        title: "Source",
                        render: (value) => (
                          <span className="cell-stack">
                            {value.service}
                            <small>{value.role}</small>
                          </span>
                        ),
                      },
                      {
                        title: "State",
                        render: (value) => (
                          <Status
                            value={queueStateLabel(value.observationState)}
                          />
                        ),
                      },
                      {
                        title: "Backlog",
                        render: (value) => {
                          const current = backlog(value);
                          return current?.state === "available" ? (
                            <span className="backlog-value">
                              {num(current.value)}
                              <small>{current.name.replaceAll("_", " ")}</small>
                            </span>
                          ) : (
                            <span className="muted">
                              {current
                                ? current.state.replaceAll("_", " ")
                                : "Not reported"}
                            </span>
                          );
                        },
                      },
                      {
                        title: "Last snapshot",
                        render: (value) =>
                          value.current ? (
                            <Tooltip
                              focusable
                              content={date(value.current.measuredAt)}
                            >
                              <span>{ago(value.current.measuredAt)}</span>
                            </Tooltip>
                          ) : (
                            <span className="muted">Never</span>
                          ),
                      },
                    ]}
                  />
                ) : (
                  <Empty
                    title={
                      engine ? "No queues for this engine" : "No queues yet"
                    }
                    icon={<ListOrdered size={20} />}
                    action={
                      engine ? (
                        <button
                          className="button secondary"
                          onClick={() => update({ engine: "" })}
                        >
                          Show all engines
                        </button>
                      ) : (
                        <Link
                          className="button secondary"
                          to={`/services?${params.toString()}`}
                        >
                          Review service registrations
                        </Link>
                      )
                    }
                  >
                    {engine
                      ? "No registered queue uses this engine on this page."
                      : "Add a queue to a service registration. Broker numbers appear once a queue observer reports them."}
                  </Empty>
                )}
              </DataState>
              {(cursor || queues.value?.nextCursor) && (
                <Pager
                  cursor={queues.value?.nextCursor}
                  onNext={(value) => update({ cursor: value })}
                  onReset={() => update({ cursor: "" })}
                />
              )}
            </Panel>
            <EvidenceNote title="How queue states are measured">
              <p>
                RabbitMQ ready and unacknowledged, and BullMQ waiting, active
                and delayed are separate observations and are never added
                together. Stored completed or failed jobs are a count, not a
                processing rate. A missing measurement is shown as "Not
                reported", never as zero.
              </p>
            </EvidenceNote>
          </>
        )}
        {view === "workers" && (
          <Panel title="Workers">
            <DataState state={workers}>
              {workers.value?.data.length ? (
                <Table
                  caption="Workers and their current health"
                  rows={workers.value.data}
                  rowKey={(value) => value.service}
                  columns={[
                    {
                      title: "Worker",
                      render: (value) => (
                        <Link
                          className="service-link"
                          to={`/services/${value.service}?${params.toString()}`}
                        >
                          <span className="service-icon">
                            <Workflow size={16} aria-hidden="true" />
                          </span>
                          <span>
                            <strong>{value.displayName}</strong>
                            <small>{value.service}</small>
                          </span>
                        </Link>
                      ),
                    },
                    {
                      title: "Health",
                      render: (value) => (
                        <span className="worker-health">
                          <Status value={value.status} />
                          {value.status !== "Healthy" && (
                            <small>{reasonLabel(value.reason)}</small>
                          )}
                        </span>
                      ),
                    },
                    {
                      title: "Backlog",
                      render: (value) =>
                        value.signals.backlog == null ? (
                          <span className="muted">Not reported</span>
                        ) : (
                          num(value.signals.backlog)
                        ),
                    },
                    {
                      title: "Oldest due",
                      render: (value) =>
                        value.signals.oldestDueSeconds == null ? (
                          <span className="muted">—</span>
                        ) : (
                          duration(value.signals.oldestDueSeconds * 1000)
                        ),
                    },
                    {
                      title: "Instances",
                      render: (value) => (
                        <span>
                          {value.coverage.reportingInstances}
                          <span className="muted">
                            {" "}
                            / {value.coverage.observedInstances}
                          </span>
                        </span>
                      ),
                    },
                    {
                      title: "Last data",
                      render: (value) => <Freshness service={value} />,
                    },
                  ]}
                />
              ) : (
                <Empty
                  title="No workers connected"
                  icon={<Workflow size={20} />}
                  action={
                    <Link
                      className="button secondary"
                      to={`/services?${params.toString()}`}
                    >
                      Connect a worker
                    </Link>
                  }
                >
                  Register a worker to see run durations, failures and backlog.
                </Empty>
              )}
            </DataState>
          </Panel>
        )}
      </SectionPanel>
      {selected && (
        <Dialog
          title={selected.displayName}
          wide
          className="queue-detail"
          onClose={() => setSelected(null)}
        >
          <div className="queue-detail-summary">
            <span className="tag">
              {engines[selected.engine] ?? selected.engine}
            </span>
            <Status value={queueStateLabel(selected.observationState)} />
            <span className="muted mono">
              {selected.queue}
              {selected.vhost ? ` · ${selected.vhost}` : ""}
            </span>
          </div>
          <section className="queue-detail-section">
            <h3>Latest snapshot</h3>
            <p className="muted">
              {selected.current
                ? `Measured ${date(selected.current.measuredAt)} by ${selected.service}, received ${ago(selected.current.receivedAt)}.`
                : "No observer has reported this queue yet."}
            </p>
            <div className="capabilities-frame">
              <Capabilities
                values={selected.current?.capabilities ?? []}
                missing={selected.missingCapabilities}
              />
            </div>
          </section>
          {selected.metrics.length > 0 && (
            <section className="queue-detail-section">
              <div className="queue-detail-heading">
                <h3>History</h3>
                {selected.metrics.length > 1 && (
                  <Select
                    aria-label="Queue metric"
                    value={chosen}
                    onChange={(event) => setMetric(event.target.value)}
                  >
                    {selected.metrics.map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </Select>
                )}
              </div>
              <DataState state={history}>
                <Suspense fallback={<Skeleton />}>
                  {history.value && (
                    <Chart
                      data={history.value.data}
                      field={kindFor(chosen) === "histogram" ? "p95" : "value"}
                      label={`${chosen} history`}
                      height={180}
                    />
                  )}
                </Suspense>
              </DataState>
            </section>
          )}
          <Link
            className="panel-link"
            to={`/traces?${queryWith(params, { ...selected.historyQuery, kind: "worker" })}`}
          >
            View worker spans for this queue <ArrowRight size={14} />
          </Link>
        </Dialog>
      )}
    </div>
  );
}
