import type { Registration } from "../api/types.js";
const databaseAdapters: Partial<Record<Registration["type"], string>> = {
  mysql: "mysqlAdapter",
  postgresql: "postgresqlAdapter",
  clickhouse: "clickhouseAdapter",
  redis: "redisAdapter",
};
export function sdkSnippet(source: Registration, framework = "Fetch") {
  const adapter = databaseAdapters[source.type],
    alive = source.type === "api" || source.type === "worker";
  const report = adapter
    ? `// Supply your existing source-owned executor with timeout/cancellation.\n// Server statistics are optional and require reviewed database permissions.\n// A probe ends within two seconds and reports a failure as Down; it never throws.\nconst probe = ${adapter}(existingBoundedReader);\nconst report = async () => {\n  const evidence = await probe();\n  monitor.heartbeat(evidence.status, evidence.reason, evidence.capabilities);\n};\nvoid `
    : `${alive ? "" : "// Replace Unknown with the status you measure here.\n"}const report = () => monitor.heartbeat(${alive ? '"Healthy", "process_alive"' : '"Unknown", "not_configured"'});\n`;
  const setup = `import { MonitorClient } from "@pulserill/sdk";\n${adapter ? `import { ${adapter} } from "@pulserill/sdk/adapters";\n` : ""}\nconst monitor = new MonitorClient({\n  endpoint: process.env.MONITOR_URL!,\n  token: process.env.MONITOR_INGEST_TOKEN!,\n  app: process.env.MONITOR_APP!,\n  environment: process.env.MONITOR_ENVIRONMENT!,\n  service: process.env.MONITOR_SERVICE!,\n  instance: process.env.MONITOR_INSTANCE!,\n  runtimeMetrics: ${source.type === "api"},\n});\n\n// Report measured status; never infer health from missing data.\n${report}report();\n// Keep reporting: without a recent heartbeat the service reads Unknown.\nsetInterval(report, 60000).unref();\n// On graceful shutdown: await monitor.shutdown();\n`;
  const route = source.labels.route?.[0] ?? "/health";
  if (source.type === "api" || source.type === "http") {
    const template = JSON.stringify(route);
    if (framework === "Express")
      return (
        setup +
        `
// Register the SDK's middleware once, before your routes; they stay as they are.
// Spans are named by the route Express matched (mount path + route path), never
// by raw request paths, so register those route templates.
app.use(monitor.middleware());
app.get(${template}, existingOwnerHandler);`
      );
    if (framework === "Fastify")
      return (
        setup +
        `
// Fastify has no SDK integration: run the SDK's node:http middleware on the raw
// request in an onRequest hook, before your routes; they stay as they are.
// Spans are named by the route Fastify matched, never by raw request paths.
const routes = new WeakMap<object, string>();
const traced = monitor.middleware({ route: (req) => routes.get(req) });
app.addHook("onRequest", (request, reply, done) => {
  if (request.routeOptions.url) routes.set(request.raw, request.routeOptions.url);
  traced(request.raw, reply.raw, () => done());
});
app.get(${template}, existingOwnerHandler);`
      );
    return (
      setup +
      `
// Fetch handler or Next.js Route Handler (app/**/route.ts): wrap your existing
// handler in one line; extra arguments such as Next.js's { params } pass through.
// In Next.js, keep one client per process on globalThis (SDK web-frameworks guide).
export const GET = monitor.request(${template}, existingOwnerHandler);`
    );
  }
  if (source.queues?.length) {
    const queue = source.queues[0];
    const identity = JSON.stringify(
      {
        engine: queue.engine,
        queue: queue.queue,
        ...(queue.vhost ? { vhost: queue.vhost } : {}),
      },
      null,
      2,
    );
    if (queue.engine === "rabbitmq")
      return (
        setup +
        `\nimport { rabbitmqPublisher, rabbitmqConsumer } from "@pulserill/sdk/rabbitmq";\nconst identity = ${identity};\nconst observedChannel = rabbitmqPublisher(monitor, existingOwnerChannel, identity);\nconst observedHandler = rabbitmqConsumer(monitor, identity, existingOwnerHandler);\n// Use observedChannel and observedHandler in existing owner execution.\n// Owner retains connections, confirms, acknowledgments and retries.\n`
      );
    if (queue.engine === "bullmq")
      return (
        setup +
        `\nimport { bullmqProducer, bullmqProcessor } from "@pulserill/sdk/bullmq";\nconst identity = ${identity};\nconst observedQueue = bullmqProducer(monitor, existingOwnerQueue, identity);\nconst observedProcessor = bullmqProcessor(monitor, identity, existingOwnerProcessor);\n// Pass observedProcessor to the existing owner Worker.\n// Register any additional emitted metric before enabling new adapters.\n`
      );
    return (
      setup +
      `\nimport { jobRunner } from "@pulserill/sdk/jobs";\nconst run = jobRunner(monitor, ${identity});\nawait run(() => existingOwner.execute(claimedJob));\n// Owner retains claim, retry and transaction semantics.\n`
    );
  }
  if (source.type === "worker")
    return (
      setup +
      `\n// Observe the existing owner execution. Keep claims/retries with its owner.\nawait monitor.operation("worker.run", "worker", async () => {\n  await existingOwner.execute();\n}, { operation: "run" });`
    );
  if (adapter)
    return (
      setup +
      `\n// Client query timings are separate from server/probe evidence.\nawait monitor.operation("${source.type === "redis" ? "redis.command" : "db.query"}", "${source.type === "redis" ? "redis" : "db"}", existingOperation, { operation: "query" });`
    );
  return setup;
}
