import { copyFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// tsc resolves these helpers through declarations, but does not emit .mjs.
// Compiled tests and calibration scripts need the same source implementations.
const target = new URL("../dist/scripts/", import.meta.url);
mkdirSync(target, { recursive: true });
for (const name of [
  "qualification-directory.mjs",
  "qualification-metrics.mjs",
  "qualification-stream.mjs",
  "qualification-checks.mjs",
  "qualification-report.mjs",
])
  copyFileSync(
    fileURLToPath(new URL(name, import.meta.url)),
    fileURLToPath(new URL(name, target)),
  );
