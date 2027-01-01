import { Cable, CirclePause, Clock3, Signal, Unplug } from "lucide-react";
import type { Service, Source } from "../../api/types.js";

/**
 * Without a heartbeat only ClickHouse knows whether a service sends traces.
 * While it cannot be read, that is unknown, not "never".
 */
export const uncounted = (value: Service) =>
  value.freshness === null &&
  !value.signals.fromTraces &&
  value.reason === "clickhouse_unavailable";

// Whether the collector is receiving this source's telemetry right now.
export function connectionState(value: Service, registration?: Source) {
  if (registration?.policy.enabled === false)
    return { key: "disabled", label: "Ingestion off", icon: CirclePause };
  if (uncounted(value))
    return { key: "unknown", label: "ClickHouse unavailable", icon: Unplug };
  // Freshness is heartbeat age: a service may send traces without one.
  if (value.freshness === null)
    return value.signals.fromTraces
      ? { key: "receiving", label: "Receiving traces", icon: Signal }
      : { key: "unobserved", label: "Awaiting SDK", icon: Cable };
  if (value.freshness > value.freshnessMs)
    return { key: "stale", label: "Stale data", icon: Clock3 };
  return { key: "receiving", label: "Receiving", icon: Signal };
}
