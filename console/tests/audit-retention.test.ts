import { test } from "node:test";
import assert from "node:assert/strict";
import { harness } from "./harness.js";

test("Console forensic expiry cycles past recent primary-key pages and deletes only records older than a year", async (t) => {
  const h = await harness(t),
    now = Date.now(),
    cutoff = now - 365 * 86400000;
  const ownerBefore = h.store.one(
    "SELECT * FROM console_users WHERE username='owner'",
  );
  h.store.transaction(() => {
    for (let index = 0; index < 600; index++)
      h.store.run(
        "INSERT INTO console_audit(at,actor,action,target,details) VALUES(?,'operator','retention-test','recent','{}')",
        now - 86400000,
      );
    // Old timestamps after newer IDs also cover wall-clock rollback/import order.
    for (let index = 0; index < 600; index++)
      h.store.run(
        "INSERT INTO console_audit(at,actor,action,target,details) VALUES(?,'operator','retention-test','expired','{}')",
        cutoff - 1,
      );
    h.store.run(
      "INSERT INTO console_audit(at,actor,action,target,details) VALUES(?,'operator','retention-test','boundary','{}')",
      cutoff,
    );
  });
  for (let pass = 0; pass < 20; pass++) {
    const report = h.store.cleanup(now);
    assert.ok(report.deletedRows <= 500);
  }
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM console_audit WHERE target='expired'",
    )!.n,
    0,
  );
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM console_audit WHERE target='recent'",
    )!.n,
    600,
  );
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM console_audit WHERE target='boundary'",
    )!.n,
    1,
  );
  assert.deepEqual(
    h.store.one("SELECT * FROM console_users WHERE username='owner'"),
    ownerBefore,
  );
  assert.equal(h.store.db.pragma("quick_check", { simple: true }), "ok");
});

test("storage pressure cannot erase recent Console forensic evidence", async (t) => {
  const h = await harness(t),
    now = Date.now();
  h.store.run(
    "INSERT INTO console_audit(at,actor,action,target,details) VALUES(?,'operator','retention-test','recent','{}')",
    now,
  );
  const storage = h.store.storage.bind(h.store);
  t.mock.method(h.store, "storage", () => ({
    ...storage(),
    pressure: "soft" as const,
  }));
  for (let pass = 0; pass < 5; pass++) h.store.cleanup(now);
  assert.equal(
    h.store.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM console_audit WHERE target='recent'",
    )!.n,
    1,
  );
});
