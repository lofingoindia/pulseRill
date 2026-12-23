import { useRef, useState, type ReactNode } from "react";
import { Braces, ListChecks } from "lucide-react";
import { Field, useFormCheck } from "./form";

export const lines = (text: string) =>
  text
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean);

/** The identifiers the collector accepts for queues, spans, reasons, etc. */
export const codePattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
export const codeFormat =
  "start with a letter or digit; then letters, digits, . _ : or -.";

/** A list as a textarea with one value per line; a bad line is named. */
export function ListField({
  label,
  hint,
  value,
  onChange,
  max,
  required = false,
  repeats = false,
  accepts = (item) => codePattern.test(item),
  format = codeFormat,
}: {
  label: string;
  hint?: string;
  value: readonly string[];
  onChange: (value: string[]) => void;
  max: number;
  required?: boolean;
  /** Whether the collector accepts a value twice. */
  repeats?: boolean;
  accepts?: (item: string) => boolean;
  /** Completes "Check "x": …". */
  format?: string;
}) {
  const problem = (items: string[]) => {
    const bad = items.find((item) => !accepts(item)),
      twice = repeats
        ? undefined
        : items.find((item, at) => items.indexOf(item) !== at);
    return bad !== undefined
      ? `Check "${bad.slice(0, 40)}": ${format}`
      : twice !== undefined
        ? `"${twice.slice(0, 40)}" is listed twice.`
        : items.length > max
          ? `Use at most ${max} values.`
          : "";
  };
  return (
    <Field label={label} hint={hint}>
      <textarea
        rows={3}
        spellCheck={false}
        required={required}
        defaultValue={value.join("\n")}
        ref={(control) =>
          control?.setCustomValidity(problem(lines(control.value)))
        }
        onInput={(event) => {
          const items = lines(event.currentTarget.value);
          event.currentTarget.setCustomValidity(problem(items));
          onChange(items);
        }}
      />
    </Field>
  );
}

/**
 * A structured value of a form, edited with the fields in `children` or, for
 * pasting a whole reviewed contract, as JSON. Either way the form receives
 * JSON under `name`; an undefined value is sent as an empty string. Inputs
 * marked `data-key` hold the names of a JSON object: they must be right before
 * the switch to JSON, which cannot hold a name twice.
 */
export function StructuredField<T>({
  name,
  label,
  jsonHint,
  value,
  onChange,
  check,
  children,
}: {
  name: string;
  label: string;
  jsonHint: string;
  value: T | undefined;
  onChange: (value: T | undefined) => void;
  /** Whether parsed JSON has the shape the fields can show. */
  check: (parsed: unknown) => boolean;
  children: ReactNode;
}) {
  const [json, setJson] = useState(false),
    [invalid, setInvalid] = useState(false),
    group = useRef<HTMLDivElement>(null),
    checkFields = useFormCheck();
  const read = (text: string): { value?: T; problem: string } => {
    if (!text.trim()) return { problem: "" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { problem: "This is not valid JSON." };
    }
    return check(parsed)
      ? { value: parsed as T, problem: "" }
      : { problem: jsonHint };
  };
  return (
    <div
      ref={group}
      className="structured-field"
      role="group"
      aria-label={label}
    >
      <div className="structured-heading">
        <span aria-hidden="true">{label}</span>
        <button
          type="button"
          className="text-button"
          disabled={json && invalid}
          onClick={() => {
            const names =
              group.current!.querySelectorAll<HTMLInputElement>("[data-key]");
            if (checkFields(Array.from(names))) setJson(!json);
          }}
        >
          {json ? (
            <ListChecks size={14} aria-hidden="true" />
          ) : (
            <Braces size={14} aria-hidden="true" />
          )}
          {json ? "Edit as fields" : "Edit as JSON"}
          <span className="sr-only"> for {label}</span>
        </button>
      </div>
      {json ? (
        <Field label={`${label} as JSON`} hint={jsonHint}>
          <textarea
            name={name}
            className="code-input"
            rows={8}
            maxLength={32768}
            spellCheck={false}
            defaultValue={
              value === undefined ? "" : JSON.stringify(value, null, 2)
            }
            onInput={(event) => {
              const next = read(event.currentTarget.value);
              event.currentTarget.setCustomValidity(next.problem);
              setInvalid(Boolean(next.problem));
              if (!next.problem) onChange(next.value);
            }}
          />
        </Field>
      ) : (
        <>
          <input
            type="hidden"
            name={name}
            value={value === undefined ? "" : JSON.stringify(value)}
          />
          {children}
        </>
      )}
    </div>
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
/** `{ name: [values] }`, the shape of every approved-label contract. */
export const isLabelMap = (value: unknown): value is Record<string, string[]> =>
  isRecord(value) && Object.values(value).every(isTextList);
export { isRecord };
