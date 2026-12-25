import { useState } from "react";
import { useParams, Link } from "react-router-dom";
import {
  ArrowLeft,
  BellRing,
  ChartNoAxesCombined,
  CircleCheck,
  History,
  Route,
  TriangleAlert,
} from "lucide-react";
import { useScope, useResource } from "../../hooks/data";
import { useAuth } from "../auth/context";
import { useAction } from "../../hooks/action";
import type { Incident } from "../../api/types";
import {
  PageHeading,
  Panel,
  DataState,
  Table,
  Status,
  Pager,
  Empty,
  Dialog,
  Reason,
  Submit,
  Notice,
} from "../../components/ui";
import {
  SectionNavigation,
  SectionPanel,
  EvidenceNote,
} from "../../components/workspace";
import { date, duration } from "../../lib/metrics";
import { queryWith } from "../../lib/navigation";
import "../../styles/pages/incidents.css";
import { Form } from "../../components/form";
import { alertOutcomeLabel, reasonLabel } from "../../lib/labels";

const lifecycle = (incident: Incident) =>
  incident.resolved
    ? "Resolved"
    : incident.acknowledged
      ? "Acknowledged"
      : "Open";
const lasted = (incident: Incident) =>
  duration((incident.resolved ?? Date.now()) - incident.opened);
/** The time range of an incident, with what led up to it and the recovery. */
const around = (incident: Incident) => ({
  from: String(incident.opened - 15 * 60000),
  to: String((incident.resolved ?? Date.now()) + 5 * 60000),
  range: "custom",
});

function Lifecycle({ incident }: { incident: Incident }) {
  const value = lifecycle(incident);
  return (
    <span className={`lifecycle ${value.toLowerCase()}`}>
      {value === "Resolved" ? (
        <CircleCheck size={14} aria-hidden="true" />
      ) : value === "Acknowledged" ? (
        <BellRing size={14} aria-hidden="true" />
      ) : (
        <TriangleAlert size={14} aria-hidden="true" />
      )}
      {value}
    </span>
  );
}

export default function IncidentsPage() {
  const { id } = useParams();
  return id ? <IncidentDetail id={id} /> : <IncidentList />;
}

function IncidentList() {
  const { params, update } = useScope();
  const status = ["open", "resolved", "all"].includes(
    params.get("status") ?? "",
  )
    ? params.get("status")!
    : "open";
  const incidents = useResource<Incident[]>("incidents", {
      status,
      cursor: params.get("cursor") ?? undefined,
      limit: 50,
    }),
    // The open count labels the tab even while another tab is showing.
    open = useResource<Incident[]>(
      "incidents",
      { status: "open", limit: 50 },
      status !== "open",
    );
  const openRows =
    status === "open" && !params.get("cursor")
      ? incidents.value?.data
      : open.value?.data;
  const openCount =
    openRows == null
      ? undefined
      : `${openRows.length}${(status === "open" ? incidents : open).value?.nextCursor ? "+" : ""}`;
  const rows = incidents.value?.data ?? [];
  const acknowledged = rows.filter(
    (value) => !value.resolved && value.acknowledged,
  ).length;
  return (
    <div className="workspace-page incidents-page">
      <PageHeading
        title="Incidents"
        description={
          status === "open" && incidents.value
            ? rows.length
              ? `${rows.length} open${acknowledged ? `, ${acknowledged} acknowledged` : ""}. Incidents resolve automatically when the service recovers.`
              : "Nothing needs attention right now."
            : "Incidents open when a service is down or degraded for consecutive checks, or stops reporting."
        }
      />
      <SectionNavigation
        id="incident-status"
        label="Incident status"
        value={status}
        items={[
          {
            value: "open",
            label: openCount ? `Open (${openCount})` : "Open",
          },
          { value: "resolved", label: "Resolved" },
          { value: "all", label: "All" },
        ]}
        onChange={(value) => update({ status: value })}
      />
      <SectionPanel id="incident-status" value={status}>
        <Panel
          title={
            status === "open"
              ? "Open incidents"
              : status === "resolved"
                ? "Resolved incidents"
                : "All incidents"
          }
          className="incident-list"
          aside={
            incidents.value && (
              <span>
                {rows.length} {rows.length === 1 ? "incident" : "incidents"}
                {incidents.value.nextCursor || params.get("cursor")
                  ? " on this page"
                  : ""}
              </span>
            )
          }
        >
          <DataState state={incidents}>
            {rows.length ? (
              <Table
                caption="Incidents"
                rows={rows}
                rowKey={(value) => value.id}
                columns={[
                  {
                    title: "Incident",
                    render: (value) => (
                      <Link
                        className="incident-title"
                        to={`/incidents/${value.id}?${queryWith(params)}`}
                      >
                        <Status value={value.status} />
                        <span>
                          <strong>{value.service}</strong>
                          <small>
                            #{value.id} · {reasonLabel(value.reason)}
                          </small>
                        </span>
                      </Link>
                    ),
                  },
                  {
                    title: "State",
                    render: (value) => <Lifecycle incident={value} />,
                  },
                  {
                    title: "Opened",
                    render: (value) => date(value.opened),
                  },
                  {
                    title: "Duration",
                    render: (value) => (
                      <span className={value.resolved ? "" : "ongoing"}>
                        {lasted(value)}
                        {!value.resolved && <small>ongoing</small>}
                      </span>
                    ),
                  },
                  {
                    title: "Last update",
                    render: (value) => date(value.updated),
                  },
                ]}
              />
            ) : status === "open" ? (
              <div className="incidents-clear">
                <span aria-hidden="true">
                  <CircleCheck size={22} />
                </span>
                <strong className="empty-title">No open incidents</strong>
                <p>
                  No service in this scope has a sustained failure. One that
                  stops reporting shows as No heartbeat, and an incident opens
                  after about five minutes.
                </p>
                <button
                  className="button secondary"
                  onClick={() => update({ status: "all" })}
                >
                  <History size={15} /> View incident history
                </button>
              </div>
            ) : (
              <Empty
                title={
                  status === "resolved"
                    ? "No resolved incidents"
                    : "No incidents recorded"
                }
                icon={<History size={20} />}
              >
                Nothing matches this scope. Incidents are kept for the retention
                period set in Settings.
              </Empty>
            )}
          </DataState>
          {(incidents.value?.nextCursor || params.get("cursor")) && (
            <Pager
              cursor={incidents.value?.nextCursor}
              onNext={(value) => update({ cursor: value })}
              onReset={() => update({ cursor: "" })}
            />
          )}
        </Panel>
      </SectionPanel>
      <EvidenceNote title="How incidents open and resolve">
        <p>
          An incident opens after a service fails the configured number of
          consecutive health checks, and resolves after it recovers for the
          configured number of checks or its ingestion is suspended.
          Acknowledging records that someone is looking; it does not change
          health or close the incident.
        </p>
        <p>
          An incident also opens when every instance of a service stops
          reporting for about five minutes. The service may have crashed, or it
          cannot reach the collector. This incident ends within minutes after
          the service reports again without a failure. For a job that runs once
          an hour or once a day, set the expected cadence in its service
          settings, so the time between two runs is not taken for an outage.
        </p>
      </EvidenceNote>
    </div>
  );
}

const timelineTone: Record<string, string> = {
  opened: "down",
  stopped_reporting: "down",
  resolved: "healthy",
  recovered: "healthy",
  acknowledged: "info",
};

function IncidentDetail({ id }: { id: string }) {
  const { scope, params } = useScope(),
    { session } = useAuth(),
    action = useAction(),
    [ack, setAck] = useState(false);
  const detail = useResource<Incident>(`incidents/${id}`);
  const incident = detail.value?.data;
  const outcomeLabel = (outcome: string | null) =>
    alertOutcomeLabel(outcome, incident?.externalAlertsConfigured === true);
  const canAcknowledge =
    incident &&
    !incident.resolved &&
    !incident.acknowledged &&
    session?.user.role !== "Viewer";
  return (
    <div className="workspace-page incidents-page incident-detail">
      <PageHeading
        back={
          <Link
            className="back-link"
            to={`/incidents?${queryWith(params, { status: params.get("status") ?? undefined })}`}
          >
            <ArrowLeft size={14} aria-hidden="true" /> Incidents
          </Link>
        }
        title={`Incident #${id}`}
        description={
          incident
            ? `${incident.service} · ${reasonLabel(incident.reason)}`
            : "Loading incident…"
        }
        action={
          incident && (
            <>
              <Link
                className="button secondary"
                to={`/services/${encodeURIComponent(incident.service)}?${queryWith(params, around(incident))}`}
              >
                <ChartNoAxesCombined size={15} aria-hidden="true" /> Metrics
              </Link>
              <Link
                className="button secondary"
                to={`/traces?${queryWith(params, { ...around(incident), service: incident.service, status: "error" })}`}
              >
                <Route size={15} aria-hidden="true" /> Failed traces
              </Link>
              {canAcknowledge && (
                <button className="button primary" onClick={() => setAck(true)}>
                  <BellRing size={15} /> Acknowledge incident
                </button>
              )}
            </>
          )
        }
      />
      <DataState state={detail}>
        {incident && (
          <>
            <section
              className={`incident-summary ${lifecycle(incident).toLowerCase()}`}
              aria-label="Incident summary"
            >
              <div>
                <span>Impact</span>
                <Status value={incident.status} />
              </div>
              <div>
                <span>State</span>
                <Lifecycle incident={incident} />
              </div>
              <div>
                <span>{incident.resolved ? "Lasted" : "Open for"}</span>
                <strong>{lasted(incident)}</strong>
              </div>
              <div>
                <span>Opened</span>
                <strong>{date(incident.opened)}</strong>
              </div>
              <div>
                <span>Service</span>
                <Link
                  to={`/services/${encodeURIComponent(incident.service)}?${queryWith(params)}`}
                >
                  {incident.service}
                </Link>
              </div>
            </section>
            <div className="incident-detail-grid">
              <Panel title="Timeline">
                {incident.timeline?.length ? (
                  <ol className="timeline">
                    {[...incident.timeline].reverse().map((value, index) => (
                      <li
                        key={index}
                        className={timelineTone[value.code] ?? "neutral"}
                      >
                        <span className="timeline-dot" aria-hidden="true" />
                        <div>
                          <strong>{reasonLabel(value.code)}</strong>
                          {value.reason && <p>{value.reason}</p>}
                          <small>
                            {date(value.at)}
                            {value.actor ? ` · ${value.actor}` : ""}
                          </small>
                        </div>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <Empty title="No timeline events">
                    Lifecycle events appear as the incident changes.
                  </Empty>
                )}
              </Panel>
              <div className="incident-side">
                <Panel title="Details">
                  <dl className="evidence-list">
                    <div>
                      <dt>Reason</dt>
                      <dd>{reasonLabel(incident.reason)}</dd>
                    </div>
                    <div>
                      <dt>Opened</dt>
                      <dd>{date(incident.opened)}</dd>
                    </div>
                    <div>
                      <dt>Last update</dt>
                      <dd>{date(incident.updated)}</dd>
                    </div>
                    <div>
                      <dt>Acknowledged</dt>
                      <dd>
                        {incident.acknowledged
                          ? `${date(incident.acknowledged)}${incident.actor ? ` by ${incident.actor}` : ""}`
                          : "Not yet"}
                      </dd>
                    </div>
                    <div>
                      <dt>Resolved</dt>
                      <dd>
                        {incident.resolved
                          ? date(incident.resolved)
                          : "Still open"}
                      </dd>
                    </div>
                  </dl>
                </Panel>
                <Panel
                  title="Alert delivery"
                  aside={
                    <span>
                      {incident.alerts?.length ?? 0}{" "}
                      {incident.alerts?.length === 1 ? "record" : "records"}
                    </span>
                  }
                >
                  {!incident.externalAlertsConfigured && (
                    <p className="panel-note">
                      No alert receiver is configured. Incidents appear only in
                      this Console.
                    </p>
                  )}
                  {incident.alerts?.length ? (
                    <Table
                      caption="Alert delivery"
                      mobileCards={false}
                      rows={incident.alerts}
                      rowKey={(value) => value.event}
                      columns={[
                        { title: "Event", render: (value) => value.event },
                        {
                          title: "Attempts",
                          render: (value) => value.attempts,
                        },
                        {
                          title: "Outcome",
                          render: (value) =>
                            value.delivered ? (
                              <span>
                                {outcomeLabel(value.outcome ?? "accepted")}
                                <small>{date(value.delivered)}</small>
                              </span>
                            ) : (
                              <span className="muted">
                                {outcomeLabel(value.outcome)}
                              </span>
                            ),
                        },
                      ]}
                    />
                  ) : (
                    <p className="panel-note">
                      No external alerts were sent for this incident. Alerts are
                      configured per environment in Settings.
                    </p>
                  )}
                </Panel>
              </div>
            </div>
          </>
        )}
      </DataState>
      {ack && (
        <Dialog
          title="Acknowledge incident"
          className="confirmation-dialog ack-dialog"
          onClose={() => setAck(false)}
        >
          <p>
            Let others know you are looking into{" "}
            <strong>{incident?.service}</strong>. Acknowledging does not resolve
            the incident or change service health.
          </p>
          <Form
            onSubmit={async (event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const result = await action.run(
                `/console/incidents/${id}/acknowledge?${new URLSearchParams(scope)}`,
                { reason: data.get("reason") },
                undefined,
                "Incident acknowledged",
              );
              if (result) setAck(false);
            }}
          >
            <Reason />
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => setAck(false)}
              >
                Cancel
              </button>
              <Submit pending={action.pending}>Record acknowledgment</Submit>
            </div>
          </Form>
        </Dialog>
      )}
      <EvidenceNote title="About acknowledgment">
        <Notice>
          Acknowledging records operator attention with your name and reason.
          An incident resolves when the service recovers or its ingestion is
          suspended. One for silence also resolves when the service reports
          again without a failure.
        </Notice>
      </EvidenceNote>
    </div>
  );
}
