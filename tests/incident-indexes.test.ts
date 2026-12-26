import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.js";
import { startAlerts } from "../src/alerts.js";

// Issue #57: incident retention cascades into incident_events and, through
// alerts, alert_attempts; the incident detail reads the timeline by incident;
// every tick of the alert sender walks the pending alerts and counts the last
// minute's attempts per app. Without the indexes of schema 1 and 12 each of
// these scans a whole table.
const statements = {
  retention:
    "DELETE FROM incidents WHERE rowid IN (SELECT rowid FROM incidents WHERE app=? AND environment=? AND resolved<? LIMIT ?)",
  alertCascade: "DELETE FROM alerts WHERE id=?",
  timeline:
    "SELECT at,code,actor,reason FROM incident_events WHERE incident=? ORDER BY id DESC LIMIT 100",
};

test("incident retention, timeline and alert queue use indexes, not scans (#57)", (t) => {
  const f = fixture({
    HM_ALERT_URL: "http://127.0.0.1:9",
    HM_ALERT_IPS: "127.0.0.1",
    HM_ALERT_TOKEN: "t".repeat(64),
    HM_ALERT_ALLOW_LOOPBACK: "1",
  });
  try {
    // The sender's own statements, as one tick runs them on an empty queue.
    const queue: [string, ...unknown[]][] = [];
    for (const method of ["all", "run"] as const)
      t.mock.method(f.store, method, (...args: [string]) => {
        queue.push(args);
        return f.store.db.prepare(args[0])[method](...args.slice(1));
      });
    startAlerts(f.store)();
    t.mock.restoreAll();
    assert.equal(queue.length, 3);
    const plan = (sql: string, ...params: unknown[]) =>
      f.store.db
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all(...params)
        .map((row) => (row as { detail: string }).detail);
    const plans: Record<string, string[]> = {
      retention: plan(statements.retention, "restaurant", "test", 1, 500),
      alertCascade: plan(statements.alertCascade, 1),
      timeline: plan(statements.timeline, 1),
      ...Object.fromEntries(
        queue.map((args, index) => [`alertQueue${index}`, plan(...args)]),
      ),
    };
    for (const [name, lines] of Object.entries(plans))
      for (const line of lines)
        // The settings hold one row per environment.
        assert.doesNotMatch(
          line,
          /^SCAN (?!settings$)|USE TEMP B-TREE FOR ORDER BY/,
          `${name}: ${lines.join(" | ")}`,
        );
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
    for (const index of [0, 1, 2])
      assert.match(plans[`alertQueue${index}`].join(" | "), /INDEX alert_due \(delivered=\? AND due<\?\)/);
    assert.match(plans.alertQueue2.join(" | "), /SEARCH x USING (COVERING )?INDEX alert_attempts_at/);
    // A recovery looks up the earlier alerts of its own incident; walking the
    // pending alerts for each one takes quadratic time in the queue.
    for (const index of [1, 2])
      assert.match(plans[`alertQueue${index}`].join(" | "), /SEARCH e USING INDEX sqlite_autoindex_alerts_1 \(incident=\?\)/);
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
