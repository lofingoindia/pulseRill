import { Field } from "../../components/form";
import { Select } from "../../components/select";
import { lazy, Suspense, useState } from "react";
import { ChartNoAxesCombined } from "lucide-react";
import { useScope, useResource } from "../../hooks/data";
import type {
  Metrics,
  MetricPoint,
  Registry,
  CustomDefinitions,
} from "../../api/types";
import { bucketProfiles } from "../../../../sdk/custom";
import {
  PageHeading,
  Panel,
  DataState,
  Table,
  Skeleton,
  Empty,
} from "../../components/ui";
import {
  counterTotal,
  coverage,
  histogramSummary,
  num,
  kindFor,
  perMinute,
} from "../../lib/metrics";
import { EvidenceNote } from "../../components/workspace";
import "../../styles/pages/performance.css";
import { Tooltip } from "../../components/tooltip";
const Chart = lazy(() => import("../../components/metric-chart"));
const labelKeys = [
  "route",
  "method",
  "outcome",
  "operation",
  "engine",
  "queue",
] as const;
type Field = "p50" | "p95" | "p99";
type Sort = "volume" | Field;
// Signed percentage change, or null when either side is missing.
function change(current: number | null, prior: number | null) {
  if (current == null || prior == null || prior === 0) return null;
  return ((current - prior) / prior) * 100;
}
function Delta({
  value,
  higherIsWorse = true,
}: {
  value: number | null;
  higherIsWorse?: boolean;
}) {
  if (value == null) return null;
  const worse = higherIsWorse ? value > 0 : value < 0;
  const flat = Math.abs(value) < 1;
  return (
    <Tooltip
      focusable
      content="Compared with the previous interval of the same length"
    >
      <span className={`delta ${flat ? "flat" : worse ? "worse" : "better"}`}>
        {value > 0 ? "+" : ""}
        {num(value, "%")} vs previous
      </span>
    </Tooltip>
  );
}
export default function PerformancePage() {
  const { params, update, service, query } = useScope(),
    registry = useResource<Registry>("registrations"),
    definitions = useResource<CustomDefinitions>("metric-definitions"),
    [field, setField] = useState<Field>("p95"),
    [sort, setSort] = useState<Sort>("volume");
  const selectedSources =
      registry.value?.data.services.filter(
        (value) => !service || value.service === service,
      ) ?? [],
    custom = (definitions.value?.data.definitions ?? [])
      .map((value) => value.definition)
      .filter((value) => !service || value.service === service),
    names = [
      ...new Set([
        ...selectedSources.flatMap((value) => value.metricNames),
        ...custom.map((value) => value.name),
      ]),
    ],
    metric = params.get("metric") ?? "http.duration",
    definition = custom.find((value) => value.name === metric),
    labelFilter = Object.fromEntries(
      labelKeys
        .filter((key) => params.has(key))
        .map((key) => [key, params.get(key)!]),
    );
  const kind = definition?.kind ?? kindFor(metric),
    unit =
      definition?.unit ??
      (kind === "histogram"
        ? "ms"
        : metric.endsWith("rss") ||
            metric.endsWith("heap") ||
            metric.endsWith("memory")
          ? "bytes"
          : ""),
    gauge = kind === "gauge",
    hist = kind === "histogram",
    suffix = unit ? ` ${unit}` : "",
    main = useResource<Metrics>("metrics", {
      ...labelFilter,
      metric,
      aggregate: gauge ? undefined : "1",
      limit: 250,
    }),
    route = useResource<Metrics>(
      "metrics",
      { ...labelFilter, metric, aggregate: "route", limit: 100 },
      !gauge,
    ),
    volume = useResource<Metrics>("metrics", {
      ...labelFilter,
      metric: "http.requests",
      aggregate: "1",
      limit: 250,
    }),
    errors = useResource<Metrics>("metrics", {
      ...labelFilter,
      metric: "http.errors",
      aggregate: "1",
      limit: 250,
    });
  const boundaries = definition?.bucketProfile
    ? bucketProfiles[definition.bucketProfile as keyof typeof bucketProfiles]
    : undefined;
  const summary = histogramSummary(main.value?.data.total, boundaries),
    requests = counterTotal(volume.value?.data),
    covered = coverage(volume.value?.data),
    failures = counterTotal(errors.value?.data);
  const comparing = params.get("compare") === "previous";
  const previous = useResource<Metrics>(
    "metrics",
    {
      ...labelFilter,
      metric,
      aggregate: gauge ? undefined : "1",
      limit: 250,
      from: Math.max(
        0,
        Number(query.from) - (Number(query.to) - Number(query.from)),
      ),
      to: Number(query.from),
    },
    comparing,
  );
  const priorSummary = histogramSummary(previous.value?.data.total, boundaries),
    priorCovered = coverage(previous.value?.data);
  const mainTotal = counterTotal(main.value?.data),
    priorTotal = counterTotal(previous.value?.data);
  const mainDelta = comparing
    ? hist
      ? change(summary[field], priorSummary[field])
      : gauge
        ? null
        : change(mainTotal, priorTotal)
    : null;
  const activeFilters = Object.keys(labelFilter).length;
  const sortValue = (point: MetricPoint) =>
    sort === "volume" ? (hist ? point.count : point.value) : point[sort];
  const routes = [...(route.value?.data.points ?? [])].sort(
    (a, b) => (sortValue(b) ?? -1) - (sortValue(a) ?? -1),
  );
  const maxVolume = Math.max(
    1,
    ...routes.map((value) => (hist ? value.count : value.value)),
  );
  return (
    <div className="workspace-page performance-page">
      <PageHeading
        title="Performance"
        description="Latency, throughput and errors across routes and operations."
      />
      <div className="performance-toolbar">
        <label className="inline-field">
          Metric
          <Select
            aria-label="Performance metric"
            value={metric}
            onChange={(event) => update({ metric: event.target.value })}
          >
            <option value="http.duration">http.duration</option>
            {names
              .filter((value) => value !== "http.duration")
              .map((value) => (
                <option key={value}>{value}</option>
              ))}
          </Select>
        </label>
        {hist && (
          <div className="segmented" role="group" aria-label="Percentile">
            {(["p50", "p95", "p99"] as const).map((value) => (
              <button
                key={value}
                aria-pressed={field === value}
                className={field === value ? "active" : ""}
                onClick={() => setField(value)}
              >
                {value}
              </button>
            ))}
          </div>
        )}
        <label className="check-field compare-toggle">
          <input
            type="checkbox"
            checked={comparing}
            onChange={(event) =>
              update({ compare: event.target.checked ? "previous" : "" })
            }
          />
          Compare with previous period
        </label>
      </div>
      <details className="refine-filters" open={activeFilters > 0 || undefined}>
        <summary>
          Refine measurements
          {activeFilters > 0 && (
            <span className="tag">{activeFilters} active</span>
          )}
        </summary>
        <div className="filter-grid">
          {labelKeys.map((key) => {
            const values = [
              ...new Set(
                selectedSources.flatMap(
                  (value) =>
                    value.labels[key as keyof typeof value.labels] ?? [],
                ),
              ),
            ];
            return values.length ? (
              <Field key={key} label={key[0].toUpperCase() + key.slice(1)}>
                <Select
                  value={params.get(key) ?? ""}
                  onChange={(event) => update({ [key]: event.target.value })}
                >
                  <option value="">All {key}s</option>
                  {values.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </Select>
              </Field>
            ) : null;
          })}
          {activeFilters > 0 && (
            <button
              className="text-button"
              onClick={() =>
                update(
                  Object.fromEntries(
                    Object.keys(labelFilter).map((key) => [key, ""]),
                  ),
                )
              }
            >
              Clear measurement filters
            </button>
          )}
        </div>
      </details>
      <section className="perf-kpis" aria-label="Summary">
        <div>
          <span>Requests</span>
          <strong>{num(requests)}</strong>
          <small>
            {covered ? `Recorded ${covered}` : "In the selected range"}
          </small>
        </div>
        <div>
          <span>Throughput</span>
          <strong>{num(perMinute(volume.value?.data), " /min")}</strong>
          <small>Average over the range</small>
        </div>
        <div>
          <span>Error rate</span>
          <strong>
            {requests && failures !== null
              ? num((failures / requests) * 100, "%")
              : "—"}
          </strong>
          <small>
            {failures == null
              ? "No errors reported"
              : `${num(failures)} errors`}
          </small>
        </div>
        <div>
          <span>{hist ? `${metric} ${field}` : "Latency p95"}</span>
          <strong>{hist ? num(summary[field], suffix) : "—"}</strong>
          <small>
            {hist ? (
              comparing ? (
                <Delta value={mainDelta} />
              ) : (
                `${num(summary.count)} samples`
              )
            ) : (
              "Choose a duration metric"
            )}
          </small>
        </div>
      </section>
      <div className={comparing ? "two-column" : "perf-main"}>
        <Panel
          title={
            comparing
              ? `${metric} · current period`
              : `${metric}${hist ? ` · ${field}` : ""}`
          }
          aside={
            <span className="panel-aside">
              {comparing && !hist && <Delta value={mainDelta} />}
              <span className="tag">{kind}</span>
            </span>
          }
        >
          <DataState state={main}>
            <Suspense fallback={<Skeleton />}>
              {main.value && (
                <Chart
                  data={main.value.data}
                  field={hist ? field : "value"}
                  unit={suffix}
                  label={`${metric} ${hist ? field : "value"}`}
                  height={comparing ? 220 : 260}
                />
              )}
            </Suspense>
          </DataState>
        </Panel>
        {comparing && (
          <Panel title={`${metric} · previous period`}>
            <DataState state={previous}>
              {previous.value?.data.points.length ? (
                <>
                  <p className="previous-summary">
                    {hist
                      ? `${field} ${num(priorSummary[field], suffix)} from ${num(priorSummary.count)} samples`
                      : gauge
                        ? "Gauges are shown per instance and never summed."
                        : `${num(counterTotal(previous.value.data), suffix)} in total`}
                    {priorCovered && `, recorded ${priorCovered}`}
                  </p>
                  <Suspense fallback={<Skeleton />}>
                    <Chart
                      data={previous.value.data}
                      field={hist ? field : "value"}
                      unit={suffix}
                      label={`${metric} previous period`}
                      height={220}
                    />
                  </Suspense>
                </>
              ) : (
                <Empty
                  title="No data in the previous period"
                  icon={<ChartNoAxesCombined size={20} />}
                >
                  Nothing was reported in the period before this one, so no
                  change can be calculated.
                </Empty>
              )}
            </DataState>
          </Panel>
        )}
      </div>
      {!gauge && (
        <Panel
          title={hist ? "Routes and operations" : "Breakdown"}
          aside={
            routes.length > 1 && (
              <label className="inline-field">
                Sort by
                <Select
                  aria-label="Sort routes by"
                  value={sort}
                  onChange={(event) => setSort(event.target.value as Sort)}
                >
                  <option value="volume">Volume</option>
                  {hist && <option value="p50">p50</option>}
                  {hist && <option value="p95">p95</option>}
                  {hist && <option value="p99">p99</option>}
                </Select>
              </label>
            )
          }
        >
          <DataState state={route}>
            {routes.length ? (
              <Table
                caption="Route comparison"
                rows={routes}
                rowKey={(value) =>
                  `${value.service}/${JSON.stringify(value.labels)}`
                }
                columns={[
                  {
                    title: "Route / operation",
                    render: (value) => (
                      <span className="route-name">
                        <strong className="mono">
                          {value.labels.method ? `${value.labels.method} ` : ""}
                          {value.labels.route ??
                            value.labels.operation ??
                            "All labels"}
                        </strong>
                        <small>{value.service}</small>
                      </span>
                    ),
                  },
                  {
                    title: "Volume",
                    render: (value) => {
                      const amount = hist ? value.count : value.value;
                      return (
                        <span className="volume-cell">
                          <span>{num(amount)}</span>
                          <span className="volume-bar" aria-hidden="true">
                            <i
                              style={{
                                width: `${(100 * amount) / maxVolume}%`,
                              }}
                            />
                          </span>
                        </span>
                      );
                    },
                  },
                  ...(hist
                    ? (["p50", "p95", "p99"] as const).map((key) => ({
                        title: key,
                        render: (value: MetricPoint) => (
                          <span className={key === field ? "emphasis" : ""}>
                            {num(value[key], suffix)}
                          </span>
                        ),
                      }))
                    : []),
                  ...(hist
                    ? [
                        {
                          title: "Confidence",
                          render: (value: MetricPoint) =>
                            value.lowSample ? (
                              <span className="tag">Low sample count</span>
                            ) : (
                              <span className="muted">Bucket estimate</span>
                            ),
                        },
                      ]
                    : []),
                ]}
              />
            ) : (
              <Empty
                title="No route data in this range"
                icon={<ChartNoAxesCombined size={20} />}
              >
                Try a longer time range or clear the measurement filters.
              </Empty>
            )}
          </DataState>
        </Panel>
      )}
      <EvidenceNote title="How these numbers are calculated">
        <p>
          {gauge
            ? "Gauges are shown per instance and label and are never summed."
            : "Percentiles are estimated from histogram buckets merged across every contributing instance; they are never averaged and may include overflow."}{" "}
          Throughput is the reported count divided by the time it covers, so
          periods with no reports lower it. Empty intervals and unsampled traces
          do not prove zero traffic, and retention can limit how far back data
          goes.
        </p>
      </EvidenceNote>
    </div>
  );
}
