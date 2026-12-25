import type { Store } from "./store.js";
import { pinnedRequest, validateTarget } from "./network.js";
import { ExpectedError } from "./expected-error.js";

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
  if (!config.alertToken || config.alertToken.length < 32)
    throw new ExpectedError(
      "Independent alerts require HM_ALERT_TOKEN >=32 characters",
    );
  const target = {
    url: config.alertUrl,
    addresses: config.alertIps,
    token: config.alertToken,
    allowLoopback: config.alertAllowLoopback,
  };
  try {
    validateTarget(target);
  } catch (error) {
    throw new ExpectedError(
      `HM_ALERT_URL or HM_ALERT_IPS refused: ${(error as Error).message}`,
      { cause: error },
    );
  }
  let running = false,
    stopped = false;
  let controller: AbortController | undefined;
  // On the monotonic clock: turning the host's clock back must not extend it.
  let pausedUntil = 0;
  const paused = () => performance.now() < pausedUntil;
  const send = async (message: object, key?: string) => {
    controller = new AbortController();
    try {
      const { status, retryAfter } = await pinnedRequest(target, {
        method: "POST",
        body: JSON.stringify(message),
        signal: controller.signal,
        timeoutMs: 3000,
        headers: {
          "Content-Type": "application/json",
          ...(key && { "Idempotency-Key": key }),
        },
      });
      // A rate limit is the receiver's, not one alert's: nothing is sent until
      // it ends, but no longer than the longest retry delay. A Retry-After
      // that is a date is left to the retry delay.
      if (status === 429)
        pausedUntil =
          performance.now() + Math.min(3600, Number(retryAfter) || 0) * 1000;
      return status >= 200 && status < 300 ? "accepted" : "rejected";
    } catch {
      return "transport_failed";
    } finally {
      controller = undefined;
    }
  };
  let pressureState = "normal",
    lastPressureAlert = 0;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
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
        const outcome = await send({
          version: 1,
          event: "collector_storage",
          status: pressure === "normal" ? "recovered" : "unavailable",
          reason: pressure,
        });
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
        const deliveryId = `incident-${alert.incident}-${alert.event}`;
        const outcome = await send(
          {
            version: 1,
            deliveryId,
            event: alert.event,
            application: alert.app,
            environment: alert.environment,
            service: alert.service,
            status: alert.status,
            reason: alert.reason,
            opened: alert.opened,
            resolved: alert.resolved,
          },
          deliveryId,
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
