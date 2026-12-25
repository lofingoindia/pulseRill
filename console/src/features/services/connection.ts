import { Cable, CirclePause, Clock3, Signal } from "lucide-react";
import type { Service, Source } from "../../api/types";

// Whether the collector is receiving this source's telemetry right now.
export function connectionState(value: Service, registration?: Source) {
  if (registration?.policy.enabled === false)
    return { key: "disabled", label: "Ingestion off", icon: CirclePause };
  // Freshness is heartbeat age: traces arrive without one.
  if (value.signals.fromTraces && !value.coverage.reportingInstances)
    return { key: "receiving", label: "Receiving traces", icon: Signal };
  if (value.freshness === null)
    return { key: "unobserved", label: "Awaiting SDK", icon: Cable };
  if (value.freshness > value.freshnessMs)
    return { key: "stale", label: "Stale data", icon: Clock3 };
  return { key: "receiving", label: "Receiving", icon: Signal };
}
