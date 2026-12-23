import { Status } from "./ui";

const statuses = ["Healthy", "Degraded", "Down", "Idle", "Unknown"];

export function HealthSummary({
  counts,
  includeEmpty = false,
}: {
  counts: Record<string, number> | null;
  includeEmpty?: boolean;
}) {
  const total = Object.values(counts ?? {}).reduce(
    (sum, count) => sum + count,
    0,
  );
  const entries = statuses.filter(
    (status) => includeEmpty || (counts?.[status] ?? 0) > 0,
  );
  return (
    <div className="health-summary">
      <div className="health-bar" aria-hidden="true">
        {statuses
          .filter((status) => (counts?.[status] ?? 0) > 0)
          .map((status) => (
            <span
              key={status}
              className={status.toLowerCase()}
              style={{ flexGrow: counts?.[status] ?? 0 }}
            />
          ))}
      </div>
      <div className="health-distribution">
        {entries.map((status) => (
          <span key={status}>
            <Status value={status} />
            <strong>{counts ? (counts[status] ?? 0) : "—"}</strong>
          </span>
        ))}
        {!entries.length && <span className="muted">No health data yet</span>}
        {includeEmpty && counts && !total && (
          <span className="muted">No services</span>
        )}
      </div>
    </div>
  );
}
