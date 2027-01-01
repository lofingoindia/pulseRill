import { Link } from "react-router-dom";
import type { Availability, Service } from "../api/types";
import { useScope } from "../hooks/data";
import { duration, num } from "../lib/metrics";
import { uncounted } from "../features/services/connection";
import { SourceIcon } from "./source-icon";
import { Status, Table } from "./ui";
import { Tooltip } from "./tooltip";
import { checkShare, formatPercent } from "../lib/health";

const states = ["down", "degraded", "unknown", "idle", "healthy"] as const;

// Compact per-service status timeline: one column per retained bucket, coloured
// by its worst observed state. Unobserved time stays hatched, never healthy.
function StatusStrip({
  points,
  from,
  to,
  label,
}: {
  points: Availability[];
  from: number;
  to: number;
  label: string;
}) {
  const observed = points.filter(
    (point) =>
      point.samples > 0 &&
      point.bucket < to &&
      point.bucket + point.resolution > from,
  );
  const checks = checkShare(observed);
  const summary =
    checks.percent == null
      ? `${label}: no heartbeat checks in this range`
      : `${label}: ${formatPercent(checks.percent)} of ${num(checks.reported)} checks healthy in this range`;
  // The strip is named by the same sentence, so the tooltip must not also
  // describe it: a screen reader would read it twice.
  return (
    <Tooltip focusable describe={false} content={summary}>
      <span className="status-strip" role="img" aria-label={summary}>
        {observed.map((point) => {
          const start = Math.max(from, point.bucket),
            end = Math.min(to, point.bucket + point.resolution);
          const worst = states.find((state) => point[state] > 0) ?? "unknown";
          return (
            <i
              key={point.bucket}
              className={worst}
              style={{
                left: `${(100 * (start - from)) / (to - from)}%`,
                width: `${(100 * (end - start)) / (to - from)}%`,
              }}
            />
          );
        })}
      </span>
    </Tooltip>
  );
}

// Freshness is heartbeat age. Without a heartbeat, traffic in the range still
// shows the service is sending data, so say that instead of "awaiting".
export function Freshness({ service }: { service: Service }) {
  if (service.freshness == null)
    return (
      <span className="muted">
        {service.signals.requests > 0
          ? "Requests arriving"
          : uncounted(service)
            ? "ClickHouse unavailable"
            : "Awaiting first data"}
      </span>
    );
  const stale = service.freshness > service.freshnessMs;
  return (
    <span className={stale ? "freshness stale" : "freshness"}>
      {duration(service.freshness)} ago
    </span>
  );
}

export function ServiceTable({
  services,
  availability,
  range,
  instances = true,
}: {
  services: Service[];
  instances?: boolean;
  availability?: Availability[];
  range?: { from: number; to: number };
}) {
  const { params } = useScope();
  return (
    <Table
      mobileCards
      caption="Services and their current health"
      rows={services}
      rowKey={(value) => value.service}
      columns={[
        {
          title: "Service",
          render: (value) => (
            <Link
              className="service-link"
              to={`/services/${value.service}?${params.toString()}`}
            >
              <span className="service-icon">
                <SourceIcon type={value.type} size={16} />
              </span>
              <span>
                <strong>{value.displayName}</strong>
                <small>
                  {value.service} · {value.type}
                </small>
              </span>
            </Link>
          ),
        },
        { title: "Health", render: (value) => <Status value={value.status} /> },
        ...(range
          ? [
              {
                title: "History",
                render: (value: Service) =>
                  availability ? (
                    <StatusStrip
                      label={value.displayName}
                      points={availability.filter(
                        (point) => point.service === value.service,
                      )}
                      from={range.from}
                      to={range.to}
                    />
                  ) : (
                    <span className="muted">—</span>
                  ),
              },
            ]
          : []),
        {
          // From current health, whatever range is selected.
          title: "Error rate (last\u00a05\u00a0min)",
          render: (value) =>
            value.signals.errorRate == null
              ? "—"
              : num(value.signals.errorRate * 100, "%"),
        },
        {
          title: "p95 (last\u00a05\u00a0min)",
          render: (value) => num(value.signals.p95, " ms"),
        },
        ...(instances
          ? [
              {
                title: "Instances",
                render: (value: Service) => (
                  <span>
                    {value.coverage.reportingInstances}
                    <span className="muted">
                      {" "}
                      / {value.coverage.observedInstances}
                    </span>
                  </span>
                ),
              },
            ]
          : []),
        {
          title: "Last data",
          render: (value) => <Freshness service={value} />,
        },
      ]}
    />
  );
}
