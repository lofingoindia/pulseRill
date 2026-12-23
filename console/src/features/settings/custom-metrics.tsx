import { Select } from "../../components/select";
import { useState } from "react";
import { Pencil, Plus, SquareFunction, Trash2 } from "lucide-react";
import { useScope, useResource } from "../../hooks/data";
import { useAction } from "../../hooks/action";
import { useAuth } from "../auth/context";
import type {
  CustomDefinitions,
  CustomDefinition,
  Registry,
} from "../../api/types";
import {
  Panel,
  Table,
  DataState,
  Dialog,
  Reason,
  Submit,
  Empty,
  Status,
} from "../../components/ui";
import { EvidenceNote } from "../../components/workspace";
import { num, bytes, date } from "../../lib/metrics";
import {
  isLabelMap,
  ListField,
  StructuredField,
} from "../../components/structured";
import { CheckField, Field, Form } from "../../components/form";

const kindHint: Record<string, string> = {
  counter: "Counts events per interval, such as orders completed.",
  gauge: "Reports the latest value, such as items in a cart.",
  histogram: "Records a distribution, such as response sizes.",
};
type LabelRow = { key: number; name: string; values: string[]; fixed: boolean };
const toRows = (labels: Record<string, string[]>, fixed: string[]) =>
  Object.entries(labels).map(([name, values], key): LabelRow => ({
    key,
    name,
    values,
    fixed: fixed.includes(name),
  }));

/** The labels a custom metric may carry: up to four, each with its values. */
function CustomLabelsField({ initial }: { initial: Record<string, string[]> }) {
  // A label that is already registered stays; it can only gain values.
  const fixed = Object.keys(initial);
  const [rows, setRows] = useState(() => toRows(initial, fixed));
  const change = (key: number, patch: Partial<LabelRow>) =>
    setRows((all) =>
      all.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    );
  return (
    <StructuredField
      name="labels"
      label="Allowed labels"
      jsonHint='A JSON object of up to four label names, each with a list of up to 20 values, such as {"region": ["eu", "us"]}.'
      value={Object.fromEntries(rows.map((row) => [row.name, row.values]))}
      onChange={(next) => setRows(toRows(next ?? {}, fixed))}
      check={(value) => isLabelMap(value) && Object.keys(value).length <= 4}
    >
      <p className="fieldset-help">
        {rows.length ? "" : "No labels. "}
        Never use customer data as values. Existing values can only be added to.
      </p>
      {rows.map((row, at) => (
        <div className="form-grid label-row" key={row.key}>
          <Field label="Label name">
            <input
              required
              data-key
              readOnly={row.fixed}
              value={row.name}
              pattern="[a-z][a-z0-9_]{0,31}"
              data-format="Start with a lowercase letter; then lowercase letters, digits or underscores."
              ref={(control) =>
                control?.setCustomValidity(
                  rows.some(
                    (other, i) =>
                      other !== row &&
                      other.name === row.name &&
                      (i < at || other.fixed),
                  )
                    ? "This label is already listed."
                    : "",
                )
              }
              onChange={(event) =>
                change(row.key, { name: event.target.value })
              }
            />
          </Field>
          <ListField
            label="Allowed values"
            hint="One per line, up to 20."
            required
            max={20}
            value={row.values}
            onChange={(values) => change(row.key, { values })}
          />
          {!row.fixed && (
            <button
              type="button"
              className="text-button danger"
              onClick={() =>
                setRows(rows.filter((other) => other.key !== row.key))
              }
            >
              <Trash2 size={14} aria-hidden="true" /> Remove
              <span className="sr-only"> label {row.name}</span>
            </button>
          )}
        </div>
      ))}
      <button
        type="button"
        className="button secondary small"
        disabled={rows.length >= 4}
        onClick={() =>
          setRows([
            ...rows,
            {
              key: Math.max(-1, ...rows.map((row) => row.key)) + 1,
              name: "",
              values: [],
              fixed: false,
            },
          ])
        }
      >
        <Plus size={14} aria-hidden="true" /> Add label
      </button>
    </StructuredField>
  );
}

export default function CustomMetrics() {
  const { scope, service } = useScope(),
    { session } = useAuth(),
    action = useAction(),
    records = useResource<CustomDefinitions>("metric-definitions"),
    registry = useResource<Registry>("registrations"),
    [edit, setEdit] = useState<CustomDefinition | "new" | null>(null),
    [kind, setKind] = useState("counter");
  const write = session?.user.role !== "Viewer";
  const open = (value: CustomDefinition | "new") => {
    setEdit(value);
    setKind(value === "new" ? "counter" : value.kind);
  };
  return (
    <>
      <Panel
        title="Custom metrics"
        className="custom-metrics-panel"
        aside={
          write &&
          Boolean(records.value?.data.definitions.length) && (
            <button
              className="button secondary small"
              disabled={!scope.app || !scope.environment}
              onClick={() => open("new")}
            >
              <Plus size={14} /> Register definition
            </button>
          )
        }
      >
        <p className="panel-note">
          Business measurements your services may report, each with a fixed
          kind, unit and approved labels.
        </p>
        <DataState state={records}>
          {records.value?.data.definitions.length ? (
            <Table
              caption="Custom metric definitions"
              rows={records.value.data.definitions}
              rowKey={(value) =>
                `${value.definition.service}/${value.definition.name}`
              }
              columns={[
                {
                  title: "Metric",
                  render: (value) => (
                    <span className="metric-name">
                      <code>{value.definition.name}</code>
                      <small>{value.definition.description}</small>
                    </span>
                  ),
                },
                {
                  title: "Service",
                  render: (value) => value.definition.service,
                },
                {
                  title: "Kind",
                  render: (value) => (
                    <span className="tag">
                      {value.definition.kind} · {value.definition.unit}
                    </span>
                  ),
                },
                {
                  title: "Status",
                  render: (value) => (
                    <Status
                      value={value.definition.enabled ? "Enabled" : "Disabled"}
                    />
                  ),
                },
                {
                  title: "Reserved",
                  render: (value) => (
                    <span>
                      {bytes(value.retainedBytes)}
                      <small>{bytes(value.dailyBytes)} / day</small>
                    </span>
                  ),
                },
                {
                  title: "Updated",
                  render: (value) => (
                    <span>
                      {date(value.changed)}
                      <small>
                        Revision {value.definition.revision} · {value.actor}
                      </small>
                    </span>
                  ),
                },
                ...(write
                  ? [
                      {
                        title: "Actions",
                        render: (
                          value: CustomDefinitions["definitions"][number],
                        ) => (
                          <button
                            className="text-button"
                            aria-label={`Edit ${value.definition.name}`}
                            onClick={() =>
                              open(structuredClone(value.definition))
                            }
                          >
                            <Pencil size={13} /> Edit
                          </button>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          ) : (
            <Empty
              title="No custom metrics yet"
              icon={<SquareFunction size={20} />}
              action={
                write &&
                scope.app && (
                  <button
                    className="button secondary"
                    onClick={() => open("new")}
                  >
                    <Plus size={15} /> Register definition
                  </button>
                )
              }
            >
              Register a definition before a service can report a custom
              measurement such as orders completed or queue size.
            </Empty>
          )}
        </DataState>
      </Panel>
      <EvidenceNote title="How custom metric definitions work">
        <p>
          Kind, unit and limits are fixed once registered, and storage is
          reserved up front. Disabling stops new data but keeps the reservation.
          After any change, update the service's SDK definition to the new
          revision.
        </p>
      </EvidenceNote>
      {edit && (
        <Dialog
          title={
            edit === "new" ? "Register custom metric" : `Edit ${edit.name}`
          }
          wide
          onClose={() => setEdit(null)}
        >
          <Form
            onSubmit={async (event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const labels = JSON.parse(
                String(form.get("labels")) || "{}",
              ) as Record<string, string[]>;
              let definition: Omit<CustomDefinition, "revision">;
              if (edit !== "new") {
                const { revision: ignored, ...original } = edit;
                void ignored;
                definition = {
                  ...original,
                  description: String(form.get("description")),
                  enabled: form.get("enabled") === "on",
                  labels,
                };
              } else {
                const unit = String(
                  form.get("unit"),
                ) as CustomDefinition["unit"];
                definition = {
                  ...scope,
                  service: String(form.get("service")),
                  name: String(form.get("name")),
                  kind: kind as CustomDefinition["kind"],
                  unit,
                  description: String(form.get("description")),
                  labels,
                  updateBehavior:
                    kind === "counter"
                      ? "interval_delta"
                      : kind === "gauge"
                        ? "latest"
                        : "samples",
                  signed: kind === "gauge" && form.get("signed") === "on",
                  maxSeries: Number(form.get("series")),
                  maxSamplesPerMinute: Number(form.get("samples")),
                  expectedCadenceSeconds: 60,
                  enabled: true,
                  ...(kind === "histogram"
                    ? {
                        bucketProfile:
                          unit === "ms"
                            ? "duration-ms"
                            : unit === "seconds"
                              ? "duration-seconds"
                              : unit,
                      }
                    : {}),
                };
              }
              const result = await action.run(
                "/console/api/metric-definitions",
                {
                  definition,
                  revision: edit === "new" ? 0 : edit.revision,
                  reason: form.get("reason"),
                },
                undefined,
                "Metric definition saved",
              );
              if (result) setEdit(null);
            }}
          >
            {edit === "new" ? (
              <fieldset>
                <legend>Definition</legend>
                <div className="form-grid">
                  <Field label="Owning service">
                    <Select name="service" defaultValue={service} required>
                      <option value="" disabled>
                        Choose a service
                      </option>
                      {registry.value?.data.services.map((value) => (
                        <option key={value.service} value={value.service}>
                          {value.displayName}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field
                    label="Metric name"
                    hint="Starts with custom. and uses lowercase letters, digits, dots or underscores."
                  >
                    <input
                      name="name"
                      required
                      pattern="custom\.[a-z][a-z0-9._]{0,55}"
                      data-format="Start with custom. then lowercase letters, digits, dots or underscores."
                      placeholder="custom.orders.completed"
                    />
                  </Field>
                  <Field label="Kind" hint={kindHint[kind]}>
                    <Select
                      value={kind}
                      onChange={(event) => setKind(event.target.value)}
                    >
                      <option>counter</option>
                      <option>gauge</option>
                      <option>histogram</option>
                    </Select>
                  </Field>
                  <Field label="Unit">
                    <Select name="unit" defaultValue="count">
                      <option>count</option>
                      <option>ms</option>
                      <option>seconds</option>
                      <option>bytes</option>
                      <option>ratio</option>
                    </Select>
                  </Field>
                </div>
                {kind === "gauge" && (
                  <CheckField
                    name="signed"
                    label="Allow negative values"
                    hint="For balances or deltas that can go below zero."
                  />
                )}
              </fieldset>
            ) : (
              <fieldset>
                <legend>Fixed when registered</legend>
                <dl className="evidence-list fixed-definition">
                  <div>
                    <dt>Service</dt>
                    <dd>{edit.service}</dd>
                  </div>
                  <div>
                    <dt>Kind and unit</dt>
                    <dd>
                      {edit.kind} · {edit.unit}
                    </dd>
                  </div>
                  <div>
                    <dt>Series limit</dt>
                    <dd>{num(edit.maxSeries)}</dd>
                  </div>
                  <div>
                    <dt>Samples per minute</dt>
                    <dd>{num(edit.maxSamplesPerMinute)}</dd>
                  </div>
                  {edit.bucketProfile && (
                    <div>
                      <dt>Buckets</dt>
                      <dd>{edit.bucketProfile}</dd>
                    </div>
                  )}
                </dl>
                <CheckField
                  name="enabled"
                  defaultChecked={edit.enabled}
                  label="Accept new data"
                  hint="When off, new samples are rejected; stored data and the reservation are kept."
                />
              </fieldset>
            )}
            <fieldset>
              <legend>Description and labels</legend>
              <div className="form-grid">
                <Field
                  label="Description"
                  hint="Shown alongside the metric in charts and this list."
                  className="wide"
                >
                  <input
                    name="description"
                    required
                    maxLength={240}
                    defaultValue={edit === "new" ? "" : edit.description}
                  />
                </Field>
              </div>
              <CustomLabelsField initial={edit === "new" ? {} : edit.labels} />
            </fieldset>
            {edit === "new" && (
              <fieldset>
                <legend>Limits</legend>
                <div className="form-grid">
                  <Field
                    label="Maximum series"
                    hint={
                      <>
                        Up to{" "}
                        {num(
                          records.value?.data.bounds.maxSeriesPerMetric ?? 32,
                        )}{" "}
                        label combinations.
                      </>
                    }
                  >
                    <input
                      name="series"
                      type="number"
                      min={1}
                      max={records.value?.data.bounds.maxSeriesPerMetric ?? 32}
                      defaultValue={1}
                      required
                    />
                  </Field>
                  <Field
                    label="Maximum samples / minute"
                    hint="Storage is reserved for this rate and may be refused if the application budget is full."
                  >
                    <input
                      name="samples"
                      type="number"
                      min={1}
                      max={
                        records.value?.data.bounds.maxSamplesPerMinute ?? 10000
                      }
                      defaultValue={100}
                      required
                    />
                  </Field>
                </div>
              </fieldset>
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
              <Submit pending={action.pending}>Save definition</Submit>
            </div>
          </Form>
        </Dialog>
      )}
    </>
  );
}
