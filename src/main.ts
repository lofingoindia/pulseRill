import { startGateway } from "./gateway-server.js";
import { createStorageRuntime } from "./storage-runtime.js";
import { configuration } from "./config.js";
import { version } from "./version.js";
import type { AddressInfo } from "node:net";
import { reportFailure } from "./expected-error.js";

async function start() {
  const config = configuration();
  if (config.role === "ingest") return startGateway(config);
  // Listens at once: /readyz reports a long migration while it runs.
  return createStorageRuntime({
    config,
    logger: true,
    listen: { host: config.host, port: config.port },
  });
}
const monitor = await start().catch((error: unknown) => {
  reportFailure(error);
  process.exit(1);
});
const { address, port } = monitor.app.server.address() as AddressInfo;
monitor.app.log.info({ version, address, port }, "pulserill_started");
let shutdownPromise: Promise<void> | undefined;
function shutdown() {
  return (shutdownPromise ??= (async () => {
    // `docker stop` kills after 10 s by default.
    const deadline = setTimeout(() => process.exit(1), 9000);
    deadline.unref();
    try {
      await monitor.close();
      process.exitCode = 0;
    } catch (error) {
      process.exitCode = 1;
      monitor.app.log.error("collector_shutdown_failed");
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  })());
}
const onSignal = () => void shutdown().catch(() => {});
process.once("SIGTERM", onSignal);
process.once("SIGINT", onSignal);
monitor.app.server.once("storageFailure", (reason: string) => {
  process.stderr.write(`collector_storage_unavailable reason=${reason}\n`);
  void shutdown().finally(() => {
    process.exitCode = 1;
  });
});
