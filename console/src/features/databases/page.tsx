import { Select } from "../../components/select";
import { lazy, Suspense, useState } from "react";
import { Link } from "react-router-dom";
import { Database, ArrowRight, MemoryStick } from "lucide-react";
import { useResource, useScope } from "../../hooks/data";
import type { Service, Metrics } from "../../api/types";
import {
  PageHeading,
  Panel,
  DataState,
  Empty,
  Status,
  Capabilities,
  Skeleton,
} from "../../components/ui";
import { EvidenceNote } from "../../components/workspace";
import { Freshness } from "../../components/service-table";
import { num, kindFor } from "../../lib/metrics";
import { queryWith } from "../../lib/navigation";
import "../../styles/pages/databases.css";
import { reasonLabel } from "../../lib/labels";
const Chart = lazy(() => import("../../components/metric-chart"));
const DatabaseIcon = ({ type, size = 16 }: { type: string; size?: number }) =>
  type === "redis" ? (
    <MemoryStick size={size} aria-hidden="true" />
  ) : (
    <Database size={size} aria-hidden="true" />
  );
export default function DatabasesPage() {
  const { params, update } = useScope(),
    sources = useResource<Service[]>("databases"),
    selected = sources.value?.data.some(
      (value) => value.service === params.get("database"),
    )
      ? params.get("database")!
      : (sources.value?.data[0]?.service ?? ""),
    source = sources.value?.data.find((value) => value.service === selected),
    [metric, setMetric] = useState("");
  const available = source?.metricNames ?? [],
    chosen = available.includes(metric as never)
      ? metric
      : (available.find((value) => value.endsWith("duration")) ?? available[0]);
  const histogram = kindFor(chosen || "") === "histogram";
  const measurements = useResource<Metrics>(
    "metrics",
    {
      service: selected,
      metric: chosen,
      aggregate: histogram ? "1" : undefined,
      limit: 250,
    },
    Boolean(source && chosen),
  );
  const connections = source?.capabilities.find(
    (value) => value.name === "connections",
  );
  const choose = (service: string) => {
    setMetric("");
    update({ database: service });
  };
  return (
    <div className="workspace-page databases-page">
      <PageHeading
        title="Databases"
        description="Connectivity, operation latency and what each database lets PulseRill measure."
      />
      <DataState state={sources}>
        {sources.value?.data.length ? (
          <div className="inspector-layout">
            <nav className="inspector-rail" aria-label="Database sources">
              {sources.value.data.map((value) => (
                <button
                  key={value.service}
                  className={selected === value.service ? "selected" : ""}
                  aria-pressed={selected === value.service}
                  onClick={() => choose(value.service)}
                >
                  <span className="rail-icon">
                    <DatabaseIcon type={value.type} />
                  </span>
                  <span className="rail-text">
                    <strong>{value.displayName}</strong>
                    <small>{value.type}</small>
                  </span>
                  <span
                    className={`rail-dot ${value.status.toLowerCase()}`}
                    role="img"
                    aria-label={value.status}
                  />
                </button>
              ))}
            </nav>
            <div className="inspector-content">
              <div className="inspector-mobile-selector">
                <Select
                  aria-label="Database source"
                  value={selected}
                  onChange={(event) => choose(event.target.value)}
                >
                  {sources.value.data.map((value) => (
                    <option key={value.service} value={value.service}>
                      {value.displayName} · {value.type}
                    </option>
                  ))}
                </Select>
              </div>
              {source && (
                <>
                  <header className="resource-header">
                    <span className="resource-icon">
                      <DatabaseIcon type={source.type} size={20} />
                    </span>
                    <div>
                      <h2>{source.displayName}</h2>
                      <small>
                        {source.service} · {source.type}
                      </small>
                    </div>
                    <nav
                      className="resource-links"
                      aria-label="Database investigation"
                    >
                      <Link
                        to={`/services/${source.service}?${params.toString()}`}
                      >
                        Service details <ArrowRight size={14} />
                      </Link>
                      <Link
                        to={`/incidents?${queryWith(params, { service: source.service })}`}
                      >
                        Incidents
                      </Link>
                      <Link
                        to={`/traces?${queryWith(params, { service: source.service, kind: "database" })}`}
                      >
                        Spans
                      </Link>
                    </nav>
                  </header>
                  <dl className="resource-facts">
                    <div>
                      <dt>Health</dt>
                      <dd>
                        <Status value={source.status} />
                        <small>{reasonLabel(source.reason)}</small>
                      </dd>
                    </div>
                    <div>
                      <dt>Last data</dt>
                      <dd>
                        <strong>
                          <Freshness service={source} />
                        </strong>
                        <small>
                          Expected every {source.expectedCadenceSeconds}s
                        </small>
                      </dd>
                    </div>
                    <div>
                      <dt>Connections</dt>
                      <dd>
                        <strong>
                          {connections?.state === "available"
                            ? num(connections.value)
                            : "—"}
                        </strong>
                        <small>
                          {connections
                            ? connections.state === "available"
                              ? `Reported by ${connections.source}`
                              : connections.state.replaceAll("_", " ")
                            : "Not reported"}
                        </small>
                      </dd>
                    </div>
                    <div>
                      <dt>Instances reporting</dt>
                      <dd>
                        <strong>
                          {source.coverage.reportingInstances}
                          <span className="muted">
                            {" "}
                            / {source.coverage.observedInstances}
                          </span>
                        </strong>
                        <small>Reporting / seen</small>
                      </dd>
                    </div>
                  </dl>
                  <Panel
                    title={histogram ? "Operation latency" : "Operations"}
                    aside={
                      available.length > 1 && (
                        <Select
                          aria-label="Database metric"
                          value={chosen ?? ""}
                          onChange={(event) => setMetric(event.target.value)}
                        >
                          {available.map((value) => (
                            <option key={value}>{value}</option>
                          ))}
                        </Select>
                      )
                    }
                  >
                    {chosen ? (
                      <DataState state={measurements}>
                        {available.length === 1 && (
                          <p className="metric-caption">
                            {chosen}
                            {histogram ? " · p95" : ""}
                          </p>
                        )}
                        <Suspense fallback={<Skeleton />}>
                          {measurements.value && (
                            <Chart
                              data={measurements.value.data}
                              field={histogram ? "p95" : "value"}
                              unit={histogram ? " ms" : ""}
                              label={`${chosen}${histogram ? " p95" : ""}`}
                            />
                          )}
                        </Suspense>
                      </DataState>
                    ) : (
                      <Empty
                        title="No measurements configured"
                        icon={<Database size={20} />}
                        action={
                          <Link
                            className="button secondary"
                            to={`/services/${source.service}?${queryWith(params, { tab: "settings" })}`}
                          >
                            Review registration
                          </Link>
                        }
                      >
                        Add database metrics to this source's registration to
                        chart operation performance.
                      </Empty>
                    )}
                  </Panel>
                  <Panel title="Measurements and access">
                    <Capabilities values={source.capabilities} />
                  </Panel>
                  <EvidenceNote title="How database evidence works">
                    <p>
                      Client operation time (measured by your application) is
                      different from work done on the database server.
                      Unsupported, not configured, permission denied and
                      unavailable measurements keep their own states and are
                      never shown as zero. SQL text and parameters are never
                      collected or displayed.
                    </p>
                  </EvidenceNote>
                </>
              )}
            </div>
          </div>
        ) : (
          <Panel title="Database sources">
            <Empty
              title="No databases connected"
              icon={<Database size={20} />}
              action={
                <Link
                  className="button secondary"
                  to={`/services?${params.toString()}`}
                >
                  Add a database source
                </Link>
              }
            >
              Connect MySQL, PostgreSQL, ClickHouse or Redis to see connectivity
              and operation latency here.
            </Empty>
          </Panel>
        )}
      </DataState>
    </div>
  );
}
