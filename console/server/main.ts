import { startGateway } from "../../src/gateway-server.js";
import { configuration } from "../../src/config.js";
import { createStorageRuntime } from "../../src/storage-runtime.js";
import { readSecrets } from "./integration/secrets.js";
import { version } from "../../src/version.js";
import type { mountConsole } from "./integration/mount.js";
import type { AddressInfo } from "node:net";
import { consoleLocation } from "./integration/location.js";
import { reportFailure } from "../../src/expected-error.js";

async function start() {
  const initial = configuration();
  if (initial.role === "ingest") return startGateway(initial);
  const secrets = readSecrets(initial.dataDir);
  const config = configuration({
    ...process.env,
    HM_ACTOR_KEY: secrets.actorKey,
  });
  const { origin, staticDir } = consoleLocation(process.env, config.port);
  // Listens at once: /readyz reports a long migration while it runs.
  return createStorageRuntime({
    config,
    logger: true,
    listen: { host: config.host, port: config.port },
    mount: {
      module: new URL(
        import.meta.url.endsWith(".ts")
          ? "./integration/mount.ts"
          : "./integration/mount.js",
        import.meta.url,
      ).href,
      options: {
        secrets,
        origin,
        staticDir,
      } satisfies Parameters<typeof mountConsole>[2],
    },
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
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);
monitor.app.server.once("storageFailure", () => {
  process.stderr.write("collector_storage_unavailable\n");
  void shutdown().finally(() => {
    process.exitCode = 1;
  });
});
