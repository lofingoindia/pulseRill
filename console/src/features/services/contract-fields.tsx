import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { catalog } from "../../../../sdk/metrics";
import type { Registration } from "../../api/types";
import { Field } from "../../components/form";
import { Select } from "../../components/select";
import {
  codeFormat,
  codePattern,
  isLabelMap,
  isRecord,
  isTextList,
  ListField,
  StructuredField,
} from "../../components/structured";
import { labelKeys } from "../../lib/registration";

type Labels = Registration["labels"];
type Queues = NonNullable<Registration["queues"]>;
type Diagnostics = NonNullable<Registration["diagnostics"]>;

const engines: Record<string, string> = {
  rabbitmq: "RabbitMQ",
  bullmq: "BullMQ",
  "sql-jobs": "SQL jobs",
};
const pattern = codePattern.source.slice(1, -1).replace("-]", "\\-]");
const formatSentence = codeFormat[0].toUpperCase() + codeFormat.slice(1);

/** The values each label may carry, one list per label. */
export function LabelsField({
  name,
  initial,
  skip,
  hint = "",
}: {
  name: string;
  initial: Labels;
  /** A label another field of the form already sets. */
  skip?: (typeof labelKeys)[number];
  hint?: string;
}) {
  const [labels, setLabels] = useState<Labels | undefined>(initial);
  return (
    <StructuredField
      name={name}
      label="Approved labels"
      jsonHint={`A JSON object of label names (${labelKeys.join(", ")}), each with a list of values. ${hint}`.trim()}
      value={labels}
      onChange={setLabels}
      check={(value) =>
        isLabelMap(value) &&
        Object.keys(value).every((key) =>
          (labelKeys as readonly string[]).includes(key),
        )
      }
    >
      <p className="fieldset-help">
        One value per line, up to 100. Never add customer IDs or query strings.{" "}
        {hint}
      </p>
      <div className="form-grid label-grid">
        {labelKeys
          .filter((key) => key !== skip)
          .map((key) => (
            <ListField
              key={key}
              label={`Approved ${key} values`}
              value={labels?.[key] ?? []}
              max={100}
              repeats
              accepts={(item) => item.length <= 160}
              format="use at most 160 characters."
              onChange={(values) =>
                setLabels((all) => {
                  const next = { ...all, [key]: values };
                  if (!values.length) delete next[key];
                  return next;
                })
              }
            />
          ))}
      </div>
    </StructuredField>
  );
}

const isQueues = (value: unknown): value is Queues =>
  Array.isArray(value) &&
  value.length <= 20 &&
  value.every(
    (queue) =>
      isRecord(queue) &&
      [queue.engine, queue.queue, queue.displayName].every(
        (text) => typeof text === "string",
      ) &&
      ["undefined", "string"].includes(typeof queue.vhost) &&
      isTextList(queue.capabilities) &&
      (queue.metrics === undefined || isTextList(queue.metrics)),
  );

/** The queues a service reports, one card each. */
export function QueuesField({
  name,
  initial,
  unset = "",
}: {
  name: string;
  initial?: Queues;
  /** What leaving the field blank means here, if not "no queues". */
  unset?: string;
}) {
  const [queues, setQueues] = useState<Queues | undefined>(initial);
  // Keeps each card's fields with their queue when one above is removed.
  const [keys, setKeys] = useState(() => (initial ?? []).map((_, at) => at));
  const change = (at: number, patch: Partial<Queues[number]>) =>
    setQueues((all) =>
      all?.map((queue, index) =>
        index === at ? { ...queue, ...patch } : queue,
      ),
    );
  const same = (a: Queues[number], b: Queues[number]) =>
    a.engine === b.engine &&
    a.queue === b.queue &&
    (a.vhost ?? "") === (b.vhost ?? "");
  return (
    <StructuredField
      name={name}
      label="Queues"
      jsonHint={`A JSON list of up to 20 queues, each with engine, queue, displayName, role, metrics and capabilities. ${unset}`.trim()}
      value={queues}
      onChange={(next) => {
        setQueues(next);
        setKeys((next ?? []).map((_, at) => at));
      }}
      check={isQueues}
    >
      {!queues?.length && (
        <p className="fieldset-help">{(!queues && unset) || "No queues."}</p>
      )}
      {queues?.map((queue, at) => (
        <fieldset key={keys[at]} className="queue-card">
          <legend>
            {queue.displayName || queue.queue || `Queue ${at + 1}`}
          </legend>
          <div className="form-grid">
            <Field label="Engine">
              <Select
                value={queue.engine}
                onChange={(event) =>
                  change(at, {
                    engine: event.target.value,
                    ...(event.target.value === "rabbitmq"
                      ? {}
                      : { vhost: undefined }),
                  })
                }
              >
                {Object.entries({
                  ...(Object.hasOwn(engines, queue.engine)
                    ? {}
                    : { [queue.engine]: queue.engine }),
                  ...engines,
                }).map(([value, text]) => (
                  <option key={value} value={value}>
                    {text}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Queue name" hint="The queue's name in the engine.">
              <input
                required
                value={queue.queue}
                pattern={pattern}
                data-format={formatSentence}
                ref={(control) =>
                  control?.setCustomValidity(
                    queues.some((other, i) => i < at && same(other, queue))
                      ? "This queue is already listed."
                      : "",
                  )
                }
                onChange={(event) => change(at, { queue: event.target.value })}
              />
            </Field>
            {(queue.engine === "rabbitmq" || queue.vhost) && (
              <Field
                label={
                  <>
                    Vhost <span className="optional">optional</span>
                  </>
                }
              >
                <input
                  value={queue.vhost ?? ""}
                  pattern={pattern}
                  data-format={formatSentence}
                  onChange={(event) =>
                    change(at, { vhost: event.target.value || undefined })
                  }
                />
              </Field>
            )}
            <Field label="Queue display name">
              <input
                required
                maxLength={80}
                value={queue.displayName}
                onChange={(event) =>
                  change(at, { displayName: event.target.value })
                }
              />
            </Field>
            <Field label="Role">
              <Select
                value={queue.role ?? "observer"}
                onChange={(event) =>
                  change(at, {
                    role: event.target.value as Queues[number]["role"],
                  })
                }
              >
                <option value="observer">Observer</option>
                <option value="producer">Producer</option>
                <option value="consumer">Consumer / worker</option>
              </Select>
            </Field>
          </div>
          <div className="form-grid">
            <ListField
              label="Queue metrics"
              hint="One per line, such as queue.ready. Approve each one above too."
              value={queue.metrics ?? []}
              max={32}
              accepts={(item) => Object.hasOwn(catalog, item)}
              format="use a built-in metric name."
              onChange={(metrics) =>
                change(at, { metrics: metrics as Queues[number]["metrics"] })
              }
            />
            <ListField
              label="Capabilities"
              hint="What the queue can measure, one per line, such as waiting."
              value={queue.capabilities}
              max={32}
              onChange={(capabilities) => change(at, { capabilities })}
            />
          </div>
          <button
            type="button"
            className="text-button danger"
            onClick={() => {
              setQueues(queues.filter((_, index) => index !== at));
              setKeys(keys.filter((_, index) => index !== at));
            }}
          >
            <Trash2 size={14} aria-hidden="true" /> Remove
            <span className="sr-only">
              {" "}
              {queue.displayName || queue.queue || `queue ${at + 1}`}
            </span>
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        className="button secondary small"
        disabled={(queues?.length ?? 0) >= 20}
        onClick={() => {
          setQueues([
            ...(queues ?? []),
            {
              engine: "rabbitmq",
              queue: "",
              displayName: "",
              role: "observer",
              metrics: [],
              capabilities: [],
            },
          ]);
          setKeys([...keys, Math.max(-1, ...keys) + 1]);
        }}
      >
        <Plus size={14} aria-hidden="true" /> Add queue
      </button>
    </StructuredField>
  );
}

const allowlists = [
  ["reasons", "Reasons", 40],
  ["events", "Events", 40],
  ["spans", "Spans", 40],
  ["capabilities", "Diagnostic capabilities", 60],
] as const;

/** What diagnostics may report, or the collector's own defaults. */
export function DiagnosticsField({
  name,
  initial,
}: {
  name: string;
  initial?: Diagnostics;
}) {
  const [value, setValue] = useState<Diagnostics | undefined>(initial);
  return (
    <StructuredField
      name={name}
      label="Diagnostic allowlists"
      jsonHint="A JSON object with reasons, events and spans (up to 40 each) and capabilities (up to 60). Leave blank for the defaults."
      value={value}
      onChange={setValue}
      check={(parsed) =>
        isRecord(parsed) &&
        Object.keys(parsed).length === allowlists.length &&
        allowlists.every(([key]) => isTextList(parsed[key]))
      }
    >
      <p className="fieldset-help">
        {value
          ? "Only these names are accepted, one per line. This does not start sampling."
          : "The collector's default names are accepted."}
      </p>
      {value && (
        <div className="form-grid label-grid">
          {allowlists.map(([key, label, max]) => (
            <ListField
              key={key}
              label={label}
              value={value[key]}
              max={max}
              onChange={(items) =>
                setValue((all) => all && { ...all, [key]: items })
              }
            />
          ))}
        </div>
      )}
      <button
        type="button"
        className="button secondary small"
        onClick={() =>
          setValue(
            value
              ? undefined
              : { reasons: [], events: [], spans: [], capabilities: [] },
          )
        }
      >
        {value ? "Use the defaults" : "Set allowlists"}
      </button>
    </StructuredField>
  );
}

/** Approved metrics, labels and queues, to read. */
export function ContractSummary({
  source,
}: {
  source: Pick<Registration, "metricNames" | "labels" | "queues">;
}) {
  const rows: [string, readonly string[]][] = [
    ["Metrics", source.metricNames],
    ...labelKeys.flatMap((key): [string, readonly string[]][] =>
      source.labels[key]?.length
        ? [[key[0].toUpperCase() + key.slice(1), source.labels[key]]]
        : [],
    ),
    ...(source.queues ?? []).map((queue): [string, readonly string[]] => [
      queue.displayName,
      [
        engines[queue.engine] ?? queue.engine,
        queue.vhost ? `${queue.vhost} / ${queue.queue}` : queue.queue,
        queue.role ?? "observer",
        ...queue.capabilities.map((value) => value.replaceAll("_", " ")),
      ],
    ]),
  ];
  return (
    <dl className="contract-summary">
      {rows.map(([name, values], at) => (
        <div key={`${at}/${name}`}>
          <dt>{name}</dt>
          <dd>
            {values.length
              ? values.map((value, i) => (
                  <span className="tag" key={i}>
                    {value}
                  </span>
                ))
              : "None"}
          </dd>
        </div>
      ))}
    </dl>
  );
}
