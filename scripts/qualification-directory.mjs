import { lstatSync, readFileSync, realpathSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** The external runner owns allocation, deadlines, processes and final cleanup. */
export function qualificationRoot() {
  const root = resolve(process.env.PULSERILL_QA_ROOT ?? ".");
  const parent = process.env.PULSERILL_QA_PARENT;
  const token = process.env.PULSERILL_QA_TOKEN;
  if (
    !parent ||
    !token ||
    !basename(root).startsWith("pulserill-qualification-") ||
    dirname(root) !== realpathSync(parent) ||
    lstatSync(root).isSymbolicLink() ||
    realpathSync(root) !== root ||
    readFileSync(join(root, ".owner"), "utf8").trim() !== token
  )
    throw Error(
      "Use scripts/run-qualification.sh with a fresh owned directory, bounded output and deadline",
    );
  return root;
}
export function qualificationDirectory(name) {
  const root = qualificationRoot();
  if (!/^[a-z][a-z0-9-]{0,60}$/.test(name))
    throw Error("Invalid qualification directory");
  const directory = join(root, name);
  mkdirSync(directory, { mode: 0o700 });
  return directory;
}

export function qualificationReport() {
  return join(qualificationRoot(), "report.json");
}
