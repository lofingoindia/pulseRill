import type { Configuration } from "./config.js";
import type { Store } from "./store.js";
import { pinnedRequest, validateTarget } from "./network.js";
import { ExpectedError } from "./expected-error.js";
import { version } from "./version.js";

type Pending = {
  id: number;
  incident: number;
  event: string;
  attempts: number;
  app: string;
  environment: string;
  service: string;
  status: string;
  reason: string;
  opened: number;
  resolved: number | null;
};
// The due time of a finished alert that was not delivered: it leaves the due
// range of the alert_due index for good, and `outcome` says why.
const never = Number.MAX_SAFE_INTEGER;
const staleMs = 86400000;

/** What one message says, for a receiver of its own and for a chat service. */
type Message = {
  /** The fields of the pulserill format, after its version. */
  body: Record<string, unknown>;
  /** The lines of a chat message. `escape` takes every value from outside. */
  lines: (escape: (value: string) => string) => string[];
  /** Where the Console shows more. */
  url?: string;
  /** The same for every attempt, so that a receiver can drop a repeat. */
  key?: string;
};

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
/**
 * The chat services: the hosts of their incoming webhooks, what makes a value
 * from outside plain text there, and the request they document. The lengths
 * the protocol allows for names keep a message far below their limits.
 */
const chats = {
  slack: {
    hosts: ["hooks.slack.com"],
    escape: (value: string) =>
      value.replace(/[&<>]/g, (character) => entities[character]),
    link: (url: string) => `<${url.replaceAll("&", "&amp;")}>`,
    // Without mrkdwn, names keep their * and _, which Slack cannot escape.
    body: (text: string) => ({ text, mrkdwn: false, unfurl_links: false }),
    query: {},
    headers: {},
  },
  discord: {
    hosts: ["discord.com", "discordapp.com"],
    escape: (value: string) => value.replace(/[\\*_~`|<>[\]():@#]/g, "\\$&"),
    // The brackets also keep Discord from fetching a preview.
    link: (url: string) => `<${url}>`,
    body: (content: string) => ({ content, allowed_mentions: { parse: [] } }),
    // Otherwise a message Discord does not store is answered with success.
    query: { wait: "true" },
    headers: {
      "User-Agent": `DiscordBot (https://github.com/lofingoindia/pulseRill, ${version})`,
    },
  },
};

/** Checks the configured receiver and returns what sends it a message. */
function alertReceiver(config: Configuration) {
  const chat =
    config.alertFormat === "pulserill" ? undefined : chats[config.alertFormat];
  const token = config.alertToken;
  if (token ? token.length < 32 : !chat)
    throw new ExpectedError(
      "Independent alerts require HM_ALERT_TOKEN >=32 characters; only a chat webhook (HM_ALERT_FORMAT=slack or discord) needs none",
    );
  const target = {
    url: config.alertUrl ?? "",
    addresses: config.alertIps,
    unpinnedHosts: chat?.hosts,
    token,
    allowLoopback: config.alertAllowLoopback,
  };
  let url: URL;
  try {
    url = validateTarget(target);
  } catch (error) {
    throw new ExpectedError(
      `HM_ALERT_URL or HM_ALERT_IPS refused: ${(error as Error).message}${
        config.alertIps.length
          ? ""
          : `; HM_ALERT_IPS is required unless HM_ALERT_FORMAT is slack or discord and the URL is https://${(chat ?? chats.slack).hosts[0]}/...`
      }`,
      { cause: error },
    );
  }
  if (chat) {
    for (const [name, value] of Object.entries(chat.query))
      url.searchParams.set(name, value);
    target.url = url.href;
    // The secret of the user's own receiver is no business of a chat service.
    if (chat.hosts.includes(url.hostname)) target.token = undefined;
  }
  return ({ body, lines, url, key }: Message, signal?: AbortSignal) =>
    pinnedRequest(target, {
      method: "POST",
      body: JSON.stringify(
        chat
          ? chat.body(
              [...lines(chat.escape), ...(url ? [chat.link(url)] : [])].join("\n"),
            )
          : { version: 1, ...body, ...(url && { url }) },
      ),
      signal,
      timeoutMs: 3000,
      headers: {
        "Content-Type": "application/json",
        ...(key && { "Idempotency-Key": key }),
        ...chat?.headers,
      },
    });
}

/** The reasons the collector itself gives, in the words of the Console. */
const causes: Record<string, string> = {
  api_error_rate: "High error rate",
  api_latency: "Slow responses",
  probe_failed: "Check failed",
  http_probe_failed: "HTTP check failed",
  redis_subscriber_missing: "Redis subscriber missing",
  worker_backlog_overdue: "Jobs overdue",
};
/** A source may report any other reason, such as `database_unavailable`. */
function causeInWords(reason: string) {
  if (Object.hasOwn(causes, reason)) return causes[reason];
  const words = reason.replace(/[_.:-]+/g, " ").trim();
  return words[0].toUpperCase() + words.slice(1);
}
const utc = (at: number) =>
  new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** The incident in the Console, unless only this host's browser could open it. */
function incidentUrl({ consoleOrigin = "" }: Configuration, alert: Pending) {
  const origin = URL.canParse(consoleOrigin) ? new URL(consoleOrigin) : null;
  if (
    origin?.protocol !== "https:" ||
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
  )
    return;
  const scope = { app: alert.app, environment: alert.environment };
  return `${origin.origin}/incidents/${alert.incident}?${new URLSearchParams(scope)}`;
}

function incidentMessage(alert: Pending, url?: string): Message {
  const key = `incident-${alert.incident}-${alert.event}`;
  return {
    key,
    url,
    body: {
      deliveryId: key,
      event: alert.event,
      application: alert.app,
      environment: alert.environment,
      service: alert.service,
      status: alert.status,
      reason: alert.reason,
      opened: alert.opened,
      resolved: alert.resolved,
    },
    lines(escape) {
      // Unknown: the service stopped reporting. The Console calls it the same.
      const silent = alert.status === "Unknown";
      // An outage may be over by the time its alert can be delivered.
      const what =
        alert.event === "resolved"
          ? "Resolved"
          : alert.resolved
            ? silent ? "Had no heartbeat" : `Was ${alert.status}`
            : alert.event === "escalated"
              ? `Escalated to ${alert.status}`
              : silent ? "No heartbeat" : alert.status;
      return [
        `${what}: ${escape(alert.service)} (${escape(alert.app)} / ${escape(alert.environment)})`,
        `Cause: ${escape(causeInWords(alert.reason))}`,
        alert.resolved
          ? `From ${utc(alert.opened)} to ${utc(alert.resolved)}`
          : `Incident opened ${utc(alert.opened)}`,
      ];
    },
  };
}

function storageMessage(pressure: string): Message {
  const words: Record<string, string> = {
    normal: "PulseRill can store data again.",
    soft: "PulseRill is above its soft storage budget.",
    hard: "PulseRill has no storage left, by its hard budget or on the disk, and refuses all new data.",
  };
  return {
    body: {
      event: "collector_storage",
      status: pressure === "normal" ? "recovered" : "unavailable",
      reason: pressure,
    },
    lines: (escape) => [
      words[pressure] ??
        `PulseRill cannot write to its database (${escape(pressure)}).`,
    ],
  };
}

function clickHouseMessage(state: Store["clickhouseStatus"]): Message {
  const words = {
    normal: "ClickHouse is available and has enough free space again.",
    unavailable: "ClickHouse unavailable. PulseRill has paused incident transitions.",
    low_disk: "ClickHouse has less than 25% free disk space.",
    disk_full: "ClickHouse has less than 15% free disk space. Trace ingest is paused.",
  };
  return {
    body: {
      event: "clickhouse_storage",
      status: state === "normal" ? "recovered" : state === "low_disk" ? "warning" : "unavailable",
      reason: state,
    },
    lines: () => [words[state]],
  };
}

const accepted = (status: number) => status >= 200 && status < 300;

/**
 * Sends one test message exactly as an incident's alert is sent. Resolves to
 * the receiver's host once it accepted; says why otherwise. The answer's body
 * is not repeated: it is not known what a receiver puts there.
 */
export async function sendTestAlert(config: Configuration) {
  if (!config.alertUrl)
    throw new ExpectedError("No alert receiver is configured: HM_ALERT_URL is not set");
  const send = alertReceiver(config),
    { host } = new URL(config.alertUrl),
    key = `test-${Date.now()}`;
  const { status } = await send({
    key,
    body: { deliveryId: key, event: "test" },
    lines: () => ["Test alert from PulseRill. Incidents will be announced here."],
  }).catch((error: NodeJS.ErrnoException) => {
    // An address that refuses among several leaves only a code.
    throw new ExpectedError(
      `The test alert did not reach ${host}: ${error.message || error.code}`,
      { cause: error },
    );
  });
  if (!accepted(status))
    throw new ExpectedError(`${host} refused the test alert: HTTP ${status}`);
  return host;
}

/**
 * Finishes the alerts that must not be sent any more, so that none waits for
 * ever: those of a scope with alerts turned off, and those of an incident that
 * was over before a receiver existed or ended more than a day ago. An open
 * incident is current however old it is, so its alerts stay queued.
 */
function finishUnsendable(store: Store, now: number) {
  const receiver = !!store.config.alertUrl;
  // Not through store.transaction(): a statement that changes nothing succeeds
  // on a full disk too, and would clear the recorded storage failure.
  store.run(
    "UPDATE alerts SET due=?,outcome=f.reason FROM (SELECT a.id,CASE WHEN (i.app,i.environment) IN (SELECT app,environment FROM settings WHERE json_extract(policy,'$.alertsEnabled')=0) THEN 'muted' WHEN i.resolved<=? THEN ? END AS reason FROM alerts a JOIN incidents i ON i.id=a.incident WHERE a.delivered IS NULL AND a.due<?) f WHERE alerts.id=f.id AND f.reason IS NOT NULL",
    never,
    receiver ? now - staleMs : now,
    receiver ? "expired" : "no_receiver",
    never,
  );
  // A recovery nobody was told the outage of is noise.
  store.run(
    "UPDATE alerts SET due=?,outcome='not_announced' WHERE delivered IS NULL AND due<? AND event='resolved' AND NOT EXISTS(SELECT 1 FROM alerts e WHERE e.incident=alerts.incident AND e.id<alerts.id AND (e.delivered IS NOT NULL OR e.due<?))",
    never,
    never,
    never,
  );
}

/**
 * The newest alert that may be sent now: a current outage goes before a
 * backlog. An app at five attempts in the last minute is passed over, and a
 * recovery waits for the earlier alerts of its incident. The unary + makes that
 * check read the incident's own alerts, not every pending one (alert_due).
 */
const nextDue = (store: Store, now: number) =>
  store.all<Pending>(
    "SELECT a.id,a.incident,a.event,a.attempts,i.app,i.environment,i.service,i.status,i.reason,i.opened,i.resolved FROM alerts a JOIN incidents i ON i.id=a.incident WHERE a.delivered IS NULL AND a.due<=? AND i.app NOT IN (SELECT l.app FROM alert_attempts x JOIN alerts r ON r.id=x.alert JOIN incidents l ON l.id=r.incident WHERE x.at>? GROUP BY l.app HAVING COUNT(*)>=5) AND NOT (a.event='resolved' AND EXISTS(SELECT 1 FROM alerts e WHERE e.incident=a.incident AND e.id<a.id AND +e.delivered IS NULL AND +e.due<?)) ORDER BY a.due DESC,a.id DESC LIMIT 1",
    now,
    now - 60000,
    never,
  )[0];

export function startAlerts(store: Store) {
  const config = store.config;
  if (!config.alertUrl) {
    const finish = () => {
      try {
        finishUnsendable(store, Date.now());
      } catch {
        /* Storage failure is surfaced by readiness; the next tick retries. */
      }
    };
    const timer = setInterval(finish, 15000);
    timer.unref();
    finish();
    return () => clearInterval(timer);
  }
  const deliver = alertReceiver(config);
  let running = false,
    stopped = false;
  let controller: AbortController | undefined;
  // On the monotonic clock: turning the host's clock back must not extend it.
  let pausedUntil = 0;
  const paused = () => performance.now() < pausedUntil;
  const send = async (message: Message) => {
    controller = new AbortController();
    try {
      const { status, retryAfter } = await deliver(message, controller.signal);
      // A rate limit is the receiver's, not one alert's: nothing is sent until
      // it ends, but no longer than the longest retry delay. A Retry-After
      // that is a date is left to the retry delay.
      if (status === 429)
        pausedUntil =
          performance.now() + Math.min(3600, Number(retryAfter) || 0) * 1000;
      return accepted(status) ? "accepted" : "rejected";
    } catch {
      return "transport_failed";
    } finally {
      controller = undefined;
    }
  };
  let pressureState = "normal",
    lastPressureAlert = 0;
  let clickHouseState: Store["clickhouseStatus"] = "normal",
    lastClickHouseAlert = 0;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      // A ClickHouse outage is one installation alert, never one incident
      // per service. Retry failed deliveries and remind every 15 minutes.
      const state = store.clickhouseStatus;
      if (!paused() && (state !== "normal" || clickHouseState !== "normal") &&
          Date.now() - lastClickHouseAlert >= 60000 &&
          (state !== clickHouseState || Date.now() - lastClickHouseAlert >= 900000)) {
        lastClickHouseAlert = Date.now();
        if (await send(clickHouseMessage(state)) === "accepted") clickHouseState = state;
        if (stopped) return;
      }
      const storage = store.storage(),
        pressure = storage.failure ?? storage.pressure;
      // This path stays available even when SQLite cannot commit a durable service alert.
      if (
        !paused() &&
        (pressure !== "normal" || pressureState !== "normal") &&
        Date.now() - lastPressureAlert >= 60000 &&
        (pressure !== pressureState || Date.now() - lastPressureAlert >= 900000)
      ) {
        lastPressureAlert = Date.now();
        const outcome = await send(storageMessage(pressure));
        if (outcome === "accepted") pressureState = pressure;
      }
      finishUnsendable(store, Date.now());
      for (let sends = 0; sends < 2 && !stopped && !paused(); sends++) {
        const alert = nextDue(store, Date.now());
        if (!alert) break;
        // Reserve durably before sending. Crash after a remote acceptance can replay this idempotency key.
        store.transaction(() =>
          store.run(
            "UPDATE alerts SET attempts=attempts+1,due=? WHERE id=?",
            Date.now() + Math.min(3600000, 60000 * 2 ** alert.attempts),
            alert.id,
          ),
        );
        const outcome = await send(
          incidentMessage(alert, incidentUrl(config, alert)),
        );
        if (stopped) break;
        store.transaction(() => {
          store.run(
            "INSERT INTO alert_attempts(alert,at,outcome) VALUES(?,?,?)",
            alert.id,
            Date.now(),
            outcome,
          );
          store.run(
            "UPDATE alerts SET delivered=?,outcome=? WHERE id=?",
            outcome === "accepted" ? Date.now() : null,
            outcome,
            alert.id,
          );
        });
      }
    } catch {
      /* No provider payload is logged. Durable due state allows bounded retry. */
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void run();
  }, 15000);
  timer.unref();
  void run();
  return () => {
    stopped = true;
    clearInterval(timer);
    controller?.abort();
  };
}
