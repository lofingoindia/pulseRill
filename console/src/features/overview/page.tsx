import {
  lazy,
  Suspense,
  useEffect,
  useState,
  type CSSProperties,
} from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  Plus,
  Boxes,
  CircleCheck,
  CircleAlert,
  TriangleAlert,
  CircleHelp,
  Server,
  Radio,
  HeartOff,
  HeartPulse,
  WifiOff,
  Activity,
  CircleX,
  Hourglass,
  CloudOff,
  Clock3,
} from "lucide-react";
import { useScope, useResource } from "../../hooks/data";
import { useAuth } from "../auth/context";
import type {
  Overview,
  Metrics,
  Availability,
  Incident,
  Queue,
} from "../../api/types";
import {
  PageHeading,
  Panel,
  DataState,
  Empty,
  Status,
  Skeleton,
} from "../../components/ui";
import {
  counterTotal,
  coverage,
  histogramSummary,
  perMinute,
  num,
  duration,
  ago,
  date,
} from "../../lib/metrics";
import {
  health,
  rangeLabel,
  failedOf,
  formatPercent,
  checkShare,
  problemsFirst,
  type HealthPart,
} from "../../lib/health";
import { queueStateLabel, reasonLabel } from "../../lib/labels";
import { Tooltip } from "../../components/tooltip";
import { Onboarding } from "../services/onboarding";
import { backlog, oldestAge } from "../../lib/queues";
import { queryWith } from "../../lib/navigation";
import { ServiceTable } from "../../components/service-table";
import { ErrorRateChart } from "../../components/error-rate-chart";
import "../../styles/pages/overview.css";
const Chart = lazy(() => import("../../components/metric-chart"));

// The services listed; the Services page has them all.
const SERVICE_ROWS = 10;

// A KPI's secondary line while its data is loading or failed to load.
function pending(state: { loading: boolean; error?: Error; value?: unknown }) {
  if (state.value) return null;
  if (state.error) return "Couldn't load";
  return state.loading ? "Loading…" : null;
}
const toneIcon = {
  down: CircleAlert,
  degraded: TriangleAlert,
  warning: TriangleAlert,
  healthy: CircleCheck,
  unknown: CircleHelp,
} as const;
const partIcon = {
  heartbeat: HeartPulse,
  errors: CircleX,
  volume: Activity,
  "no-heartbeat": HeartOff,
  "not-reporting": WifiOff,
  "no-requests": Activity,
  "no-request-data": CloudOff,
  waiting: Hourglass,
} as const;
// One reason behind the headline as a compact chip; the sentence it stands
// for is read out from the headline's visually hidden text.
function ReasonChip({ part }: { part: HealthPart }) {
  const Icon =
    part.kind === "errors" && part.tone === "healthy"
      ? CircleCheck
      : partIcon[part.kind];
  return (
    <span className={`reason-chip tone-${part.tone}`} data-kind={part.kind}>
      <Icon size={13} strokeWidth={2.2} aria-hidden="true" />
      {part.label}
    </span>
  );
}

export default function OverviewPage() {
  const { catalog, scope, params, service, query } = useScope(),
    { session } = useAuth(),
    [add, setAdd] = useState(false);
  const overview = useResource<Overview>("overview"),
    requests = useResource<Metrics>("metrics", {
      metric: "http.requests",
      aggregate: "1",
      limit: 250,
    }),
    // For the error rate: one line of all services, so that it keeps fine slots
    // where the requests per service above need coarser ones to fit.
    allRequests = useResource<Metrics>("metrics", {
      metric: "http.requests",
      aggregate: "all",
      limit: 250,
    }),
    errors = useResource<Metrics>("metrics", {
      metric: "http.errors",
      aggregate: "all",
      limit: 250,
    }),
    latency = useResource<Metrics>("metrics", {
      metric: "http.duration",
      aggregate: "1",
      limit: 250,
    }),
    availability = useResource<Availability[]>("availability", { limit: 250 }),
    recentIncidents = useResource<Incident[]>("incidents", {
      status: "all",
      limit: 6,
    }),
    queues = useResource<Queue[]>("queues", { limit: 10 });
  const viewer = session?.user.role === "Viewer";
  const sources = (overview.value?.data.services ?? []).filter(
      (value) => !service || value.service === service,
    ),
    open = (overview.value?.data.incidents ?? []).filter(
      (value) => !service || value.service === service,
    ),
    recent = (recentIncidents.value?.data ?? []).filter(
      (value) => value.resolved,
    );
  // Services and incidents appear together: on a phone one is above the other.
  // But the services do not wait long for incidents that are over.
  const complete = Boolean(recentIncidents.url),
    waiting = Boolean(overview.url) && !complete,
    [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setWaited(true), 1000);
    return () => clearTimeout(timer);
  }, [waiting]);
  const settled = Boolean(overview.url) && (complete || waited),
    board = {
      ...overview,
      loading: overview.loading || !settled,
      value: settled && overview.value,
    };
  // How many services are listed is known from the first answer on. Until then
  // nothing is below the table that it could push away, and when another range
  // is read its skeleton is as tall as the table was.
  const [rows, setRows] = useState<number>(),
    listed = Math.min(SERVICE_ROWS, sources.length),
    placed = settled || rows !== undefined;
  if (board.value && listed !== rows) setRows(listed);
  const histogram = histogramSummary(latency.value?.data.total),
    volume = counterTotal(requests.value?.data),
    failures = counterTotal(errors.value?.data),
    // The same for all three: it follows from the range and the history.
    covered = coverage(requests.value?.data);
  const observed =
      availability.value?.data.filter(
        (point) => !service || point.service === service,
      ) ?? [],
    checks = checkShare(observed);
  if (catalog && !catalog.scopes.length)
    return (
      <div className="overview-page first-run">
        <PageHeading title="Overview" description="Welcome to PulseRill." />
        <section className="welcome panel">
          <span className="welcome-icon" aria-hidden="true">
            <Radio size={22} />
          </span>
          <h2>Connect your first application</h2>
          <p>
            Create an application, register a service and start receiving
            telemetry. It takes a few minutes.
          </p>
          <ol className="welcome-steps">
            <li>
              <span>1</span>
              <strong>Create an application</strong>
              <small>Group services by product and environment.</small>
            </li>
            <li>
              <span>2</span>
              <strong>Register a service</strong>
              <small>Choose a profile and issue an ingest key.</small>
            </li>
            <li>
              <span>3</span>
              <strong>Send telemetry</strong>
              <small>Install the SDK and watch the first data arrive.</small>
            </li>
          </ol>
          <Link className="button primary" to="/applications">
            Create an application <ArrowRight size={16} />
          </Link>
        </section>
      </div>
    );
  // One plain sentence that answers "is anything wrong right now?", and why.
  // Wait for the counters too, so the headline never contradicts the KPIs.
  const status =
    overview.value &&
    (requests.value || requests.error) &&
    (errors.value || errors.error)
      ? health({
          statuses: sources.map((value) => value.status),
          // undefined = failed to load (unknown), null = none reported.
          requests: requests.value ? volume : requests.error ? undefined : null,
          errors: errors.value ? failures : errors.error ? undefined : null,
          range: params.has("from")
            ? "the selected range"
            : rangeLabel(params.get("range")),
        })
      : null;
  const StatusIcon = status ? toneIcon[status.tone] : CircleHelp;
  // The KPI card shows the same rate, clamp and tone as the headline.
  const errorRate = status?.errorRate ?? null,
    failed = failedOf(volume, failures),
    errorTone = status?.parts.find((part) => part.kind === "errors")?.tone,
    errorCard =
      errorTone === "down" ? "bad" : errorTone === "warning" ? "warn" : "";
  // Share of reported heartbeat checks that were Healthy or Idle. Checks with
  // no heartbeat and time without data are left out, so this is not uptime
  // and is never labelled as such; with nothing reported it is hidden.
  const checksHealthy =
    checks.percent == null ? null : formatPercent(checks.percent);
  const latencyEmpty =
    latency.value != null && !latency.value.data.points.length;
  const queueList = queues.value?.data ?? [];
  return (
    <div className="overview-page">
      <PageHeading
        title="Overview"
        description={
          status ? (
            <span className={`overview-headline ${status.tone}`}>
              <span className="overview-state">
                <span className="overview-state-icon" aria-hidden="true">
                  <StatusIcon size={15} strokeWidth={2.2} />
                </span>
                <strong>{status.text}</strong>
              </span>
              <span className="sr-only">: {status.detail}</span>
              <span className="reason-chips" aria-hidden="true">
                {status.parts.map((part) => (
                  <ReasonChip key={`${part.kind}/${part.label}`} part={part} />
                ))}
              </span>
            </span>
          ) : (
            <span className="overview-headline">Loading current health…</span>
          )
        }
        action={
          !viewer && (
            <button
              className="button primary"
              onClick={() => setAdd(true)}
              disabled={!scope.app}
            >
              <Plus size={16} />
              Add service
            </button>
          )
        }
      />
      <section className="kpi-row" aria-label="Key measurements">
        <div className="kpi">
          <span>Requests</span>
          <strong>{num(volume)}</strong>
          <small>
            {pending(requests) ??
              (volume != null
                ? `${num(perMinute(requests.value?.data))} per minute`
                : "No requests in this range")}
          </small>
          <small className="covered">
            {covered
              ? `Recorded ${covered}`
              : volume != null && "In the selected range"}
          </small>
        </div>
        <div className={`kpi ${errorCard}`}>
          <span>Error rate</span>
          <strong>
            {errorRate == null
              ? "—"
              : // The card keeps two decimals; a real but tiny rate never
                // reads as 0%.
                errorRate > 0 && errorRate < 0.005
                ? "<0.01%"
                : num(errorRate, "%")}
          </strong>
          <small>
            {pending(requests) ??
              pending(errors) ??
              (!volume
                ? "No requests"
                : failed
                  ? `${num(failed)} failed request${failed === 1 ? "" : "s"}`
                  : "No failed requests")}
          </small>
        </div>
        <div className="kpi">
          <span>Latency p95</span>
          <strong>{num(histogram.p95, " ms")}</strong>
          <small>
            {pending(latency) ??
              `p50 ${num(histogram.p50, " ms")} · p99 ${num(histogram.p99, " ms")}`}
          </small>
        </div>
        <Link
          className={`kpi kpi-link ${open.length ? "bad" : ""}`}
          to={`/incidents?${params.toString()}`}
        >
          <span>Open incidents</span>
          <strong>{overview.value ? num(open.length) : "—"}</strong>
          <small>
            {overview.value
              ? open.length
                ? "Needs attention"
                : "Nothing open"
              : pending(overview)}
          </small>
        </Link>
      </section>
      <div
        className={`overview-grid ${placed ? "" : "opening"}`}
        style={{ "--rows": rows } as CSSProperties}
      >
        <Panel
          title="Services"
          className="overview-services"
          aside={
            <span className="panel-aside-group">
              {checksHealthy && (
                <Tooltip
                  focusable
                  content="Heartbeat checks that reported Healthy or Idle in this range. Checks with no heartbeat and time with no data aren't counted."
                >
                  <span
                    className={`checks-chip ${
                      // Green only beside a confirmed headline: a service
                      // with no heartbeat left its checks out of the share.
                      checks.fine < checks.reported ||
                      status?.tone !== "healthy"
                        ? "partial"
                        : ""
                    }`}
                  >
                    <HeartPulse size={13} aria-hidden="true" />
                    {checksHealthy} of checks healthy
                  </span>
                </Tooltip>
              )}
              {sources.length > SERVICE_ROWS && (
                <span>
                  {SERVICE_ROWS} of {num(sources.length)}
                </span>
              )}
              <Link to={`/services?${params.toString()}`}>
                All services <ArrowRight size={14} />
              </Link>
            </span>
          }
        >
          <DataState state={board}>
            {sources.length ? (
              <ServiceTable
                services={problemsFirst(sources).slice(0, SERVICE_ROWS)}
                instances={false}
                availability={availability.value?.data}
                range={{ from: Number(query.from), to: Number(query.to) }}
              />
            ) : (
              <Empty
                title="No services registered"
                icon={<Server size={20} />}
                action={
                  !viewer && (
                    <button
                      className="button secondary"
                      onClick={() => setAdd(true)}
                    >
                      <Plus size={16} /> Add your first service
                    </button>
                  )
                }
              >
                Register a service to start collecting health and metrics.
              </Empty>
            )}
          </DataState>
        </Panel>
        <Panel
          title="Incidents"
          className="overview-incidents"
          aside={
            <Link to={`/incidents?${queryWith(params, { status: "all" })}`}>
              History <ArrowRight size={14} />
            </Link>
          }
        >
          <DataState state={board}>
            {open.length ? (
              <ul className="incident-feed" aria-label="Open incidents">
                {open.slice(0, 5).map((incident) => (
                  <li key={incident.id}>
                    <Link
                      className={`incident-row ${incident.status.toLowerCase()}`}
                      to={`/incidents/${incident.id}?${params.toString()}`}
                    >
                      <Status value={incident.status} />
                      <span>
                        <strong>{incident.service}</strong>
                        <small>{reasonLabel(incident.reason)}</small>
                      </span>
                      <small>{ago(incident.opened)}</small>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="all-clear">
                <CircleCheck size={18} aria-hidden="true" />
                <span>
                  <strong>No open incidents</strong>
                  <small>
                    A service that stops reporting shows as No heartbeat.
                  </small>
                </span>
              </div>
            )}
          </DataState>
          {board.value && recent.length > 0 && (
            <>
              <h3 className="feed-heading">Recently resolved</h3>
              <ul
                className="incident-feed compact"
                aria-label="Recently resolved"
              >
                {recent.slice(0, 4).map((incident) => (
                  <li key={incident.id}>
                    <Link
                      className="incident-row"
                      to={`/incidents/${incident.id}?${params.toString()}`}
                    >
                      <Status value="Resolved" />
                      <span>
                        <strong>{incident.service}</strong>
                        <small>
                          {incident.status === "Unknown"
                            ? "No heartbeat"
                            : `Was ${incident.status.toLowerCase()}`}{" "}
                          · {reasonLabel(incident.reason)}
                        </small>
                      </span>
                      <small>{date(incident.resolved)}</small>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Panel>
      </div>
      {placed && (
        <>
          <div className="chart-row">
            <Panel
              title="Request volume"
              className="chart-panel"
              aside={
                <Link to={`/performance?${params.toString()}`}>
                  Performance <ArrowRight size={14} />
                </Link>
              }
            >
              <DataState state={requests}>
                <Suspense fallback={<Skeleton />}>
                  {requests.value && (
                    <Chart
                      data={requests.value.data}
                      label="Requests per bucket"
                      unit=" requests"
                    />
                  )}
                </Suspense>
              </DataState>
            </Panel>
            <Panel
              title="Error rate"
              className="chart-panel"
              aside={<span>Failed requests</span>}
            >
              <ErrorRateChart
                requests={allRequests}
                errors={errors}
                service={service || "All services"}
              />
            </Panel>
            <Panel
              title="Latency"
              className="chart-panel"
              aside={<span>p95, milliseconds</span>}
            >
              <DataState state={latency}>
                {latencyEmpty ? (
                  <p className="compact-empty">
                    <Clock3 size={16} aria-hidden="true" />
                    No latency reported in this range
                  </p>
                ) : (
                  <Suspense fallback={<Skeleton />}>
                    {latency.value && (
                      <Chart
                        data={latency.value.data}
                        field="p95"
                        unit=" ms"
                        label="Response latency p95"
                      />
                    )}
                  </Suspense>
                )}
              </DataState>
            </Panel>
          </div>
          {queueList.length > 0 && (
            <Panel
              title="Queues"
              className="overview-queues"
              aside={
                <Link to={`/queues?${params.toString()}`}>
                  Queues & Workers <ArrowRight size={14} />
                </Link>
              }
            >
              <ul className="queue-list">
                {queueList.map((value) => {
                  const waiting = backlog(value),
                    age = oldestAge(value);
                  return (
                    <li
                      key={`${value.service}/${value.engine}/${value.queue}/${value.vhost ?? ""}`}
                    >
                      <span className="queue-name">
                        <Boxes size={15} aria-hidden="true" />
                        <span>
                          <strong>{value.displayName}</strong>
                          <small>
                            {value.engine} · {value.service}
                          </small>
                        </span>
                      </span>
                      {waiting?.state === "available" && (
                        <span className="queue-backlog">
                          <strong>{num(waiting.value)}</strong>
                          <small>
                            {waiting.name.replaceAll("_", " ")}
                            {age != null && ` · oldest ${duration(age * 1000)}`}
                          </small>
                        </span>
                      )}
                      <Status value={queueStateLabel(value.observationState)} />
                    </li>
                  );
                })}
              </ul>
            </Panel>
          )}
        </>
      )}
      {add && (
        <Onboarding
          key={`${scope.app}/${scope.environment}`}
          onClose={() => setAdd(false)}
        />
      )}
    </div>
  );
}
