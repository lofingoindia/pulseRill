import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.js";
import { createMonitor } from "../src/server.js";

test("public source events expose bounded codes, preserve tied measured-time pagination and enforce scope, time and filters", async () => {
  const f = fixture();
  let monitor: Awaited<ReturnType<typeof createMonitor>> | undefined;
  try {
    const at = Date.now() - 10,
      boot = randomUUID();
    for (let sequence = 1; sequence <= 3; sequence++)
      f.store.ingestEvents(
        {
          version: 1,
          ...f.scope,
          service: "api",
          instance: "node-1",
          boot,
          sequence,
          start: at,
          end: at,
          events: Array.from({ length: 20 }, (_, index) => ({
            code: index % 2 ? "timeout" : "recovered",
            severity: index % 2 ? "warning" : "info",
            ...(index % 2 ? { durationMs: 25 } : {}),
          })),
        },
        f.credential,
      );
    const scope = { app: "hotel", environment: "test" };
    f.store.register({
      ...f.store.service({ ...f.scope, service: "api" })!,
      ...scope,
    });
    const issued = f.store.issue({
      role: "ingest",
      owner: "event-test",
      scopes: [scope],
      service: "api",
    });
    f.store.ingestEvents(
      {
        version: 1,
        ...scope,
        service: "api",
        instance: "node-1",
        boot: randomUUID(),
        sequence: 1,
        start: at,
        end: at,
        events: [{ code: "timeout", severity: "critical" }],
      },
      f.store.authenticate("Bearer " + issued.token),
    );
    monitor = await createMonitor({
      store: f.store,
      config: f.config,
      timers: false,
      logger: false,
    });
    const read = (extra: Record<string, string> = {}) =>
      monitor!.app.inject({
        url:
          "/v1/events?" +
          new URLSearchParams({
            ...f.scope,
            from: String(at - 1),
            to: String(at + 1),
            limit: "17",
            ...extra,
          }),
        headers: { authorization: "Bearer " + f.read.token },
      });
    let cursor: string | undefined;
    const ids: number[] = [];
    do {
      const response = await read(cursor ? { cursor } : {});
      assert.equal(response.statusCode, 200, response.body);
      assert.ok(response.json().data.length <= 17);
      for (const event of response.json().data) {
        assert.equal(event.app, f.scope.app);
        assert.equal(event.measured, at);
        assert.deepEqual(Object.keys(event).sort(), [
          "app",
          "code",
          "duration",
          "environment",
          "id",
          "measured",
          "received",
          "service",
          "severity",
        ]);
        ids.push(event.id);
      }
      cursor = response.json().nextCursor ?? undefined;
    } while (cursor);
    assert.equal(ids.length, 60);
    assert.equal(new Set(ids).size, 60);
    const filtered = await read({
      event: "timeout",
      severity: "warning",
      limit: "100",
    });
    assert.equal(filtered.statusCode, 200);
    assert.equal(filtered.json().data.length, 30);
    assert.ok(
      filtered
        .json()
        .data.every((event: { duration: number }) => event.duration === 25),
    );
    assert.equal((await read({ app: "hotel" })).statusCode, 403);
    assert.equal(
      (await read({ from: String(at + 1), to: String(at + 2) })).json().data
        .length,
      0,
    );
    assert.equal((await read({ severity: "arbitrary" })).statusCode, 400);
    assert.equal(
      (await read({ cursor: "9999999999999999:9999999999999999" })).statusCode,
      422,
    );
    assert.ok(monitor.openapi().paths["/v1/events"]);
    const plan = f.store.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT id FROM events WHERE app=? AND environment=? AND measured>=? AND measured<? ORDER BY measured DESC,id DESC LIMIT 51",
      f.scope.app,
      f.scope.environment,
      at - 1,
      at + 1,
    );
    assert.ok(plan.some((row) => row.detail.includes("events_measured")));
  } finally {
    await monitor?.close();
    f.destroy();
  }
});
