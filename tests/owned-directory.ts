import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** A fixture may remove only the allocation made by this invocation. */
export function fixtureDirectory(prefix: string, borrowed?: string) {
  if (!/^[a-z][a-z0-9-]*-$/.test(prefix))
    throw new Error("Invalid fixture prefix");
  if (borrowed !== undefined) {
    const directory = resolve(borrowed);
    if (
      directory
        .split(/[\\/]/)
        .some((part) => part.toLowerCase() === "console-data") ||
      !existsSync(directory) ||
      lstatSync(directory).isSymbolicLink() ||
      !lstatSync(directory).isDirectory() ||
      readdirSync(directory).length !== 0
    )
      throw new Error(
        "Borrowed fixture directory must be an existing empty directory outside console-data",
      );
    return { directory, owned: false, cleanup: () => {} };
  }
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(join(parent, prefix));
  const allocated = realpathSync(directory);
  const token = randomUUID();
  const marker = join(directory, ".pulserill-fixture-owner");
  try {
    writeFileSync(marker, token, { flag: "wx", mode: 0o600 });
  } catch (error) {
    // This exact allocation was just created and has not been exposed to callers.
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    directory,
    owned: true,
    cleanup() {
      if (!existsSync(directory)) return;
      if (
        dirname(directory) !== parent ||
        !basename(directory).startsWith(prefix) ||
        lstatSync(directory).isSymbolicLink() ||
        realpathSync(directory) !== allocated ||
        readFileSync(marker, "utf8") !== token
      )
        throw new Error(
          "Fixture directory ownership changed; refusing cleanup",
        );
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
