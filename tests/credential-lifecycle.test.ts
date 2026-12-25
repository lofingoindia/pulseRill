import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { fixture, metricBatch } from "./fixture.js";
import { Store } from "../src/store.js";
import { changeCredential, credentialMetadata } from "../src/management.js";
import { createMonitor } from "../src/server.js";
import { actorSignature } from "../src/actor.js";
import { migrations } from "../src/migrations.js";
import {
  revertSchema12,
  revertSchema13,
  revertSchema14,
  revertSchema15,
  revertSchema16,
  revertSchema17,
  revertSchema18,
  revertSchema19,
} from "./schema-history.js";

test("immutable legacy credential audits remain readable beside the new response fields", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const original = credentialMetadata(f.store, f.scope).credentials[0];
    const { disabledAt, hiddenAt, eligible, ...legacy } = original;
    void disabledAt;
    void hiddenAt;
    void eligible;
    f.store.run(
      "INSERT INTO audit(app,environment,at,actor,reason,before,after,revision,kind) VALUES(?,?,?,?,?,?,?,?,?)",
      f.scope.app,
      f.scope.environment,
      Date.now(),
      "legacy",
      "Historical immutable credential issue",
      "null",
      JSON.stringify({ credential: legacy, previous: null }),
      1,
      "credential",
    );
    mutate(f, admin(f), f.ingest.id, "disable", 1);
    const response = await monitor.app.inject({
      method: "GET",
      url: `/v1/settings/audit?app=restaurant&environment=test&from=${Date.now() - 10000}&to=${Date.now()}`,
      headers: { authorization: "Bearer " + f.read.token },
    });
    assert.equal(response.statusCode, 200, response.body);
    const rows = response.json<{
      data: {
        actor: string;
        after: { credential: typeof original; action?: string };
      }[];
    }>().data;
    assert.equal(rows.length, 2);
    assert.equal(
      rows.find((row) => row.actor === "legacy")!.after.credential.id,
      original.id,
    );
    assert.equal(
      rows.find((row) => row.actor === "operator")!.after.action,
      "disable",
    );
    assert(
      rows.find((row) => row.actor === "operator")!.after.credential.disabledAt,
    );
    assert(!response.body.includes(f.ingest.token));
  } finally {
    await monitor.close();
    f.destroy();
  }
});

function admin(f: ReturnType<typeof fixture>) {
  return f.store.authenticate(
    "Bearer " +
      f.store.issue({
        role: "admin",
        owner: "operator",
        scopes: [f.scope],
        provisioning: true,
      }).token,
  );
}
function mutate(
  f: ReturnType<typeof fixture>,
  credential: ReturnType<typeof admin>,
  id: string,
  action: "disable" | "enable" | "hide" | "revoke",
  revision: number,
  now = Date.now(),
  scope = f.scope,
) {
  return changeCredential(
    f.store,
    credential,
    {
      ...scope,
      action,
      id,
      revision,
      reason: "Reviewed individual credential lifecycle",
    },
    { actor: "operator", nonce: randomBytes(16).toString("hex") },
    now,
  );
}
const code = (value: string) => (error: unknown) =>
  Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === value,
  );

test("individual disable rejects fresh and cached credentials, preserves another key and respects source suspension", () => {
  const f = fixture();
  try {
    const operator = admin(f),
      second = f.store.issue({
        role: "ingest",
        scopes: [f.scope],
        service: "api",
        owner: "second",
      });
    f.store.ingestMetrics(metricBatch(), f.credential);
    const receiptCount = f.store.one<{ n: number }>(
      "SELECT COUNT(*) n FROM receipts",
    )!.n;
    const disabled = mutate(f, operator, f.ingest.id, "disable", 1);
    assert.equal(disabled.credential.active, false);
    assert.equal(disabled.credential.eligible, true);
    assert(disabled.credential.disabledAt);
    assert(!("token" in disabled));
    assert.throws(
      () => f.store.authenticate("Bearer " + f.ingest.token),
      code("unauthorized"),
    );
    assert.throws(
      () => f.store.ingestMetrics(metricBatch(), f.credential),
      code("unauthorized"),
    );
    f.store.ingestMetrics(
      metricBatch(),
      f.store.authenticate("Bearer " + second.token),
    );
    f.store.run(
      "UPDATE services SET policy=? WHERE id='api'",
      JSON.stringify({ enabled: false }),
    );
    const enabled = mutate(f, operator, f.ingest.id, "enable", 2);
    assert.equal(enabled.credential.disabledAt, null);
    assert.equal(enabled.credential.id, f.ingest.id);
    assert.throws(
      () =>
        f.store.ingestMetrics(
          metricBatch(),
          f.store.authenticate("Bearer " + f.ingest.token),
        ),
      code("source_disabled"),
    );
    f.store.run("UPDATE services SET policy='{}' WHERE id='api'");
    f.store.ingestMetrics(metricBatch(), f.credential);
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) n FROM receipts")!.n,
      receiptCount + 2,
    );
    assert.equal(
      f.store.one<{ n: number }>(
        "SELECT COUNT(*) n FROM audit WHERE kind='credential'",
      )!.n,
      2,
    );
  } finally {
    f.destroy();
  }
});

test("revoked and expired keys cannot be restored; audited tombstones preserve telemetry and identifiers", () => {
  const f = fixture();
  try {
    const operator = admin(f);
    f.store.ingestMetrics(metricBatch(), f.credential);
    assert.throws(
      () => mutate(f, operator, f.ingest.id, "hide", 1),
      code("credential_not_obsolete"),
    );
    mutate(f, operator, f.ingest.id, "revoke", 1);
    for (const action of ["enable", "disable"] as const)
      assert.throws(
        () => mutate(f, operator, f.ingest.id, action, 2),
        code("credential_inactive"),
      );
    const hidden = mutate(f, operator, f.ingest.id, "hide", 2);
    assert(hidden.credential.hiddenAt);
    assert.equal(credentialMetadata(f.store, f.scope).credentials.length, 0);
    assert(
      f.store.one(
        "SELECT id,verifier FROM credentials WHERE id=?",
        f.ingest.id,
      ),
    );
    assert(f.store.one("SELECT * FROM receipts"));
    assert(f.store.one("SELECT * FROM rollups"));
    assert.throws(
      () => mutate(f, operator, f.ingest.id, "enable", 3),
      code("credential_not_found"),
    );
    const expired = f.store.issue({
      role: "ingest",
      scopes: [f.scope],
      service: "api",
      owner: "expired",
    });
    f.store.run(
      "UPDATE credentials SET expires_at=? WHERE id=?",
      Date.now() - 1,
      expired.id,
    );
    assert.throws(
      () => mutate(f, operator, expired.id, "enable", 1),
      code("credential_inactive"),
    );
    assert.throws(
      () => f.store.authenticate("Bearer " + expired.token),
      code("unauthorized"),
    );
    mutate(f, operator, expired.id, "hide", 1);
    const audits = JSON.stringify(
      f.store.all("SELECT before,after FROM audit"),
    );
    assert(!audits.includes(f.ingest.token));
    assert(!audits.includes(expired.token));
    assert(audits.includes("hide"));
  } finally {
    f.destroy();
  }
});

test("new lifecycle actions reject foreign, non-ingest and installation-authority targets", () => {
  const f = fixture();
  try {
    const operator = admin(f);
    const installation = f.store.issue({
      role: "admin",
      owner: "installed",
      scopes: [f.scope],
      provisioning: true,
      authority: "installation",
    });
    for (const action of ["disable", "enable", "hide"] as const) {
      assert.throws(
        () => mutate(f, operator, f.read.id, action, 1),
        code("credential_not_found"),
      );
      assert.throws(
        () => mutate(f, operator, installation.id, action, 1),
        code("credential_not_found"),
      );
      assert.throws(
        () =>
          mutate(
            f,
            f.store.authenticate("Bearer " + installation.token),
            f.ingest.id,
            action,
            1,
            Date.now(),
            { app: "foreign", environment: "test" },
          ),
        code("credential_not_found"),
      );
    }
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) n FROM audit")!.n,
      0,
    );
    assert(f.store.authenticate("Bearer " + f.ingest.token));
  } finally {
    f.destroy();
  }
});

test("optimistic revision and replay conflicts roll back credential mutations", () => {
  const f = fixture();
  try {
    const operator = admin(f);
    const actor = { actor: "operator", nonce: randomBytes(16).toString("hex") };
    const body = {
      ...f.scope,
      action: "disable",
      id: f.ingest.id,
      revision: 1,
      reason: "Reviewed credential concurrency guard",
    };
    changeCredential(f.store, operator, body, actor);
    assert.throws(
      () =>
        changeCredential(f.store, operator, body, { ...actor, nonce: "fresh" }),
      code("revision_conflict"),
    );
    assert.throws(
      () =>
        changeCredential(
          f.store,
          operator,
          { ...body, action: "enable", revision: 2 },
          actor,
        ),
      code("assertion_replayed"),
    );
    assert.throws(
      () => mutate(f, operator, f.ingest.id, "disable", 2),
      code("credential_state_conflict"),
    );
    assert.throws(
      () => f.store.authenticate("Bearer " + f.ingest.token),
      code("unauthorized"),
    );
    assert.equal(
      credentialMetadata(f.store, f.scope).credentials[0].revision,
      2,
    );
    assert.equal(
      f.store.one<{ n: number }>("SELECT COUNT(*) n FROM audit")!.n,
      1,
    );
  } finally {
    f.destroy();
  }
});

test("disabled eligible keys still consume admission slots", () => {
  const f = fixture();
  try {
    const operator = admin(f);
    mutate(f, operator, f.ingest.id, "disable", 1);
    for (let index = 0; index < 3; index++)
      f.store.issue({
        role: "ingest",
        scopes: [f.scope],
        service: "api",
        owner: "another",
      });
    assert.throws(
      () =>
        changeCredential(
          f.store,
          operator,
          {
            ...f.scope,
            action: "issue",
            service: "api",
            owner: "extra",
            revision: f.store.sourcePolicy({ ...f.scope, service: "api" })
              .revision,
            reason: "Reviewed source admission limit",
          },
          { actor: "operator", nonce: randomBytes(16).toString("hex") },
        ),
      code("source_credential_limit"),
    );
  } finally {
    f.destroy();
  }
});

test("version-nine installation migrates additively and disabled state survives restart", () => {
  const f = fixture();
  const filename = f.store.filename;
  f.store.ingestMetrics(metricBatch(), f.credential);
  f.store.close();
  const old = new Database(filename);
  // Undo schemas 13 to 10 to recreate a version-nine database.
  old.exec(revertSchema19 + revertSchema18 + revertSchema17 + revertSchema16 + revertSchema15 + revertSchema14 + revertSchema13 + revertSchema12);
  old.exec(
    "DROP INDEX events_measured; ALTER TABLE credentials DROP COLUMN disabled_at; ALTER TABLE credentials DROP COLUMN hidden_at;",
  );
  old.pragma("user_version = 9");
  old.close();
  let store = new Store(f.config);
  try {
    assert.equal(
      store.db.pragma("user_version", { simple: true }),
      migrations.at(-1)!.version,
    );
    assert(store.authenticate("Bearer " + f.ingest.token));
    const issuedAdmin = store.issue({
      role: "admin",
      owner: "operator",
      scopes: [f.scope],
      provisioning: true,
    });
    changeCredential(
      store,
      store.authenticate("Bearer " + issuedAdmin.token),
      {
        ...f.scope,
        action: "disable",
        id: f.ingest.id,
        revision: 1,
        reason: "Reviewed persistent credential suspension",
      },
      { actor: "operator", nonce: randomBytes(16).toString("hex") },
    );
    store.close();
    store = new Store(f.config);
    assert.throws(
      () => store.authenticate("Bearer " + f.ingest.token),
      code("unauthorized"),
    );
    assert.equal(store.db.pragma("quick_check", { simple: true }), "ok");
    assert(store.one("SELECT * FROM receipts"));
    assert(store.one("SELECT * FROM rollups"));
    assert.equal(
      store.one<{ n: number }>("SELECT COUNT(*) n FROM audit")!.n,
      1,
    );
  } finally {
    store.close();
    f.destroy();
  }
});

test("collector HTTP lifecycle requires signed actor and immediately governs actual ingestion", async () => {
  const f = fixture();
  const monitor = await createMonitor({
    config: f.config,
    store: f.store,
    timers: false,
    logger: false,
  });
  try {
    const operator = f.store.issue({
      role: "admin",
      scopes: [f.scope],
      owner: "operator",
      provisioning: true,
    });
    const body = {
      ...f.scope,
      action: "disable",
      id: f.ingest.id,
      revision: 1,
      reason: "Reviewed signed credential suspension",
    };
    const path = "/v1/credentials";
    const headers = { authorization: "Bearer " + operator.token };
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: path,
          headers,
          payload: body,
        })
      ).statusCode,
      403,
    );
    const actor = {
      actor: "trusted",
      timestamp: Date.now(),
      nonce: randomBytes(16).toString("hex"),
    };
    const signed = {
      ...headers,
      "x-monitor-actor": actor.actor,
      "x-monitor-time": String(actor.timestamp),
      "x-monitor-nonce": actor.nonce,
      "x-monitor-signature": actorSignature(
        f.config.actorKey!,
        operator.id,
        "POST",
        path,
        body,
        actor,
      ),
    };
    const result = await monitor.app.inject({
      method: "POST",
      url: path,
      headers: signed,
      payload: body,
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(
      (
        await monitor.app.inject({
          method: "POST",
          url: path,
          headers: signed,
          payload: body,
        })
      ).statusCode,
      409,
    );
    const ingest = await monitor.app.inject({
      method: "POST",
      url: "/v1/ingest/metrics",
      headers: { authorization: "Bearer " + f.ingest.token },
      payload: metricBatch(),
    });
    assert.equal(ingest.statusCode, 401);
  } finally {
    await monitor.close();
    f.destroy();
  }
});
