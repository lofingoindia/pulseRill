import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.js";

// Issue #57: incident retention cascades into incident_events and, through
// alerts, alert_attempts; the incident detail reads the timeline by incident;
// the alert sender counts the last minute's attempts per app. Without the
// schema-12 indexes each of these scans a whole table.
const statements = {
  retention:
    "DELETE FROM incidents WHERE rowid IN (SELECT rowid FROM incidents WHERE app=? AND environment=? AND resolved<? LIMIT ?)",
  alertCascade: "DELETE FROM alerts WHERE id=?",
  timeline:
    "SELECT at,code,actor,reason FROM incident_events WHERE incident=? ORDER BY id DESC LIMIT 100",
  alertRate:
    "SELECT COUNT(*) AS count FROM alert_attempts x JOIN alerts a ON a.id=x.alert JOIN incidents i ON i.id=a.incident WHERE +i.app=? AND x.at>?",
};

test("incident retention, timeline and alert rate check use indexes, not scans (#57)", () => {
  const f = fixture();
  try {
    const plan = (sql: string, ...params: unknown[]) =>
      f.store.db
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all(...params)
        .map((row) => (row as { detail: string }).detail);
    const plans = {
      retention: plan(statements.retention, "restaurant", "test", 1, 500),
      alertCascade: plan(statements.alertCascade, 1),
      timeline: plan(statements.timeline, 1),
      alertRate: plan(statements.alertRate, "restaurant", 1),
    };
    for (const [name, lines] of Object.entries(plans))
      for (const line of lines)
        assert.doesNotMatch(line, /^SCAN /, `${name}: ${lines.join(" | ")}`);
    assert.ok(plans.retention.some((line) => line.includes("incidents_expiry")));
    assert.ok(
      plans.retention.some((line) => line.includes("incident_events_incident")),
    );
    assert.ok(
      plans.alertCascade.some((line) => line.includes("alert_attempts_alert")),
    );
    assert.ok(
      plans.timeline.some((line) => line.includes("incident_events_incident")),
    );
    assert.ok(plans.alertRate[0].includes("alert_attempts_at"), plans.alertRate.join(" | "));
  } finally {
    f.destroy();
  }
});

test("incident retention still deletes events, alerts and attempts with the incident (#57)", () => {
  const f = fixture();
  try {
    const db = f.store.db;
    const incident = (resolved: number) =>
      Number(
        db
          .prepare(
            "INSERT INTO incidents(app,environment,service,status,reason,opened,updated,resolved) VALUES('restaurant','test','api','down','x',?,?,?)",
          )
          .run(resolved, resolved, resolved).lastInsertRowid,
      );
    const expired = incident(1000),
      kept = incident(5000);
    for (const id of [expired, kept]) {
      db.prepare(
        "INSERT INTO incident_events(incident,at,code) VALUES(?,1,'opened')",
      ).run(id);
      const alert = db
        .prepare("INSERT INTO alerts(incident,event,due) VALUES(?,'opened',0)")
        .run(id).lastInsertRowid;
      db.prepare(
        "INSERT INTO alert_attempts(alert,at,outcome) VALUES(?,1,'ok')",
      ).run(alert);
    }
    assert.equal(
      db.prepare(statements.retention).run("restaurant", "test", 2000, 500)
        .changes,
      1,
    );
    const count = (table: string) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number })
        .n;
    assert.equal(count("incident_events"), 1);
    assert.equal(count("alerts"), 1);
    assert.equal(count("alert_attempts"), 1);
    assert.deepEqual(
      db.prepare(statements.timeline).all(kept).length,
      1,
    );
  } finally {
    f.destroy();
  }
});
