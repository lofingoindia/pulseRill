import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Build product-owned SDK exports and HTTP contracts from this independent root.
for (const config of ["sdk/tsconfig.json", "tsconfig.contracts.json"]) {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../node_modules/typescript/bin/tsc", import.meta.url),
      ),
      "-p",
      fileURLToPath(new URL(`../${config}`, import.meta.url)),
    ],
    { stdio: "inherit", windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    break;
  }
}
