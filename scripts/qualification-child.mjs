import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { qualificationRoot } from "./qualification-directory.mjs";

// Hold the principal before its entrypoint can create descendants. The external
// owner writes a positive integer to the admission file to acknowledge this tree.
const admission = join(qualificationRoot(), ".admitted"),
  deadline = Date.now() + 10000;
while (!existsSync(admission)) {
  if (Date.now() >= deadline)
    throw Error("Qualification owner admission deadline");
  await pause(20);
}
if (!/^[1-9][0-9]*$/.test(readFileSync(admission, "utf8")))
  throw Error("Invalid qualification owner admission");
