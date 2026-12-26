import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Route,
  Timer,
  TriangleAlert,
} from "lucide-react";
import type { TraceDetail } from "../../api/types";
import { num, date } from "../../lib/metrics";
import { filterValueLabel } from "../../lib/labels";
import { useNarrow } from "../../hooks/narrow";
import {
  buildTraceTree,
  errorReason,
  failed,
  firstUsefulError,
  pageShift,
  scrollToRow,
  serviceSlots,
  slowestSpan,
  spanTime,
  traceTicks,
  visibleRows,
  windowRange,
  type TraceNode,
} from "../../lib/traces";
import { EvidenceNote } from "../../components/workspace";
import { Tooltip } from "../../components/tooltip";
import { Notice, Dialog, Empty, Panel } from "../../components/ui";
import SpanDetails from "./span-details";

// Fixed row heights (px) for windowing; CSS uses the same values.
const ROW = 40,
  ROW_COMPACT = 56,
  OVERSCAN = 10;

export default function Waterfall({ trace }: { trace: TraceDetail }) {
  // Tree, bounds and colours are computed once per trace.
  const nodes = useMemo(() => buildTraceTree(trace.spans), [trace.spans]);
  const slowest = useMemo(() => slowestSpan(nodes), [nodes]);
  // total is shown; duration scales the timeline and is never zero.
  const { start, total, duration } = useMemo(() => {
    let first = Infinity,
      last = -Infinity;
    for (const span of trace.spans) {
      first = Math.min(first, span.start);
      last = Math.max(last, span.start + span.duration);
    }
    const total = trace.spans.length ? last - first : 0;
    return {
      start: trace.spans.length ? first : 0,
      total,
      duration: Math.max(0.001, total),
    };
  }, [trace.spans]);
  const lanes = useMemo(
    () => serviceSlots(trace.spans.map((span) => span.service)),
    [trace.spans],
  );
  const positions = useMemo(() => {
    const byKey = new Map<string, number>(),
      bySpan = new Map<string, number>();
    nodes.forEach((node, at) => {
      byKey.set(node.key, at);
      if (node.type === "span" && !bySpan.has(node.span.id))
        bySpan.set(node.span.id, at);
    });
    return { byKey, bySpan };
  }, [nodes]);
  const errorRows = useMemo(
    () =>
      nodes.flatMap((node, at) =>
        node.type === "span" && failed(node.span) ? [at] : [],
      ),
    [nodes],
  );
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set()),
    [active, setActive] = useState(0),
    [selected, setSelected] = useState<number | null>(null),
    [scroll, setScroll] = useState({ top: 0, height: 0 });
  const rows = useMemo(() => visibleRows(nodes, collapsed), [nodes, collapsed]);
  const rowOf = useMemo(
    () => new Map(rows.map((at, index) => [at, index])),
    [rows],
  );
  const compact = useNarrow(),
    height = compact ? ROW_COMPACT : ROW;
  const viewport = useRef<HTMLDivElement>(null),
    focusNext = useRef(false),
    // Bumped by every move, so a move to the row that is already active
    // (closing the panel after walking spans in it) still focuses it.
    [moves, setMoves] = useState(0);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () =>
      setScroll({ top: element.scrollTop, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Bring the active row into view and focus it after keyboard moves:
  // first inside the waterfall's own scroll box, then in the window, so it
  // never lands below the fold or under the sticky top bar. Both jumps are
  // instant, like the keyboard move that caused them.
  useLayoutEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    const element = viewport.current,
      index = rowOf.get(active);
    if (!element || index === undefined) return;
    const target = scrollToRow(
      index,
      element.scrollTop,
      element.clientHeight,
      height,
    );
    if (target !== null) element.scrollTop = target;
    const row = element.querySelector<HTMLElement>(
      `[data-position="${active}"]`,
    );
    if (!row) return;
    const box = row.getBoundingClientRect(),
      bar = document.querySelector(".topbar")?.getBoundingClientRect().bottom,
      shift = pageShift(
        box.top,
        box.bottom,
        Math.max(0, bar ?? 0),
        innerHeight,
      );
    if (shift) window.scrollBy({ top: shift, behavior: "instant" });
    row.focus({ preventScroll: true });
  }, [active, rowOf, height, moves]);
  const moveTo = useCallback((at: number) => {
    focusNext.current = true;
    setActive(at);
    setMoves((count) => count + 1);
  }, []);
  // Expands every collapsed ancestor, so a row can be shown.
  const reveal = useCallback(
    (at: number) => {
      const open = new Set(collapsed);
      let parent = nodes[at].parentKey;
      while (parent) {
        open.delete(parent);
        parent = nodes[positions.byKey.get(parent)!].parentKey;
      }
      if (open.size !== collapsed.size) setCollapsed(open);
    },
    [collapsed, nodes, positions],
  );
  // The panel's exit animation runs before it unmounts. A span chosen
  // meanwhile opens a fresh panel (new key) and cancels the pending close.
  const closing = useRef<number | null>(null),
    [panel, setPanel] = useState(0);
  const showSpan = useCallback((at: number) => {
    if (closing.current !== null) {
      closing.current = null;
      setPanel((count) => count + 1);
    }
    setSelected(at);
  }, []);
  const select = useCallback(
    (at: number) => {
      reveal(at);
      showSpan(at);
      moveTo(at);
    },
    [reveal, showSpan, moveTo],
  );
  const toggle = (at: number) => {
    const key = nodes[at].key,
      next = new Set(collapsed);
    if (next.has(key)) next.delete(key);
    else {
      next.add(key);
      // Keep the active row visible: collapsing its ancestor moves it here.
      if (active > at && active <= at + nodes[at].size) setActive(at);
    }
    setCollapsed(next);
  };
  const nextError = (from: number) =>
    errorRows.find((at) => at > from) ?? errorRows[0];
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = rowOf.get(active);
    if (index === undefined) return;
    const node = nodes[active],
      open = node.size > 0 && !collapsed.has(node.key);
    let target: number | undefined;
    switch (event.key) {
      case "ArrowDown":
        target = rows[Math.min(rows.length - 1, index + 1)];
        break;
      case "ArrowUp":
        target = rows[Math.max(0, index - 1)];
        break;
      case "Home":
        target = rows[0];
        break;
      case "End":
        target = rows[rows.length - 1];
        break;
      case "PageDown":
      case "PageUp": {
        const page = Math.max(1, Math.floor(scroll.height / height) - 1);
        target =
          rows[
            Math.max(
              0,
              Math.min(
                rows.length - 1,
                index + (event.key === "PageDown" ? page : -page),
              ),
            )
          ];
        break;
      }
      case "ArrowRight":
        if (node.size > 0 && !open) toggle(active);
        else if (open) target = active + 1;
        break;
      case "ArrowLeft":
        if (open) toggle(active);
        else if (node.parentKey) target = positions.byKey.get(node.parentKey);
        break;
      case "Enter":
      case " ":
        if (node.type === "span") showSpan(active);
        else toggle(active);
        break;
      default:
        return;
    }
    event.preventDefault();
    if (target !== undefined) moveTo(target);
  };
  const { start: first, end } = windowRange(
    scroll.top,
    // Before the first measure, assume a typical viewport.
    scroll.height || 640,
    height,
    rows.length,
    OVERSCAN,
  );
  const shown: number[] = [];
  for (let index = first; index < end; index++) shown.push(index);
  // The focusable row stays mounted even when scrolled away.
  const activeIndex = rowOf.get(active);
  if (activeIndex !== undefined && (activeIndex < first || activeIndex >= end))
    shown.push(activeIndex);
  const ticks = traceTicks(total);
  const services = [...lanes.keys()];
  const errors = errorRows.length;
  const missing = nodes.some(
    (node) => node.type === "gap" && node.reason === "missing",
  );
  const span = (at: number | null) => {
    const node = at === null ? undefined : nodes[at];
    return node?.type === "span" ? node.span : undefined;
  };
  const current = span(selected);
  // Previous and next spans in display order (gap rows skipped).
  const step = (direction: 1 | -1) => {
    if (selected === null) return undefined;
    for (
      let at = selected + direction;
      at >= 0 && at < nodes.length;
      at += direction
    )
      if (nodes[at].type === "span") return at;
    return undefined;
  };
  const previous = step(-1),
    next = step(1);
  return (
    <>
      <dl className="trace-summary">
        <div>
          <dt>Duration</dt>
          <dd>{spanTime(total)}</dd>
        </div>
        <div>
          <dt>Spans</dt>
          <dd>
            {num(trace.spans.length)}
            {trace.partial && (
              <span className="reason-chip tone-warn">
                <TriangleAlert size={13} aria-hidden="true" />
                Partial
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Services</dt>
          <dd className="summary-services">
            {/* The timeline's legend below names them all. */}
            {services.length > 3 ? (
              num(services.length)
            ) : services.length ? (
              <span className="service-dots">
                {services.map((name) => (
                  <span
                    key={name}
                    className={`service-chip lane-${lanes.get(name)}`}
                  >
                    <i aria-hidden="true" />
                    {name}
                  </span>
                ))}
              </span>
            ) : (
              "—"
            )}
          </dd>
        </div>
        <div>
          <dt>Errors</dt>
          <dd className={errors ? "has-errors" : ""}>
            {errors ? (
              <>
                <CircleAlert size={15} aria-hidden="true" /> {errors}
              </>
            ) : (
              "None"
            )}
          </dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{trace.spans.length ? date(start) : "—"}</dd>
        </div>
      </dl>
      {trace.partial && (
        <Notice tone="warning">
          {missing
            ? "Partial trace: some parent spans weren't stored, so their children sit under a missing-parent marker."
            : "Partial trace: the collector dropped spans that formed a loop or went past its depth limit."}
        </Notice>
      )}
      <Panel
        title="Timeline"
        className="waterfall-panel"
        aside={
          <span className="timeline-aside">
            {errors > 0 && (
              <button
                type="button"
                className="button secondary jump-error"
                onClick={() => select(firstUsefulError(nodes, errorRows)!)}
              >
                <CircleAlert size={15} aria-hidden="true" />
                First error
              </button>
            )}
            {slowest !== undefined && (
              <Tooltip content="The span that took the longest itself, without the time its children took.">
                <button
                  type="button"
                  className="button secondary jump-slowest"
                  onClick={() => select(slowest)}
                >
                  <Timer size={15} aria-hidden="true" />
                  Slowest span
                </button>
              </Tooltip>
            )}
          </span>
        }
      >
        {!trace.spans.length ? (
          <Empty title="No spans available" icon={<Route size={20} />}>
            This trace has no spans you are allowed to see.
          </Empty>
        ) : (
          <>
            <ul className="lane-legend" aria-label="Services">
              {services.map((name) => (
                <li key={name} className={`lane-${lanes.get(name)}`}>
                  <i aria-hidden="true" />
                  {name}
                </li>
              ))}
              {errors > 0 && (
                <li className="legend-error">
                  <i aria-hidden="true" />
                  Error
                </li>
              )}
            </ul>
            <div
              className="waterfall"
              role="treegrid"
              aria-label="Trace waterfall"
              aria-rowcount={rows.length + 1}
              aria-colcount={2}
              onKeyDown={keyDown}
              style={{ "--row": `${height}px` } as CSSProperties}
            >
              <div role="rowgroup" className="waterfall-head">
                <div role="row" aria-rowindex={1} className="waterfall-axis">
                  <span role="columnheader">Span</span>
                  <span role="columnheader" className="waterfall-scale">
                    <span className="sr-only">
                      Timeline, {spanTime(duration)}
                    </span>
                    {ticks.map((tick) => (
                      <span
                        key={tick}
                        aria-hidden="true"
                        style={{ left: `${(tick / duration) * 100}%` }}
                        className={
                          tick / duration > 0.92 ? "tick-end" : undefined
                        }
                      >
                        {spanTime(tick)}
                      </span>
                    ))}
                  </span>
                </div>
              </div>
              <div
                ref={viewport}
                role="rowgroup"
                className="waterfall-viewport"
                onScroll={(event) =>
                  setScroll({
                    top: event.currentTarget.scrollTop,
                    height: event.currentTarget.clientHeight,
                  })
                }
              >
                <div
                  className="waterfall-rows"
                  style={{ height: rows.length * height }}
                >
                  {shown.map((index) => (
                    <Row
                      key={nodes[rows[index]].key}
                      node={nodes[rows[index]]}
                      at={rows[index]}
                      index={index}
                      top={index * height}
                      active={rows[index] === active}
                      selected={rows[index] === selected}
                      open={!collapsed.has(nodes[rows[index]].key)}
                      lane={(service) => lanes.get(service) ?? 1}
                      start={start}
                      duration={duration}
                      ticks={ticks}
                      onToggle={(at) => {
                        // The chevron's click focuses its row: keyboard
                        // moves continue from there.
                        setActive(at);
                        toggle(at);
                      }}
                      onSelect={(at) => {
                        setActive(at);
                        if (nodes[at].type === "span") showSpan(at);
                        else toggle(at);
                      }}
                    />
                  ))}
                </div>
              </div>
            </div>
          </>
        )}
      </Panel>
      <EvidenceNote title="Why a trace can be incomplete">
        <p>
          Sampling, dropped data at the source and retention limits can all
          leave out spans that really ran. A complete-looking timeline does not
          prove every step was recorded. Up and Down move between spans, Left
          and Right fold and unfold them, and Enter opens one.
        </p>
      </EvidenceNote>
      {current && selected !== null && (
        <Dialog
          key={panel}
          title={current.name}
          className="span-panel"
          closeLabel="Close span"
          onClosing={() => {
            closing.current = selected;
            // Now, not after the exit animation: a key pressed meanwhile
            // must not be undone when the panel is gone.
            moveTo(selected);
          }}
          onClose={() => {
            // A span chosen during the exit animation superseded this close.
            if (closing.current === null) return;
            closing.current = null;
            setSelected(null);
          }}
        >
          <div className="span-panel-nav">
            <button
              type="button"
              className="button secondary"
              disabled={previous === undefined}
              onClick={() => previous !== undefined && select(previous)}
            >
              <ChevronUp size={15} aria-hidden="true" /> Previous span
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={next === undefined}
              onClick={() => next !== undefined && select(next)}
            >
              <ChevronDown size={15} aria-hidden="true" /> Next span
            </button>
            {errors > 0 && (
              <button
                type="button"
                className="button secondary"
                onClick={() => select(nextError(selected))}
              >
                <CircleAlert size={15} aria-hidden="true" /> Next error
              </button>
            )}
          </div>
          {/* Keyed by span: revealed secrets never carry over to another. */}
          <SpanDetails
            key={selected}
            span={current}
            traceId={trace.id}
            traceStart={start}
            lane={lanes.get(current.service) ?? 1}
            resource={trace.resources?.find(
              (resource) => resource.id === current.otel?.resource,
            )}
            locate={(spanId) => {
              const at = positions.bySpan.get(spanId);
              return at === undefined ? null : () => select(at);
            }}
          />
        </Dialog>
      )}
    </>
  );
}

function Row({
  node,
  at,
  index,
  top,
  active,
  selected,
  open,
  lane,
  start,
  duration,
  ticks,
  onToggle,
  onSelect,
}: {
  node: TraceNode;
  at: number;
  index: number;
  top: number;
  active: boolean;
  selected: boolean;
  open: boolean;
  lane: (service: string) => number;
  start: number;
  duration: number;
  ticks: number[];
  onToggle: (at: number) => void;
  onSelect: (at: number) => void;
}) {
  const parent = node.size > 0;
  const common = {
    role: "row",
    "aria-rowindex": index + 2,
    "aria-level": node.depth + 1,
    "aria-expanded": parent ? open : undefined,
    tabIndex: active ? 0 : -1,
    "data-position": at,
    style: { transform: `translateY(${top}px)` },
    onClick: () => onSelect(at),
  } as const;
  const toggle = parent ? (
    <span
      className="tree-toggle"
      aria-hidden="true"
      onClick={(event) => {
        event.stopPropagation();
        onToggle(at);
      }}
    >
      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
    </span>
  ) : (
    <span className="tree-toggle" aria-hidden="true" />
  );
  const indent = {
    "--span-indent": `${Math.min(12, node.depth) * 14}px`,
  } as CSSProperties;
  if (node.type === "gap")
    return (
      <div
        {...common}
        className="waterfall-row gap-row"
        aria-label={
          node.reason === "missing"
            ? `Missing parent span ${node.parent}, ${node.size} spans below`
            : `Spans in a loop of parents, ${node.size} spans below`
        }
      >
        <div role="gridcell" className="waterfall-label" style={indent}>
          {toggle}
          <TriangleAlert size={14} className="gap-icon" aria-hidden="true" />
          <span>
            <strong>
              {node.reason === "missing" ? "Missing parent" : "Loop of parents"}
            </strong>
            <small className="mono">
              {node.parent ? `${node.parent.slice(0, 16)} · ` : ""}
              not stored
            </small>
          </span>
        </div>
        <div role="gridcell" className="waterfall-track gap-track" />
      </div>
    );
  const span = node.span,
    offset = span.start - start,
    error = failed(span),
    reason = error ? errorReason(span) : undefined,
    after = offset + span.duration <= duration * 0.78,
    before = !after && offset >= duration * 0.22;
  return (
    <div
      {...common}
      aria-selected={selected}
      className={`waterfall-row${error ? " error-span" : ""}${selected ? " selected" : ""}`}
      aria-label={`${span.name}, ${filterValueLabel("kind", span.kind)}, ${span.service}, starts at ${num(offset, " milliseconds")}, lasts ${num(span.duration, " milliseconds")}${error ? `, error${reason ? `: ${reason}` : ""}` : ""}${span.missingParent ? ", missing parent" : ""}`}
    >
      <div role="gridcell" className="waterfall-label" style={indent}>
        {toggle}
        <i className={`span-lane lane-${lane(span.service)}`} />
        <span>
          <strong>
            {error && (
              <CircleAlert
                size={13}
                className="span-error-icon"
                aria-hidden="true"
              />
            )}
            {span.name}
          </strong>
          <small>
            {span.service} · {filterValueLabel("kind", span.kind)}
            {reason && (
              <>
                {" · "}
                <span className="span-reason">{reason}</span>
              </>
            )}
          </small>
        </span>
      </div>
      <div role="gridcell" className="waterfall-track">
        {ticks.slice(1).map((tick) => (
          <b key={tick} style={{ left: `${(tick / duration) * 100}%` }} />
        ))}
        <i
          className={`lane-${lane(span.service)}`}
          style={{
            left: `${(offset / duration) * 100}%`,
            width: `${Math.max(0.3, (span.duration / duration) * 100)}%`,
          }}
        />
        <em
          className={after ? "after" : before ? "before" : "inside"}
          style={
            after
              ? { left: `${((offset + span.duration) / duration) * 100}%` }
              : before
                ? { right: `${100 - (offset / duration) * 100}%` }
                : {
                    right: `${100 - ((offset + span.duration) / duration) * 100}%`,
                  }
          }
        >
          {spanTime(span.duration)}
        </em>
      </div>
    </div>
  );
}
