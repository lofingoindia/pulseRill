import { buckets, catalog } from "../../../sdk/metrics.js";
import type { MetricPoint, Metrics } from "../api/types.js";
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
export const date = (value: number | null | undefined) =>
  value == null
    ? "No data"
    : new Date(value).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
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
export function histogramSummary(
  points: MetricPoint[],
  boundaries: readonly number[] = buckets,
) {
  const counts = new Array<number>(boundaries.length + 1).fill(0);
  for (const point of points)
    point.buckets.forEach((n, index) => {
      counts[index] = (counts[index] ?? 0) + n;
    });
  return {
    count: counts.reduce((a, b) => a + b, 0),
    p50: percentile(counts, 0.5, boundaries),
    p95: percentile(counts, 0.95, boundaries),
    p99: percentile(counts, 0.99, boundaries),
    overflow: counts.at(-1) ?? 0,
  };
}
export function counterTotal(data: Metrics | undefined) {
  return data?.points.length
    ? data.points.reduce((sum, point) => sum + point.value, 0)
    : null;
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
