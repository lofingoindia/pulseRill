import { buckets, catalog } from "../../../sdk/metrics.js";
import type { MetricPoint, Metrics, MetricTotal } from "../api/types.js";
import { errorRateOf } from "./health.js";
export const num = (value: number | null | undefined, suffix = "") =>
  value == null || !Number.isFinite(value)
    ? "—"
    : new Intl.NumberFormat("en", {
        maximumFractionDigits: value < 10 ? 2 : 1,
        notation: value >= 100000 ? "compact" : "standard",
      }).format(value) + suffix;
export const bytes = (value: number | null | undefined) =>
  value == null
    ? "—"
    : value < 1048576
      ? num(value / 1024, " KiB")
      : num(value / 1048576, " MiB");
// Every time on screen is in the browser's zone, where uPlot also puts its
// ticks, and on a 24-hour clock like the range dialog, so an incident can be
// found in a chart by eye.
const clock = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const,
  day = { month: "short", day: "numeric" } as const;
export const timeOfDay = (value: number) =>
  new Date(value).toLocaleString(undefined, clock);
export const dayAndTime = (value: number) =>
  new Date(value).toLocaleString(undefined, { ...day, ...clock });
// Made once: a chart writes a whole table of moments at every hover step.
const moment = new Intl.DateTimeFormat(undefined, {
  ...day,
  ...clock,
  second: "2-digit",
  timeZoneName: "short",
});
/** A moment in full. The zone's name tells the repeated hour apart when
 * daylight saving time ends. */
export const date = (value: number | null | undefined) =>
  value == null ? "No data" : moment.format(value);
export const duration = (milliseconds: number) => {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 && hours < 6 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.round(hours / 24)}d`;
};
export const ago = (value: number | null | undefined) =>
  value == null ? "Never reported" : `${duration(Date.now() - value)} ago`;
export function percentile(
  distribution: number[],
  quantile: number,
  boundaries: readonly number[] = buckets,
): number | null {
  const count = distribution.reduce((a, b) => a + b, 0);
  if (!count) return null;
  const target = count * quantile;
  let previous = 0;
  for (let i = 0; i < distribution.length; i++) {
    const current = distribution[i];
    if (previous + current >= target) {
      const lower = i ? boundaries[i - 1] : 0;
      const upper = boundaries[i] ?? lower;
      return lower + ((upper - lower) * (target - previous)) / current;
    }
    previous += current;
  }
  return null;
}
// Figures of a whole range come from `total`, never from the points: those
// get coarser with more services, each metric on its own.
export function histogramSummary(
  total: MetricTotal | undefined,
  boundaries: readonly number[] = buckets,
) {
  const counts = total?.buckets ?? [];
  return {
    count: counts.reduce((a, b) => a + b, 0),
    p50: percentile(counts, 0.5, boundaries),
    p95: percentile(counts, 0.95, boundaries),
    p99: percentile(counts, 0.99, boundaries),
    overflow: counts.at(-1) ?? 0,
  };
}
export function counterTotal(data: Metrics | undefined) {
  return data?.total?.value ?? null;
}
/** A counter per minute of what its total covers, or of its first minute. */
export function perMinute(data: Metrics | undefined) {
  return data?.total
    ? data.total.value / Math.max(1, (data.total.to - data.total.from) / 60000)
    : null;
}
export const period = ({ from, to }: { from: number; to: number }) =>
  `from ${dayAndTime(from)} to ${dayAndTime(to)}`;
/**
 * What a total covers, in words, when it is not the range asked for: history
 * starts later, or only five-minute or hourly rows are left of it. Not for a
 * difference below 2% of the range: a slot rarely starts just where the range
 * does, and the note would come and go as the range moves on.
 */
export function coverage(data: Metrics | undefined) {
  if (!data?.total) return null;
  const { from, to } = data.total,
    slack = Math.max(60000, (data.to - data.from) / 50);
  if (data.from - from >= slack || Math.abs(to - data.to) >= slack)
    return period(data.total);
  return from - data.from >= slack ? `since ${dayAndTime(from)}` : null;
}
/** The percentage by which a figure changed from the previous period. */
export function change(
  comparison: Metrics["comparison"],
  figure: (total: MetricTotal) => number | null,
) {
  if (!comparison) return null;
  const current = figure(comparison.current),
    previous = figure(comparison.previous);
  return current == null || !previous
    ? null
    : ((current - previous) / previous) * 100;
}
/**
 * The share of failed requests over time, in percent, as one series of all
 * services together. A time without requests has no rate: it is left out, and
 * a chart shows a gap.
 */
export function errorRates(
  requests: Metrics,
  errors: Metrics,
  service: string,
  now = Date.now(),
): Metrics {
  // Errors have fewer points where nothing failed, so their slots can still be
  // fine where the requests just exceed the limit of points.
  const resolution = Math.max(requests.resolution, errors.resolution);
  const slots = new Map<
    number,
    { point: MetricPoint; requests: number; errors: number }
  >();
  for (const [name, data] of [
    ["requests", requests],
    ["errors", errors],
  ] as const)
    for (const point of data.points) {
      const bucket = Math.floor(point.bucket / resolution) * resolution,
        slot = slots.get(bucket) ?? { point, requests: 0, errors: 0 };
      slot[name] += point.value;
      slots.set(bucket, slot);
    }
  // At an end of the range the coarser slots count more time than the finer
  // ones, unless the range ends now.
  const { from, to } = requests;
  const whole = (bucket: number) =>
    requests.resolution === errors.resolution ||
    (bucket >= from &&
      (bucket + resolution <= to || bucket + resolution > now));
  return {
    from,
    to,
    resolution,
    points: [...slots]
      .filter(([bucket, slot]) => slot.requests > 0 && whole(bucket))
      .sort(([a], [b]) => a - b)
      .map(([bucket, slot]) => ({
        ...slot.point,
        service,
        metric: "error rate",
        resolution,
        bucket,
        value: errorRateOf(slot.requests, slot.errors)!,
      })),
  };
}
export function kindFor(metric: string) {
  return catalog[metric as keyof typeof catalog] ?? "custom";
}
export function graphSeries(
  data: Metrics,
  field: "value" | "p50" | "p95" | "p99" = "value",
) {
  const times = [...new Set(data.points.map((point) => point.bucket))].sort(
    (a, b) => a - b,
  );
  const bySeries = new Map<string, Map<number, number | null>>();
  for (const point of data.points) {
    const name = `${point.service}${point.instance ? ` / ${point.instance}` : ""}${Object.keys(point.labels).length ? ` · ${Object.values(point.labels).join(" · ")}` : ""}`;
    const map = bySeries.get(name) ?? new Map();
    map.set(point.bucket, point[field]);
    bySeries.set(name, map);
  }
  // Insert null gap markers; uPlot must never connect absent buckets.
  const slots: number[] = [];
  for (let i = 0; i < times.length; i++) {
    if (i && times[i] - times[i - 1] > data.resolution)
      slots.push(times[i - 1] + data.resolution);
    slots.push(times[i]);
  }
  return {
    times: slots.map((time) => time / 1000),
    series: [...bySeries].slice(0, 16).map(([name, values]) => ({
      name,
      values: slots.map((time) => values.get(time) ?? null),
    })),
    truncated: bySeries.size > 16,
  };
}
