import { Select } from "../../components/select";
import { useState } from "react";
import { Link } from "react-router-dom";
import { catalog } from "../../../../sdk/metrics";
import { useScope, useResource } from "../../hooks/data";
import { useAction } from "../../hooks/action";
import { useAuth } from "../auth/context";
import type {
  Source,
  Metadata,
  Diagnostics,
  Registration,
} from "../../api/types";
import {
  Panel,
  Dialog,
  Notice,
  ErrorText,
  Reason,
  Submit,
  DataState,
  Table,
  Status,
} from "../../components/ui";
import { date, num } from "../../lib/metrics";
import { humanize } from "../../lib/labels";
import {
  ContractSummary,
  DiagnosticsField,
  LabelsField,
  QueuesField,
} from "./contract-fields";
import { CheckField, Field, Form } from "../../components/form";
const policyLabels: Record<string, string> = {
  enabled: "Ingestion",
  maxSeries: "Series limit",
  maxInstances: "Instance limit",
  maxBatchesPerMinute: "Batches per minute",
  maxPointsPerMinute: "Points per minute",
};
function registrationOnly(source: Source): Registration {
  return {
    app: source.app,
    environment: source.environment,
    service: source.service,
    type: source.type,
    displayName: source.displayName,
    metricNames: source.metricNames,
    labels: source.labels,
    dependencies: source.dependencies,
    expectedCadenceSeconds: source.expectedCadenceSeconds,
    ...(source.queues ? { queues: source.queues } : {}),
    ...(source.diagnostics ? { diagnostics: source.diagnostics } : {}),
  };
}
export default function ServiceSettings({
  source,
  metadata,
}: {
  source: Source;
  metadata?: Metadata;
}) {
  const { scope, params } = useScope(),
    { session } = useAuth(),
    action = useAction(),
    diagnostics = useResource<Diagnostics>("diagnostics", {
      service: source.service,
    });
  const [edit, setEdit] = useState<{
      kind: "policy" | "registration" | "metadata" | "diagnostic";
      source: Source;
      metadata?: Metadata;
      diagnostic?: Diagnostics;
    } | null>(null),
    [sampling, setSampling] = useState(false);
  const allowed = session?.user.role !== "Viewer";
  const [enabling, setEnabling] = useState(true);
  return (
    <div className="workspace-content service-settings">
      <p className="settings-context">
        Retention, thresholds and sampling defaults apply to the whole
        environment.{" "}
        <Link to={`/settings?${params.toString()}`}>Environment policy</Link>
      </p>
      <div className="two-column">
        <Panel
          title="Ingestion"
          aside={
            allowed && (
              <button
                className="button secondary small"
                onClick={() => {
                  setEnabling(source.policy.enabled);
                  setEdit({ kind: "policy", source: structuredClone(source) });
                }}
              >
                Edit limits
              </button>
            )
          }
        >
          <dl className="evidence-list">
            {Object.entries(source.policy).map(([key, value]) => (
              <div key={key}>
                <dt>{policyLabels[key] ?? key.replace(/([A-Z])/g, " $1")}</dt>
                <dd>
                  {typeof value === "boolean" ? (
                    <Status value={value ? "Enabled" : "Suspended"} />
                  ) : (
                    num(value)
                  )}
                </dd>
              </div>
            ))}
          </dl>
          <p className="panel-note">
            Limits can only lower deployment caps. Suspending ingestion stops
            every key for this service and keeps its history.
          </p>
        </Panel>
        <Panel
          title="Registration"
          aside={
            allowed && (
              <button
                className="button secondary small"
                onClick={() =>
                  setEdit({
                    kind: "registration",
                    source: structuredClone(source),
                  })
                }
              >
                Edit registration
              </button>
            )
          }
        >
          <dl className="evidence-list">
            <div>
              <dt>Type and identity</dt>
              <dd>
                {source.type} / <span className="mono">{source.service}</span>
              </dd>
            </div>
            <div>
              <dt>Expected heartbeat</dt>
              <dd>Every {source.expectedCadenceSeconds}s</dd>
            </div>
            <div>
              <dt>Approved metrics</dt>
              <dd>{num(source.metricNames.length)}</dd>
            </div>
            <div>
              <dt>Dependencies</dt>
              <dd>{source.dependencies.join(", ") || "None"}</dd>
            </div>
            <div>
              <dt>Revision</dt>
              <dd>{source.revision}</dd>
            </div>
          </dl>
          <details className="evidence-details">
            <summary>Approved metrics and labels</summary>
            <ContractSummary source={source} />
          </details>
        </Panel>
      </div>
      <Panel
        title="Description"
        aside={
          allowed && (
            <button
              className="button secondary small"
              onClick={() =>
                setEdit({
                  kind: "metadata",
                  source: structuredClone(source),
                  metadata,
                })
              }
            >
              Edit description
            </button>
          )
        }
      >
        <p className={metadata?.description ? "" : "muted"}>
          {metadata?.description ||
            "No description yet. Add one so teammates know what this service does."}
        </p>
      </Panel>
      <Panel
        title="Diagnostic sampling"
        aside={
          allowed && (
            <button
              className="button secondary small"
              disabled={!diagnostics.value}
              onClick={() => {
                setSampling(true);
                setEdit({
                  kind: "diagnostic",
                  source: structuredClone(source),
                  diagnostic: structuredClone(diagnostics.value!.data),
                });
              }}
            >
              Configure sampling
            </button>
          )
        }
      >
        <p className="panel-note">
          Temporarily raise trace sampling while you investigate. It turns off
          automatically when the window ends.
        </p>
        <DataState state={diagnostics}>
          {diagnostics.value && (
            <>
              <div className="stats-strip compact">
                <div className="stat">
                  <span>Requested rate</span>
                  <strong>
                    {num(
                      diagnostics.value.data.desired.rate == null
                        ? null
                        : diagnostics.value.data.desired.rate * 100,
                      "%",
                    )}
                  </strong>
                </div>
                <div className="stat">
                  <span>Effective rate</span>
                  <strong>
                    {num(
                      diagnostics.value.data.desired.effectiveRate * 100,
                      "%",
                    )}
                  </strong>
                </div>
                <div className="stat">
                  <span>Ends</span>
                  <strong className="small-value">
                    {diagnostics.value.data.desired.effectiveExpiresAt
                      ? date(diagnostics.value.data.desired.effectiveExpiresAt)
                      : "Not active"}
                  </strong>
                </div>
              </div>
              {diagnostics.value.data.applied.length ? (
                <Table
                  caption="Sampling applied by each instance"
                  rows={diagnostics.value.data.applied}
                  rowKey={(value) => value.instance + value.boot}
                  columns={[
                    { title: "Instance", render: (value) => value.instance },
                    {
                      title: "Applied rate",
                      render: (value) => num(value.appliedRate * 100, "%"),
                    },
                    {
                      title: "Source ceiling",
                      render: (value) =>
                        num(value.diagnosticCeiling * 100, "%"),
                    },
                    {
                      title: "State",
                      render: (value) => (
                        <Status value={humanize(value.state)} />
                      ),
                    },
                    {
                      title: "Reported",
                      render: (value) => date(value.measuredAt),
                    },
                  ]}
                />
              ) : (
                <p className="panel-note">
                  No instance has reported its applied rate yet.
                </p>
              )}
              <details className="evidence-details">
                <summary>About applied rates</summary>
                <p>
                  Coverage: {diagnostics.value.data.appliedCoverage}. Applied
                  rates are reported by the source; a requested rate does not
                  prove it was applied. Collector ceiling{" "}
                  {num(
                    diagnostics.value.data.bounds.maxDiagnosticRate * 100,
                    "%",
                  )}
                  .
                </p>
              </details>
            </>
          )}
        </DataState>
      </Panel>
      {edit && (
        <Dialog
          title={
            edit.kind === "policy"
              ? "Edit ingestion limits"
              : edit.kind === "registration"
                ? "Edit registration"
                : edit.kind === "metadata"
                  ? "Edit description"
                  : "Diagnostic sampling"
          }
          onClose={() => setEdit(null)}
          wide={edit.kind === "registration"}
        >
          <ErrorText error={action.error} />
          {edit.source.revision !== source.revision &&
            edit.kind !== "metadata" &&
            edit.kind !== "diagnostic" && (
              <Notice tone="error">
                Someone else changed this service while you were editing. Close
                and reopen this form to load the latest version before saving.
              </Notice>
            )}
          <Form
            onSubmit={async (event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget),
                reason = String(form.get("reason")),
                base = {
                  ...scope,
                  service: source.service,
                  revision: edit.source.revision,
                  reason,
                };
              let result: unknown;
              if (edit.kind === "policy") {
                const enabled = form.get("enabled") === "on";
                result = await action.run(
                  "/console/api/registrations",
                  {
                    kind: "policy",
                    ...base,
                    policy: {
                      enabled,
                      maxSeries: Number(form.get("maxSeries")),
                      maxInstances: Number(form.get("maxInstances")),
                      maxBatchesPerMinute: Number(
                        form.get("maxBatchesPerMinute"),
                      ),
                      maxPointsPerMinute: Number(
                        form.get("maxPointsPerMinute"),
                      ),
                    },
                  },
                  undefined,
                  enabled === edit.source.policy.enabled
                    ? "Ingestion limits saved"
                    : enabled
                      ? "Ingestion resumed"
                      : "Ingestion suspended",
                );
              } else if (edit.kind === "metadata")
                result = await action.run(
                  "/console/metadata",
                  {
                    ...base,
                    revision: edit.metadata?.revision ?? 0,
                    description: form.get("description"),
                  },
                  undefined,
                  "Description saved",
                );
              else if (edit.kind === "registration") {
                // The structured fields always send JSON; blank means unset.
                const json = (name: string) => {
                  const text = String(form.get(name));
                  return text.trim() ? JSON.parse(text) : undefined;
                };
                result = await action.run(
                  "/console/api/registrations",
                  {
                    kind: "service",
                    app: scope.app,
                    environment: scope.environment,
                    revision: edit.source.revision,
                    reason,
                    registration: {
                      ...registrationOnly(edit.source),
                      displayName: String(form.get("displayName")),
                      expectedCadenceSeconds: Number(form.get("cadence")),
                      dependencies: String(form.get("dependencies"))
                        .split("\n")
                        .map((value) => value.trim())
                        .filter(Boolean),
                      metricNames: form.getAll("metric"),
                      labels: json("labels") ?? {},
                      queues: json("queues") ?? [],
                      diagnostics: json("diagnostics"),
                    },
                  },
                  undefined,
                  "Registration updated",
                );
              } else
                result = await action.run(
                  "/console/api/diagnostics",
                  {
                    ...base,
                    revision: edit.diagnostic!.desired.revision,
                    action: sampling ? "start" : "stop",
                    ...(sampling
                      ? {
                          rate: Number(form.get("rate")),
                          durationSeconds: Number(form.get("duration")),
                        }
                      : {}),
                  },
                  undefined,
                  sampling
                    ? "Diagnostic sampling started"
                    : "Diagnostic sampling stopped",
                );
              if (result) setEdit(null);
            }}
          >
            {edit.kind === "policy" ? (
              <>
                <CheckField
                  name="enabled"
                  checked={enabling}
                  onChange={(event) => setEnabling(event.target.checked)}
                  label="Enable service ingestion"
                  hint="When off, every ingest key for this service is refused."
                />
                {!enabling && edit.source.policy.enabled && (
                  <Notice tone="warning">
                    Saving suspends ingestion for {source.displayName}. New
                    telemetry is rejected until you enable it again; history is
                    kept.
                  </Notice>
                )}
                <div className="form-grid">
                  {(
                    [
                      "maxSeries",
                      "maxInstances",
                      "maxBatchesPerMinute",
                      "maxPointsPerMinute",
                    ] as const
                  ).map((key) => {
                    const max =
                      key === "maxPointsPerMinute"
                        ? 50000
                        : key === "maxInstances"
                          ? 100
                          : 1000;
                    return (
                      <Field
                        key={key}
                        label={policyLabels[key]}
                        hint={<>1 – {num(max)}</>}
                      >
                        <input
                          name={key}
                          type="number"
                          min={1}
                          max={max}
                          required
                          defaultValue={edit.source.policy[key]}
                        />
                      </Field>
                    );
                  })}
                </div>
              </>
            ) : edit.kind === "metadata" ? (
              <Field
                label="Description"
                hint="Shown on the service page. Up to 1,000 characters."
              >
                <textarea
                  name="description"
                  defaultValue={edit.metadata?.description}
                  maxLength={1000}
                  placeholder="What does this service do, and who owns it?"
                />
              </Field>
            ) : edit.kind === "registration" ? (
              <>
                <fieldset>
                  <legend>Identity</legend>
                  <div className="form-grid">
                    <Field label="Display name">
                      <input
                        name="displayName"
                        required
                        maxLength={80}
                        defaultValue={edit.source.displayName}
                      />
                    </Field>
                    <Field label="Expected cadence (seconds)">
                      <input
                        name="cadence"
                        type="number"
                        required
                        min={15}
                        max={86400}
                        defaultValue={edit.source.expectedCadenceSeconds}
                      />
                    </Field>
                    <Field
                      label="Dependencies"
                      hint="Identities of services in this environment, one per line. Cycles are rejected."
                      className="wide"
                    >
                      <textarea
                        name="dependencies"
                        rows={3}
                        defaultValue={edit.source.dependencies.join("\n")}
                      />
                    </Field>
                  </div>
                </fieldset>
                <fieldset>
                  <legend>Approved built-in metric families</legend>
                  <div className="metric-options">
                    {Object.keys(catalog).map((metric) => (
                      <label className="check-field" key={metric}>
                        <input
                          type="checkbox"
                          name="metric"
                          value={metric}
                          defaultChecked={(
                            edit.source.metricNames as string[]
                          ).includes(metric)}
                        />
                        <span className="mono">{metric}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <LabelsField name="labels" initial={edit.source.labels} />
                <QueuesField name="queues" initial={edit.source.queues} />
                <DiagnosticsField
                  name="diagnostics"
                  initial={edit.source.diagnostics}
                />
                <Notice>
                  Running services keep their current SDK configuration. Update
                  the service before it reports new labels.
                </Notice>
              </>
            ) : (
              <>
                <Field label="Action">
                  <Select
                    value={sampling ? "start" : "stop"}
                    onChange={(event) =>
                      setSampling(event.target.value === "start")
                    }
                  >
                    <option value="start">Start temporary sampling</option>
                    <option value="stop">Stop sampling now</option>
                  </Select>
                </Field>
                {sampling && (
                  <div className="form-grid">
                    <Field label="Desired rate (fraction)">
                      <input
                        name="rate"
                        type="number"
                        step="0.001"
                        min={edit.diagnostic!.desired.ordinaryRate}
                        max={edit.diagnostic!.bounds.maxDiagnosticRate ?? 1}
                        defaultValue={edit.diagnostic!.desired.ordinaryRate}
                        required
                      />
                    </Field>
                    <Field label="Duration (seconds)">
                      <input
                        name="duration"
                        type="number"
                        min={60}
                        max={edit.diagnostic!.bounds.maxDurationSeconds ?? 900}
                        defaultValue={300}
                        required
                      />
                    </Field>
                  </div>
                )}
                <Notice>
                  The service's own opt-in ceiling can lower the applied rate.
                  Check the applied rates after its next heartbeat.
                </Notice>
              </>
            )}
            <Reason />
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => setEdit(null)}
              >
                Cancel
              </button>
              <Submit pending={action.pending}>Save audited change</Submit>
            </div>
          </Form>
        </Dialog>
      )}
    </div>
  );
}
