import {
  SectionNavigation,
  SectionPanel,
  EvidenceNote,
} from "../../components/workspace";
import { Select } from "../../components/select";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Boxes, Pencil, ScrollText } from "lucide-react";
import { useScope, useResource } from "../../hooks/data";
import { useAuth } from "../auth/context";
import { useAction } from "../../hooks/action";
import type { Settings, Audit, Policy, Scope, Overview } from "../../api/types";
import {
  PageHeading,
  Panel,
  DataState,
  Notice,
  Table,
  Dialog,
  Reason,
  Submit,
  Pager,
  Empty,
} from "../../components/ui";
import { bytes, num, date } from "../../lib/metrics";
import { failedTraceHours } from "../../lib/traces";
import CustomMetrics from "./custom-metrics";
import { useTheme, type ThemePreference } from "../../app/theme";
import "../../styles/pages/settings.css";
import { Tooltip } from "../../components/tooltip";
import { CheckField, Form } from "../../components/form";

type Unit = "seconds" | "checks" | "percent" | "ms" | "days" | "hours";
type Field = { label: string; unit?: Unit; hint: string };
const fields: Record<keyof Policy, Field> = {
  staleSeconds: {
    label: "Mark stale after",
    unit: "seconds",
    hint: "A service with no heartbeat for this long shows as No heartbeat. If nothing else arrives either, an incident opens three minutes later.",
  },
  failureObservations: {
    label: "Checks before failing",
    unit: "checks",
    hint: "Consecutive failed checks before a service is Down or Degraded and an incident opens.",
  },
  recoveryObservations: {
    label: "Checks before recovering",
    unit: "checks",
    hint: "Consecutive healthy checks before an incident resolves.",
  },
  errorRate: {
    label: "Error-rate threshold",
    unit: "percent",
    hint: "Share of failed requests that marks a service Degraded. Below 100 requests in five minutes it takes 5 failures and half of all requests.",
  },
  latencyMs: {
    label: "Latency threshold",
    unit: "ms",
    hint: "p95 latency above this marks a service Degraded (needs at least 100 requests in five minutes).",
  },
  backlogAgeSeconds: {
    label: "Backlog age threshold",
    unit: "seconds",
    hint: "Oldest pending work older than this marks a worker Degraded.",
  },
  probeSeconds: {
    label: "Probe interval",
    unit: "seconds",
    hint: "How often the collector probes registered endpoints. Above 2 minutes, raise the expected cadence of the probed services to match.",
  },
  minuteDays: {
    label: "1-minute detail",
    unit: "days",
    hint: "Full-resolution metrics.",
  },
  fiveMinuteDays: {
    label: "5-minute rollups",
    unit: "days",
    hint: "Must be at least the 1-minute retention.",
  },
  hourlyDays: {
    label: "Hourly rollups",
    unit: "days",
    hint: "Must be at least the 5-minute retention.",
  },
  traceHours: {
    label: "Traces",
    unit: "hours",
    hint: "Sampled spans and trace waterfalls.",
  },
  eventDays: {
    label: "Events",
    unit: "days",
    hint: "Diagnostic events reported by sources.",
  },
  incidentDays: {
    label: "Incidents",
    unit: "days",
    hint: "Incident records and their timelines.",
  },
  sampleRate: {
    label: "Trace sampling",
    unit: "percent",
    hint: "Share of ordinary requests captured as traces.",
  },
  alertsEnabled: {
    label: "External alerts",
    hint: "Send incident notifications to the configured alert receiver.",
  },
};
// The switch alone sends nothing: say so while no receiver is configured.
const noReceiver =
  "No alert receiver is configured, so incidents appear only in this Console. To send them to Slack or Discord, set HM_ALERT_FORMAT and HM_ALERT_URL on the collector. A receiver of your own needs HM_ALERT_URL, HM_ALERT_IPS and HM_ALERT_TOKEN.";
const hint = (key: keyof Policy, data: Settings) =>
  key === "alertsEnabled" && !data.externalAlertsConfigured
    ? noReceiver
    : fields[key].hint;
const policyGroups: {
  title: string;
  description: string;
  keys: (keyof Policy)[];
}[] = [
  {
    title: "Health evaluation",
    description: "When services are marked unhealthy and incidents open.",
    keys: [
      "staleSeconds",
      "failureObservations",
      "recoveryObservations",
      "errorRate",
      "latencyMs",
      "backlogAgeSeconds",
      "probeSeconds",
    ],
  },
  {
    title: "Data retention",
    description: "How long each kind of history is kept.",
    keys: [
      "minuteDays",
      "fiveMinuteDays",
      "hourlyDays",
      "traceHours",
      "eventDays",
      "incidentDays",
    ],
  },
  {
    title: "Sampling and alerts",
    description: "Trace capture and outbound notifications.",
    keys: ["sampleRate", "alertsEnabled"],
  },
];
const unitLabel: Record<Unit, string> = {
  seconds: "s",
  checks: "checks",
  percent: "%",
  ms: "ms",
  days: "days",
  hours: "hours",
};
const percent = (value: number) => Number((value * 100).toFixed(4));
function display(key: keyof Policy, value: number | boolean) {
  if (typeof value === "boolean") return value ? "On" : "Off";
  const unit = fields[key].unit;
  if (unit === "percent") return num(percent(value), "%");
  if (unit === "checks")
    return `${num(value)} ${value === 1 ? "check" : "checks"}`;
  if (unit === "days") return `${num(value)} ${value === 1 ? "day" : "days"}`;
  if (unit === "hours")
    return `${num(value)} ${value === 1 ? "hour" : "hours"}`;
  return num(value, ` ${unitLabel[unit!]}`);
}
// Mirrors the collector's bounds so mistakes are explained before saving.
function validate(policy: Policy, bounds: Record<string, number>) {
  const errors: Partial<Record<keyof Policy, string>> = {};
  const min = bounds.minRetentionDays ?? 1,
    max = bounds.maxRetentionDays ?? 3650;
  for (const key of [
    "minuteDays",
    "fiveMinuteDays",
    "hourlyDays",
    "eventDays",
    "incidentDays",
  ] as const)
    if (policy[key] < min || policy[key] > max)
      errors[key] = `Choose between ${num(min)} and ${num(max)} days.`;
  if (
    !errors.minuteDays &&
    !errors.fiveMinuteDays &&
    policy.fiveMinuteDays < policy.minuteDays
  )
    errors.fiveMinuteDays =
      "Keep 5-minute rollups at least as long as 1-minute detail.";
  if (
    !errors.fiveMinuteDays &&
    !errors.hourlyDays &&
    policy.hourlyDays < policy.fiveMinuteDays
  )
    errors.hourlyDays =
      "Keep hourly rollups at least as long as 5-minute rollups.";
  if (policy.traceHours > max * 24)
    errors.traceHours = `Choose at most ${num(max * 24)} hours.`;
  if (bounds.maxSampleRate != null && policy.sampleRate > bounds.maxSampleRate)
    errors.sampleRate = `This installation allows at most ${num(percent(bounds.maxSampleRate))}%.`;
  if (
    bounds.minProbeSeconds != null &&
    policy.probeSeconds < bounds.minProbeSeconds
  )
    errors.probeSeconds = `Choose at least ${num(bounds.minProbeSeconds)} seconds.`;
  if (policy.errorRate > 1) errors.errorRate = "Choose at most 100%.";
  for (const key of Object.keys(policy) as (keyof Policy)[]) {
    const value = policy[key];
    if (typeof value === "number" && (!Number.isFinite(value) || value < 0))
      errors[key] = "Enter a positive number.";
  }
  return errors;
}

const boundLabels: Record<string, string> = {
  minRetentionDays: "Minimum retention",
  maxRetentionDays: "Maximum retention",
  maxSampleRate: "Maximum trace sampling",
  minProbeSeconds: "Shortest probe interval",
  auditMinimumDays: "Audit records kept for at least",
  hardBytes: "Storage hard limit",
};
function bound(key: string, value: number) {
  if (key.endsWith("Days"))
    return `${num(value)} ${value === 1 ? "day" : "days"}`;
  if (key.endsWith("Seconds")) return `${num(value)} s`;
  if (key.endsWith("Bytes")) return bytes(value);
  if (key === "maxSampleRate") return num(percent(value), "%");
  return num(value);
}
const resolutionName = (milliseconds: number) =>
  milliseconds >= 3600000
    ? "Hourly"
    : milliseconds >= 300000
      ? "5-minute"
      : "1-minute";

export default function SettingsPage() {
  const { scope } = useScope();
  // Navigation to a different environment discards all forms from the prior one.
  return (
    <ScopedSettingsPage key={JSON.stringify([scope.app, scope.environment])} />
  );
}
function ScopedSettingsPage() {
  const { scope, params, update } = useScope(),
    { session } = useAuth(),
    section = [
      "policy",
      "capacity",
      "metrics",
      "audit",
      "preferences",
    ].includes(params.get("section") ?? "")
      ? params.get("section")!
      : "policy",
    settings = useResource<Settings>("settings", {}, section !== "preferences"),
    [edit, setEdit] = useState<(Settings & { scope: Scope }) | null>(null);
  const data = settings.value?.data;
  const scoped = section !== "preferences";
  return (
    <div className="workspace-page settings-page">
      <PageHeading
        title="Settings"
        description={
          scoped ? (
            scope.app ? (
              <>
                Applies to{" "}
                <strong className="settings-scope">
                  {scope.app} / {scope.environment}
                </strong>
              </>
            ) : (
              "Choose an application to review its settings."
            )
          ) : (
            "Display preferences for this browser."
          )
        }
        action={
          section === "policy" &&
          data &&
          session?.user.role !== "Viewer" && (
            <button
              className="button secondary"
              onClick={() =>
                setEdit({ ...structuredClone(data), scope: { ...scope } })
              }
            >
              <Pencil size={14} /> Edit policy
            </button>
          )
        }
      />
      <SectionNavigation
        id="settings-sections"
        label="Settings sections"
        value={section}
        items={[
          { value: "policy", label: "Monitoring policy" },
          { value: "capacity", label: "Capacity & retention" },
          { value: "metrics", label: "Custom metrics" },
          { value: "audit", label: "Audit history" },
          { value: "preferences", label: "Preferences" },
        ]}
        onChange={(value) => update({ section: value })}
      />
      <SectionPanel id="settings-sections" value={section}>
        {scoped && !scope.app && section !== "metrics" ? (
          <Panel title="No environment selected">
            <Empty
              title="Choose an application and environment"
              icon={<Boxes size={20} />}
              action={
                <Link className="button secondary" to="/applications">
                  Open applications
                </Link>
              }
            >
              Settings, capacity and audit history are kept per environment.
            </Empty>
          </Panel>
        ) : (
          <>
            {section === "policy" && (
              <DataState state={settings}>
                {data && <PolicyView data={data} />}
              </DataState>
            )}
            {section === "capacity" && (
              <DataState state={settings}>
                {data && <CapacityView data={data} />}
              </DataState>
            )}
            {section === "metrics" && <CustomMetrics />}
            {section === "audit" && <AuditView />}
          </>
        )}
        {section === "preferences" && <Preferences />}
      </SectionPanel>
      {edit && (
        <PolicyDialog
          edit={edit}
          current={data}
          onClose={() => setEdit(null)}
        />
      )}
    </div>
  );
}

function PolicyView({ data }: { data: Settings }) {
  return (
    <>
      <div className="policy-groups">
        {policyGroups.map((group) => (
          <Panel key={group.title} title={group.title}>
            <p className="panel-note">{group.description}</p>
            <dl className="policy-list">
              {group.keys.map((key) => {
                const custom =
                  data.defaults &&
                  data.defaults[key] !== undefined &&
                  data.defaults[key] !== data.policy[key];
                return (
                  <div key={key}>
                    <dt>
                      {fields[key].label}
                      <small>{hint(key, data)}</small>
                    </dt>
                    <dd>
                      <strong>
                        {key === "alertsEnabled" &&
                        data.policy.alertsEnabled &&
                        !data.externalAlertsConfigured
                          ? "No receiver"
                          : display(key, data.policy[key])}
                      </strong>
                      {custom && (
                        <small>
                          Default {display(key, data.defaults[key])}
                        </small>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </Panel>
        ))}
      </div>
      <p className="settings-footnote">
        Revision {data.revision}
        {data.changed
          ? ` · changed ${date(data.changed)}${data.actor ? ` by ${data.actor}` : ""}`
          : " · using installation defaults"}
        .{" "}
        {data.cleanup === "bounded_periodic"
          ? "Expired data is removed gradually in small batches."
          : `Cleanup: ${data.cleanup.replaceAll("_", " ")}.`}
      </p>
    </>
  );
}

function PolicyDialog({
  edit,
  current,
  onClose,
}: {
  edit: Settings & { scope: Scope };
  current?: Settings;
  onClose: () => void;
}) {
  const action = useAction();
  const [errors, setErrors] = useState<Partial<Record<keyof Policy, string>>>(
    {},
  );
  const conflict = current != null && edit.revision !== current.revision;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (conflict) return;
    const form = new FormData(event.currentTarget),
      policy = { ...edit.policy };
    for (const key of Object.keys(policy) as (keyof Policy)[]) {
      const raw = form.get(key);
      const value =
        key === "alertsEnabled"
          ? raw === "on"
          : fields[key].unit === "percent"
            ? Number(raw) / 100
            : Number(raw);
      Object.assign(policy, { [key]: value });
    }
    const found = validate(policy, edit.bounds);
    setErrors(found);
    const first = Object.keys(found)[0];
    if (first) {
      event.currentTarget
        .querySelector<HTMLInputElement>(`[name="${first}"]`)
        ?.focus();
      return;
    }
    const result = await action.run(
      "/console/api/settings",
      {
        ...edit.scope,
        revision: edit.revision,
        reason: form.get("reason"),
        policy,
      },
      undefined,
      "Policy updated",
    );
    if (result) onClose();
  };
  return (
    <Dialog
      title="Edit monitoring policy"
      wide
      className="policy-dialog"
      onClose={onClose}
    >
      <p>
        Changes apply to{" "}
        <strong>
          {edit.scope.app} / {edit.scope.environment}
        </strong>{" "}
        and are recorded in the audit history.
      </p>
      {conflict && (
        <Notice tone="error">
          Someone else changed this policy while you were editing (now revision{" "}
          {current?.revision}). Close and reopen to review the latest values.
        </Notice>
      )}
      <Form onSubmit={submit}>
        {policyGroups.map((group) => (
          <fieldset key={group.title}>
            <legend>{group.title}</legend>
            <div className="form-grid">
              {group.keys.map((key) => {
                const field = fields[key];
                const error = errors[key];
                if (key === "alertsEnabled")
                  return (
                    <CheckField
                      key={key}
                      name={key}
                      defaultChecked={edit.policy.alertsEnabled}
                      label="Send external alerts"
                      hint={hint(key, edit)}
                    />
                  );
                const value = edit.policy[key] as number;
                return (
                  <div className="field" key={key}>
                    <label htmlFor={`policy-${key}`}>{field.label}</label>
                    <span className="unit-input">
                      <input
                        id={`policy-${key}`}
                        name={key}
                        type="number"
                        inputMode="decimal"
                        step={field.unit === "percent" ? "0.1" : "1"}
                        min={0}
                        required
                        aria-invalid={error ? true : undefined}
                        aria-describedby={`policy-${key}-hint`}
                        defaultValue={
                          field.unit === "percent" ? percent(value) : value
                        }
                        onInput={() =>
                          error &&
                          setErrors((prior) => ({ ...prior, [key]: undefined }))
                        }
                      />
                      <span aria-hidden="true">{unitLabel[field.unit!]}</span>
                    </span>
                    <small
                      id={`policy-${key}-hint`}
                      className={error ? "field-error" : undefined}
                    >
                      {error ?? field.hint}
                    </small>
                  </div>
                );
              })}
            </div>
          </fieldset>
        ))}
        <EvidenceNote title="How retention changes apply">
          <p>
            Longer retention must fit the application's storage budget. Shorter
            retention schedules gradual cleanup; existing records are kept until
            they would normally expire.
          </p>
        </EvidenceNote>
        <Reason />
        <div className="form-actions">
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <Submit pending={action.pending} disabled={conflict}>
            Save environment policy
          </Submit>
        </div>
      </Form>
    </Dialog>
  );
}

function Meter({
  value,
  max,
  warn,
  coverage = false,
  label,
}: {
  value: number;
  max: number;
  warn?: number;
  /** A full bar is good news: history kept, not space used. */
  coverage?: boolean;
  label: string;
}) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0;
  const tone =
    !coverage && ratio >= 0.95
      ? "down"
      : warn != null && value >= warn
        ? "degraded"
        : "";
  return (
    <span
      className={`usage-meter ${tone}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${num(ratio * 100)}%`}
    >
      <i style={{ width: `${Math.max(ratio * 100, value > 0 ? 1 : 0)}%` }} />
      {warn != null && max > 0 && (
        <b style={{ left: `${Math.min(100, (warn / max) * 100)}%` }} />
      )}
    </span>
  );
}

function CapacityView({ data }: { data: Settings }) {
  const { storage, capacity } = data;
  // The collector's own process load, moved here from Overview: it answers
  // "is the collector keeping up?", not "is my app healthy?".
  const collector = useResource<Overview>("overview").value?.data.collector;
  const budget = capacity.budget;
  const coverage = capacity.projection.estimatedCoverageFraction;
  const shortfall = coverage != null && coverage < 1;
  const traces = capacity.traces;
  const tracesShortened =
    traces.evictedTraces > 0 && traces.effectiveHours < traces.configuredHours;
  const failedHours = failedTraceHours(traces);
  return (
    <>
      <div className="capacity-cards">
        <section className="capacity-card">
          <span>Storage used</span>
          <strong>{bytes(storage.bytes)}</strong>
          <Meter
            label="Storage used"
            value={storage.bytes}
            max={storage.hardBytes}
            warn={storage.softBytes}
          />
          <small>
            of {bytes(storage.hardBytes)} ·{" "}
            <span
              className={storage.pressure === "normal" ? "" : "warning-text"}
            >
              {storage.pressure === "normal"
                ? "normal pressure"
                : `${storage.pressure} pressure`}
            </span>
          </small>
        </section>
        <section className="capacity-card">
          <span>Metric budget committed</span>
          <strong>{bytes(budget.committedMetricBytes)}</strong>
          <Meter
            label="Metric budget committed"
            value={budget.committedMetricBytes}
            max={budget.metricBytesPerApp}
          />
          <small>
            of {bytes(budget.metricBytesPerApp)} per application ·{" "}
            {bytes(budget.remainingMetricBytes)} left
          </small>
        </section>
        <section className={`capacity-card ${shortfall ? "attention" : ""}`}>
          <span>Retention that fits the budget</span>
          <strong className={shortfall ? "warning-text" : ""}>
            {coverage == null
              ? capacity.projection.state
              : num(Math.min(coverage, 1) * 100, "%")}
          </strong>
          <small>
            {coverage == null
              ? "Not enough data yet for a forecast"
              : shortfall
                ? "At current growth, data will be removed before its configured retention ends. Lower retention or reduce metric volume."
                : "Configured retention fits at current growth (an estimate, not a guarantee)."}
          </small>
        </section>
        {collector && (
          <section className="capacity-card collector-card">
            <span>Collector memory</span>
            <strong>{bytes(collector.rssBytes)}</strong>
            <small>
              Heap {bytes(collector.heapBytes)} · CPU{" "}
              {num(collector.cpuPercent, "%")} · Storage thread busy{" "}
              {num(collector.storageBusyPercent, "%")} · Event loop p95{" "}
              {num(collector.eventLoopP95Ms, " ms")}
            </small>
          </section>
        )}
        <section
          className={`capacity-card ${tracesShortened ? "attention" : ""}`}
        >
          <span>Trace history kept</span>
          <strong className={tracesShortened ? "warning-text" : ""}>
            {num(traces.effectiveHours, " h")}
          </strong>
          <Meter
            label="Trace history kept"
            value={Math.min(traces.effectiveHours, traces.configuredHours)}
            max={traces.configuredHours}
            coverage
          />
          <small>
            of {num(traces.configuredHours, " h")}
            {traces.evictedTraces > 0 &&
              ` · ${num(traces.evictedTraces)} oldest removed for space`}
            {failedHours !== undefined &&
              ` · failed traces go back ${num(failedHours, " h")}`}
          </small>
        </section>
        <section className="capacity-card">
          <span>Rows removed early for space</span>
          <strong className={capacity.gaps.evictedRows ? "warning-text" : ""}>
            {num(capacity.gaps.evictedRows)}
          </strong>
          <small>
            {capacity.gaps.lastEvictedAt
              ? `Oldest history removed, last ${date(capacity.gaps.lastEvictedAt)}`
              : "None: history is kept for the configured retention"}
          </small>
        </section>
      </div>
      {capacity.custom.some((row) => !row.fits) && (
        <Panel title="Custom metrics not stored">
          <p className="panel-note">
            A custom metric whose estimated daily growth at the service's active
            instances is over {bytes(budget.customDailyLimitBytes)} a day is
            dropped until it fits again, for example when instances stop
            sending.
          </p>
          <ul>
            {capacity.custom
              .filter((row) => !row.fits)
              .map((row) => (
                <li key={row.service + row.name}>
                  {row.name} ({row.service}): {bytes(row.dailyBytes)} a day at{" "}
                  {num(row.instances)} active{" "}
                  {row.instances === 1 ? "instance" : "instances"}
                </li>
              ))}
          </ul>
        </Panel>
      )}
      <Panel title="Retention coverage">
        <Table
          caption="Retention coverage by resolution"
          rows={capacity.projection.resolutions}
          rowKey={(value) => value.resolution}
          columns={[
            {
              title: "Resolution",
              render: (value) => resolutionName(value.resolution),
            },
            {
              title: "Configured",
              render: (value) => num(value.configuredDays, " days"),
            },
            {
              title: "Kept now",
              render: (value) => num(value.effectiveDays, " days"),
            },
            {
              title: "Expected to fit",
              render: (value) =>
                value.estimatedDays == null ? (
                  <span className="muted">Not yet measured</span>
                ) : (
                  <span className="coverage-cell">
                    <Meter
                      label={`${resolutionName(value.resolution)} coverage`}
                      value={Math.min(
                        value.estimatedDays,
                        value.configuredDays,
                      )}
                      max={value.configuredDays}
                    />
                    <span>{num(value.estimatedDays, " days")}</span>
                  </span>
                ),
            },
            {
              title: "Growth",
              render: (value) =>
                value.builtinBytesPerDay == null
                  ? "—"
                  : `${bytes(value.builtinBytesPerDay)} / day`,
            },
          ]}
        />
      </Panel>
      <Panel title="Installation limits">
        <p className="panel-note">
          Set by the collector operator; they cap what policies can choose.
        </p>
        <dl className="evidence-list">
          {Object.entries(data.bounds).map(([key, value]) => (
            <div key={key}>
              <dt>
                {boundLabels[key] ??
                  key.replace(/([A-Z])/g, " $1").toLowerCase()}
              </dt>
              <dd>{bound(key, value)}</dd>
            </div>
          ))}
        </dl>
        <details className="evidence-details">
          <summary>Ingestion limits per minute</summary>
          <p>
            Applications share the collector equally (
            {num(data.ingestionBudget.registeredApps)} registered).
          </p>
          <dl className="evidence-list">
            <div>
              <dt>This application</dt>
              <dd>
                {num(data.ingestionBudget.appBatchesPerMinute)} batches ·{" "}
                {num(data.ingestionBudget.appPointsPerMinute)} points
              </dd>
            </div>
            <div>
              <dt>Whole collector</dt>
              <dd>
                {num(data.ingestionBudget.globalBatchesPerMinute)} batches ·{" "}
                {num(data.ingestionBudget.globalPointsPerMinute)} points
              </dd>
            </div>
          </dl>
        </details>
      </Panel>
      <EvidenceNote title="How capacity is measured">
        <p>
          Accounting is {capacity.accounting.state}. Row estimates exclude the
          database directory, write-ahead log and backups, which the storage
          figure includes. Cleanup is{" "}
          {capacity.gaps.cleanupPending == null
            ? "not yet observed"
            : capacity.gaps.cleanupPending
              ? "pending"
              : "up to date"}
          {capacity.gaps.lastCleanupAt
            ? ` (last run ${date(capacity.gaps.lastCleanupAt)})`
            : ""}
          . Figures refresh every 30 seconds.
        </p>
      </EvidenceNote>
    </>
  );
}

// Flatten both sides and list only the values that changed.
function changes(before: unknown, after: unknown) {
  const flat = (
    value: unknown,
    prefix = "",
    out = new Map<string, string>(),
  ) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      for (const [key, inner] of Object.entries(value))
        flat(inner, prefix ? `${prefix}.${key}` : key, out);
    else if (prefix) out.set(prefix, JSON.stringify(value));
    return out;
  };
  const a = flat(before),
    b = flat(after);
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((key) => a.get(key) !== b.get(key))
    .map((key) => ({ key, before: a.get(key), after: b.get(key) }));
}
const kindText = (kind: string) => {
  const text = kind.replaceAll(/[_.-]/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

function AuditView() {
  const { params, update } = useScope();
  const { session } = useAuth();
  const operator = (actor: string) =>
    session && actor.endsWith(session.user.id)
      ? `You (${session.user.username})`
      : actor.replace(/^console:([0-9a-f]{8})[0-9a-f-]*$/, "Console user $1");
  const audit = useResource<Audit[]>("audit", {
    cursor: params.get("cursor") ?? undefined,
    limit: 50,
  });
  return (
    <Panel
      title="Audit history"
      className="audit-panel"
      aside={<span>Every change, with who made it and why</span>}
    >
      <DataState state={audit}>
        {audit.value?.data.length ? (
          <Table
            caption="Environment audit history"
            rows={audit.value.data}
            rowKey={(value) => value.id}
            columns={[
              {
                title: "Time",
                render: (value) => (
                  <span className="audit-time">{date(value.at)}</span>
                ),
              },
              {
                title: "Change",
                render: (value) => {
                  const diff = changes(value.before, value.after);
                  return (
                    <div className="audit-change">
                      <strong>{kindText(value.kind)}</strong>
                      {diff.length > 0 && (
                        <details className="evidence-details">
                          <summary>
                            {diff.length}{" "}
                            {diff.length === 1 ? "field" : "fields"} changed
                          </summary>
                          <ul>
                            {diff.slice(0, 12).map((item) => (
                              <li key={item.key}>
                                <code>{item.key}</code>{" "}
                                {item.before === undefined ? (
                                  <span>set to {item.after}</span>
                                ) : item.after === undefined ? (
                                  <span className="muted">removed</span>
                                ) : (
                                  <>
                                    <span className="muted">{item.before}</span>{" "}
                                    → <span>{item.after}</span>
                                  </>
                                )}
                              </li>
                            ))}
                            {diff.length > 12 && (
                              <li className="muted">
                                +{diff.length - 12} more
                              </li>
                            )}
                          </ul>
                        </details>
                      )}
                    </div>
                  );
                },
              },
              {
                title: "Operator",
                render: (value) => (
                  <Tooltip focusable content={value.actor}>
                    <span>{operator(value.actor)}</span>
                  </Tooltip>
                ),
              },
              { title: "Reason", render: (value) => value.reason },
              { title: "Revision", render: (value) => value.revision },
            ]}
          />
        ) : (
          <Empty
            title="No changes recorded yet"
            icon={<ScrollText size={20} />}
          >
            Policy and registration changes appear here with the operator and
            their reason.
          </Empty>
        )}
      </DataState>
      {(audit.value?.nextCursor || params.get("cursor")) && (
        <Pager
          cursor={audit.value?.nextCursor}
          onNext={(value) => update({ cursor: value })}
          onReset={() => update({ cursor: "" })}
        />
      )}
    </Panel>
  );
}

function Preferences() {
  const { params } = useScope();
  const { preference: themePreference, setPreference: setThemePreference } =
    useTheme();
  const [density, setDensity] = useState(() => {
    try {
      return localStorage.getItem("pulserill-density") ?? "comfortable";
    } catch {
      return "comfortable";
    }
  });
  return (
    <Panel
      title="Display"
      className="preferences-panel"
      aside={
        <Link className="text-button" to={`/account?${params.toString()}`}>
          Account & security
        </Link>
      }
    >
      <div className="setting-row">
        <div>
          <strong id="appearance-label">Appearance</strong>
          <small>
            System follows your operating system's light or dark mode.
          </small>
        </div>
        <Select
          aria-labelledby="appearance-label"
          value={themePreference}
          onChange={(event) =>
            setThemePreference(event.target.value as ThemePreference)
          }
        >
          <option value="system">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </Select>
      </div>
      <div className="setting-row">
        <div>
          <strong id="density-label">Information density</strong>
          <small>Compact shows more rows in tables and lists.</small>
        </div>
        <Select
          aria-labelledby="density-label"
          value={density}
          onChange={(event) => {
            setDensity(event.target.value);
            try {
              localStorage.setItem("pulserill-density", event.target.value);
            } catch {
              // The preference still applies for this visit.
            }
            document.documentElement.dataset.density = event.target.value;
          }}
        >
          <option value="comfortable">Comfortable</option>
          <option value="compact">Compact</option>
        </Select>
      </div>
      <p className="panel-note">
        Saved in this browser only. Filters such as application and time range
        live in the page address, so links keep them.
      </p>
    </Panel>
  );
}
