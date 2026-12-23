// Dropped spans and traces (#224): the collector's 24 h counts, shaped for the
// traces page indicator.
import type { TraceDrops } from "../api/types.js";

const HOUR = 3600000;

/** A plain label and a one-line fix per drop reason the collector reports. */
const reasons: Record<string, { label: string; hint: string }> = {
  trace_quota: {
    label: "Over traces/min limit",
    hint: "Raise HM_MAX_TRACES_PER_MINUTE or sample fewer traces.",
  },
  span_quota: {
    label: "Over spans/sec limit",
    hint: "Raise HM_MAX_SPANS_PER_SECOND or sample fewer traces.",
  },
  trace_span_limit: {
    label: "Over spans per trace",
    hint: "Raise HM_MAX_SPANS or split very large traces.",
  },
  trace_cycle_or_depth: {
    label: "Too deep or a cycle",
    hint: "Raise HM_MAX_TRACE_DEPTH, or fix spans that parent each other.",
  },
  invalid_span: {
    label: "Malformed span",
    hint: "The exporter sent a span outside the protocol limits.",
  },
  clock_skew: {
    label: "Clock ahead",
    hint: "Sync the sending host's clock or raise HM_TRACE_CLOCK_SKEW_MS.",
  },
  too_old: {
    label: "Arrived too late",
    hint: "SDK spans must arrive within 5 minutes of ending, OTLP spans within HM_OTLP_MAX_SPAN_AGE_SECONDS (1 hour by default).",
  },
  span_conflict: {
    label: "Duplicate span ID",
    hint: "The span repeats an ID already stored for the trace.",
  },
};

/** Unknown codes from a newer collector: "some_new_code" reads "Some new code". */
export function dropReasonLabel(code: string) {
  const known = reasons[code];
  if (known) return known.label;
  const words = code.replace(/[_-]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Other";
}
export const dropReasonHint = (code: string) =>
  reasons[code]?.hint ?? `The collector reports this as ${code}.`;

export type DropSummary = {
  spans: number;
  traces: number;
  windowHours: number;
  /** Largest reason first. */
  reasons: {
    code: string;
    label: string;
    hint: string;
    spans: number;
    traces: number;
  }[];
  /** Dropped spans per hour, oldest first, one entry per hour of the window
   * ending with the current hour; hours the collector left out are 0. */
  hourly: number[];
  peak: number;
};

/** How many more dropped spans to warn about after a refresh: only when the
 * count grew since the last one, and only once per page visit. */
export function dropToast(
  last: number | undefined,
  spans: number,
  toasted: boolean,
) {
  return !toasted && last !== undefined && spans > last ? spans - last : 0;
}

const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Undefined when the collector doesn't report drops (older versions). */
export function summarizeDrops(
  drops: TraceDrops | undefined,
  now: number,
): DropSummary | undefined {
  if (!drops) return undefined;
  // A window from a newer collector may differ; keep the chart bounded.
  const windowHours = Math.min(
    168,
    Math.max(1, count(drops.windowHours) || 24),
  );
  // The collector reports non-empty hours only; anything else is ignored.
  const entries = (Array.isArray(drops.hourly) ? drops.hourly : []).filter(
    (entry) => isObject(entry) && Number.isFinite(entry.hour),
  );
  // End on the newer of this browser's hour and the collector's newest, so a
  // browser clock behind the collector doesn't push the latest hours out.
  const last = entries.reduce(
    (newest, entry) => Math.max(newest, Math.floor(entry.hour / HOUR) * HOUR),
    Math.floor(now / HOUR) * HOUR,
  );
  const first = last - (windowHours - 1) * HOUR;
  const hourly = new Array<number>(windowHours).fill(0);
  for (const entry of entries) {
    const index = Math.floor((entry.hour - first) / HOUR);
    if (index >= 0 && index < windowHours) hourly[index] += count(entry.spans);
  }
  return {
    spans: count(drops.spans),
    traces: count(drops.traces),
    windowHours,
    reasons: Object.entries<unknown>(
      isObject(drops.reasons) ? drops.reasons : {},
    )
      .filter((entry): entry is [string, Record<string, unknown>] =>
        isObject(entry[1]),
      )
      .map(([code, value]) => ({
        code,
        label: dropReasonLabel(code),
        hint: dropReasonHint(code),
        spans: count(value.spans),
        traces: count(value.traces),
      }))
      .filter((reason) => reason.spans || reason.traces)
      .sort(
        (a, b) =>
          b.spans - a.spans ||
          b.traces - a.traces ||
          a.code.localeCompare(b.code),
      ),
    hourly,
    peak: Math.max(0, ...hourly),
  };
}
