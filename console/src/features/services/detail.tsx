import { Select } from "../../components/select";
import { lazy, Suspense, useState } from "react";
import { useParams, Link } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  CircleCheck,
  Route,
  Activity,
} from "lucide-react";
import {
  SectionNavigation,
  SectionPanel,
  EvidenceNote,
} from "../../components/workspace";
import { SourceIcon } from "../../components/source-icon";
import { AvailabilityChart } from "../../components/availability-chart";
import { ErrorRateChart } from "../../components/error-rate-chart";
import { Freshness } from "../../components/service-table";
import { useScope, useResource } from "../../hooks/data";
import type {
  Service,
  Registry,
  Metrics,
  Incident,
  Trace,
  Audit,
  Availability,
  DiagnosticEvent,
} from "../../api/types";
import {
  Panel,
  DataState,
  Empty,
  Status,
  Stat,
  Table,
  Skeleton,
  CodeBlock,
  Notice,
  Pager,
} from "../../components/ui";
import {
  num,
  date,
  duration,
  coverage,
  histogramSummary,
  kindFor,
  counterTotal,
  bytes,
} from "../../lib/metrics";
import CredentialPanel from "../credentials/panel";
import ServiceSettings from "./settings";
import { connectionState, uncounted } from "./connection";
import { queryWith } from "../../lib/navigation";
import { nextTraceCursor, traceSelection } from "../../lib/traces";
import { sdkSnippet, envSnippet, installation } from "../integrations/snippets";
import "../../styles/pages/services.css";
import "../../styles/pages/service-detail.css";
import { reasonLabel } from "../../lib/labels";
const Chart = lazy(() => import("../../components/metric-chart"));

// Seven sections replace the previous eleven tabs. Earlier `tab=` values stay
// valid so bookmarks and shared links open the section that now holds them.
const sections = [
  { value: "overview", label: "Overview" },
  { value: "metrics", label: "Metrics" },
  { value: "incidents", label: "Incidents & events" },
  { value: "traces", label: "Traces" },
  { value: "integration", label: "Setup" },
  { value: "credentials", label: "Ingest keys" },
  { value: "settings", label: "Settings" },
];
const aliases: Record<string, string> = {
  performance: "metrics",
  events: "incidents",
  activity: "settings",
};
const percentiles = ["p50", "p95", "p99"] as const;

function lifecycle(incident: Incident) {
  return incident.resolved
    ? "Resolved"
    : incident.acknowledged
      ? "Acknowledged"
      : "Open";
}

export default function ServiceDetail() {
  const { id = "" } = useParams(),
    { params, update, query } = useScope(),
    requested = params.get("tab") ?? "overview",
    tab = sections.some(
      (section) => section.value === (aliases[requested] ?? requested),
    )
      ? (aliases[requested] ?? requested)
      : "overview",
    [metric, setMetric] = useState(""),
    [percentile, setPercentile] = useState<(typeof percentiles)[number]>("p95");
  const service = useResource<Service>(`services/${id}`, { service: id }),
    registry = useResource<Registry>("registrations"),
    source = registry.value?.data.services.find(
      (value) => value.service === id,
    );
  const reports = (name: string) =>
    source?.metricNames.some((value) => value === name) === true;
  // The Overview tab of a service that answers requests shows how many, how
  // many of them fail and how long they take; any other its first duration.
  const signals = tab === "overview" && reports("http.requests");
  const defaultMetric =
    source?.metricNames.find((value) => value.endsWith("duration")) ??
    source?.metricNames[0];
  const selectedMetric = signals
    ? "http.duration"
    : tab === "metrics" && reports(metric)
      ? metric
      : defaultMetric;
  const metricKind = kindFor(selectedMetric ?? "");
  const histogram = metricKind === "histogram";
  const field = histogram ? (tab === "metrics" ? percentile : "p95") : "value";
  const metricUnit =
    histogram || selectedMetric?.endsWith("_ms")
      ? " ms"
      : ["rss", "heap", "memory"].some((suffix) =>
            selectedMetric?.endsWith(suffix),
          )
        ? " bytes"
        : "";
  const metrics = useResource<Metrics>(
    "metrics",
    {
      service: id,
      metric: selectedMetric,
      aggregate: histogram ? "1" : undefined,
      limit: 250,
    },
    Boolean(selectedMetric) &&
      ["overview", "metrics"].includes(tab) &&
      (!signals || reports("http.duration")),
  );
  const requests = useResource<Metrics>(
      "metrics",
      { service: id, metric: "http.requests", aggregate: "1", limit: 250 },
      signals,
    ),
    errors = useResource<Metrics>(
      "metrics",
      { service: id, metric: "http.errors", aggregate: "1", limit: 250 },
      signals && reports("http.errors"),
    );
  const incidents = useResource<Incident[]>(
    "incidents",
    { service: id, status: "all", limit: 50 },
    tab === "incidents" || tab === "overview",
  );
  const traces = useResource<Trace[]>(
      "traces",
      { service: id, limit: 50, ...traceSelection(params.get("cursor")) },
      tab === "traces",
    ),
    audit = useResource<Audit[]>("audit", { limit: 50 }, tab === "settings");
  const events = useResource<DiagnosticEvent[]>(
    "events",
    { service: id, limit: 50, cursor: params.get("cursor") ?? undefined },
    tab === "incidents",
  );
  const summary = histogramSummary(metrics.value?.data.total),
    covered = coverage(metrics.value?.data);
  const availability = useResource<Availability[]>(
    "availability",
    { service: id, limit: 250 },
    tab === "incidents" || tab === "overview",
  );
  const value = service.value?.data;
  const metadata = registry.value?.metadata?.find(
    (item) => item.service === id,
  );
  const connection = value ? connectionState(value, source) : null;
  const openIncidents = (incidents.value?.data ?? []).filter(
    (incident) => !incident.resolved,
  );
  const chart = (height?: number) => (
    <DataState state={metrics}>
      <Suspense fallback={<Skeleton />}>
        {metrics.value && (
          <Chart
            data={metrics.value.data}
            label={selectedMetric ?? "Measured series"}
            field={field}
            unit={metricUnit}
            height={height}
          />
        )}
      </Suspense>
    </DataState>
  );
  const allMetrics = (
    <button className="text-button" onClick={() => update({ tab: "metrics" })}>
      All metrics <ArrowRight size={14} />
    </button>
  );
  const history = (
    <Panel
      title="Status history"
      aside={
        openIncidents.length ? (
          <button
            className="text-button"
            onClick={() => update({ tab: "incidents" })}
          >
            {openIncidents.length} open incident
            {openIncidents.length === 1 ? "" : "s"}
            <ArrowRight size={14} />
          </button>
        ) : (
          <span className="inline-ok">
            <CircleCheck size={14} aria-hidden="true" /> No open incidents
          </span>
        )
      }
    >
      <DataState state={availability}>
        <AvailabilityChart
          data={availability.value?.data ?? []}
          from={Number(query.from)}
          to={Number(query.to)}
        />
      </DataState>
    </Panel>
  );
  return (
    <div className="workspace-page service-detail-page">
      <header className="service-header">
        <Link className="back-link" to={`/services?${params.toString()}`}>
          <ArrowLeft size={15} /> Services
        </Link>
        <div className="service-header-main">
          <span className="detail-source-icon" aria-hidden="true">
            <SourceIcon type={value?.type ?? source?.type ?? "api"} size={22} />
          </span>
          <div className="service-header-identity">
            <div className="service-header-title">
              <h1>{value?.displayName ?? source?.displayName ?? id}</h1>
              {value && <Status value={value.status} />}
            </div>
            <p className="service-header-meta">
              <span className="mono">{id}</span>
              <span>{value?.type ?? source?.type ?? "Registered source"}</span>
              {value && (
                <span>
                  Last data <Freshness service={value} />
                </span>
              )}
              {connection && (
                <span className={`source-connection ${connection.key}`}>
                  <connection.icon size={14} aria-hidden="true" />
                  {connection.label}
                </span>
              )}
            </p>
            {metadata?.description && (
              <p className="service-header-description">
                {metadata.description}
              </p>
            )}
          </div>
        </div>
      </header>
      <div className="service-sections">
        <SectionNavigation
          id="service-sections"
          label="Service sections"
          value={tab}
          items={sections}
          onChange={(next) => update({ tab: next, cursor: "" })}
        />
      </div>
      <SectionPanel id="service-sections" value={tab}>
        <DataState state={service}>
          {value && (
            <>
              {tab === "overview" && (
                <>
                  <div className="stats-strip detail-summary">
                    <Stat
                      label="Last data"
                      value={
                        value.freshness == null
                          ? "—"
                          : `${duration(value.freshness)} ago`
                      }
                      detail={
                        value.freshness == null
                          ? value.signals.fromTraces
                            ? "Traces, no heartbeat"
                            : uncounted(value)
                              ? "ClickHouse unavailable"
                              : "Waiting for the first heartbeat"
                          : `Expected every ${num(source?.expectedCadenceSeconds, "s")}`
                      }
                    />
                    <Stat
                      label="Instances reporting"
                      value={`${num(value.coverage.reportingInstances)} / ${num(value.coverage.observedInstances)}`}
                      detail={
                        value.instances.length
                          ? value.instances.slice(0, 3).join(", ")
                          : "None observed yet"
                      }
                    />
                    <Stat
                      label="Error rate (last 5 min)"
                      value={
                        value.signals.errorRate == null
                          ? "—"
                          : num(value.signals.errorRate * 100, "%")
                      }
                      detail={
                        value.signals.requests
                          ? `${num(value.signals.errors)} of ${num(value.signals.requests)} ${value.signals.fromTraces ? "traced requests" : "requests"}`
                          : uncounted(value)
                            ? "ClickHouse unavailable"
                            : "No requests reported"
                      }
                    />
                    <Stat
                      label="p95 (last 5 min)"
                      value={num(value.signals.p95, " ms")}
                      detail={
                        value.signals.samples
                          ? `${num(value.signals.samples)} samples`
                          : uncounted(value)
                            ? "ClickHouse unavailable"
                            : "No latency samples"
                      }
                    />
                  </div>
                  {signals && (
                    <div className="chart-row">
                      <Panel
                        title="Requests"
                        className="chart-panel"
                        aside={allMetrics}
                      >
                        <DataState state={requests}>
                          <Suspense fallback={<Skeleton />}>
                            {requests.value && (
                              <Chart
                                data={requests.value.data}
                                label="http.requests"
                                unit=" requests"
                              />
                            )}
                          </Suspense>
                        </DataState>
                      </Panel>
                      {reports("http.errors") && (
                        <Panel
                          title="Error rate"
                          className="chart-panel"
                          aside={<span>Failed requests</span>}
                        >
                          <ErrorRateChart
                            requests={requests}
                            errors={errors}
                            service={id}
                          />
                        </Panel>
                      )}
                      {reports("http.duration") && (
                        <Panel
                          title="Latency"
                          className="chart-panel"
                          aside={<span>p95, milliseconds</span>}
                        >
                          {chart()}
                        </Panel>
                      )}
                    </div>
                  )}
                  <div className="detail-evidence-grid">
                    {signals ? (
                      history
                    ) : (
                      <Panel
                        title={
                          selectedMetric
                            ? `${selectedMetric}${histogram ? " · p95" : ""}`
                            : "Measurements"
                        }
                        aside={selectedMetric && allMetrics}
                      >
                        {selectedMetric ? (
                          chart(200)
                        ) : (
                          <Empty
                            title="No metrics registered"
                            icon={<Activity size={20} />}
                          >
                            Approve metric families in Settings to chart them
                            here.
                          </Empty>
                        )}
                      </Panel>
                    )}
                    <Panel title="Current health">
                      <dl className="evidence-list">
                        <div>
                          <dt>Status</dt>
                          <dd>
                            <Status value={value.status} />
                          </dd>
                        </div>
                        <div>
                          <dt>Reason</dt>
                          <dd>{reasonLabel(value.reason)}</dd>
                        </div>
                        {value.candidate !== value.status && (
                          <div>
                            <dt>Next evaluation</dt>
                            <dd>
                              <Status value={value.candidate} />
                            </dd>
                          </div>
                        )}
                        <div>
                          <dt>Since</dt>
                          <dd>{date(value.since)}</dd>
                        </div>
                        {!value.capabilities.length && (
                          <div>
                            <dt>Capabilities</dt>
                            <dd className="muted">None reported</dd>
                          </div>
                        )}
                        <div>
                          <dt>Depends on</dt>
                          <dd className="dependency-list">
                            {source?.dependencies.length
                              ? source.dependencies.map((dependency) => (
                                  <Link
                                    key={dependency}
                                    className="tag"
                                    to={`/services/${dependency}?${params.toString()}`}
                                  >
                                    {dependency}
                                  </Link>
                                ))
                              : "None"}
                          </dd>
                        </div>
                      </dl>
                      <details className="evidence-details">
                        <summary>How health is decided</summary>
                        <p>
                          Health follows the latest heartbeats and the
                          environment's error and latency thresholds. A status
                          changes only after consecutive observations agree.
                          Without a fresh heartbeat the status shows No
                          heartbeat, which is never counted as healthy. A
                          service that never sent one is judged by the requests
                          in its OpenTelemetry traces. Traces do not hide that
                          heartbeats stopped.
                        </p>
                      </details>
                    </Panel>
                  </div>
                  {!signals && history}
                  {value.capabilities.length > 0 && (
                    <Panel
                      title="Capabilities"
                      aside={
                        <span>
                          {num(value.capabilities.length)} reported by the
                          source
                        </span>
                      }
                    >
                      <ul className="capability-list">
                        {value.capabilities.map((capability) => (
                          <li key={capability.name}>
                            <span>{capability.name.replaceAll("_", " ")}</span>
                            <strong>
                              {capability.state === "available" ? (
                                capability.value == null ? (
                                  "Available"
                                ) : capability.unit === "bytes" ? (
                                  bytes(capability.value)
                                ) : (
                                  num(
                                    capability.value,
                                    ` ${capability.unit ?? ""}`,
                                  )
                                )
                              ) : (
                                <span className="cap-state">
                                  {capability.state.replaceAll("_", " ")}
                                </span>
                              )}
                            </strong>
                            <small>{capability.source}</small>
                          </li>
                        ))}
                      </ul>
                    </Panel>
                  )}
                </>
              )}
              {tab === "metrics" && (
                <>
                  <div className="toolbar metric-toolbar">
                    <Select
                      aria-label="Service metric"
                      adornment="Metric"
                      value={selectedMetric ?? ""}
                      onChange={(event) => setMetric(event.target.value)}
                    >
                      {source?.metricNames.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </Select>
                    {histogram && (
                      <div
                        className="segmented"
                        role="group"
                        aria-label="Percentile"
                      >
                        {percentiles.map((value) => (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={percentile === value}
                            onClick={() => setPercentile(value)}
                          >
                            {value}
                          </button>
                        ))}
                      </div>
                    )}
                    <span className="tag">{metricKind}</span>
                  </div>
                  {selectedMetric ? (
                    <>
                      <div className="stats-strip">
                        {histogram ? (
                          <>
                            <Stat
                              label="Samples"
                              value={
                                metrics.value?.data.total
                                  ? num(summary.count)
                                  : "—"
                              }
                              detail={
                                covered
                                  ? `Recorded ${covered}`
                                  : "Merged across instances"
                              }
                            />
                            {percentiles.map((value) => (
                              <Stat
                                key={value}
                                label={value}
                                value={num(summary[value], " ms")}
                                detail="Bucket estimate"
                              />
                            ))}
                          </>
                        ) : metricKind === "counter" ? (
                          <>
                            <Stat
                              label="Total in range"
                              value={num(counterTotal(metrics.value?.data))}
                              detail={
                                covered
                                  ? `Recorded ${covered}`
                                  : "Sum of interval deltas"
                              }
                            />
                            <Stat
                              label="Points"
                              value={num(metrics.value?.data.points.length)}
                              detail={`${num((metrics.value?.data.resolution ?? 0) / 1000)}s buckets`}
                            />
                          </>
                        ) : (
                          <>
                            <Stat
                              label="Series"
                              value={
                                metrics.value
                                  ? num(
                                      new Set(
                                        metrics.value.data.points.map(
                                          (point) =>
                                            `${point.instance}/${JSON.stringify(point.labels)}`,
                                        ),
                                      ).size,
                                    )
                                  : "—"
                              }
                              detail="Gauges stay separate per instance"
                            />
                            <Stat
                              label="Points"
                              value={num(metrics.value?.data.points.length)}
                              detail={`${num((metrics.value?.data.resolution ?? 0) / 1000)}s buckets`}
                            />
                          </>
                        )}
                      </div>
                      <Panel
                        title={selectedMetric}
                        aside={
                          <span>
                            {histogram
                              ? `${percentile}, milliseconds`
                              : metricKind === "counter"
                                ? "Count per bucket"
                                : "Latest value per bucket"}
                          </span>
                        }
                      >
                        {chart(280)}
                        <details className="evidence-details">
                          <summary>How these values are measured</summary>
                          <p>
                            Counters are interval deltas. Gauges keep each
                            source instance separate. Percentiles are estimated
                            from merged histogram buckets and never averaged.
                          </p>
                        </details>
                      </Panel>
                    </>
                  ) : (
                    <section className="panel">
                      <Empty
                        title="No metrics registered"
                        icon={<Activity size={20} />}
                      >
                        Approve metric families in this service's Settings.
                      </Empty>
                    </section>
                  )}
                </>
              )}
              {tab === "incidents" && (
                <>
                  <Panel
                    title="Incidents"
                    aside={
                      <Link
                        to={`/incidents?${queryWith(params, { status: "all", service: id })}`}
                      >
                        All incidents <ArrowRight size={14} />
                      </Link>
                    }
                  >
                    <DataState state={incidents}>
                      {incidents.value?.data.length ? (
                        <Table
                          caption="Incidents for this service"
                          rows={incidents.value.data}
                          rowKey={(value) => value.id}
                          columns={[
                            {
                              title: "Incident",
                              render: (value) => (
                                <Link
                                  to={`/incidents/${value.id}?${params.toString()}`}
                                >
                                  #{value.id} · {reasonLabel(value.reason)}
                                </Link>
                              ),
                            },
                            {
                              title: "Impact",
                              render: (value) => (
                                <Status value={value.status} />
                              ),
                            },
                            {
                              title: "State",
                              render: (value) => (
                                <Status value={lifecycle(value)} />
                              ),
                            },
                            {
                              title: "Opened",
                              render: (value) => date(value.opened),
                            },
                            {
                              title: "Duration",
                              render: (value) =>
                                value.resolved
                                  ? duration(value.resolved - value.opened)
                                  : `${duration(Date.now() - value.opened)} so far`,
                            },
                          ]}
                        />
                      ) : (
                        <div className="all-clear">
                          <CircleCheck size={18} aria-hidden="true" />
                          <span>
                            <strong>No incidents recorded</strong>
                            <small>
                              Nothing has opened for this service in the
                              retained history.
                            </small>
                          </span>
                        </div>
                      )}
                    </DataState>
                  </Panel>
                  <Panel title="Status history">
                    <DataState state={availability}>
                      <AvailabilityChart
                        data={availability.value?.data ?? []}
                        from={Number(query.from)}
                        to={Number(query.to)}
                      />
                    </DataState>
                  </Panel>
                  <Panel title="Diagnostic events">
                    <DataState state={events}>
                      {events.value?.data.length ? (
                        <>
                          <Table
                            caption="Diagnostic events"
                            rows={events.value.data}
                            rowKey={(value) => String(value.id)}
                            columns={[
                              {
                                title: "Event",
                                render: (value) => (
                                  <span className="mono">{value.code}</span>
                                ),
                              },
                              {
                                title: "Severity",
                                render: (value) => (
                                  <Status
                                    value={
                                      value.severity[0].toUpperCase() +
                                      value.severity.slice(1)
                                    }
                                  />
                                ),
                              },
                              {
                                title: "Measured",
                                render: (value) => date(value.measured),
                              },
                              {
                                title: "Received",
                                render: (value) => date(value.received),
                              },
                              {
                                title: "Duration",
                                render: (value) => num(value.duration, " ms"),
                              },
                            ]}
                          />
                          <Pager
                            cursor={events.value?.nextCursor}
                            onNext={(cursor) => update({ cursor })}
                            onReset={() => update({ cursor: "" })}
                          />
                        </>
                      ) : (
                        <Empty
                          title="No diagnostic events"
                          icon={<Activity size={20} />}
                        >
                          Registered diagnostic codes appear here when the
                          source reports them. No events does not mean every
                          operation succeeded.
                        </Empty>
                      )}
                    </DataState>
                  </Panel>
                </>
              )}
              {tab === "traces" && (
                <Panel
                  title="Sampled traces"
                  aside={
                    <Link to={`/traces?${queryWith(params, { service: id })}`}>
                      Search traces <ArrowRight size={14} />
                    </Link>
                  }
                >
                  <DataState state={traces}>
                    {traces.value?.data.length ? (
                      <Table
                        caption="Sampled traces"
                        rows={traces.value.data}
                        rowKey={(value) => value.id}
                        columns={[
                          {
                            title: "Trace",
                            render: (value) => (
                              <Link
                                className="mono"
                                to={`/traces/${value.id}?${queryWith(params, { service: id, cursor: params.get("cursor") ?? undefined })}`}
                              >
                                {/* Ids start with their second; the end tells traces apart. */}
                                …{value.id.slice(-16)}
                              </Link>
                            ),
                          },
                          {
                            title: "Started",
                            render: (value) => date(value.start),
                          },
                          {
                            title: "Duration",
                            render: (value) => num(value.duration, " ms"),
                          },
                          {
                            title: "Spans",
                            render: (value) => num(value.spans),
                          },
                          {
                            title: "Errors",
                            render: (value) =>
                              value.errors ? (
                                <Status value={`Failed · ${value.errors}`} />
                              ) : (
                                <span className="muted">0</span>
                              ),
                          },
                        ]}
                      />
                    ) : (
                      <Empty
                        title={
                          traces.value?.nextCursor
                            ? "No traces on this page"
                            : params.has("cursor")
                              ? "No more traces in this time range"
                              : "No traces sampled"
                        }
                        icon={<Route size={20} />}
                      >
                        {traces.value?.nextCursor
                          ? "Use Next page to search older traces in this time range."
                          : "Traces appear when this service samples requests. Sampling and retention can leave gaps; no spans are invented."}
                      </Empty>
                    )}
                  </DataState>
                  {(params.has("cursor") || traces.value?.nextCursor) && (
                    <Pager
                      cursor={nextTraceCursor(
                        traces.value?.nextCursor,
                        traces.url,
                      )}
                      onNext={(cursor) => update({ cursor })}
                      onReset={() => update({ cursor: "" })}
                    />
                  )}
                </Panel>
              )}
              {tab === "credentials" &&
                (source ? (
                  <CredentialPanel source={source} />
                ) : (
                  <DataState state={registry}>{null}</DataState>
                ))}
              {tab === "settings" &&
                (source ? (
                  <>
                    <ServiceSettings source={source} metadata={metadata} />
                    <Panel
                      title="Recent changes"
                      aside={
                        <Link
                          to={`/settings?${queryWith(params, { section: "audit" })}`}
                        >
                          Full audit history <ArrowRight size={14} />
                        </Link>
                      }
                    >
                      <DataState state={audit}>
                        {(() => {
                          const rows = (audit.value?.data ?? []).filter(
                            (value) =>
                              JSON.stringify([
                                value.before,
                                value.after,
                              ]).includes(id),
                          );
                          return rows.length ? (
                            <Table
                              caption="Recent changes to this service"
                              rows={rows}
                              rowKey={(value) => value.id}
                              columns={[
                                {
                                  title: "When",
                                  render: (value) => date(value.at),
                                },
                                {
                                  title: "Change",
                                  render: (value) => (
                                    <span className="mono">{value.kind}</span>
                                  ),
                                },
                                { title: "By", render: (value) => value.actor },
                                {
                                  title: "Reason",
                                  render: (value) => value.reason,
                                },
                                {
                                  title: "Revision",
                                  render: (value) => value.revision,
                                },
                              ]}
                            />
                          ) : (
                            <Empty title="No recent changes">
                              Changes to this service from the latest 50
                              environment audit records appear here.
                            </Empty>
                          );
                        })()}
                      </DataState>
                    </Panel>
                  </>
                ) : (
                  <DataState state={registry}>{null}</DataState>
                ))}
              {tab === "integration" && source && (
                <>
                  <Panel title="Connect this service">
                    <ol className="setup-steps">
                      <li>
                        <span className="setup-step-number">1</span>
                        <div>
                          <h3>Install the SDK</h3>
                          <p>
                            Build the private SDK and add it to your project.
                          </p>
                          <CodeBlock
                            label="Private SDK installation"
                            value={installation}
                          />
                        </div>
                      </li>
                      <li>
                        <span className="setup-step-number">2</span>
                        <div>
                          <h3>Configure the environment</h3>
                          <p>
                            Set these variables in the service. Issue the ingest
                            key under{" "}
                            <button
                              className="text-button"
                              onClick={() => update({ tab: "credentials" })}
                            >
                              Ingest keys
                            </button>
                            ; it is shown only once.
                          </p>
                          <CodeBlock
                            label="Environment configuration"
                            value={envSnippet(source)}
                          />
                        </div>
                      </li>
                      <li>
                        <span className="setup-step-number">3</span>
                        <div>
                          <h3>Instrument the service</h3>
                          <p>
                            Report heartbeats and the approved measurements.
                            First data appears on the Overview tab.
                          </p>
                          <CodeBlock
                            label="Node.js integration"
                            value={sdkSnippet(source)}
                          />
                        </div>
                      </li>
                    </ol>
                  </Panel>
                  <EvidenceNote title="Integration requirements">
                    <Notice>
                      Label requests with route templates, never raw paths: past
                      the service's series limit (series sent in the last hour),
                      new series are dropped. Store ingest credentials
                      server-side. Continue measured heartbeats at the approved
                      cadence. Database executors must enforce deadlines and
                      cancellation.
                    </Notice>
                  </EvidenceNote>
                </>
              )}
            </>
          )}
        </DataState>
      </SectionPanel>
    </div>
  );
}
