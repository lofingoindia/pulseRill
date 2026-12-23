import { MonitorClient } from "./common.mjs";
import { randomBytes } from "node:crypto";

const kind = process.argv[2];
if (!["restaurant", "hotel"].includes(kind))
  throw Error("Choose restaurant or hotel");
const environment = process.env;
const monitors = {};
if (environment.MONITOR_ENABLED === "1") {
  for (const [role, service] of [
    ["api", "http-api"],
    ["worker", "queue-worker"],
  ])
    monitors[role] = new MonitorClient({
      endpoint: environment.MONITOR_URL,
      token:
        environment[
          role === "api" ? "MONITOR_API_TOKEN" : "MONITOR_WORKER_TOKEN"
        ],
      app: kind + "-demo",
      environment: "demo",
      service,
      instance: "demo-" + environment.DEMO_RUN_ID,
      sampleRate: 0.01,
    });
}
let application, closing;
const close = () =>
  (closing ??= (async () => {
    clearInterval(heartbeat);
    await application?.close();
    await Promise.all(
      Object.values(monitors).map((client) => client.shutdown(5000)),
    );
  })());
let heartbeat;
const reportHealth = () => {
  const connected = application.healthy();
  for (const [role, monitor] of Object.entries(monitors))
    monitor.heartbeat(
      connected ? "Healthy" : role === "api" ? "Degraded" : "Down",
      connected ? "connected" : "unavailable",
    );
};
try {
  const create =
    kind === "restaurant"
      ? (await import("./restaurant.mjs")).startRestaurant
      : (await import("./hotel.mjs")).startHotel;
  application = await create({
    runId: environment.DEMO_RUN_ID,
    apiKey: environment.DEMO_API_KEY,
    brokerUrl:
      environment[kind === "restaurant" ? "DEMO_AMQP_URL" : "DEMO_REDIS_URL"],
    monitors,
    messageKey:
      environment.MONITOR_MESSAGE_KEY || randomBytes(32).toString("hex"),
    port: Number(environment.DEMO_PORT ?? 0),
  });
  reportHealth();
  if (Object.keys(monitors).length) {
    heartbeat = setInterval(reportHealth, 30000);
    heartbeat.unref();
  }
  console.log(
    JSON.stringify({
      kind,
      url: application.url,
      monitoringConfigured: !!monitors.api,
    }),
  );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      void close().catch(() => {
        process.exitCode = 1;
      });
    });
} catch {
  await close();
  throw Error(
    "Example startup failed; check local broker/configuration without logging secrets",
  );
}
