import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMonitor } from "../src/server.js";
import { fixture } from "../tests/fixture.js";
const f = fixture(),
  monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
try {
  writeFileSync(
    resolve("docs/openapi.json"),
    JSON.stringify(monitor.openapi(), null, 2) + "\n",
  );
  console.log("Versioned route contract exported.");
} finally {
  await monitor.close();
  f.destroy();
}
