import { useId, useState } from "react";
import { Clock3 } from "lucide-react";
import type { Availability } from "../api/types";
import { Empty, Status, Table } from "./ui";
import { num } from "../lib/metrics";

const states = ["healthy", "degraded", "down", "idle", "unknown"] as const;
const utc = (time: number) =>
  new Date(time).toISOString().replace("T", " ").replace(".000Z", " UTC");

export function AvailabilityChart({
  data,
  from,
  to,
}: {
  data: Availability[];
  from: number;
  to: number;
}) {
  const tooltipId = useId();
  const [active, setActive] = useState<number | null>(null);
  const points = data
    .filter(
      (point) =>
        point.samples > 0 &&
        point.bucket < to &&
        point.bucket + point.resolution > from,
    )
    .sort((a, b) => a.bucket - b.bucket);
  const point = active === null ? undefined : points[active];
  const pointLabel = point
    ? `${utc(point.bucket)} · ${point.samples} samples · ${states
        .filter((state) => point[state] > 0)
        .map((state) => `${state} ${point[state]}`)
        .join(" · ")}`
    : undefined;
  if (!points.length)
    return (
      <Empty title="No status data in this range" icon={<Clock3 size={27} />}>
        Time without a heartbeat is shown as No data, never as healthy.
      </Empty>
    );
  return (
    <div className="availability-chart">
      <div className="availability-heading">
        <span>Status over time · gaps mean no data</span>
        <div className="availability-legend">
          {states.map((state) => (
            <Status
              key={state}
              value={state[0].toUpperCase() + state.slice(1)}
            />
          ))}
          <span className="unobserved-key">No data</span>
        </div>
      </div>
      <div
        className="availability-track"
        role="img"
        tabIndex={0}
        aria-label="Status samples over the selected range. Pale gaps mean no data. Use Left and Right arrows to inspect each time slot."
        aria-describedby={point ? tooltipId : undefined}
        onFocus={() => setActive(0)}
        onBlur={() => setActive(null)}
        onMouseLeave={() => setActive(null)}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
            return;
          event.preventDefault();
          setActive((value) =>
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? points.length - 1
                : Math.min(
                    points.length - 1,
                    Math.max(
                      0,
                      (value ?? 0) + (event.key === "ArrowRight" ? 1 : -1),
                    ),
                  ),
          );
        }}
      >
        {points.map((value, index) => {
          const start = Math.max(from, value.bucket),
            end = Math.min(to, value.bucket + value.resolution);
          return (
            <div
              className={`availability-column ${active === index ? "selected" : ""}`}
              key={`${value.service}/${value.bucket}`}
              style={{
                left: `${(100 * (start - from)) / (to - from)}%`,
                width: `${(100 * (end - start)) / (to - from)}%`,
              }}
              onMouseEnter={() => setActive(index)}
            >
              {states
                .filter((state) => value[state] > 0)
                .map((state) => (
                  <span
                    key={state}
                    className={state}
                    style={{ flexGrow: value[state] }}
                  />
                ))}
            </div>
          );
        })}
      </div>
      <div className="availability-axis">
        <time>{utc(from)}</time>
        <time>{utc(to)}</time>
      </div>
      <div className="availability-readout" aria-live="polite">
        {point && <span id={tooltipId}>{pointLabel}</span>}
      </div>
      <details className="evidence-details availability-values">
        <summary>Show each time slot</summary>
        <p>
          Each column shows the share of each status in that time slot, not the
          order they happened in. Gaps mean no heartbeat arrived, so there is no
          data for that time.
        </p>
        <Table
          rows={points}
          rowKey={(value) => `${value.service}/${value.bucket}`}
          caption="Status sample counts"
          columns={[
            { title: "Time slot (UTC)", render: (value) => utc(value.bucket) },
            ...states.map((state) => ({
              title: state[0].toUpperCase() + state.slice(1),
              render: (value: Availability) => num(value[state]),
            })),
            { title: "Samples", render: (value) => num(value.samples) },
          ]}
        />
      </details>
    </div>
  );
}
