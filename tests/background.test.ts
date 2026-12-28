import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fixture } from "./fixture.js";
import { startAlerts } from "../src/alerts.js";
import { createMonitor } from "../src/server.js";
import { startProbes } from "../src/probes.js";

/** A loopback HTTP server that answers with `status()` (and headers) and records each request. */
async function receiver(
  status: () => number | [number, Record<string, string>],
  record: (request: IncomingMessage, body: string) => void,
) {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (value) => (body += String(value)));
    request.on("end", () => {
      record(request, body);
      const [code, headers] = [status()].flat() as [number, Record<string, string>?];
      response.writeHead(code, headers).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    // A host name, as configured in production; the tests pin it to 127.0.0.1.
    url: `http://localhost:${(server.address() as { port: number }).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function until(condition: () => boolean) {
  const deadline = performance.now() + 10000;
  while (!condition()) {
    assert.ok(performance.now() < deadline, "the expected state was never reached");
    await pause(5);
  }
}

/**
 * Moves the mocked clock to each 15 s timer tick up to `seconds` after the
 * start, letting the work of one tick finish (`idle`) before the next.
 */
function schedule(t: TestContext, idle: () => boolean) {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: start });
  const settle = async () => {
    const deadline = performance.now() + 10000;
    do {
      assert.ok(performance.now() < deadline, "the background work never finished");
      // Also when nothing is due: work that wrongly started shows itself.
      await pause(5);
    } while (!idle());
  };
  return {
    at: () => (Date.now() - start) / 1000,
    settle,
    async until(seconds: number) {
      while ((Date.now() - start) / 1000 < seconds) {
        t.mock.timers.tick(15000);
        await settle();
      }
    },
  };
}

test("the storage-pressure webhook reports a change at most once a minute, repeats every 15 minutes, retries a refusal and reports recovery", async (t) => {
  let status = 503,
    runs = 0,
    expected = 1;
  const sent: unknown[] = [];
  const hook = await receiver(
    () => status,
    (request, body) => {
      assert.equal(request.headers.authorization, "Bearer " + "t".repeat(64));
      const { version, event, ...rest } = JSON.parse(body);
      assert.deepEqual([version, event], [1, "collector_storage"]);
      sent.push([clock.at(), rest.status, rest.reason]);
    },
  );
  const f = fixture({
    HM_ALERT_URL: hook.url,
    HM_ALERT_IPS: "127.0.0.1",
    HM_ALERT_TOKEN: "t".repeat(64),
    HM_ALERT_ALLOW_LOOPBACK: "1",
  });
  // A run ends by looking for due incident alerts; there are none.
  const { all } = f.store;
  t.mock.method(f.store, "all", (...args: Parameters<typeof all>) => {
    if (args[0].includes("FROM alerts a JOIN")) runs++;
    return all.apply(f.store, args);
  });
  const storage = f.store.storage();
  let pressure: typeof storage.pressure = "hard";
  t.mock.method(f.store, "storage", () => ({ ...storage, failure: null, pressure }));
  const clock = schedule(t, () => runs >= expected && ++expected > 0);
  let stop = () => {};
  try {
    stop = startAlerts(f.store);
    await clock.settle();
    status = 200;
    await clock.until(960); // refused at 0, accepted at 60, repeated at 960
    await clock.until(1845); // the next repeat is due at 1860
    await clock.until(1860);
    pressure = "soft";
    await clock.until(1905); // a change waits for its minute
    await clock.until(1920);
    pressure = "normal";
    await clock.until(4000); // one recovery, then silence
    assert.deepEqual(sent, [
      [0, "unavailable", "hard"],
      [60, "unavailable", "hard"],
      [960, "unavailable", "hard"],
      [1860, "unavailable", "hard"],
      [1920, "unavailable", "soft"],
      [1980, "recovered", "normal"],
    ]);
  } finally {
    stop();
    t.mock.timers.reset();
    await hook.close();
    f.destroy();
  }
});

/**
 * An alert queue with its receiver, on the mocked clock. `queue` stores an
 * incident with its undelivered alerts, `seconds` ago; `sent` lists what the
 * receiver got as [second, service, event].
 */
async function alertQueue(
  t: TestContext,
  answer: Parameters<typeof receiver>[0] = () => 200,
  env: NodeJS.ProcessEnv = {},
) {
  const bodies: Record<string, unknown>[] = [];
  const sent: [number, string, string][] = [];
  const hook = await receiver(
    answer,
    (_request, body) => {
      const { service, event } = JSON.parse(body);
      bodies.push(JSON.parse(body));
      sent.push([clock.at(), service, event]);
    },
  );
  const f = fixture({
    HM_ALERT_URL: hook.url,
    HM_ALERT_IPS: "127.0.0.1",
    HM_ALERT_TOKEN: "t".repeat(64),
    HM_ALERT_ALLOW_LOOPBACK: "1",
    ...env,
  });
  const open = () =>
    f.store.one<{ n: number }>(
      "SELECT (SELECT COALESCE(SUM(attempts),0) FROM alerts)-(SELECT COUNT(*) FROM alert_attempts) AS n",
    )!.n;
  let earlier = 0;
  // An attempt is counted before its request and recorded after it, so a run
  // is over when the two agree, but for the attempts queued as already made.
  const clock = schedule(t, () => open() === earlier);
  const start = Date.now();
  return {
    ...f,
    clock,
    sent,
    bodies,
    queue(
      service: string,
      alerts: Record<string, { ago: number; attempts?: number }>,
      incident: { app?: string; opened?: number; resolved?: number } = {},
    ) {
      const ago = (seconds?: number) => (seconds === undefined ? null : start - seconds * 1000);
      const first = Object.values(alerts)[0].ago;
      const id = Number(
        f.store.run(
          "INSERT INTO incidents(app,environment,service,status,reason,opened,updated,resolved) VALUES(?,'test',?,'Down','x',?,?,?)",
          incident.app ?? "restaurant",
          service,
          ago(incident.opened ?? first),
          ago(first),
          ago(incident.resolved),
        ).lastInsertRowid,
      );
      for (const [event, { ago: due, attempts = 0 }] of Object.entries(alerts)) {
        f.store.run(
          "INSERT INTO alerts(incident,event,due,attempts,outcome) VALUES(?,?,?,?,?)",
          id,
          event,
          ago(due),
          attempts,
          attempts ? "transport_failed" : null,
        );
        earlier += attempts;
      }
    },
    outcomes: () =>
      Object.fromEntries(
        f.store
          .all<{ name: string; outcome: string | null }>(
            "SELECT i.service||' '||a.event AS name,a.outcome FROM alerts a JOIN incidents i ON i.id=a.incident ORDER BY a.id",
          )
          .map(({ name, outcome }) => [name, outcome]),
      ),
    mute(alertsEnabled: boolean) {
      const { policy, revision } = f.store.policy(f.scope);
      f.store.changeSettings(
        f.scope,
        revision,
        { ...policy, alertsEnabled },
        "Reviewed alert delivery",
        "ops",
        "n".repeat(31) + revision,
      );
    },
    async close() {
      t.mock.timers.reset();
      await hook.close();
      f.destroy();
    },
  };
}

test("alerts of a scope with alerts turned off are finished as muted: they hold up no other app and are not sent once alerts are on again", async (t) => {
  const q = await alertQueue(t);
  let stop = () => {};
  try {
    q.queue("first", { opened: { ago: 60 } });
    q.queue("second", { opened: { ago: 50 } });
    // A retry that is not due yet is finished as well.
    q.queue("third", { opened: { ago: -600, attempts: 5 } });
    q.queue("web", { opened: { ago: 10 } }, { app: "shop" });
    q.mute(false);
    stop = startAlerts(q.store);
    await q.clock.settle();
    q.mute(true);
    await q.clock.until(900);
    assert.deepEqual(q.sent, [[0, "web", "opened"]]);
    assert.deepEqual(q.outcomes(), {
      "first opened": "muted",
      "second opened": "muted",
      "third opened": "muted",
      "web opened": "accepted",
    });
  } finally {
    stop();
    await q.close();
  }
});

test("an app at its cap of five alerts a minute holds up no other app, and the newest alert goes first", async (t) => {
  const q = await alertQueue(t);
  let stop = () => {};
  try {
    q.queue("older", { opened: { ago: 100 } }, { app: "shop" });
    for (let i = 9; i > 0; i--) q.queue(`s${i}`, { opened: { ago: i } });
    q.queue("newest", { opened: { ago: 0 } }, { app: "shop" });
    stop = startAlerts(q.store);
    await q.clock.settle();
    await q.clock.until(75);
    assert.deepEqual(
      q.sent.map(([at, service]) => [at, service]),
      [
        [0, "newest"],
        [0, "s1"],
        [15, "s2"],
        [15, "s3"],
        [30, "s4"],
        [30, "s5"],
        // Five in the last minute: the other app's alert goes instead.
        [45, "older"],
        [60, "s6"],
        [75, "s7"],
        [75, "s8"],
      ],
    );
  } finally {
    stop();
    await q.close();
  }
});

test("alerts of an incident that ended over a day ago expire, a current or recent one is still delivered, and a recovery follows its outage", async (t) => {
  const q = await alertQueue(t);
  const day = 86400;
  let stop = () => {};
  try {
    q.queue(
      "old",
      { opened: { ago: 3 * day }, resolved: { ago: day + 60 } },
      { resolved: day + 60 },
    );
    q.queue("ongoing", { opened: { ago: 3 * day } });
    // The receiver was away for hours, longer than eight attempts take.
    q.queue(
      "missed",
      { opened: { ago: -30, attempts: 9 }, resolved: { ago: 0, attempts: 8 } },
      { opened: 5 * 3600, resolved: 4 * 3600 },
    );
    // Its outage was never announced, so neither is the recovery.
    q.queue("unknown", { resolved: { ago: 20 } }, { resolved: 20 });
    stop = startAlerts(q.store);
    await q.clock.settle();
    await q.clock.until(45);
    assert.deepEqual(q.sent, [
      [0, "ongoing", "opened"],
      [30, "missed", "opened"],
      [30, "missed", "resolved"],
    ]);
    assert.deepEqual(q.outcomes(), {
      "old opened": "expired",
      "old resolved": "expired",
      "ongoing opened": "accepted",
      "missed opened": "accepted",
      "missed resolved": "accepted",
      "unknown resolved": "not_announced",
    });
  } finally {
    stop();
    await q.close();
  }
});

test("the JSON of an alert gains only the incident's address, when the Console has a public one", async (t) => {
  for (const [origin, url] of [
    [undefined, {}],
    ["http://localhost:4187", {}],
    ["https://monitor.example.com", { url: "https://monitor.example.com/incidents/1?app=restaurant&environment=test" }],
  ] as const) {
    const q = await alertQueue(t, undefined, { HM_CONSOLE_ORIGIN: origin });
    let stop = () => {};
    try {
      q.queue("api", { opened: { ago: 10 } });
      const { opened } = q.store.one<{ opened: number }>("SELECT opened FROM incidents")!;
      stop = startAlerts(q.store);
      await q.clock.settle();
      assert.deepEqual(q.bodies, [
        {
          version: 1,
          deliveryId: "incident-1-opened",
          event: "opened",
          application: "restaurant",
          environment: "test",
          service: "api",
          status: "Down",
          reason: "x",
          opened,
          resolved: null,
          ...url,
        },
      ]);
    } finally {
      stop();
      await q.close();
    }
  }
});

test("a receiver that answers 429 gets nothing more until its Retry-After is over, for an hour at most", async (t) => {
  let answer: [number, Record<string, string>] = [429, { "Retry-After": "600" }];
  const q = await alertQueue(t, () => answer);
  // The monotonic clock moves with the mocked one.
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + q.clock.at() * 1000);
  let stop = () => {};
  try {
    q.queue("first", { opened: { ago: 20 } });
    q.queue("second", { opened: { ago: 10 } }, { app: "shop" });
    stop = startAlerts(q.store);
    await q.clock.settle();
    assert.deepEqual(q.sent, [[0, "second", "opened"]]);
    answer = [429, { "Retry-After": "1000000" }];
    // Real time passes too, so the tick at 600 may already be past the limit.
    await q.clock.until(615);
    assert.equal(q.sent.length, 2);
    assert.ok(q.sent[1][0] >= 600, String(q.sent[1][0]));
    answer = [200, {}];
    await q.clock.until(3600);
    assert.equal(q.sent.length, 2);
    await q.clock.until(4230);
    assert.deepEqual(q.outcomes(), { "first opened": "accepted", "second opened": "accepted" });
    assert.equal(q.sent.length, 4);
  } finally {
    stop();
    await q.close();
  }
});

test("without a receiver the alerts of an ended incident are finished; one configured later hears only what is still open", async (t) => {
  const q = await alertQueue(t);
  const unconfigured: typeof q.store = Object.create(q.store, {
    config: { value: { ...q.config, alertUrl: undefined } },
  });
  let stop = () => {};
  try {
    q.queue("ended", { opened: { ago: 60 }, resolved: { ago: 30 } }, { resolved: 30 });
    q.queue("ongoing", { opened: { ago: 20 } });
    q.queue("ending", { opened: { ago: 10 } });
    stop = startAlerts(unconfigured);
    q.store.run("UPDATE incidents SET resolved=? WHERE service='ending'", Date.now());
    await q.clock.until(15);
    const outcomes = {
      "ended opened": "no_receiver",
      "ended resolved": "no_receiver",
      "ongoing opened": null as string | null,
      "ending opened": "no_receiver",
    };
    assert.deepEqual(q.outcomes(), outcomes);
    stop();
    stop = startAlerts(q.store);
    await q.clock.settle();
    assert.deepEqual(q.sent, [[15, "ongoing", "opened"]]);
    assert.deepEqual(q.outcomes(), { ...outcomes, "ongoing opened": "accepted" });
  } finally {
    stop();
    await q.close();
  }
});

/** A probes file for `api`, and the environment that points at it. */
function probes(
  f: ReturnType<typeof fixture>,
  spec: object | object[],
  env: NodeJS.ProcessEnv = {},
) {
  const file = join(f.directory, "probes.json");
  writeFileSync(
    file,
    JSON.stringify(
      [spec].flat().map((spec) => ({
        ...f.scope,
        service: "api",
        instance: "probe",
        addresses: ["127.0.0.1"],
        allowLoopback: true,
        credentialEnv: "PROBE_TOKEN",
        ...spec,
      })),
    ),
  );
  return { HM_PROBES_FILE: file, PROBE_TOKEN: f.ingest.token, ...env };
}

test("a probe records what its target answered as the source's heartbeat, at its interval or the policy's if longer", async (t) => {
  let status = 204,
    done = 0,
    expected = 1;
  const asked: number[] = [];
  const target = await receiver(
    () => status,
    (request) => {
      assert.equal(request.headers.authorization, "Bearer target-secret");
      asked.push(clock.at());
    },
  );
  const f = fixture({ HM_MIN_PROBE_SECONDS: "30" });
  const heartbeats: unknown[] = [];
  const { ingestHeartbeat, policy } = f.store;
  t.mock.method(f.store, "ingestHeartbeat", (...args: Parameters<typeof ingestHeartbeat>) => {
    done++;
    const result = ingestHeartbeat.apply(f.store, args);
    const { status, reason, instance, capabilities } = args[0] as {
      status: string;
      reason: string;
      instance: string;
      capabilities: { name: string; value: number; unit: string }[];
    };
    const [{ name, value, unit }] = capabilities;
    assert.ok(value > 0, String(value));
    heartbeats.push([clock.at(), instance, status, reason, name, unit]);
    return result;
  });
  let probeSeconds = 30;
  t.mock.method(f.store, "policy", (...args: Parameters<typeof policy>) => {
    const result = policy.apply(f.store, args);
    return { ...result, policy: { ...result.policy, probeSeconds } };
  });
  // Each probe ends in a heartbeat; `expected` is how many must have ended.
  const clock = schedule(t, () => done >= expected);
  /** Runs to `seconds`, where one more probe is due. */
  const next = async (seconds: number) => {
    expected = done + 1;
    await clock.until(seconds);
  };
  let stop = () => {};
  try {
    stop = startProbes(
      f.store,
      probes(
        f,
        { url: target.url, intervalSeconds: 45, targetTokenEnv: "TARGET_TOKEN" },
        { TARGET_TOKEN: "target-secret" },
      ),
    );
    await clock.settle();
    await clock.until(30); // not yet due
    await next(45);
    status = 500;
    expected = done;
    await clock.until(75);
    await next(90);
    probeSeconds = 120;
    expected = done;
    await clock.until(195);
    await target.close(); // nothing listens any more
    await next(210);
    const latency = ["probe_latency", "ms"];
    assert.deepEqual(asked, [0, 45, 90]);
    assert.deepEqual(heartbeats, [
      [0, "probe", "Healthy", "http_probe_succeeded", ...latency],
      [45, "probe", "Healthy", "http_probe_succeeded", ...latency],
      [90, "probe", "Down", "http_probe_failed", ...latency],
      [210, "probe", "Down", "probe_failed", ...latency],
    ]);
  } finally {
    stop();
    t.mock.timers.reset();
    await target.close();
    f.destroy();
  }
});

test("every configured probe runs at its interval, two at a time in order of waiting, and stopping drops the waiting ones", async (t) => {
  const count = 12;
  const asked: string[] = [];
  let answering = 0,
    most = 0,
    done = 0,
    expected = count,
    hold = false;
  const target = createServer((request, response) => {
    asked.push(request.url!);
    most = Math.max(most, ++answering);
    response.on("close", () => answering--);
    // Long enough that the later probes start well after the tick.
    if (!hold) setTimeout(() => response.writeHead(204).end(), 5);
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const f = fixture();
  t.mock.method(f.store, "ingestHeartbeat", () => {
    done++;
    // The clock moves on while the probes run, as it does in production.
    t.mock.timers.setTime(Date.now() + 1);
  });
  const clock = schedule(t, () => done >= expected);
  const start = Date.now();
  let ticks = 0;
  // Timers stay on their 15 s grid however late the probes of a tick start.
  const tick = () => t.mock.timers.tick(start + ++ticks * 15000 - Date.now());
  let stop = () => {};
  try {
    const { port } = target.address() as { port: number };
    stop = startProbes(
      f.store,
      probes(
        f,
        Array.from({ length: count }, (_, i) => ({
          instance: `probe-${i}`,
          url: `http://127.0.0.1:${port}/${i}`,
          intervalSeconds: 60,
        })),
      ),
    );
    await clock.settle();
    const round = () => asked.splice(0);
    const order = Array.from({ length: count }, (_, i) => `/${i}`);
    assert.deepEqual(round(), order);
    // Three more ticks bring no probe; the fourth brings every one again.
    while (ticks < 3) tick();
    await clock.settle();
    assert.deepEqual(round(), []);
    expected = 2 * count;
    tick();
    await clock.settle();
    assert.deepEqual(round(), order);
    assert.equal(most, 2);

    hold = true;
    while (ticks < 8) tick();
    await until(() => asked.length === 2);
    stop();
    await until(() => answering === 0);
    await pause(50);
    assert.equal(asked.length, 2);
    assert.equal(done, 2 * count);
  } finally {
    stop();
    t.mock.timers.reset();
    target.close();
    target.closeAllConnections();
    f.destroy();
  }
});

test("a probe keeps its interval after the clock was turned back", async (t) => {
  let wall = Date.now(),
    elapsed = 0,
    asked = 0,
    done = 0;
  const target = await receiver(() => 204, () => asked++);
  const f = fixture();
  t.mock.method(f.store, "ingestHeartbeat", () => done++);
  t.mock.method(Date, "now", () => wall);
  // The timers do not follow the clock, as in production.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const at: number[] = [];
  const run = async (seconds: number) => {
    for (const end = elapsed + seconds; elapsed < end; ) {
      elapsed += 15;
      wall += 15000;
      const before = done;
      t.mock.timers.tick(15000);
      // A probe that is due was started by the tick and ends in a heartbeat.
      await pause(20);
      await until(() => done === asked);
      if (done > before) at.push(elapsed);
    }
  };
  let stop = () => {};
  try {
    stop = startProbes(f.store, probes(f, { url: target.url, intervalSeconds: 60 }));
    await until(() => done === 1);
    await run(75);
    wall -= 3600000;
    await run(135);
    // The first tick after the step brings one, then every interval.
    assert.deepEqual(at, [60, 90, 150, 210]);
  } finally {
    stop();
    t.mock.timers.reset();
    await target.close();
    f.destroy();
  }
});

test("a probe refuses to start without a credential that owns its source, its target's token or a permitted interval", () => {
  const f = fixture({ HM_MIN_PROBE_SECONDS: "60" });
  try {
    f.store.register({
      ...f.scope,
      service: "worker",
      type: "worker",
      displayName: "Worker",
      metricNames: [],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const url = "http://127.0.0.1:9";
    const start = (spec: object, env?: NodeJS.ProcessEnv) => () =>
      startProbes(f.store, probes(f, { url, ...spec }, env))();
    assert.throws(start({ intervalSeconds: 59 }), /safety bound/);
    assert.throws(start({ service: "worker" }), /own its registered source/);
    assert.throws(start({}, { PROBE_TOKEN: f.read.token }), /own its registered source/);
    assert.throws(start({}, { PROBE_TOKEN: undefined }), { code: "unauthorized" });
    assert.throws(start({ environment: "production" }), { code: "scope_denied" });
    assert.throws(start({ targetTokenEnv: "TARGET_TOKEN" }), /target credential is missing/);
    assert.throws(start({ allowLoopback: false }), { code: "unsafe_network_target" });
    assert.throws(start({ url: "http://10.0.0.1", addresses: ["10.0.0.2"] }), { statusCode: 422 });
    assert.equal(startProbes(f.store, {})(), undefined);
  } finally {
    f.destroy();
  }
});

test("readiness fails once health evaluation has not succeeded for two minutes, and returns with it", async (t) => {
  const f = fixture();
  const now = performance.now.bind(performance);
  let ahead = 0;
  t.mock.method(performance, "now", () => now() + ahead);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const monitor = await createMonitor({ config: f.config, store: f.store, logger: false });
  const status = async (path: string) => (await monitor.app.inject(path)).statusCode;
  const tick = async (seconds: number) => {
    ahead += seconds * 1000;
    t.mock.timers.tick(15000);
    await pause(5); // The evaluation asks ClickHouse first.
  };
  try {
    ahead = 110000; // a slow start or maintenance pass
    assert.equal(await status("/readyz"), 200);
    await tick(0);
    // The evaluator fails; storage itself reports no failure.
    const broken = t.mock.method(f.store, "services", () => {
      throw new Error("evaluation failed");
    });
    await tick(110);
    assert.equal(await status("/readyz"), 200);
    await tick(15);
    assert.deepEqual([await status("/readyz"), await status("/healthz")], [503, 200]);
    assert.equal(f.store.storage().failure, null);
    broken.mock.restore();
    await tick(15);
    assert.equal(await status("/readyz"), 200);
  } finally {
    t.mock.timers.reset();
    await monitor.close();
    f.destroy();
  }
});
