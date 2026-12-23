import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ExpectedError } from "../../../src/expected-error.js";
import type { Store } from "../../../src/store.js";
const secretSchema = z
  .object({
    version: z.literal(1),
    readToken: z.string().min(40),
    adminToken: z.string().min(40),
    actorKey: z.string().min(32),
    encryptionKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
export type Secrets = z.infer<typeof secretSchema>;
export const secretPath = (directory: string) =>
  join(directory, ".console-private", "secrets.json");
/**
 * The Console's secrets, or null when the file is missing or damaged. A file
 * that cannot be read (its permissions, a failing disk) may well be intact,
 * so that throws: nothing may take it for lost.
 */
export function findSecrets(directory: string): Secrets | null {
  let text: string;
  try {
    text = readFileSync(secretPath(directory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return secretSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}
export function readSecrets(directory: string): Secrets {
  const secrets = findSecrets(directory);
  if (!secrets)
    throw new ExpectedError(
      "Console secrets unavailable: secrets.json is missing or damaged. Bootstrap a new installation; for an existing one restore a backup, or run the local recover command, with the collector stopped",
    );
  return secrets;
}
/** Refuses the secrets of another installation: they open nothing here. */
export function requireOwnSecrets(store: Store, secrets: Secrets) {
  for (const token of [secrets.readToken, secrets.adminToken])
    if (!store.one("SELECT 1 FROM credentials WHERE id=?", token.slice(3, 27)))
      throw new ExpectedError(
        "The keys in .console-private/secrets.json belong to another database. Put back the file that belongs to this one; if it is lost, move this file away and run the local recover command",
      );
}
function sync(path: string) {
  // Windows cannot flush a directory; NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
/**
 * Writes the secrets next to their final place, flushed to disk, and returns
 * the function that puts them there. After a crash or power loss the file is
 * therefore the old one or the complete new one, never a part of it. The
 * private directory must exist.
 */
export function stageSecrets(directory: string, secrets: Secrets) {
  const path = secretPath(directory),
    staged = path + ".new";
  // Left by an attempt that was cut short.
  rmSync(staged, { force: true });
  const fd = openSync(staged, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(secrets));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return () => {
    renameSync(staged, path);
    // The file's entry, and that of a private directory just created.
    sync(dirname(path));
    sync(directory);
  };
}
