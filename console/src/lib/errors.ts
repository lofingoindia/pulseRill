// Short, plain text for a load failure. The raw message stays available as
// detail for whoever needs it, but is never the first thing people read.

export type PlainError = {
  /** A few plain words: what happened. */
  text: string;
  /** The original message (and status/code), when it adds anything. */
  detail?: string;
};

type Failure = Error & { status?: unknown; code?: unknown };

export function plainError(error: Error): PlainError {
  const failure = error as Failure;
  const status =
    typeof failure.status === "number" ? failure.status : undefined;
  const code = typeof failure.code === "string" ? failure.code : undefined;
  const raw = error.message || String(error);
  const text = (() => {
    if (
      error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      /time(d)? ?out|aborted/i.test(raw)
    )
      return "The request timed out.";
    if (status === 401 || code === "session_expired")
      return "Your session ended. Sign in again.";
    if (status === 403) return "You don't have access to this.";
    if (status === 404) return "Not available in this scope.";
    if (status === 429) return "Too many requests. Wait a moment.";
    // The collector answered, and its message says what is the matter.
    if (
      code === "clickhouse_unavailable" ||
      code === "trace_busy" ||
      code === "console_read_capacity"
    )
      return raw;
    if (code === "collector_unavailable" || (status != null && status >= 500))
      return "Couldn't reach the collector.";
    if (
      error.name === "TypeError" ||
      /failed to fetch|network|load failed/i.test(raw)
    )
      return "Network problem. Check your connection.";
    // Known API messages are already plain; anything else stays generic.
    if (status != null && raw && raw.length <= 90) return raw;
    return "Something went wrong.";
  })();
  const detail = [raw, status != null ? `HTTP ${status}` : "", code ? code : ""]
    .filter(Boolean)
    .join(" · ");
  return { text, detail: detail && detail !== text ? detail : undefined };
}
