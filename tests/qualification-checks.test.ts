import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { fixtureDirectory } from "./owned-directory.js";
import { collectQualificationChecks } from "../scripts/qualification-checks.mjs";

test("a real final count mismatch retains later database, HTTP and backup evidence and still fails", async (t) => {
  const allocation = fixtureDirectory("pulserill-final-checks-");
  let openedDb: DatabaseSync | undefined;
  let openedServer: ReturnType<typeof createServer> | undefined;
  t.after(async () => {
    try {
      openedServer?.closeAllConnections();
      if (openedServer?.listening)
        await new Promise<void>((done) => openedServer!.close(() => done()));
    } finally {
      try {
        openedDb?.close();
      } finally {
        allocation.cleanup();
      }
    }
  });
  const db = (openedDb = new DatabaseSync(
    join(allocation.directory, "business.sqlite"),
  ));
  db.exec(
    "CREATE TABLE completed_work(id INTEGER PRIMARY KEY); INSERT INTO completed_work VALUES(1),(2)",
  );
  const calls: string[] = [];
  const server = (openedServer = createServer((request, response) => {
    calls.push(request.url!);
    response.writeHead(request.url === "/scope" ? 403 : 200, {
      "Content-Type": "application/json",
    });
    response.end(JSON.stringify({ count: 2 }));
  }).listen(0, "127.0.0.1"));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const recorded: string[] = [];
  const results = await collectQualificationChecks(
    [
      {
        name: "restaurant.business-history",
        run: () =>
          assert.equal(
            db.prepare("SELECT count(*) AS count FROM completed_work").get()!
              .count,
            1,
          ),
      },
      {
        name: "hotel.business-history",
        run: () =>
          assert.equal(
            db.prepare("PRAGMA quick_check").get()!.quick_check,
            "ok",
          ),
      },
      {
        name: "restaurant.history",
        run: async () =>
          assert.equal(
            (await (await fetch(endpoint + "/history")).json()).count,
            2,
          ),
      },
      {
        name: "restaurant.cross-scope",
        run: async () =>
          assert.equal((await fetch(endpoint + "/scope")).status, 403),
      },
      {
        name: "backup.integrity",
        run: () => {
          const path = join(allocation.directory, "backup.sqlite");
          db.prepare("VACUUM INTO ?").run(path);
          const backup = new DatabaseSync(path, { readOnly: true });
          try {
            assert.equal(
              backup.prepare("PRAGMA integrity_check").get()!.integrity_check,
              "ok",
            );
            assert.equal(
              backup
                .prepare("SELECT count(*) AS count FROM completed_work")
                .get()!.count,
              2,
            );
          } finally {
            backup.close();
          }
        },
      },
      { name: "gate.maintenance-timing", run: () => assert.equal(false, true) },
    ],
    (result) => {
      recorded.push(result.name);
    },
  );
  assert.deepEqual(
    results.map((r) => r.passed),
    [false, true, true, true, true, false],
  );
  assert.deepEqual(results[0].failure, {
    code: "ERR_ASSERTION",
    actual: 2,
    expected: 1,
  });
  assert.deepEqual(calls, ["/history", "/scope"]);
  assert.equal(recorded.length, 6);
  assert.throws(() => assert.ok(results.every((r) => r.passed)));
});

test("final evidence redacts arbitrary error bodies and stops on evidence-write failure", async () => {
  const sensitive = "private-token-must-not-be-recorded";
  const results = await collectQualificationChecks([
    {
      name: "history.failed",
      run: () => {
        throw Object.assign(Error(sensitive), {
          actual: { token: sensitive },
          expected: sensitive,
          code: sensitive,
        });
      },
    },
  ]);
  assert.equal(JSON.stringify(results).includes(sensitive), false);
  assert.deepEqual(results, [
    { name: "history.failed", passed: false, failure: { code: "Error" } },
  ]);
  let later = false;
  await assert.rejects(
    collectQualificationChecks(
      [
        { name: "first", run: () => {} },
        {
          name: "later",
          run: () => {
            later = true;
          },
        },
      ],
      () => {
        throw Error("write_failed");
      },
    ),
    /write_failed/,
  );
  assert.equal(later, false);
});

test("invalid or unbounded final-check sets fail before executing work", async () => {
  let executed = 0;
  const run = () => {
    executed++;
  };
  for (const checks of [
    [],
    Array.from({ length: 33 }, (_, i) => ({ name: "check." + i, run })),
    [
      { name: "same", run },
      { name: "same", run },
    ],
    [{ name: "https://unsafe", run }],
  ]) {
    await assert.rejects(collectQualificationChecks(checks));
  }
  assert.equal(executed, 0);
});
