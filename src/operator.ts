import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sendTestAlert } from "./alerts.js";
import { configuration, type Configuration } from "./config.js";
import { ownDataDirectory, rejectNewerSchema, storageUse, Store } from "./store.js";
import { completeBackup, copyForBackup, createBackup, restoreBackup, verifyBackup } from "./backup.js";
import { ExpectedError, expectedMessage, readJsonFile, reportFailure } from "./expected-error.js";
import { MonitorError, type Registration } from "./protocol.js";
import { version } from "./version.js";

// Offline operator workflow. Run as the collector's OS account with the collector stopped.
// Credentials are emitted exactly once to operator stdout; never route this command to application logs.
const usage =
  "Usage: operator version | register FILE | issue FILE | revoke ID | check | test-alert | backup DIR [--copy-only] | complete COPY | verify BACKUP | restore BACKUP";

function register(store: Store, value: unknown) {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length) throw new ExpectedError("The file lists no service to register");
  for (const [index, registration] of list.entries())
    try {
      store.register(registration);
    } catch (error) {
      if (!(error instanceof MonitorError && error.code === "registration_conflict")) {
        const message = expectedMessage(error);
        if (list.length < 2 || message === undefined) throw error;
        throw new ExpectedError(`entry ${index} (counted from 0): ${message}`, { cause: error });
      }
      const { app, environment, service } = registration as Registration;
      throw new ExpectedError(
        `registration_conflict: ${app}/${environment}/${service} is already registered with different values. This command only adds services; change an existing one in the Console or with POST /v1/registrations`,
      );
    }
}

/**
 * Reads the stopped database as it is: a check must not migrate it, which the
 * previous release could not undo.
 */
function check(config: Configuration) {
  const filename = join(config.dataDir, "monitor.sqlite");
  if (!existsSync(filename)) throw new ExpectedError(`No PulseRill database in ${config.dataDir}`);
  const lock = ownDataDirectory(config.dataDir);
  try {
    const db = new Database(filename, { readonly: true });
    try {
      db.pragma("trusted_schema = OFF");
      const schema = db.pragma("user_version", { simple: true }) as number;
      rejectNewerSchema(schema);
      return {
        version,
        schema,
        integrity: db.pragma("quick_check"),
        storage: storageUse(config),
      };
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}

async function run([command, value, option]: string[]) {
  // These never open the Store, so they never migrate the database: an older
  // installation is backed up exactly as it is, before an upgrade migrates it.
  if (command === "version") return console.log(version);
  // Reads only the settings, so it also works while the collector runs.
  if (command === "test-alert")
    return console.log(`Test alert accepted by ${await sendTestAlert(configuration())}.`);
  if (command === "backup" && value && option === "--copy-only")
    return console.log(JSON.stringify({ unverified: await copyForBackup(configuration().dataDir, value) }));
  if ((command === "backup" || command === "complete") && value) {
    const { path, manifest } =
      command === "complete" ? completeBackup(value) : await createBackup(configuration().dataDir, value);
    return console.log(JSON.stringify({ backup: path, version: manifest.version, schema: manifest.schema }));
  }
  if (command === "verify" && value) {
    const manifest = verifyBackup(value);
    return console.log(JSON.stringify({ verified: value, version: manifest.version, schema: manifest.schema, createdAt: manifest.createdAt }));
  }
  if (command === "restore" && value) {
    const manifest = restoreBackup(configuration().dataDir, value);
    return console.log(JSON.stringify({ restored: value, version: manifest.version, schema: manifest.schema }));
  }
  if (command === "check") return console.log(JSON.stringify(check(configuration())));
  const revoking = command === "revoke" && /^[a-f0-9]{24}$/.test(value ?? "");
  if (
    !revoking &&
    !((command === "register" || command === "issue") && value)
  )
    throw new ExpectedError(usage);
  // Read before the Store opens: a bad file must not migrate the database.
  const input = command === "register" || command === "issue" ? readJsonFile(value) : undefined;
  const store = new Store(configuration());
  try {
    if (command === "register") {
      register(store, input);
      console.log("Sources registered.");
    } else if (command === "issue") {
      console.log(JSON.stringify(store.issue(input)));
    } else {
      if (!store.revoke(value))
        throw new ExpectedError(`No credential has the ID ${value}; nothing was revoked`);
      console.log("Credential revoked.");
    }
  } finally {
    store.close();
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  reportFailure(error);
  process.exitCode = 1;
});
