import {
  cloneElement,
  createContext,
  useContext,
  useId,
  useState,
  type FormHTMLAttributes,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CircleAlert } from "lucide-react";

type Control = HTMLInputElement | HTMLTextAreaElement;
type FieldError = { control: Control; id: string; message: string };

/** Plain, short text for each constraint, instead of the browser's bubble.
 *  A `data-format` attribute describes the expected pattern. */
export function validationMessage(
  control: Pick<Control, "validity" | "type"> & {
    minLength?: number;
    maxLength?: number;
    min?: string;
    max?: string;
    dataset?: DOMStringMap;
    validationMessage?: string;
  },
): string {
  const v = control.validity;
  if (v.valueMissing) return "Required.";
  if (v.badInput) return "Enter a number.";
  if (v.tooShort) return `Use at least ${control.minLength} characters.`;
  if (v.tooLong) return `Use at most ${control.maxLength} characters.`;
  if (v.rangeUnderflow) return `Use ${control.min} or more.`;
  if (v.rangeOverflow) return `Use ${control.max} or less.`;
  if (v.stepMismatch) return "Use a whole number.";
  if (v.typeMismatch)
    return control.type === "email"
      ? "Enter an email address."
      : control.type === "url"
        ? "Enter a full URL, starting with https://."
        : "Check the format.";
  if (v.patternMismatch) return control.dataset?.format ?? "Check the format.";
  // A field's own check (setCustomValidity) words its message itself.
  if (v.customError) return control.validationMessage || "Check this field.";
  return "Check this field.";
}

function controls(form: HTMLFormElement): Control[] {
  return Array.from(form.elements).filter(
    (element): element is Control =>
      (element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement) &&
      element.willValidate,
  );
}

/** The first failing field in DOM order; a custom select is its trigger. */
function firstInvalid(form: HTMLFormElement): HTMLElement | null {
  for (const element of Array.from(form.elements)) {
    if (
      !(
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement
      ) ||
      !element.willValidate ||
      element.validity.valid
    )
      continue;
    const custom = element.closest(".custom-select");
    return custom
      ? custom.querySelector<HTMLElement>(".select-trigger")
      : element;
  }
  return null;
}

/**
 * One labelled control (an input, textarea or `Select`) with an optional hint.
 * The hint, or the `error` that takes its place, sits outside the label and
 * describes the control, so a screen reader reads the label as its name and
 * the rest after it.
 */
export function Field({
  label,
  hint,
  error,
  className = "",
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: ReactElement<{
    id?: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean | "true" | "false";
  }>;
}) {
  const uid = useId(),
    id = children.props.id ?? uid,
    note = error || hint;
  return (
    <div className={`field ${className}`.trim()}>
      <label htmlFor={id}>{label}</label>
      {cloneElement(children, {
        id,
        ...(note ? { "aria-describedby": `${id}-note` } : {}),
        ...(error ? { "aria-invalid": true } : {}),
      })}
      {note && (
        <small id={`${id}-note`} className={error ? "field-error" : undefined}>
          {note}
        </small>
      )}
    </div>
  );
}

/** A checkbox whose hint is part of what you can click, but not of its name. */
export function CheckField({
  label,
  hint,
  ...input
}: {
  label: ReactNode;
  hint: ReactNode;
} & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <label className="check-field">
      <input
        {...input}
        type="checkbox"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
      />
      <span>
        <span id={`${id}-label`}>{label}</span>
        <small id={`${id}-hint`}>{hint}</small>
      </span>
    </label>
  );
}

const FormCheck = createContext<(controls: Control[]) => boolean>(() => true);
/** Checks some fields before a submit, for a step that needs them right. It
 *  shows their errors as a submit does and tells whether all passed. */
export const useFormCheck = () => useContext(FormCheck);

/**
 * A form that never shows the browser's validation bubbles (`noValidate`).
 * On submit it checks the same constraints (required, minLength, min, max,
 * pattern…), marks each failing field with `aria-invalid`, writes a short
 * message under it and moves focus to the first one in DOM order, custom
 * selects included; `onSubmit` only runs once everything passes. Custom
 * selects report their own errors.
 */
export function Form({
  onSubmit,
  onInput,
  children,
  ...props
}: FormHTMLAttributes<HTMLFormElement>) {
  const [errors, setErrors] = useState<FieldError[]>([]);
  const prefix = `field-error-${useId().replaceAll(":", "")}`;

  const describe = (control: Control, id: string, on: boolean) => {
    const ids = (control.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .filter((value) => value && value !== id);
    if (on) ids.push(id);
    if (ids.length) control.setAttribute("aria-describedby", ids.join(" "));
    else control.removeAttribute("aria-describedby");
    if (on) control.setAttribute("aria-invalid", "true");
    else control.removeAttribute("aria-invalid");
  };

  const clear = (list: FieldError[]) =>
    list.forEach((error) => describe(error.control, error.id, false));

  const report = (invalid: Control[]) => {
    clear(errors);
    const next = invalid.map((control, index) => ({
      control,
      id: `${prefix}-${index}`,
      message: validationMessage(control),
    }));
    setErrors(next);
    next.forEach((error) => describe(error.control, error.id, true));
  };
  const check = (list: Control[]) => {
    const invalid = list.filter((control) => !control.validity.valid);
    if (!invalid.length) return true;
    report(invalid);
    invalid[0].focus();
    return false;
  };

  return (
    <form
      {...props}
      noValidate
      onInput={(event) => {
        onInput?.(event);
        const target = event.target as Control;
        const error = errors.find((item) => item.control === target);
        if (error && target.validity.valid) {
          describe(target, error.id, false);
          setErrors((list) => list.filter((item) => item !== error));
        }
      }}
      onSubmit={(event) => {
        const form = event.currentTarget;
        // Runs the custom selects' own invalid handlers too.
        const valid = form.checkValidity();
        report(
          controls(form).filter(
            (control) =>
              !control.validity.valid && !control.closest(".custom-select"),
          ),
        );
        if (!valid) {
          event.preventDefault();
          firstInvalid(form)?.focus();
          return;
        }
        onSubmit?.(event);
      }}
    >
      <FormCheck value={check}>{children}</FormCheck>
      {errors.map((error) => {
        const host =
          error.control.closest<HTMLElement>(".field, .inline-field") ??
          error.control.parentElement;
        return host
          ? createPortal(
              <span id={error.id} className="field-error">
                <CircleAlert size={13} aria-hidden="true" />
                {error.message}
              </span>,
              host,
              error.id,
            )
          : null;
      })}
    </form>
  );
}
