import { createInterface } from "node:readline/promises";
import { configuration } from "../../../src/config.js";
import { Store } from "../../../src/store.js";
import { migrateConsole } from "../integration/schema.js";
import { usernameSchema, passwordSchema } from "../auth/identity.js";
import { findSecrets } from "../integration/secrets.js";
import { expectedMessage, ExpectedError } from "../../../src/expected-error.js";
import { bootstrapOwner, recoverOperator } from "./service.js";

async function hidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new ExpectedError("Trusted interactive terminal required");
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      process.stdin.off("data", listener);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
    };
    const listener = (buffer: Buffer) => {
      for (const character of buffer.toString()) {
        if (character === "\u0003") {
          cleanup();
          reject(new ExpectedError("Cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          cleanup();
          resolve(value);
          return;
        }
        if (character === "\u007f" || character === "\b")
          value = value.slice(0, -1);
        else if (character >= " " && value.length < 256) value += character;
      }
    };
    process.stdin.on("data", listener);
  });
}
async function run() {
  const action = process.argv[2];
  if (!["bootstrap", "recover"].includes(action) || process.argv.length !== 3)
    throw new ExpectedError(
      "Use bootstrap or recover with no credential arguments",
    );
  if (!process.stdin.isTTY)
    throw new ExpectedError("Trusted interactive terminal required");
  const config = configuration();
  const store = new Store(config); // Existing live-owner guard must run before any migration/write.
  try {
    migrateConsole(store);
    const count = store.one<{ n: number }>(
      "SELECT count(*) AS n FROM console_users",
    )!.n;
    if (action === "bootstrap" && count)
      throw new ExpectedError(
        "Bootstrap already consumed; use restricted recovery",
      );
    if (action === "recover" && !count)
      throw new ExpectedError("Bootstrap required first");
    const prompt = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const replaceSecrets = action === "recover" && !findSecrets(config.dataDir);
    if (replaceSecrets) {
      process.stdout.write(
        `The Console's secrets (.console-private/secrets.json) in ${config.dataDir} are missing or damaged.
If you have a backup with this file, stop here and restore it instead.
Continuing creates new secrets. Monitoring data and source keys stay. Every user is signed out
and loses MFA and recovery codes. Until a user has signed in and enrolled MFA again, anyone who
knows that user's password can sign in and enroll in their place.
`,
      );
      if ((await prompt.question("Type REPLACE to continue: ")) !== "REPLACE") {
        prompt.close();
        throw new ExpectedError("Nothing was changed");
      }
    }
    const username = usernameSchema.parse(
      await prompt.question("Operator username: "),
    );
    prompt.close();
    const password = passwordSchema.parse(
      await hidden("Permanent password (12+ characters, hidden): "),
    );
    if (password !== (await hidden("Confirm password (hidden): ")))
      throw new ExpectedError("Passwords do not match");
    if (action === "bootstrap") await bootstrapOwner(store, username, password);
    else await recoverOperator(store, username, password, { replaceSecrets });
    process.stdout.write(
      "Operator ready. Start PulseRill and enroll MFA before accessing monitoring. No credentials were printed.\n",
    );
  } finally {
    store.close();
  }
}
run().catch((error: unknown) => {
  const reason = expectedMessage(error);
  process.stderr.write(
    reason
      ? `ERROR: ${reason}\n`
      : "Local setup failed. Verify trusted terminal access, stopped collector, unique username, matching passwords and private data-directory permissions.\n",
  );
  process.exitCode = 1;
});
