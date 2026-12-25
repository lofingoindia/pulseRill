import { lazy, Suspense, useMemo } from "react";
import type { Metrics } from "../api/types";
import type { useResource } from "../hooks/data";
import { errorRates } from "../lib/metrics";
import { DataState, Skeleton } from "./ui";
const Chart = lazy(() => import("./metric-chart"));

/** One line that shows when errors started, from the points of `http.requests`
 *  and `http.errors`. `service` names what they cover. */
export function ErrorRateChart({
  requests,
  errors,
  service,
}: {
  requests: ReturnType<typeof useResource<Metrics>>;
  errors: ReturnType<typeof useResource<Metrics>>;
  service: string;
}) {
  const volume = requests.value?.data,
    failures = errors.value?.data;
  const rates = useMemo(
    () => volume && failures && errorRates(volume, failures, service),
    [volume, failures, service],
  );
  return (
    <DataState
      state={{
        loading: requests.loading || errors.loading,
        error: requests.error ?? errors.error,
        value: rates,
        retry: requests.retry,
      }}
    >
      <Suspense fallback={<Skeleton />}>
        {rates && <Chart data={rates} unit="%" label="Error rate" />}
      </Suspense>
    </DataState>
  );
}
