import { useEffect, useRef, useMemo, useId, useState } from "react";
import { Clock3 } from "lucide-react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import type { Metrics } from "../api/types";
import { useScope } from "../hooks/data";
import { date, dayAndTime, graphSeries, num, timeOfDay } from "../lib/metrics";
import { Empty, Notice, Table } from "./ui";
import { useTheme } from "../app/theme";
const paletteSize = 5;
// Past five series the colours repeat with another line pattern, so each of
// the 16 series drawn has its own look, also without colour vision.
const dashes = [[], [8, 4], [2, 3], [10, 3, 2, 3]];
const dashOf = (index: number) => dashes[Math.floor(index / paletteSize) % 4];
// The most rows a chart's tooltip holds.
const tooltipRows = 8;
/** A series' line as drawn in the chart: its colour and pattern. */
function SeriesKey({ index }: { index: number }) {
  return (
    <svg className="series-key" width="20" height="8" aria-hidden="true">
      <line
        x1="0"
        x2="20"
        y1="4"
        y2="4"
        strokeWidth="2.5"
        stroke={`var(--pr-chart-${(index % paletteSize) + 1})`}
        strokeDasharray={dashOf(index).join(" ") || undefined}
      />
    </svg>
  );
}
const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});
/** The values with a gap on both sides. No line leads to them, so each needs a
 *  point of its own. */
function alone(values: ArrayLike<number | null | undefined>) {
  return Array.from(values, (_, index) => index).filter(
    (index) =>
      values[index] != null &&
      values[index - 1] == null &&
      values[index + 1] == null,
  );
}
/** Puts the plot's cursor on a moment on its axis. */
function point(
  plot: uPlot,
  time: number,
  { from, to }: { from: number; to: number },
) {
  // From the axis, not `valToPos`: the plot applies a new range later.
  const share = (time * 1000 - from) / (to - from);
  plot.setCursor({
    left: share * plot.over.clientWidth,
    top: plot.bbox.height / devicePixelRatio / 2,
  });
}
export default function MetricChart({
  data,
  field = "value",
  unit = "",
  label,
  height = 220,
}: {
  data: Metrics;
  field?: "value" | "p50" | "p95" | "p99";
  unit?: string;
  label: string;
  height?: number;
}) {
  const { theme } = useTheme(),
    { update } = useScope();
  const ref = useRef<HTMLDivElement>(null),
    plotRef = useRef<uPlot | null>(null),
    series = useMemo(() => graphSeries(data, field), [data, field]);
  // The first slot can start before the range. Outside the axis its point
  // could not be inspected.
  const from = Math.min(data.from, (series.times[0] ?? Infinity) * 1000);
  const tooltipId = useId();
  // What the plot reads while it lives: it outlasts any one set of data.
  const latest = useRef({ data, from, update });
  // The inspected moment, not its position: positions shift on a refresh.
  const [cursor, setCursor] = useState<{
    time: number;
    left: number;
    width: number;
  } | null>(null);
  // The moment chosen with the keyboard; null while the pointer inspects.
  const chosen = useRef<number | null>(null),
    // While the mouse drags a time range. Moving the cursor would move its end.
    dragging = useRef(false);
  const at = cursor === null ? -1 : series.times.indexOf(cursor.time),
    index = at < 0 ? null : at;
  function inspect(next: number) {
    chosen.current = series.times[next];
    if (plotRef.current)
      point(plotRef.current, chosen.current, { from, to: data.to });
  }
  function leave() {
    chosen.current = null;
    // Through the plot, or its next data would bring the tooltip back.
    plotRef.current?.setCursor({ left: -10, top: -10 });
  }
  const names = JSON.stringify(series.series.map((value) => value.name)),
    empty = !series.times.length;
  useEffect(() => {
    latest.current = { data, from, update };
  }, [data, from, update]);
  useEffect(() => {
    if (!ref.current || empty) return;
    const host = ref.current;
    const style = getComputedStyle(host);
    const axisColor = style.getPropertyValue("--pr-muted").trim();
    const gridColor = style.getPropertyValue("--pr-chart-grid").trim();
    const surface = style.getPropertyValue("--pr-surface").trim();
    const colors = Array.from({ length: paletteSize }, (_, index) =>
      style.getPropertyValue(`--pr-chart-${index + 1}`).trim(),
    );
    const labels = JSON.parse(names) as string[],
      single = labels.length === 1;
    const font = `12px ${style.fontFamily}`;
    const plot = new uPlot(
      {
        width: Math.max(240, host.clientWidth),
        height,
        scales: {
          x: {
            time: true,
            range: () => [
              latest.current.from / 1000,
              latest.current.data.to / 1000,
            ],
          },
          y: {
            range: (_plot, min, max) => [
              Math.min(0, min),
              max > 0 ? max * 1.12 : 1,
            ],
          },
        },
        legend: { show: false },
        cursor: {
          drag: { x: true, y: false, setScale: false, dist: 8 },
          bind: {
            // Not for the mouse events a browser makes up for a tap.
            mousedown: (_plot, _target, press) => (event) => {
              if (dragging.current) press(event);
              return null;
            },
          },
          points: {
            size: 8,
            width: 2,
            stroke: () => surface,
          },
          y: false,
        },
        hooks: {
          setCursor: [
            (plot) => {
              const idx = plot.cursor.idx;
              setCursor(
                idx == null || plot.cursor.left == null || plot.cursor.left < 0
                  ? null
                  : {
                      time: plot.data[0][idx],
                      left: plot.cursor.left + plot.over.offsetLeft,
                      width: host.clientWidth,
                    },
              );
            },
          ],
          // A dragged range becomes the range of the page.
          setSelect: [
            (plot) => {
              const { left, width } = plot.select,
                { data, update } = latest.current,
                time = (at: number) => plot.posToVal(at, "x") * 1000;
              plot.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
              const from = Math.max(data.from, time(left)),
                to = Math.min(data.to, time(left + width));
              // Less than a bucket shows nothing more: a slip of the hand.
              if (to - from < data.resolution) return;
              // Whole minutes, as the page shows and stores them.
              update({
                from: String(
                  Math.max(data.from, Math.floor(from / 60000) * 60000),
                ),
                to: String(Math.min(data.to, Math.ceil(to / 60000) * 60000)),
                range: "custom",
              });
            },
          ],
        },
        series: [
          {},
          ...labels.map((label, index) => ({
            label,
            stroke: colors[index % colors.length],
            fill: single ? `${colors[0]}1f` : undefined,
            dash: dashOf(index),
            width: 2,
            spanGaps: false,
            points: {
              fill: colors[index % colors.length],
              show: (plot: uPlot) => plot.data[0].length < 3,
              filter: (plot: uPlot, index: number, show: boolean) =>
                show ? null : alone(plot.data[index]),
              size: 7,
            },
            value: (_plot: uPlot, value: number | null) => num(value, unit),
          })),
        ],
        axes: [
          {
            stroke: axisColor,
            font,
            grid: { show: false },
            ticks: { show: true, stroke: gridColor, width: 1, size: 4 },
            size: 32,
            // A day with its time is wider than a time.
            space: (_plot, _axis, min, max) => (max - min > 86400 ? 100 : 70),
            values: (_plot, splits) =>
              splits.map((value) =>
                (latest.current.data.to - latest.current.data.from > 86400000
                  ? dayAndTime
                  : timeOfDay)(value * 1000),
              ),
          },
          {
            stroke: axisColor,
            font,
            grid: { stroke: gridColor, width: 1 },
            ticks: { show: false },
            size: 46,
            space: 36,
            values: (_plot, splits) =>
              splits.map((value) => compact.format(value)),
          },
        ],
        padding: [10, 8, 0, 0],
      },
      [[], ...labels.map(() => [])],
      host,
    );
    plotRef.current = plot;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0].contentRect.width;
      if (width > 0) plot.setSize({ width: Math.max(240, width), height });
    });
    observer.observe(host);
    return () => {
      observer.disconnect();
      plotRef.current = null;
      plot.destroy();
    };
  }, [names, empty, unit, height, theme]);
  // New data goes into the plot that is there, so what someone inspects stays
  // under their pointer. Also fills a plot the effect above just made.
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    // Together, so the cursor never reads the new data at the old range.
    plot.batch(() => {
      plot.setData([
        series.times,
        ...series.series.map((value) => value.values),
      ]);
      if (chosen.current !== null && series.times.includes(chosen.current))
        point(plot, chosen.current, { from, to: data.to });
    }, true);
  }, [series, from, data.to, names, empty, unit, height, theme]);
  if (!data.points.length)
    return (
      <Empty title="No data in this range" icon={<Clock3 size={20} />}>
        Nothing was reported for this measurement. Try a longer time range.
      </Empty>
    );
  const readings = series.series.map((value, position) => ({
    name: value.name,
    position,
    value: index === null ? null : value.values[index],
  }));
  // Too many to list: the highest values at this moment are the useful ones.
  const shown =
    readings.length > tooltipRows
      ? readings
          .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity))
          .slice(0, tooltipRows)
      : readings;
  return (
    <div className="chart">
      {series.series.length > 1 && (
        <div className="chart-legend" aria-label="Series">
          {series.series.map((value, index) => (
            <span key={value.name}>
              <SeriesKey index={index} />
              {value.name}
            </span>
          ))}
        </div>
      )}
      <div
        className="chart-visual"
        onPointerDown={(event) => {
          const plot = plotRef.current?.over;
          if (
            event.pointerType !== "mouse" ||
            event.button ||
            !plot?.contains(event.target as Node)
          )
            return;
          dragging.current = true;
          // A drag that leaves the chart goes on until the button is up.
          plot.setPointerCapture(event.pointerId);
        }}
        onLostPointerCapture={() => {
          dragging.current = false;
        }}
        onMouseMove={() => {
          chosen.current = null;
        }}
        onMouseLeave={leave}
      >
        <div
          ref={ref}
          className="metric-chart"
          style={{ minHeight: height }}
          role="img"
          tabIndex={0}
          aria-label={`${label}. ${data.points.length} points in ${data.resolution / 1000} second buckets. Use Left and Right arrows to inspect values.`}
          aria-describedby={index === null ? undefined : tooltipId}
          onFocus={() => {
            if (!dragging.current) inspect(0);
          }}
          onBlur={leave}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
              return;
            event.preventDefault();
            // A held key repeats before the last step has rendered.
            const here =
              chosen.current === null
                ? index
                : Math.max(0, series.times.indexOf(chosen.current));
            inspect(
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? series.times.length - 1
                  : Math.max(
                      0,
                      Math.min(
                        series.times.length - 1,
                        (here ?? 0) + (event.key === "ArrowRight" ? 1 : -1),
                      ),
                    ),
            );
          }}
        />
        {index !== null && cursor && (
          <div
            id={tooltipId}
            className="chart-tooltip"
            role="tooltip"
            aria-live="polite"
            style={
              cursor.left > cursor.width / 2
                ? { right: Math.max(0, cursor.width - cursor.left + 14) }
                : { left: cursor.left + 14 }
            }
          >
            <time>{date(series.times[index] * 1000)}</time>
            {shown.map((reading) => (
              <div key={reading.name}>
                <SeriesKey index={reading.position} />
                <span>{reading.name}</span>
                <strong>{num(reading.value, unit)}</strong>
              </div>
            ))}
            {series.series.length > shown.length && (
              <small>
                +{series.series.length - shown.length} more, in the data table
              </small>
            )}
          </div>
        )}
      </div>
      {series.truncated && (
        <Notice>
          Only the first 16 series are drawn. Filter to one service for a
          complete chart.
        </Notice>
      )}
      <details className="chart-data">
        <summary>View data</summary>
        <p className="chart-footnote">
          {num(data.resolution / 1000)}s buckets, in your local time. Gaps mean
          nothing was reported
          {field !== "value" ? "; percentiles are bucket estimates" : ""}.
        </p>
        <Table
          mobileCards
          caption="Measured values"
          rows={data.points.slice(0, 40)}
          rowKey={(point) =>
            `${point.bucket}/${point.service}/${point.instance}/${JSON.stringify(point.labels)}`
          }
          columns={[
            {
              title: "Time",
              render: (point) => date(point.bucket),
            },
            {
              title: "Source",
              render: (point) =>
                `${point.service} / ${point.instance || "merged"}`,
            },
            { title: field, render: (point) => num(point[field], unit) },
          ]}
        />
        {data.points.length > 40 && (
          <p className="muted">
            Showing the first 40 of {data.points.length} points.
          </p>
        )}
      </details>
    </div>
  );
}
