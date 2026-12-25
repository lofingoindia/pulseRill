// One rule for the Overview headline, combining reported heartbeats with the
// request and error counts of the selected range. Pure, so it is unit-tested.

/** Error rate (percent) that marks the scope Degraded, given enough traffic. */
export const DEGRADED_ERROR_RATE = 5;
/** Error rate (percent) that shows an "Elevated errors" warning. */
export const ELEVATED_ERROR_RATE = 1;
/** Fewer requests than this can't make the scope Degraded on error rate alone. */
export const MIN_REQUESTS_FOR_DEGRADED = 20;

export type HeartbeatStatus =
  "Healthy" | "Degraded" | "Down" | "Idle" | "Unknown" | (string & {});
export type HealthTone =
  "down" | "degraded" | "warning" | "healthy" | "unknown";
export type HealthState =
  | "Down"
  | "Degraded"
  | "Elevated errors"
  | "Healthy"
  | "No heartbeat"
  | "Waiting for data";
export type HealthInput = {
  /** Reported heartbeat status of each service in scope. */
  statuses: HeartbeatStatus[];
  /**
   * Requests in the selected range: a number when reported, null when none
   * were reported, undefined when the count failed to load (unknown).
   * Non-finite numbers count as unknown too.
   */
  requests: number | null | undefined;
  /** Failed requests in the selected range, with the same three meanings. */
  errors: number | null | undefined;
  /** Plain description of the range, such as "the last hour". */
  range?: string;
};
/** Kind of one reason behind the headline, so the page can pick an icon. */
export type HealthPartKind =
  | "heartbeat"
  | "errors"
  | "volume"
  | "no-heartbeat"
  | "not-reporting"
  | "no-requests"
  | "no-request-data"
  | "waiting";
/** Severity of one reason, in the same semantic tones as the headline. */
export type HealthPartTone = HealthTone | "neutral";
/** One reason behind the headline: a short chip label and the full sentence. */
export type HealthPart = {
  kind: HealthPartKind;
  tone: HealthPartTone;
  /** Chip text, a few words. */
  label: string;
  /** The same reason in plain words, for screen readers and `detail`. */
  text: string;
};
export type HealthResult = {
  state: HealthState;
  tone: HealthTone;
  /** Short headline. */
  text: string;
  /** Why, in plain words: every part's text joined. Always present. */
  detail: string;
  /** The reasons as data, in reading order. Never empty. */
  parts: HealthPart[];
  /** Error rate in percent, or null without requests or when unknown. */
  errorRate: number | null;
  /** False when a request count failed to load, so traffic said nothing. */
  countsKnown: boolean;
};

const plural = (value: number, word: string) =>
  `${value} ${word}${value === 1 ? "" : "s"}`;
const count = (value: number) =>
  Number.isInteger(value)
    ? value.toLocaleString("en")
    : value.toLocaleString("en", { maximumFractionDigits: 1 });
/**
 * A percentage for people: one decimal under 10%, whole numbers above, and
 * "<0.1%" for a rate that is real but would otherwise round to 0%.
 */
export function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value > 0 && value < 0.05) return "<0.1%";
  return `${Number(value.toFixed(value < 10 ? 1 : 0))}%`;
}
const percent = formatPercent;

/** A count as given, or undefined (unknown) for NaN and infinities. */
function known(value: number | null | undefined): number | null | undefined {
  if (value == null) return value;
  return Number.isFinite(value) ? value : undefined;
}

/** Failed requests, never below zero and never more than the requests. */
export function failedOf(
  requests: number | null | undefined,
  errors: number | null | undefined,
): number {
  const volume = known(requests),
    failed = known(errors);
  if (!volume || volume <= 0) return 0;
  return Math.min(volume, Math.max(0, failed ?? 0));
}

export function errorRateOf(
  requests: number | null | undefined,
  errors: number | null | undefined,
): number | null {
  const volume = known(requests);
  if (!volume || volume <= 0 || known(errors) === undefined) return null;
  return (failedOf(volume, errors) / volume) * 100;
}

export function rangeLabel(range: string | null | undefined): string {
  switch (range ?? "1h") {
    case "15m":
      return "the last 15 minutes";
    case "1h":
      return "the last hour";
    case "6h":
      return "the last 6 hours";
    case "24h":
      return "the last 24 hours";
    case "7d":
      return "the last 7 days";
    case "30d":
      return "the last 30 days";
    default:
      return "the selected range";
  }
}

/** Severity of an error rate on its own, for the error chip. */
export function errorTone(rate: number): HealthPartTone {
  if (rate >= DEGRADED_ERROR_RATE) return "down";
  if (rate >= ELEVATED_ERROR_RATE) return "warning";
  return rate > 0 ? "neutral" : "healthy";
}

export function health({
  statuses,
  requests: rawRequests,
  errors: rawErrors,
  range = "the selected range",
}: HealthInput): HealthResult {
  const having = (status: string) =>
    statuses.filter((value) => value === status).length;
  const down = having("Down"),
    degraded = having("Degraded"),
    healthyCount = having("Healthy"),
    idle = having("Idle"),
    reporting = healthyCount + idle,
    silent = statuses.length - down - degraded - reporting;
  // A count that failed to load says nothing: no traffic-based green and no
  // "no failures" claim. Heartbeats alone decide, and a chip says why.
  const requests = known(rawRequests),
    errors = known(rawErrors);
  const countsKnown = requests !== undefined && errors !== undefined;
  const volume = countsKnown && requests && requests > 0 ? requests : 0;
  const rate = countsKnown ? errorRateOf(requests, errors) : null;
  const failed = failedOf(volume, errors);
  const lowTraffic = volume < MIN_REQUESTS_FOR_DEGRADED;
  const errorPart: HealthPart | null =
    rate == null
      ? null
      : {
          kind: "errors",
          // Too few requests can't make the scope Degraded, so the chip
          // stays amber there, matching the headline.
          tone:
            errorTone(rate) === "down" && lowTraffic
              ? "warning"
              : errorTone(rate),
          label: `${percent(rate)} errors`,
          text: `${percent(rate)} of requests failed in ${range} (${count(failed)} of ${count(volume)})`,
        };
  const unknownCounts: HealthPart | null = countsKnown
    ? null
    : {
        kind: "no-request-data",
        tone: "warning",
        label: "Couldn't load requests",
        text: "Couldn't load request data",
      };
  const notReporting: HealthPart | null = silent
    ? {
        kind: "not-reporting",
        tone: "unknown",
        label: `${silent} not reporting`,
        text: `${plural(silent, "service")} not reporting`,
      }
    : null;
  const noHeartbeat: HealthPart = {
    kind: "no-heartbeat",
    tone: "unknown",
    label: "No heartbeat",
    text: "No heartbeat yet",
  };
  const heartbeats = (amount: number, status: "Down" | "Degraded") =>
    `Heartbeat${amount === 1 ? "" : "s"} report${amount === 1 ? "s" : ""} ${status}`;
  const result = (
    state: HealthState,
    tone: HealthTone,
    text: string,
    ...list: (HealthPart | null | false)[]
  ): HealthResult => {
    const parts = list.filter((part): part is HealthPart => Boolean(part));
    return {
      state,
      tone,
      text,
      detail: parts.map((part) => part.text).join(" · "),
      parts,
      errorRate: rate,
      countsKnown,
    };
  };
  if (down)
    return result(
      "Down",
      "down",
      `${plural(down, "service")} down`,
      {
        kind: "heartbeat",
        tone: "down",
        label: `${down} down`,
        text: heartbeats(down, "Down"),
      },
      degraded > 0 && {
        kind: "heartbeat",
        tone: "degraded",
        label: `${degraded} degraded`,
        text: `${plural(degraded, "service")} degraded`,
      },
      errorPart,
      unknownCounts,
    );
  const heavyErrors =
    rate != null && rate >= DEGRADED_ERROR_RATE && !lowTraffic;
  if (degraded || heavyErrors)
    return result(
      "Degraded",
      "degraded",
      degraded ? `${plural(degraded, "service")} degraded` : "High error rate",
      degraded > 0 && {
        kind: "heartbeat",
        tone: "degraded",
        label: `${degraded} degraded`,
        text: heartbeats(degraded, "Degraded"),
      },
      errorPart,
      unknownCounts,
      !degraded && !reporting ? noHeartbeat : notReporting,
    );
  if (rate != null && rate >= ELEVATED_ERROR_RATE)
    return result(
      "Elevated errors",
      "warning",
      "Elevated errors",
      errorPart,
      // The counts already sit in the error chip; this only flags the size.
      lowTraffic && {
        kind: "volume",
        tone: "neutral",
        label: "Low traffic",
        text: "Low traffic",
      },
      !reporting ? noHeartbeat : notReporting,
    );
  if (reporting || volume) {
    // Green only when every service reports a Healthy or Idle heartbeat. A
    // service with no heartbeat is unknown, never healthy, so the headline
    // turns neutral and says so, even while requests arrive.
    const confirmed = reporting > 0 && silent === 0;
    // Idle services report and are fine, but "healthy" would over-claim.
    const allIdle = reporting > 0 && healthyCount === 0;
    const errorsPart: HealthPart | null = !countsKnown
      ? unknownCounts
      : rate == null
        ? {
            kind: "no-requests",
            tone: "neutral",
            label: "No requests",
            text: `No requests in ${range}`,
          }
        : rate === 0
          ? {
              kind: "errors",
              // No green chip beside an unconfirmed headline.
              tone: confirmed ? "healthy" : "neutral",
              label: "No errors",
              text: `No failed requests in ${range}`,
            }
          : errorPart;
    if (!confirmed)
      return result(
        "No heartbeat",
        "unknown",
        reporting === 0
          ? "Requests are arriving · no heartbeat yet"
          : `${reporting} of ${statuses.length} services ${allIdle ? "idle" : "healthy"} · ${silent} ${silent === 1 ? "has" : "have"} no heartbeat`,
        reporting === 0 && {
          ...noHeartbeat,
          text: "No heartbeat yet, but requests are arriving",
        },
        errorsPart,
        reporting > 0 && notReporting,
      );
    return result(
      "Healthy",
      "healthy",
      statuses.length === 1
        ? allIdle
          ? "Your service is idle"
          : "Your service is healthy"
        : allIdle
          ? "All services idle"
          : `All ${statuses.length} services are healthy`,
      errorsPart,
    );
  }
  return result(
    "Waiting for data",
    "unknown",
    statuses.length ? "Waiting for data" : "No services yet",
    statuses.length && !countsKnown
      ? { ...noHeartbeat, label: "No heartbeat" }
      : {
          kind: "waiting",
          tone: "unknown",
          label: statuses.length ? "Nothing reported yet" : "No services",
          text: statuses.length
            ? "No heartbeats or requests yet."
            : "Register a service to see its health here.",
        },
    unknownCounts,
  );
}

const problems: HeartbeatStatus[] = ["Down", "Degraded", "Unknown"];
/** Services with a problem first, the worst on top; otherwise as given. */
export function problemsFirst<T extends { status: HeartbeatStatus }>(
  services: T[],
): T[] {
  const rank = ({ status }: T) => {
    const index = problems.indexOf(status);
    return index < 0 ? problems.length : index;
  };
  return [...services].sort((a, b) => rank(a) - rank(b));
}

/** Heartbeat check counts of one availability bucket. */
export type CheckCounts = {
  samples: number;
  healthy: number;
  idle: number;
  unknown: number;
};
/**
 * Share of reported heartbeat checks that were fine. A check that reported
 * Idle is fine (nothing to do is not a failure); a check with no heartbeat
 * (Unknown) reported nothing, so it is left out of both sides. `percent` is
 * null when no check reported a status, so callers hide the figure instead
 * of showing "0%".
 */
export function checkShare(points: readonly CheckCounts[]): {
  fine: number;
  reported: number;
  percent: number | null;
} {
  let fine = 0,
    reported = 0;
  for (const point of points) {
    fine += point.healthy + point.idle;
    reported += Math.max(0, point.samples - point.unknown);
  }
  fine = Math.min(fine, reported);
  return {
    fine,
    reported,
    percent: reported > 0 ? (fine / reported) * 100 : null,
  };
}
