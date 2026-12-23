import { readFileSync } from "node:fs";

/**
 * A failure the person running the program can fix (configuration, input
 * files, a locked or full data directory). Command-line entry points print
 * its message as one line, without a stack.
 */
export class ExpectedError extends Error {
  // Own properties cross the storage worker boundary, the class does not.
  override readonly name = "ExpectedError";
}

/** Parses a JSON file named by the operator; its content is never quoted. */
export function readJsonFile(path: string): unknown {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    const at = /\(line \d+ column \d+\)/.exec((error as Error).message)?.[0];
    throw new ExpectedError(`${path} is not valid JSON${at ? " " + at : ""}`);
  }
}

/** The first problems of a ZodError; zod messages do not quote the input. */
export function issuesMessage(issues: readonly { path: PropertyKey[]; message: string }[]) {
  return issues
    .slice(0, 5)
    .map((issue) => `${issue.path.map(String).join(".") || "value"}: ${issue.message}`)
    .join("; ");
}

type Fields = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  statusCode?: unknown;
  syscall?: unknown;
  issues?: unknown;
  cause?: unknown;
};

/** SQLite results caused by the file or disk, not by a defect here. */
const sqliteEnvironment =
  /^SQLITE_(NOTADB|CORRUPT|CANTOPEN|READONLY|FULL|BUSY|LOCKED|IOERR|PERM|AUTH)(_|$)/;

/** One line for an expected failure, or undefined for a defect. */
export function expectedMessage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return;
  const { name, message, code, statusCode, syscall, issues, cause } =
    error as Fields;
  if (message === "storage_startup_failed") return expectedMessage(cause);
  if (message === "storage_startup_timeout")
    return "the storage worker did not become ready in time (storage_startup_timeout)";
  if (name === "ExpectedError") return String(message);
  // A MonitorError: its message is its documented code.
  if (typeof code === "string" && typeof statusCode === "number") return code;
  if (Array.isArray(issues)) return issuesMessage(issues);
  if (typeof code !== "string") return;
  if (sqliteEnvironment.test(code)) return `${String(message)} (${code})`;
  // A file or network system call, such as ENOENT or EADDRINUSE.
  if (/^E[A-Z0-9]+$/.test(code) && typeof syscall === "string")
    return String(message);
}

/**
 * Reports a failed command on stderr: one line when it is expected, the
 * stack when it is not or when HM_DEBUG=1.
 */
export function reportFailure(error: unknown) {
  const expected = expectedMessage(error);
  let text =
    expected === undefined
      ? "ERROR: unexpected failure"
      : "ERROR: " + expected.replace(/\s+/g, " ");
  if (expected === undefined || process.env.HM_DEBUG === "1")
    // Stacks only: inspecting the errors would also print their fields, such
    // as the input of an invalid URL.
    for (
      let current: unknown = error, depth = 0;
      current instanceof Error && depth < 5;
      current = current.cause, depth++
    )
      text += "\n" + (current.stack ?? String(current));
  process.stderr.write(text + "\n");
}
