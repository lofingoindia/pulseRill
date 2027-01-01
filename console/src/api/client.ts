export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(messageFor(code, status));
  }
}
function messageFor(code: string, status: number) {
  const messages: Record<string, string> = {
    session_expired: "Your session has expired. Sign in again.",
    invalid_credentials: "The credentials or verification code did not match.",
    revision_conflict:
      "This configuration changed. Refresh it and review the latest revision before saving.",
    incident_acknowledged:
      "Someone has already acknowledged this incident. Refresh to see who.",
    incident_resolved:
      "This incident is already resolved and can no longer be acknowledged.",
    scope_denied:
      "Your account cannot access this application and environment.",
    role_denied: "Your role does not allow this action.",
    source_disabled: "Ingestion is disabled for this service.",
    source_credential_limit:
      "This service already has four eligible keys, including disabled keys. Revoke an obsolete key before issuing another.",
    credential_inactive:
      "This key is revoked or expired and cannot be restored.",
    credential_not_obsolete:
      "Only revoked or expired keys can be hidden. Disable or revoke this key deliberately first.",
    credential_state_conflict:
      "This key's state changed. Refresh its metadata before retrying.",
    collector_unavailable:
      "The collector is unavailable. Your last measurements may be stale.",
    clickhouse_unavailable:
      "ClickHouse is unavailable. Your last measurements may be stale.",
    query_limit:
      "This search reads too much data. Choose a shorter time range or add a filter.",
    trace_busy: "Trace searches are busy. Try again in a few seconds.",
    console_read_capacity:
      "Too many queries are running. Try again in a few seconds.",
    custom_storage_reservation:
      "This definition's estimated daily growth is over the collector's per-definition limit. Lower its series limit.",
    auth_rate_limit:
      "Too many failed attempts. Wait up to 15 minutes before trying again.",
    auth_capacity:
      "Sign-in is busy with many failed attempts. Keep trying: after a failed attempt from your address it can stay busy for up to 15 minutes, or for as long as the failed attempts go on. A browser you signed in from before usually gets through.",
    auth_busy: "Sign-in is busy right now. Try again in a few seconds.",
    current_password_invalid: "Your current password did not match.",
    long_range_requires_aggregate:
      "This gauge cannot be summed for a long range. Choose a shorter time range or a single instance.",
    aggregation_requires_counter_or_histogram:
      "Choose an owning service for a custom metric. Gauges must retain separate instance observations.",
  };
  return (
    messages[code] ??
    (status === 429
      ? "The request limit was reached. Wait before trying again."
      : status === 413
        ? "This query is too large. Choose a service or a shorter time range."
        : status === 409
          ? `The change conflicts with current configuration (${code}). Refresh before retrying.`
          : status === 403
            ? `Access denied (${code}).`
            : status === 404
              ? "This resource is unavailable in the selected scope."
              : status >= 500
                ? "The collector is temporarily unavailable. Try again shortly."
                : `The request was rejected (${code}). Check the values and deployment bounds.`)
  );
}
export async function request<T>(
  path: string,
  options: {
    body?: unknown;
    csrf?: string;
    method?: string;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  try {
    const response = await fetch(path, {
      credentials: "same-origin",
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      signal,
      headers: {
        ...(options.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
        ...(options.csrf ? { "X-CSRF-Token": options.csrf } : {}),
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    });
    const value = await response.json();
    if (!response.ok) {
      if (
        response.status === 401 &&
        ![
          "/console/auth/login",
          "/console/auth/verify",
          "/console/auth/enrollment",
          "/console/auth/permanent-password",
        ].includes(path)
      )
        window.dispatchEvent(new Event("pulserill:session-expired"));
      throw new ApiError(response.status, value.error ?? "request_failed");
    }
    return value as T;
  } catch (error) {
    if (error instanceof ApiError || options.signal?.aborted) throw error;
    throw new ApiError(503, "collector_unavailable");
  } finally {
    clearTimeout(timeout);
  }
}
export const apiUrl = (
  resource: string,
  query: Record<string, string | number | undefined> = {},
) =>
  `/console/api/${resource}?${new URLSearchParams(
    Object.entries(query)
      .filter(
        (entry): entry is [string, string | number] => entry[1] !== undefined,
      )
      .map(([key, value]) => [key, String(value)]),
  )}`;
