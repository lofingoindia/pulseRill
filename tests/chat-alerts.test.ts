// Alerts to a Slack or Discord incoming webhook: what is sent, and where to.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import dns from "node:dns/promises";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http, { createServer, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { fixture } from "./fixture.js";
import { startAlerts } from "../src/alerts.js";
import { createMonitor } from "../src/server.js";
import { pinnedRequest } from "../src/network.js";

const slackUrl = "https://hooks.slack.com/services/secret-path";
const discordUrl = "https://discord.com/api/webhooks/1/secret-path?thread_id=7";
type Sent = { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };

/**
 * The internet: a resolver that gives `answers`, and a server on loopback that
 * gets every HTTPS request, with the addresses the request would connect to.
 */
async function internet(t: TestContext, answers: string[], status = 200) {
  const asked: string[] = [];
  const connected: unknown[] = [];
  const sent: Sent[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    sent.push({ url: request.url!, headers: request.headers, body: JSON.parse(body) });
    response.writeHead(status).end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const records = (hostname: string, ipv6: boolean) => {
    const found = answers.filter((address) => address.includes(":") === ipv6);
    if (!found.length) throw Object.assign(new Error(`query${ipv6 ? "Aaaa" : "A"} ENODATA ${hostname}`), { code: "ENODATA" });
    return found;
  };
  t.mock.method(dns.Resolver.prototype, "resolve4", async (hostname: string) => {
    asked.push(hostname);
    return records(hostname, false);
  });
  t.mock.method(dns.Resolver.prototype, "resolve6", async (hostname: string) => records(hostname, true));
  t.mock.method(https, "request", ((url: URL, options: https.RequestOptions, answer: () => void) => {
    options.lookup!(url.hostname, { all: true }, (_error, addresses) =>
      connected.push(...(addresses as { address: string }[]).map(({ address }) => address)),
    );
    return http.request(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...options, lookup: undefined }, answer);
  }) as typeof https.request);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    server.closeAllConnections();
    server.close();
  });
  return { asked, connected, sent };
}

const opened = Date.UTC(2026, 0, 2, 3, 4, 5);
/** Starts alerts with one incident queued and resolves to what was sent. */
async function deliver(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  incident: Partial<Record<"app" | "environment" | "service" | "status" | "reason" | "event", string>> & { resolved?: number },
) {
  const net = await internet(t, ["203.0.113.10"]);
  const f = fixture(env);
  let stop = () => {};
  try {
    const row = { app: "shop", environment: "production", service: "api", status: "Down", reason: "http_probe_failed", event: "opened", ...incident };
    // The outage was announced already, so that its recovery may be sent.
    f.store.run(
      "INSERT INTO incidents(id,app,environment,service,status,reason,opened,updated,resolved) VALUES(7,?,?,?,?,?,?,?,?)",
      row.app, row.environment, row.service, row.status, row.reason, opened, opened, row.resolved ?? null,
    );
    if (row.event === "resolved")
      f.store.run("INSERT INTO alerts(incident,event,due,delivered,outcome) VALUES(7,'opened',0,1,'accepted')");
    f.store.run("INSERT INTO alerts(incident,event,due) VALUES(7,?,?)", row.event, Date.now());
    stop = startAlerts(f.store);
    const deadline = performance.now() + 10000;
    while (!f.store.one("SELECT 1 FROM alert_attempts")) {
      assert.ok(performance.now() < deadline, "nothing was sent");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const { outcome } = f.store.one<{ outcome: string }>("SELECT outcome FROM alert_attempts")!;
    return { ...net, outcome };
  } finally {
    stop();
    f.destroy();
    t.mock.restoreAll();
  }
}
const slack = { HM_ALERT_FORMAT: "slack", HM_ALERT_URL: slackUrl };
const discord = { HM_ALERT_FORMAT: "discord", HM_ALERT_URL: discordUrl };

test("Slack gets one plain message at an address that was looked up and checked, without a token", async (t) => {
  // Set for the receiver that was used before.
  const { asked, connected, sent, outcome } = await deliver(t, { ...slack, HM_ALERT_TOKEN: "t".repeat(32) }, {});
  assert.equal(outcome, "accepted");
  assert.deepEqual([asked, connected], [["hooks.slack.com"], ["203.0.113.10"]]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "/services/secret-path");
  assert.equal(sent[0].headers.authorization, undefined);
  assert.equal(sent[0].headers["content-type"], "application/json");
  assert.ok(Number(sent[0].headers["content-length"]) > 0);
  assert.deepEqual(sent[0].body, {
    text: "Down: api (shop / production)\nCause: HTTP check failed\nIncident opened 2026-01-02 03:04 UTC",
    mrkdwn: false,
    unfurl_links: false,
  });
});

test("Discord gets one plain message, is asked to confirm it and told who sends it", async (t) => {
  const { asked, sent, outcome } = await deliver(t, discord, { reason: "database_unavailable" });
  assert.equal(outcome, "accepted");
  assert.deepEqual(asked, ["discord.com"]);
  assert.equal(sent[0].url, "/api/webhooks/1/secret-path?thread_id=7&wait=true");
  assert.match(sent[0].headers["user-agent"]!, /^DiscordBot \(https:\/\/[^ ,]+, \d+\.\d+\.\d+\)$/);
  assert.deepEqual(sent[0].body, {
    content: "Down: api (shop / production)\nCause: Database unavailable\nIncident opened 2026-01-02 03:04 UTC",
    allowed_mentions: { parse: [] },
  });
});

test("a message says what became of the outage", async (t) => {
  const resolved = opened + 25 * 60000;
  const text = async (incident: Parameters<typeof deliver>[2]) => {
    // An alert is sent for a day after the incident ended.
    t.mock.method(Date, "now", () => resolved + 60000);
    return String((await deliver(t, slack, incident)).sent[0].body.text).split("\n");
  };
  assert.deepEqual(await text({ event: "escalated" }), [
    "Escalated to Down: api (shop / production)",
    "Cause: HTTP check failed",
    "Incident opened 2026-01-02 03:04 UTC",
  ]);
  const over = ["Cause: Slow responses", "From 2026-01-02 03:04 UTC to 2026-01-02 03:29 UTC"];
  const incident = { status: "Degraded", reason: "api_latency", resolved };
  assert.deepEqual(await text({ ...incident, event: "resolved" }), ["Resolved: api (shop / production)", ...over]);
  // Delivered late: it must not read as an outage that goes on.
  assert.deepEqual(await text(incident), ["Was Degraded: api (shop / production)", ...over]);
  // Nothing measured a silent service, and "Unknown" would tell nobody what is wrong.
  const silent = { status: "Unknown", reason: "stopped_reporting" };
  assert.deepEqual(await text(silent), [
    "No heartbeat: api (shop / production)",
    "Cause: Stopped reporting",
    "Incident opened 2026-01-02 03:04 UTC",
  ]);
  assert.equal((await text({ ...silent, resolved }))[0], "Had no heartbeat: api (shop / production)");
});

test("the collector's own storage trouble is told in words", async (t) => {
  const { sent } = await internet(t, ["203.0.113.10"]);
  const f = fixture(slack);
  const storage = f.store.storage();
  try {
    for (const [state, text] of [
      [{ pressure: "soft" }, /^PulseRill is above its soft storage budget/],
      [{ pressure: "hard" }, /^PulseRill has no storage left/],
      [{ failure: "SQLITE_IOERR" }, /^PulseRill cannot write to its database \(SQLITE_IOERR\)\.$/],
    ] as const) {
      t.mock.method(f.store, "storage", () => ({ ...storage, ...state }));
      const count = sent.length;
      const stop = startAlerts(f.store);
      const deadline = performance.now() + 10000;
      while (sent.length === count) {
        assert.ok(performance.now() < deadline, "nothing was sent");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      stop();
      assert.match(String(sent[count].body.text), text);
    }
  } finally {
    f.destroy();
  }
});

test("names cannot mention anyone, make a link or change the formatting", async (t) => {
  const names = {
    service: "<!channel> & <https://evil.example|api>",
    app: "@everyone [api](https://evil.example)",
    environment: "**bold** `code` ~~x~~ ||y|| a\\_b",
  };
  const { text, ...options } = (await deliver(t, slack, names)).sent[0].body;
  assert.equal(
    String(text).split("\n")[0],
    "Down: &lt;!channel&gt; &amp; &lt;https://evil.example|api&gt; (@everyone [api](https://evil.example) / **bold** `code` ~~x~~ ||y|| a\\_b)",
  );
  // Slack turns @everyone into a mention only with link_names.
  assert.deepEqual(options, { mrkdwn: false, unfurl_links: false });
  const { content, allowed_mentions } = (await deliver(t, discord, names)).sent[0].body;
  assert.equal(
    String(content).split("\n")[0],
    String.raw`Down: \<!channel\> & \<https\://evil.example\|api\> (\@everyone \[api\]\(https\://evil.example\) / \*\*bold\*\* \`code\` \~\~x\~\~ \|\|y\|\| a\\\_b)`,
  );
  assert.deepEqual(allowed_mentions, { parse: [] });
});

test("the longest names the protocol and DNS allow fit into a message", async (t) => {
  // Every character is escaped in the text and in the link.
  const longest = "a" + ":".repeat(95);
  const names = { app: longest, environment: longest, service: longest, reason: "a" + "@".repeat(95) };
  const host = `${"a".repeat(63)}.`.repeat(4).slice(0, 253);
  const { content } = (await deliver(t, { ...discord, HM_CONSOLE_ORIGIN: `https://${host}:65535` }, names)).sent[0].body;
  assert.ok(String(content).includes(`https://${host}:65535/incidents/7?`));
  assert.ok(String(content).length <= 2000, String(String(content).length));
});

test("a message links to the incident when the Console has a public address", async (t) => {
  const link = async (env: NodeJS.ProcessEnv, names = {}) => {
    const { body } = (await deliver(t, env, names)).sent[0];
    return String(body.text ?? body.content).split("\n")[3];
  };
  const HM_CONSOLE_ORIGIN = "https://monitor.example.com";
  assert.equal(
    await link({ ...slack, HM_CONSOLE_ORIGIN }),
    "<https://monitor.example.com/incidents/7?app=shop&amp;environment=production>",
  );
  assert.equal(
    await link({ ...discord, HM_CONSOLE_ORIGIN }, { app: "a>&b" }),
    "<https://monitor.example.com/incidents/7?app=a%3E%26b&environment=production>",
  );
  for (const origin of ["", "http://127.0.0.1:4187", "https://localhost", "https://127.0.0.1", "https://[::1]:8443", "monitor.example.com"])
    assert.equal(await link({ ...slack, HM_CONSOLE_ORIGIN: origin }), undefined, origin);
});

test("a chat service is refused when one of its addresses is not public", async (t) => {
  const answers: string[] = [];
  const net = await internet(t, answers);
  const target = { url: slackUrl, addresses: [], unpinnedHosts: ["hooks.slack.com"], allowLoopback: true };
  const send = () => pinnedRequest(target, { method: "POST", body: "{}" });
  for (const address of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "169.254.169.254",
    "0.0.0.0", "198.18.0.1", "192.0.0.8", "224.0.0.1", "::1", "fd12::1", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::a00:1",
  ])
    for (const list of [[address], ["203.0.113.10", address]]) {
      answers.splice(0, Infinity, ...list);
      await assert.rejects(send(), { code: "dns_address_denied" }, address);
    }
  answers.length = 0;
  await assert.rejects(send(), /queryA ENODATA hooks\.slack\.com/);
  assert.deepEqual([net.connected, net.sent], [[], []]);
  // More answers than an operator may pin, all of them public.
  const [ipv4, ipv6] = ["203.0.113.", "2606:4700::"].map((prefix) => Array.from({ length: 5 }, (_, i) => `${prefix}${i}`));
  for (const list of [ipv4, ipv6, [...ipv4, ...ipv6]]) {
    answers.splice(0, Infinity, ...list);
    net.connected.length = 0;
    assert.equal((await send()).status, 200);
    assert.deepEqual(net.connected, list);
  }
});

test("every other host needs pins, and pins are used instead of a lookup", async (t) => {
  const net = await internet(t, ["203.0.113.10"]);
  const unpinnedHosts = ["hooks.slack.com"];
  for (const url of [
    "https://slack.com/x", "https://hooks.slack.com.evil.example/x", "https://a.hooks.slack.com/x", "https://hooks.slack.com./x",
    "https://hooks.slack.com:8443/x", "http://hooks.slack.com/x", `https://${"user"}@hooks.slack.com/x`, "https://203.0.113.10/x",
  ])
    await assert.rejects(pinnedRequest({ url, addresses: [], unpinnedHosts }), { code: "unsafe_network_target" }, url);
  await assert.rejects(pinnedRequest({ url: slackUrl, addresses: [] }), { code: "unsafe_network_target" });
  // A pin may be private: the way through a gateway of one's own.
  await pinnedRequest({ url: slackUrl, addresses: ["10.0.0.9"], unpinnedHosts }, { method: "POST", body: "{}" });
  assert.deepEqual([net.asked, net.connected], [[], ["10.0.0.9"]]);
});

test("a name server that does not answer leaves no query running after the timeout or the abort", async (t) => {
  const silent = createSocket("udp4");
  t.after(() => silent.close());
  silent.bind(0, "127.0.0.1");
  await once(silent, "listening");
  const queries: Promise<string[]>[] = [];
  for (const family of ["resolve4", "resolve6"] as const) {
    const resolve = dns.Resolver.prototype[family] as (hostname: string) => Promise<string[]>;
    t.mock.method(dns.Resolver.prototype, family, function (this: dns.Resolver, hostname: string) {
      // Refused once a query is running, so only before the first.
      if (family === "resolve4") this.setServers([`127.0.0.1:${silent.address().port}`]);
      const query = resolve.call(this, hostname);
      queries.push(query);
      return query;
    });
  }
  const target = { url: "https://chat.invalid/x", addresses: [], unpinnedHosts: ["chat.invalid"] };
  // Left alone, a query ends seconds later and with another code.
  const cancelled = async () => {
    assert.equal(queries.length, 2);
    for (const query of queries.splice(0)) await assert.rejects(query, { code: "ECANCELLED" });
  };
  await assert.rejects(pinnedRequest(target, { timeoutMs: 100 }), /network_timeout/);
  await cancelled();
  const controller = new AbortController();
  const waiting = pinnedRequest(target, { timeoutMs: 60000, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  await cancelled();
});

test("no read of the API returns the webhook URL", async (t) => {
  await internet(t, ["203.0.113.10"]);
  const f = fixture(slack);
  const monitor = await createMonitor({ config: f.config, store: f.store, logger: false });
  try {
    f.store.run("INSERT INTO incidents(id,app,environment,service,status,reason,opened,updated) VALUES(7,'restaurant','test','api','Down','x',?,?)", opened, opened);
    for (const path of ["overview", "incidents", "incidents/7", "settings"]) {
      const response = await monitor.app.inject({
        url: `/v1/${path}?app=restaurant&environment=test`,
        headers: { authorization: `Bearer ${f.read.token}` },
      });
      assert.equal(response.statusCode, 200, path);
      assert.ok(!response.body.includes("secret-path"), path);
    }
  } finally {
    await monitor.close();
    f.destroy();
  }
});

test("a receiver that cannot work is refused at the start, in words", () => {
  const refused = (env: NodeJS.ProcessEnv, message: RegExp) => {
    const f = fixture({ HM_ALERT_URL: slackUrl, ...env });
    try {
      assert.throws(
        () => startAlerts(f.store),
        (error: Error) => {
          assert.match(error.message, message);
          assert.ok(!error.message.includes("secret-path"));
          return error.name === "ExpectedError";
        },
      );
    } finally {
      f.destroy();
    }
  };
  // The format was forgotten.
  refused({}, /HM_ALERT_TOKEN.*HM_ALERT_FORMAT=slack or discord/);
  refused({ HM_ALERT_TOKEN: "t".repeat(32) }, /unsafe_network_target.*HM_ALERT_IPS/);
  refused({ HM_ALERT_FORMAT: "discord" }, /unsafe_network_target.*https:\/\/discord\.com/);
  refused({ HM_ALERT_FORMAT: "slack", HM_ALERT_TOKEN: "short" }, /HM_ALERT_TOKEN/);
  assert.throws(() => fixture({ HM_ALERT_FORMAT: "teams" }), /HM_ALERT_FORMAT must be pulserill, slack or discord/);
});

test("the Compose file passes the alert settings of .env on", () => {
  const compose = readFileSync("deploy/compose.yaml", "utf8");
  for (const name of ["FORMAT", "URL", "IPS", "TOKEN"])
    assert.ok(compose.includes(`HM_ALERT_${name}: \${HM_ALERT_${name}:-}\n`), name);
});
