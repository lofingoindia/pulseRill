import { Field } from "./form";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useNarrow } from "../hooks/narrow";
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  Inbox,
  LoaderCircle,
  X,
} from "lucide-react";
import type { HealthStatus, Capability } from "../api/types";
import { num } from "../lib/metrics";
import { healthLabel } from "../lib/labels";
import { plainError } from "../lib/errors";
import { useToast } from "./toast";
/**
 * A status badge. Its tone comes from the value's first word (`Healthy`,
 * `Failed · 3`), or from `tone` when the text leads with something else.
 */
export function Status({
  value,
  tone,
}: {
  value: HealthStatus | string;
  tone?: string;
}) {
  return (
    <span className={`status ${tone ?? value.toLowerCase().split(" ")[0]}`}>
      <span className="status-dot" />
      {healthLabel(value)}
    </span>
  );
}
export function Empty({
  title,
  children,
  action,
  icon,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="empty">
      {icon ? (
        <span className="empty-icon" aria-hidden="true">
          {icon}
        </span>
      ) : (
        <Inbox size={27} strokeWidth={1.5} />
      )}
      <strong className="empty-title">{title}</strong>
      <p>{children}</p>
      {action}
    </div>
  );
}
export function Notice({
  children,
  tone = "info",
}: {
  children: ReactNode;
  tone?: "info" | "error" | "success" | "warning";
}) {
  return (
    <div
      className={`notice ${tone}`}
      role={tone === "error" ? "alert" : "status"}
    >
      <AlertCircle size={17} />
      <div>{children}</div>
    </div>
  );
}
export function Skeleton() {
  return (
    <div className="skeleton" role="status" aria-label="Loading measurements">
      <div />
      <div />
      <div />
    </div>
  );
}
export function DataState({
  state,
  children,
  empty,
}: {
  state: {
    loading: boolean;
    error?: Error;
    value?: unknown;
    retry?: () => void;
  };
  children: ReactNode;
  empty?: boolean;
}) {
  const retry = state.retry && (
    <button
      type="button"
      className="text-button retry-button"
      onClick={state.retry}
      disabled={state.loading}
    >
      Try again
    </button>
  );
  const failure = state.error ? plainError(state.error) : null;
  // The raw message stays one click away, never in a DOM title.
  const details = failure?.detail && (
    <details className="error-details">
      <summary>Details</summary>
      <code>{failure.detail}</code>
    </details>
  );
  if (failure && !state.value)
    return (
      <Notice tone="error">
        <strong>Couldn't load.</strong> {failure.text} {retry}
        {details}
      </Notice>
    );
  if (state.loading && !state.value) return <Skeleton />;
  if (empty)
    return (
      <Empty title="No data in this range">
        Choose another time range or connect a service. Missing data never
        counts as healthy.
      </Empty>
    );
  return (
    <>
      {failure && (
        <Notice tone="error">
          {failure.text} Showing earlier data; it may be stale. {retry}
          {details}
        </Notice>
      )}
      {state.loading && (
        <span className="updating">
          <LoaderCircle size={12} /> Updating
        </span>
      )}
      {children}
    </>
  );
}
export function Panel({
  title,
  aside,
  children,
  className = "",
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      <div className="panel-heading">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}
export function PageHeading({
  title,
  description,
  action,
  back,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        {back}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {action && <div className="page-actions">{action}</div>}
    </header>
  );
}
export function Stat({
  label,
  value,
  detail,
  icon,
}: {
  label: string;
  value: ReactNode;
  detail: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="stat">
      {icon && (
        <span className="stat-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </div>
  );
}
/** Rows as a table, or on phones as one card each. Only the layout in use is
 * rendered, so a cell never runs or mounts twice. */
export function Table<T>({
  rows,
  columns,
  rowKey,
  caption,
  mobileCards = true,
}: {
  rows: T[];
  columns: { title: string; render: (row: T) => ReactNode }[];
  rowKey: (row: T) => string | number;
  caption?: string;
  mobileCards?: boolean;
}) {
  const narrow = useNarrow();
  if (!narrow || !mobileCards)
    return (
      <div className="table-scroll">
        <table>
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.title} scope="col">
                  {column.title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((column) => (
                  <td key={column.title}>{column.render(row)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return (
    <ul className="table-cards" aria-label={caption}>
      {rows.map((row) => (
        <li className="table-card" key={rowKey(row)}>
          <div className="table-card-title">{columns[0]?.render(row)}</div>
          <dl className="table-card-fields">
            {columns.slice(1).map((column) => (
              <div
                key={column.title}
                className={
                  column.title === "Actions" ? "table-card-actions" : undefined
                }
              >
                <dt>{column.title}</dt>
                <dd>{column.render(row)}</dd>
              </div>
            ))}
          </dl>
        </li>
      ))}
    </ul>
  );
}
export function Capabilities({
  values,
  missing = [],
}: {
  values: Capability[];
  missing?: string[];
}) {
  const rows: (Omit<Capability, "state" | "source"> & {
    state: string;
    source: string;
  })[] = [
    ...values,
    ...missing
      .filter((name) => !values.some((value) => value.name === name))
      .map((name) => ({ name, state: "not_reported", source: "unknown" })),
  ];
  return rows.length ? (
    <Table
      rows={rows}
      rowKey={(value) => value.name}
      columns={[
        {
          title: "Measurement",
          render: (value) => (
            <span className="mono">{value.name.replaceAll("_", " ")}</span>
          ),
        },
        {
          title: "Value",
          render: (value) =>
            value.state === "available" ? (
              num(value.value, ` ${value.unit ?? ""}`)
            ) : (
              <span className="cap-state">
                {value.state.replaceAll("_", " ")}
              </span>
            ),
        },
        { title: "Source", render: (value) => value.source },
      ]}
    />
  ) : (
    <Empty title="No capabilities reported">
      This service hasn't reported what it can measure yet.
    </Empty>
  );
}
export function Dialog({
  title,
  children,
  onClose,
  wide = false,
  className = "",
  closeLabel = "Close dialog",
  closeDisabled = false,
  containFocus = false,
  onClosing,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  /** Called when the exit starts, before onClose (after the animation). */
  onClosing?: () => void;
  wide?: boolean;
  className?: string;
  closeLabel?: string;
  closeDisabled?: boolean;
  containFocus?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId(),
    { relocate: relocateToasts } = useToast(),
    [closing, setClosing] = useState(false),
    timer = useRef<ReturnType<typeof setTimeout>>(undefined),
    pending = useRef<(() => void) | null>(null),
    // Where the current press started: a text-selection drag from a field
    // that ends on the backdrop must not close the dialog.
    pressedBackdrop = useRef(false);
  // Close with a short exit animation, then unmount via onClose. Closes the
  // parent makes itself (Cancel, after a save) still unmount at once.
  const close = () => {
    if (closeDisabled || closing) return;
    onClosing?.();
    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (reduced) return onClose();
    setClosing(true);
    // Closing now ends the modal state, so the page is usable during the
    // exit transition; the component unmounts once it has played.
    ref.current?.close();
    relocateToasts();
    pending.current = onClose;
    timer.current = setTimeout(() => {
      pending.current = null;
      onClose();
    }, 150);
  };
  // Unmounted mid-exit for another reason (data reload, route change): the
  // close still counts, so the parent doesn't reopen it later.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      pending.current?.();
    },
    [],
  );
  useEffect(() => {
    const prior = document.activeElement as HTMLElement | null;
    const dialog = ref.current;
    dialog?.showModal();
    // Toasts live inside the topmost modal while one is open.
    relocateToasts();
    return () => {
      dialog?.close();
      relocateToasts();
      // Return focus to the trigger unless the person already moved on.
      const active = document.activeElement;
      if (!active || active === document.body || dialog?.contains(active))
        prior?.focus();
    };
  }, [relocateToasts]);
  return (
    <dialog
      ref={ref}
      className={`${wide ? "wide" : ""} ${className}`.trim()}
      aria-labelledby={id}
      onKeyDown={(event) => {
        if (!containFocus || event.key !== "Tab") return;
        const controls = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
          ),
        ).filter((element) => element.getClientRects().length > 0);
        const first = controls[0],
          last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onPointerDown={(event) => {
        pressedBackdrop.current = event.target === ref.current;
      }}
      onClick={(event) => {
        const fromBackdrop = pressedBackdrop.current;
        pressedBackdrop.current = false;
        if (fromBackdrop && event.target === ref.current) close();
      }}
    >
      <div className="dialog-header">
        <h2 id={id}>{title}</h2>
        <button
          className="icon-button"
          aria-label={closeLabel}
          disabled={closeDisabled}
          onClick={close}
        >
          <X size={20} />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
export function CodeBlock({
  value,
  label = "Configuration",
  download,
}: {
  value: string;
  label?: string;
  download?: () => { filename: string; content: string };
}) {
  const [copied, setCopied] = useState(false),
    toast = useToast();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="code-block">
      <div>
        <span>{label}</span>
        <div className="code-block-actions">
          <button
            className="text-button"
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(value);
                setCopied(true);
                toast.success(`${label} copied`);
              } catch {
                setCopied(false);
                toast.error(
                  "Couldn't copy",
                  "Clipboard access was blocked. Select the text and copy it manually.",
                );
              }
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}{" "}
            {copied ? "Copied" : "Copy"}
          </button>
          {download && (
            <button
              className="text-button"
              type="button"
              onClick={() => {
                const file = download();
                const url = URL.createObjectURL(
                  new Blob([file.content], {
                    type: "text/plain;charset=utf-8",
                  }),
                );
                const link = document.createElement("a");
                link.href = url;
                link.download = file.filename;
                document.body.append(link);
                link.click();
                link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}
            >
              <Download size={14} aria-hidden="true" /> Download
            </button>
          )}
        </div>
      </div>
      <pre tabIndex={0}>{value}</pre>
    </div>
  );
}
export function Pager({
  cursor,
  onNext,
  onReset,
}: {
  cursor?: string | null;
  onNext: (cursor: string) => void;
  onReset: () => void;
}) {
  return (
    <div className="pager">
      <button className="button secondary" onClick={onReset}>
        First page
      </button>
      <button
        className="button secondary"
        disabled={!cursor}
        onClick={() => cursor && onNext(cursor)}
      >
        Next page
      </button>
    </div>
  );
}
export function ErrorText({ error }: { error?: Error | null }) {
  return error ? <Notice tone="error">{error.message}</Notice> : null;
}
export function Reason() {
  return (
    <Field
      label="Audit reason"
      hint="10–240 characters. Recorded with your operator identity."
    >
      <input
        name="reason"
        required
        minLength={10}
        maxLength={240}
        placeholder="Why is this change needed?"
      />
    </Field>
  );
}
export function Submit({
  pending,
  disabled = false,
  children = "Save changes",
}: {
  pending: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <button
      className="button primary"
      type="submit"
      disabled={pending || disabled}
    >
      {pending && <LoaderCircle size={15} className="spin" />}
      {children}
    </button>
  );
}
