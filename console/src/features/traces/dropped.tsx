import { useEffect, useRef, type CSSProperties, type RefObject } from "react";
import { CircleCheck, TriangleAlert } from "lucide-react";
import type { TraceDrops } from "../../api/types";
import { Tooltip } from "../../components/tooltip";
import { useToast } from "../../components/toast";
import { dropToast, summarizeDrops } from "../../lib/drops";
import { num } from "../../lib/metrics";

const FIX =
  "Spans the collector refused. To keep more, raise HM_MAX_TRACES_PER_MINUTE or HM_MAX_SPANS_PER_SECOND, or lower the SDK sampleRate or maxTracesPerSecond.";

const plural = (value: number, word: string) =>
  `${num(value)} ${word}${value === 1 ? "" : "s"}`;

/** Dropped spans and traces over the collector's window (#224), by the trace
 * list's count: a calm chip when nothing dropped, otherwise a warning chip,
 * an hourly sparkline and the reasons. `toastedRef` belongs to the traces page,
 * which outlives this chip, so a visit gets at most one toast. */
export function DroppedTraces({
  drops,
  at,
  toastedRef,
}: {
  drops: TraceDrops;
  at: number;
  toastedRef: RefObject<boolean>;
}) {
  const summary = summarizeDrops(drops, at);
  const toast = useToast();
  // A new chip (after a filter or scope change) starts a new baseline.
  const lastRef = useRef<number>(undefined);
  const spans = summary?.spans ?? 0;
  useEffect(() => {
    const more = dropToast(lastRef.current, spans, toastedRef.current);
    lastRef.current = spans;
    if (!more) return;
    toastedRef.current = true;
    toast.show({
      tone: "warning",
      title: "Spans are being dropped",
      description: `${plural(more, "more span")} since the last refresh.`,
    });
  }, [spans, toast, toastedRef]);
  if (!summary) return null;
  const hours = `${summary.windowHours} h`;
  if (!summary.spans && !summary.traces)
    return (
      <Tooltip content={`Nothing dropped in the last ${hours}.`} focusable>
        <span className="reason-chip tone-ok drop-chip">
          <CircleCheck size={13} aria-hidden="true" />0 dropped
        </span>
      </Tooltip>
    );
  return (
    <span
      className="trace-drops"
      role="group"
      aria-label={`Dropped in the last ${summary.windowHours} hours`}
    >
      <Tooltip content={FIX} focusable>
        <span className="reason-chip tone-warning drop-chip">
          <TriangleAlert size={13} aria-hidden="true" />
          {/* One text node, so the separator's spaces reach screen readers. */}
          {[
            summary.traces > 0 && plural(summary.traces, "trace"),
            summary.spans > 0 && plural(summary.spans, "span"),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </Tooltip>
      <span
        className="drop-spark"
        role="img"
        aria-label={`Dropped spans per hour, last ${hours}; peak ${num(summary.peak)}`}
      >
        {summary.hourly.map((value, index) => (
          <i
            key={index}
            className={value ? "on" : undefined}
            style={
              {
                "--bar": summary.peak ? value / summary.peak : 0,
              } as CSSProperties
            }
          />
        ))}
      </span>
      {summary.reasons.map((reason) => {
        // Reasons count spans; a reason with traces only counts those.
        const dropped = reason.spans
          ? plural(reason.spans, "span")
          : plural(reason.traces, "trace");
        return (
          <Tooltip
            key={reason.code}
            content={`${dropped} dropped. ${reason.hint}`}
            focusable
          >
            <span className="reason-chip tone-neutral drop-reason">
              {reason.label}
              <span className="sr-only">: {dropped}</span>
              <b aria-hidden="true">{num(reason.spans || reason.traces)}</b>
            </span>
          </Tooltip>
        );
      })}
    </span>
  );
}
