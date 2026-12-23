import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMonitor } from "../src/server.js";
import { fixture } from "./fixture.js";

test("docs/openapi.json matches the exported route contract", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const committed = JSON.parse(
      readFileSync(resolve("docs/openapi.json"), "utf8"),
    ) as { info: { title: string } };
    assert.equal(committed.info.title, "PulseRill");
    // Regenerate with `npm run export:contract` after changing a route schema.
    assert.deepEqual(committed, JSON.parse(JSON.stringify(monitor.openapi())));
  } finally {
    await monitor.close();
    f.destroy();
  }
});
