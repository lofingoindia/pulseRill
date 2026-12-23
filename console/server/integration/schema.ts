import type { Store } from "../../../src/store.js";
import { ExpectedError } from "../../../src/expected-error.js";

// Additive Console schema. Uses the authorized collector connection, never a second writer.
export function migrateConsole(store: Store) {
  const objects = new Set(
    store
      .all<{ name: string; type: string }>(
        "SELECT name,type FROM sqlite_master WHERE name LIKE 'console_%'",
      )
      .map(({ name, type }) => `${type}:${name}`),
  );
  if (objects.has("table:console_schema")) {
    if (
      store.one<{ version: number }>(
        "SELECT version FROM console_schema WHERE id=1",
      )?.version !== 1
    )
      throw new ExpectedError("Unsupported Console schema");
    const required = [
      "table:console_schema",
      "table:console_users",
      "table:console_sessions",
      "table:console_attempts",
      "table:console_audit",
      "table:console_service_metadata",
      "index:console_sessions_expiry",
      "index:console_sessions_user",
    ];
    if (required.every((name) => objects.has(name))) {
      sessionDevice(store);
      return attemptHold(store);
    }
  }
  // Installations created before sessions stopped recording a "recent" time
  // keep that unused, defaulted column; nothing reads or writes it.
  // Only actual schema growth requires admission. A complete existing installation
  // must still serve authentication and recovery while optional growth is paused.
  store.ensureStorage(true, 131072);
  store.transaction(() =>
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS console_schema (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
    INSERT OR IGNORE INTO console_schema VALUES(1,1);
    CREATE TABLE IF NOT EXISTS console_users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('Owner','Admin','Viewer')),
      scopes TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      auth_version INTEGER NOT NULL DEFAULT 1, must_change INTEGER NOT NULL DEFAULT 0,
      totp TEXT, recovery TEXT NOT NULL DEFAULT '[]', last_step INTEGER NOT NULL DEFAULT -1,
      created INTEGER NOT NULL, changed INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS console_sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES console_users(id) ON DELETE CASCADE,
      auth_version INTEGER NOT NULL, csrf TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL, touched INTEGER NOT NULL, expires INTEGER NOT NULL,
      enrollment TEXT, device INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS console_sessions_expiry ON console_sessions(expires);
    CREATE INDEX IF NOT EXISTS console_sessions_user ON console_sessions(user_id);
    CREATE TABLE IF NOT EXISTS console_attempts (
      key TEXT PRIMARY KEY, window INTEGER NOT NULL, failures INTEGER NOT NULL,
      hold INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS console_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, target TEXT NOT NULL, details TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS console_service_metadata (
      app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL,
      description TEXT NOT NULL, revision INTEGER NOT NULL, changed INTEGER NOT NULL,
      PRIMARY KEY(app,environment,service),
      FOREIGN KEY(app,environment,service) REFERENCES services(app,environment,id)
    );
  `),
  );
  if (
    store.one<{ version: number }>(
      "SELECT version FROM console_schema WHERE id=1",
    )?.version !== 1
  )
    throw new ExpectedError("Unsupported Console schema");
  sessionDevice(store);
  attemptHold(store);
}
// Session tables from before pending sessions were kept apart by device kind
// gain that column (defaulted, so no rows are rewritten; login needs it).
function sessionDevice(store: Store) {
  if (
    !store
      .all<{ name: string }>("PRAGMA table_info(console_sessions)")
      .some((column) => column.name === "device")
  )
    store.run(
      "ALTER TABLE console_sessions ADD COLUMN device INTEGER NOT NULL DEFAULT 0",
    );
}
// Runs after the schema block on every start, so the attempt table has its
// `hold` column before anything indexes it. Attempt tables from before
// eviction knew which rows hold someone back gain that column (adding a
// defaulted column rewrites no rows; login needs it). The indexes only keep
// expiry and eviction from scanning the table, which is bounded, so they are
// optional growth: if building one fails, sign-in still works without it and
// the next start tries again.
function attemptHold(store: Store) {
  if (
    !store
      .all<{ name: string }>("PRAGMA table_info(console_attempts)")
      .some((column) => column.name === "hold")
  )
    store.run(
      "ALTER TABLE console_attempts ADD COLUMN hold INTEGER NOT NULL DEFAULT 0",
    );
  for (const column of ["window", "hold"])
    try {
      store.db.exec(
        `CREATE INDEX IF NOT EXISTS console_attempts_${column} ON console_attempts(${column})`,
      );
    } catch {
      /* Optional; see above. */
    }
}
export function audit(
  store: Store,
  actor: string,
  action: string,
  target: string,
  details: Record<string, unknown> = {},
) {
  store.run(
    "INSERT INTO console_audit(at,actor,action,target,details) VALUES(?,?,?,?,?)",
    Date.now(),
    actor,
    action,
    target,
    JSON.stringify(details),
  );
}
