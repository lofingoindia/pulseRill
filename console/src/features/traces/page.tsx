import { Select } from "../../components/select";
import {
  lazy,
  Suspense,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import {
  useParams,
  Link,
  Navigate,
  useLocation,
  useNavigate,
} from "react-router-dom";
import {
  ArrowLeft,
  CircleAlert,
  History,
  Filter,
  Route,
  Search,
  SearchX,
  SlidersHorizontal,
  TriangleAlert,
  X,
} from "lucide-react";
import { useResource, useServices, useScope } from "../../hooks/data";
import type { Capacity, Trace, TraceDetail, Registry } from "../../api/types";
import { ApiError } from "../../api/client";
import {
  PageHeading,
  Panel,
  DataState,
  Table,
  Empty,
  Pager,
  Skeleton,
  Status,
} from "../../components/ui";
import { Field, Form } from "../../components/form";
import { EvidenceNote } from "../../components/workspace";
import { date, num } from "../../lib/metrics";
import { queryWith } from "../../lib/navigation";
import { filterLabel, filterValueLabel } from "../../lib/labels";
import {
  durationPresets,
  failedTraceHours,
  nextTraceCursor,
  parseTraceId,
  serviceSlots,
  spanTime,
  traceSelection,
} from "../../lib/traces";
import "../../styles/pages/traces.css";
import { Tooltip } from "../../components/tooltip";
import { DroppedTraces } from "./dropped";
const Waterfall = lazy(() => import("./waterfall"));

// Span filters: all of them must match the same span of a trace.
const spanKeys = [
  "error",
  "route",
  "kind",
  "captureReason",
  "boundary",
  "instance",
  "method",
  "engine",
  "queue",
  "vhost",
];
// Trace filters: status=error (any failed span), slower than, root operation.
const traceKeys = ["status", "minDurationMs", "rootName"];
const filterKeys = [...spanKeys, ...traceKeys];
// Shown in the bar; everything else sits behind More filters.
const primary = ["status", "error", "minDurationMs", "route"];
// A trace this long or longer reads as slow in the list.
const SLOW_MS = 1000;

export default function TracesPage() {
  const { id } = useParams(),
    { search } = useLocation();
  // At most one dropped-spans toast per visit, across list reloads (#224).
  const dropsToastedRef = useRef(false);
  if (!id) return <TraceList dropsToastedRef={dropsToastedRef} />;
  // The collector only takes the canonical form (32 lowercase hex).
  const parsed = parseTraceId(id);
  if ("id" in parsed && parsed.id !== id)
    return <Navigate replace to={`/traces/${parsed.id}${search}`} />;
  return <TraceDetailPage id={id} />;
}

function TraceList({
  dropsToastedRef,
}: {
  dropsToastedRef: RefObject<boolean>;
}) {
  const { params, update, service, query } = useScope(),
    selected = Object.fromEntries(
      filterKeys
        .filter((key) => params.has(key))
        .map((key) => [key, params.get(key)!]),
    ),
    traces = useResource<Trace[]>("traces", {
      ...selected,
      ...traceSelection(params.get("cursor")),
      limit: 50,
    }),
    services = useServices(),
    registry = useResource<Registry>("registrations"),
    capacity = useResource<Capacity>("capacity");
  const older = nextTraceCursor(traces.value?.nextCursor, traces.url);
  // Size-based trace retention (#213): the oldest traces were removed to keep
  // the app within its storage share, so less history than configured is kept.
  const kept = capacity.value?.data.traces;
  const shortened =
    kept && kept.evictedTraces > 0 && kept.effectiveHours < kept.configuredHours
      ? kept
      : undefined;
  const failedHours = shortened && failedTraceHours(shortened);
  const labels =
    registry.value?.data.services.filter(
      (value) => !service || value.service === service,
    ) ?? [];
  // Choices come from fixed enums or from registered labels. Outcome is
  // left out on purpose: only pulserill.outcome sets it, so SDK spans never
  // match it (#155). Route is free text: the SDK also reports routes that
  // were never registered (#201).
  const filters = [
    {
      key: "error",
      values: ["timeout", "unavailable", "server_error", "failed"],
    },
    ...(["method", "engine", "queue"] as const).map((key) => ({
      key,
      values: [...new Set(labels.flatMap((value) => value.labels[key] ?? []))],
    })),
    {
      key: "kind",
      values: ["server", "client", "database", "worker", "internal"],
    },
    {
      key: "captureReason",
      values: ["sampled", "diagnostic", "error", "slow", "legacy"],
    },
    {
      key: "boundary",
      values: ["public", "internal", "local", "legacy"],
    },
    {
      key: "instance",
      values: [
        ...new Set(
          (services.value?.data ?? [])
            .filter((value) => !service || value.service === service)
            .flatMap((value) => value.instances),
        ),
      ],
    },
  ]
    .filter((filter) => filter.values.length)
    .map((filter) => ({ ...filter, label: filterLabel(filter.key) }));
  const active = filterKeys.filter((key) => params.has(key));
  const secondaryActive = active.filter((key) => !primary.includes(key));
  const clear = () =>
    update(Object.fromEntries([...active, "cursor"].map((key) => [key, ""])));
  const renderFilter = (filter: (typeof filters)[number]) => (
    <Field key={filter.key} label={filter.label}>
      <Select
        aria-label={filter.label}
        value={params.get(filter.key) ?? ""}
        onChange={(event) => update({ [filter.key]: event.target.value })}
      >
        <option value="">Any</option>
        {filter.values.map((value) => (
          <option key={value} value={value}>
            {filterValueLabel(filter.key, value)}
          </option>
        ))}
      </Select>
    </Field>
  );
  const rows = traces.value?.data ?? [];
  const longest = Math.max(1, ...rows.map((value) => value.duration));
  const failedOnly = params.get("status") === "error";
  // The range of an older incident can start before the traces still kept.
  const keptHours =
      (kept && failedOnly && failedTraceHours(kept)) || kept?.effectiveHours,
    expired =
      keptHours !== undefined &&
      Number(query.from) < (capacity.at ?? 0) - keptHours * 3600000;
  const detailQuery = params.toString();
  return (
    <div className="workspace-page traces-page">
      <PageHeading
        title="Traces"
        description="Sampled requests and jobs, end to end across services."
        action={<TraceLookup />}
      />
      <div className="trace-filters" role="group" aria-label="Trace filters">
        <button
          type="button"
          className="failed-toggle"
          aria-pressed={failedOnly}
          onClick={() => update({ status: failedOnly ? "" : "error" })}
        >
          <CircleAlert size={15} aria-hidden="true" />
          Failed only
        </button>
        {filters
          .filter((filter) => primary.includes(filter.key))
          .map(renderFilter)}
        <CommitField
          label="Route"
          visibleLabel
          placeholder={`Any, e.g. ${
            labels.flatMap((value) => value.labels.route ?? [])[0] ?? "/orders"
          }`}
          value={params.get("route") ?? ""}
          // The gateway's limit for a route filter.
          sanitize={(text) => text.slice(0, 160)}
          onCommit={(text) => update({ route: text.trim() })}
        />
        <MinDuration
          value={params.get("minDurationMs") ?? ""}
          onChange={(value) => update({ minDurationMs: value })}
        />
        <MoreFilters count={secondaryActive.length}>
          <RootOperation
            value={params.get("rootName") ?? ""}
            onChange={(value) => update({ rootName: value })}
          />
          {filters
            .filter((filter) => !primary.includes(filter.key))
            .map(renderFilter)}
        </MoreFilters>
        {active.length > 0 && (
          <button className="text-button clear-filters" onClick={clear}>
            <X size={14} aria-hidden="true" /> Clear trace filters
          </button>
        )}
      </div>
      <Panel
        title="Traces"
        aside={
          traces.value && (
            <span>
              {kept?.dropped && (
                <DroppedTraces
                  drops={kept.dropped}
                  at={capacity.at ?? 0}
                  toastedRef={dropsToastedRef}
                />
              )}
              {shortened && (
                <Tooltip
                  content={`The oldest traces were removed to stay within this application's storage share: ${num(shortened.effectiveHours, " h")} of ${num(shortened.configuredHours, " h")} are kept.${failedHours === undefined ? "" : ` Failed traces go back ${num(failedHours, " h")}.`}`}
                >
                  <Link
                    className="tag warning retention-tag"
                    to={`/settings?${queryWith(params, { section: "capacity" })}`}
                    aria-label={`Trace history shortened to ${num(shortened.effectiveHours, " hours")}; open capacity settings`}
                  >
                    <History size={12} aria-hidden="true" />
                    {num(shortened.effectiveHours, " h")}
                  </Link>
                </Tooltip>
              )}
              <span>
                {rows.length} {rows.length === 1 ? "trace" : "traces"}
                {params.has("cursor") ? " on this page" : ""}
              </span>
            </span>
          )
        }
      >
        <DataState state={traces}>
          {rows.length ? (
            <Table
              caption="Traces"
              rows={rows}
              rowKey={(value) => value.id}
              columns={[
                {
                  title: "Operation",
                  render: (value) => (
                    <span className="trace-operation">
                      <Tooltip content={value.id}>
                        <Link
                          className="trace-link"
                          aria-label={`Open trace ${value.id}: ${value.rootName ?? "no root span"}`}
                          to={`/traces/${value.id}?${detailQuery}`}
                        >
                          <strong>{value.rootName ?? "No root span"}</strong>
                          <small>
                            {value.rootService ?? "Root not stored"} ·{" "}
                            {/* Ids start with their second; the end tells traces apart. */}
                            <span className="mono">{value.id.slice(-8)}</span>
                          </small>
                        </Link>
                      </Tooltip>
                      {value.rootName &&
                        params.get("rootName") !== value.rootName && (
                          <Tooltip content="Only this operation">
                            <button
                              type="button"
                              className="icon-button operation-filter"
                              aria-label={`Show only ${value.rootName}`}
                              onClick={() =>
                                update({ rootName: value.rootName! })
                              }
                            >
                              <Filter size={14} aria-hidden="true" />
                            </button>
                          </Tooltip>
                        )}
                    </span>
                  ),
                },
                {
                  title: "Services",
                  render: (value) => <ServiceChips services={value.services} />,
                },
                { title: "Started", render: (value) => date(value.start) },
                {
                  title: "Duration",
                  render: (value) => {
                    const tone = value.errors
                      ? "error"
                      : value.duration >= SLOW_MS
                        ? "slow"
                        : "";
                    return (
                      <span className={`duration-cell ${tone}`}>
                        <span>
                          {spanTime(value.duration)}
                          {tone === "slow" && (
                            <span className="sr-only">, slow</span>
                          )}
                        </span>
                        <span className="duration-bar" aria-hidden="true">
                          <i
                            style={{
                              width: `${Math.max(2, (100 * value.duration) / longest)}%`,
                            }}
                          />
                        </span>
                      </span>
                    );
                  },
                },
                {
                  title: "Spans",
                  render: (value) =>
                    value.partial ? (
                      <Tooltip
                        content="The trace has no root span. Open it to check for missing parents or display limits."
                        focusable
                      >
                        <span className="span-count partial">
                          {num(value.spans)}
                          <TriangleAlert size={13} aria-hidden="true" />
                          <span className="muted">partial</span>
                        </span>
                      </Tooltip>
                    ) : (
                      num(value.spans)
                    ),
                },
                {
                  title: "Errors",
                  render: (value) =>
                    value.errors ? (
                      <Status
                        tone="failed"
                        value={`${num(value.errors)} failed ${value.errors === 1 ? "span" : "spans"}`}
                      />
                    ) : (
                      <span className="muted">None</span>
                    ),
                },
              ]}
            />
          ) : (
            <Empty
              title={
                older
                  ? "No matches on this page"
                  : params.has("cursor")
                    ? "No more matches in this time range"
                    : failedOnly && active.length === 1
                      ? "No failed traces in this time range"
                      : active.length
                        ? "No traces match these filters"
                        : "No traces yet"
              }
              icon={<Route size={20} />}
              action={
                older ? (
                  <button
                    className="button secondary"
                    onClick={() => update({ cursor: older })}
                  >
                    Search older traces
                  </button>
                ) : (
                  active.length > 0 && (
                    <button className="button secondary" onClick={clear}>
                      Clear trace filters
                    </button>
                  )
                )
              }
            >
              {older
                ? "Only part of this time range has been searched. Continue to check older traces."
                : params.has("cursor")
                  ? "Return to the first page to see the newest results."
                  : failedOnly && active.length === 1
                    ? "A service can also be slow or stop reporting without a failed request, and sampling leaves some requests out."
                    : active.length
                      ? "Try a longer time range or fewer filters."
                      : "Traces appear when an instrumented service samples a request or job. Sampling means some operations are never recorded."}
              {active.length > 0 &&
                expired &&
                // The oldest failed trace may just be the first failure.
                (failedOnly
                  ? ` Failed traces older than ${num(keptHours, " h")} may have been deleted.`
                  : ` Traces are kept for ${num(keptHours, " h")}, and this range starts before that.`)}
            </Empty>
          )}
        </DataState>
        {(params.has("cursor") || older) && (
          <Pager
            cursor={older}
            onNext={(value) => update({ cursor: value })}
            onReset={() => update({ cursor: "" })}
          />
        )}
      </Panel>
      <EvidenceNote title="How trace search works">
        <p>
          Failed only, Slower than and Root operation look at the whole trace.
          The other filters must match the same span within the first hour of
          the trace. A page may end early, even with no matches. Use Next page
          to continue in the same time range. The list marks a trace partial
          when its root is missing. Open it to check the span tree.
        </p>
      </EvidenceNote>
    </div>
  );
}

/** Coloured dots and names of a trace's services. */
function ServiceChips({ services }: { services: string[] }) {
  const slots = serviceSlots(services),
    shown = services.slice(0, 3);
  return (
    <span className="service-chips">
      {shown.map((name) => (
        <span key={name} className={`service-chip lane-${slots.get(name)}`}>
          <i aria-hidden="true" />
          {name}
        </span>
      ))}
      {services.length > shown.length && (
        <Tooltip content={services.slice(3).join(", ")} focusable>
          <span className="tag">+{services.length - shown.length}</span>
        </Tooltip>
      )}
    </span>
  );
}

/** Opens a trace by ID or pasted traceparent; checks the format inline. */
function TraceLookup() {
  const navigate = useNavigate(),
    { params } = useScope(),
    inputId = useId();
  return (
    <Form
      className="trace-lookup"
      aria-label="Find a trace"
      onSubmit={(event) => {
        event.preventDefault();
        const input = event.currentTarget.elements.namedItem(
          "trace",
        ) as HTMLInputElement;
        const parsed = parseTraceId(input.value);
        if ("id" in parsed) {
          input.value = "";
          void navigate(`/traces/${parsed.id}?${queryWith(params)}`);
        }
      }}
    >
      <div className="field">
        <label htmlFor={inputId} className="sr-only">
          Trace ID or traceparent
        </label>
        <span className="search">
          <Search size={16} aria-hidden="true" />
          <input
            id={inputId}
            name="trace"
            type="search"
            required
            autoComplete="off"
            spellCheck={false}
            placeholder="Trace ID or traceparent"
            onInput={(event) => {
              const value = event.currentTarget.value;
              const parsed = parseTraceId(value);
              event.currentTarget.setCustomValidity(
                value && "error" in parsed ? parsed.error : "",
              );
            }}
          />
        </span>
      </div>
      <button className="button secondary">Open</button>
    </Form>
  );
}

/** Slower than: presets plus a custom number of milliseconds. */
function MinDuration({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const valid = /^\d{1,10}$/.test(value) ? value : "";
  const [chosen, setChosen] = useState(false),
    [seen, setSeen] = useState(value);
  // Clear or back/forward drops a Custom choice that was never applied.
  if (seen !== value) {
    setSeen(value);
    setChosen(false);
  }
  const custom = chosen || (valid !== "" && !durationPresets.includes(valid));
  const choice = custom ? "custom" : valid;
  return (
    <div className="min-duration">
      <Field label="Slower than">
        <Select
          value={choice}
          onChange={(event) => {
            const next = event.target.value;
            setChosen(next === "custom");
            if (next !== "custom") onChange(next);
          }}
        >
          <option value="">Any duration</option>
          {durationPresets.map((preset) => (
            <option key={preset} value={preset}>
              {spanTime(Number(preset))}
            </option>
          ))}
          <option value="custom">Custom…</option>
        </Select>
      </Field>
      {custom && (
        <CommitField
          label="Minimum duration in milliseconds"
          suffix="ms"
          value={valid}
          inputMode="numeric"
          sanitize={(text) => text.replace(/\D/g, "").slice(0, 10)}
          onCommit={onChange}
          autoFocus
        />
      )}
    </div>
  );
}

/** Root operation: an exact span name, applied on Enter or when leaving. */
function RootOperation({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <CommitField
      label="Root operation"
      visibleLabel
      placeholder="Exact name, e.g. GET /orders"
      value={value}
      sanitize={(text) => text.slice(0, 512)}
      onCommit={(text) => onChange(text.trim())}
    />
  );
}

/** A text field that updates the URL on Enter or blur, not per keystroke. */
function CommitField({
  label,
  visibleLabel = false,
  value,
  suffix,
  placeholder,
  inputMode,
  sanitize,
  onCommit,
  autoFocus,
}: {
  label: string;
  visibleLabel?: boolean;
  value: string;
  suffix?: string;
  placeholder?: string;
  inputMode?: "numeric";
  sanitize: (text: string) => string;
  onCommit: (value: string) => void;
  autoFocus?: boolean;
}) {
  const [draft, setDraft] = useState(value),
    [seen, setSeen] = useState(value);
  // Follow the URL when it changes elsewhere (Clear, back/forward).
  if (seen !== value) {
    setSeen(value);
    setDraft(value);
  }
  const commit = () => {
    if (draft !== value) onCommit(draft);
  };
  return (
    <label className={`field commit-field${suffix ? " with-suffix" : ""}`}>
      {visibleLabel ? label : <span className="sr-only">{label}</span>}
      <span className="commit-input">
        <input
          value={draft}
          inputMode={inputMode}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          // Opened on purpose by choosing Custom just before.
          autoFocus={autoFocus}
          onChange={(event) => setDraft(sanitize(event.target.value))}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
        {suffix && <span aria-hidden="true">{suffix}</span>}
      </span>
    </label>
  );
}

/**
 * More filters: the console's popover pattern (as the compact monitoring
 * filters): closed by default, light dismiss, Esc closes and returns focus
 * to the trigger, and an "N active" tag on the trigger.
 */
function MoreFilters({
  count,
  children,
}: {
  count: number;
  children: ReactNode;
}) {
  const id = useId(),
    trigger = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null),
    [open, setOpen] = useState(false),
    [position, setPosition] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    if (!open) return;
    // Focus the first field in the same step that makes the panel usable. Any
    // later and it could pull focus out of a field someone already reached.
    panel.current
      ?.querySelector<HTMLElement>("input, button")
      ?.focus({ preventScroll: true });
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(540, innerWidth - 16);
      setPosition({
        width,
        top: rect.bottom + 6,
        left: Math.max(8, Math.min(rect.left, innerWidth - width - 8)),
        maxHeight: Math.max(160, innerHeight - rect.bottom - 18),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="more-filters-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={id}
        popoverTarget={id}
      >
        <SlidersHorizontal size={15} aria-hidden="true" />
        More filters
        {count > 0 && <span className="tag">{count} active</span>}
      </button>
      <div
        ref={panel}
        id={id}
        className="more-filters-panel"
        popover="auto"
        role="dialog"
        aria-label="More filters"
        // While it fades out it is still painted; inert keeps it out of
        // hit testing and the accessibility tree.
        inert={!open}
        style={position}
        onToggle={(event) =>
          setOpen(event.currentTarget.matches(":popover-open"))
        }
      >
        <div className="more-filters-grid">{children}</div>
      </div>
    </>
  );
}

function TraceDetailPage({ id }: { id: string }) {
  const { params, scope } = useScope(),
    valid = "id" in parseTraceId(id),
    detail = useResource<TraceDetail>(`traces/${id}`, {}, valid),
    notFound =
      !valid ||
      (detail.error instanceof ApiError && detail.error.status === 404),
    spans = detail.value?.data.spans,
    root = spans && (spans.find((span) => !span.parent) ?? spans[0]);
  const back = `/traces?${params.toString()}`;
  return (
    <div className="workspace-page traces-page trace-detail-page">
      <PageHeading
        back={
          <Link className="back-link" to={back}>
            <ArrowLeft size={14} aria-hidden="true" /> All traces
          </Link>
        }
        title={!notFound && root ? root.name : `Trace …${id.slice(-12)}`}
        description={<span className="mono trace-id">{id}</span>}
      />
      {notFound ? (
        <Panel title="Trace">
          <Empty
            title={valid ? "Trace not found" : "Not a trace ID"}
            icon={<SearchX size={20} />}
            action={
              <Link className="button secondary" to={back}>
                Back to traces
              </Link>
            }
          >
            {valid
              ? `No stored trace has this ID in ${scope.app} / ${scope.environment}. It may be older than the retention period, was never sampled, or belongs to another application or environment.`
              : "Trace IDs are 32 hexadecimal characters."}
          </Empty>
        </Panel>
      ) : (
        <DataState state={detail}>
          <Suspense fallback={<Skeleton />}>
            {detail.value && (
              <Waterfall key={detail.value.data.id} trace={detail.value.data} />
            )}
          </Suspense>
        </DataState>
      )}
    </div>
  );
}
