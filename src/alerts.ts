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
export function startAlerts(store: Store) {
  const config = store.config;
  if (!config.alertUrl) return () => {};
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
        (pressure !== "normal" || pressureState !== "normal") &&
        Date.now() - lastPressureAlert >= 60000 &&
        (pressure !== pressureState || Date.now() - lastPressureAlert >= 900000)
      ) {
        lastPressureAlert = Date.now();
        controller = new AbortController();
        try {
          const response = await pinnedRequest(target, {
            method: "POST",
            body: JSON.stringify({
              version: 1,
              event: "collector_storage",
              status: pressure === "normal" ? "recovered" : "unavailable",
              reason: pressure,
            }),
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            timeoutMs: 3000,
          });
          if (response.status >= 200 && response.status < 300)
            pressureState = pressure;
        } catch {
        } finally {
          controller = undefined;
        }
      }
      const due = store.all<Pending>(
        "SELECT a.id,a.incident,a.event,a.attempts,i.app,i.environment,i.service,i.status,i.reason,i.opened,i.resolved FROM alerts a JOIN incidents i ON i.id=a.incident WHERE a.delivered IS NULL AND a.attempts<8 AND a.due<=? ORDER BY a.due,a.id LIMIT 2",
        Date.now(),
      );
      for (const alert of due) {
        if (stopped) break;
        if (!store.policy(alert).policy.alertsEnabled) continue;
        // Drive from the last minute's attempts (alert_attempts_at). The unary
        // + keeps the planner from walking every incident of the app instead.
        const recent = store.one<{ count: number }>(
          "SELECT COUNT(*) AS count FROM alert_attempts x JOIN alerts a ON a.id=x.alert JOIN incidents i ON i.id=a.incident WHERE +i.app=? AND x.at>?",
          alert.app,
          Date.now() - 60000,
        )!.count;
        if (recent >= 5) continue;
        // Reserve durably before sending. Crash after a remote acceptance can replay this idempotency key.
        store.transaction(() =>
          store.run(
            "UPDATE alerts SET attempts=attempts+1,due=? WHERE id=?",
            Date.now() + Math.min(3600000, 60000 * 2 ** alert.attempts),
            alert.id,
          ),
        );
        controller = new AbortController();
        let outcome = "transport_failed";
        try {
          const body = JSON.stringify({
            version: 1,
            deliveryId: `incident-${alert.incident}-${alert.event}`,
            event: alert.event,
            application: alert.app,
            environment: alert.environment,
            service: alert.service,
            status: alert.status,
            reason: alert.reason,
            opened: alert.opened,
            resolved: alert.resolved,
          });
          const response = await pinnedRequest(target, {
            method: "POST",
            body,
            signal: controller.signal,
            timeoutMs: 3000,
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": `incident-${alert.incident}-${alert.event}`,
            },
          });
          outcome =
            response.status >= 200 && response.status < 300
              ? "accepted"
              : "rejected";
        } catch {
        } finally {
          controller = undefined;
        }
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
