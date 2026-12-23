import { readFileSync } from "node:fs";

// The release version is the root package version. This module runs from
// src/ (tsx), dist/src/ (compiled; /app/dist/src in the image) and the
// Console's compiled copy in console/dist-server/src/.
export const version: string = (() => {
  for (const path of ["../../package.json", "../package.json", "../../../package.json"])
    try {
      const pkg = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
      if (pkg.name === "pulserill") return String(pkg.version);
    } catch {
      /* Try the next layout. */
    }
  return "unknown";
})();
