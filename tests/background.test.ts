import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fixture } from "./fixture.js";
import { startAlerts } from "../src/alerts.js";
import { startProbes } from "../src/probes.js";

/** A loopback HTTP server that answers with `status()` and records each request. */
async function receiver(
  status: () => number,
  record: (request: IncomingMessage, body: string) => void,
) {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (value) => (body += String(value)));
    request.on("end", () => {
      record(request, body);
      response.writeHead(status()).end();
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
