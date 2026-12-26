import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Server } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates, type TLSSocket } from "node:tls";
import { pinnedRequest } from "../src/network.js";

/** Listens on 127.0.0.1 only, so the pin ::1 is always a dead address. */
async function listen(t: TestContext, server: Server & { closeAllConnections(): void }) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}
const http = (t: TestContext, listener: RequestListener) =>
  listen(t, createServer(listener));
/** From here on, asking the system resolver fails the test (listen() asks it too). */
function withoutDns(t: TestContext) {
  t.mock.method(dns, "lookup", () => assert.fail("DNS was consulted"));
}

test("a host name is requested at its pinned address, without DNS", async (t) => {
  const hosts: (string | undefined)[] = [];
  const port = await http(t, (request, response) => {
    hosts.push(request.headers.host);
    response.end("ok");
  });
  withoutDns(t);
  for (const host of ["localhost", "probe.example"])
    assert.deepEqual(
      await pinnedRequest({
        url: `http://${host}:${port}`,
        addresses: ["127.0.0.1"],
        allowLoopback: true,
      }),
      { status: 200, body: "ok" },
    );
  assert.deepEqual(hosts, [`localhost:${port}`, `probe.example:${port}`]);
});

test("the next pin is used when one refuses the connection, and the body is sent once", async (t) => {
  const bodies: string[] = [];
  const port = await http(t, async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    bodies.push(body);
    response.end();
  });
  withoutDns(t);
  const response = await pinnedRequest(
    {
      url: `http://localhost:${port}`,
      addresses: ["::1", "127.0.0.1"],
      allowLoopback: true,
    },
    { method: "POST", body: "alert" },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(bodies, ["alert"]);
});

test("the timeout bounds the whole request, the change of pin included", async (t) => {
  const port = await http(t, () => {}); // accepts the connection, never answers
  const started = performance.now();
  await assert.rejects(
    pinnedRequest(
      {
        url: `http://localhost:${port}`,
        addresses: ["::1", "127.0.0.1"],
        allowLoopback: true,
      },
      { timeoutMs: 300 },
    ),
    /network_timeout/,
  );
  assert.ok(performance.now() - started < 5000);
});

test("a host without a route is a failed request, not a crash", async (t) => {
  // What the kernel answers at once while the network is down.
  const server = createServer();
  await listen(t, server);
  const { _handle } = server as unknown as { _handle: object };
  t.mock.method(
    Object.getPrototypeOf(_handle) as { connect(): number },
    "connect",
    () => -constants.errno.ENETUNREACH,
  );
  for (const addresses of [["203.0.113.10"], ["203.0.113.10", "203.0.113.11"]])
    await assert.rejects(pinnedRequest({ url: "https://alerts.example/", addresses }), {
      code: "ENETUNREACH",
    });
});

test("one unsafe pin among several refuses the target before any connection", async (t) => {
  let connections = 0;
  const port = await http(t, (_request, response) => {
    connections++;
    response.end();
  });
  for (const unsafe of ["169.254.169.254", "::ffff:127.0.0.1", "fe80::1", "localhost"])
    for (const addresses of [
      ["127.0.0.1", unsafe],
      [unsafe, "127.0.0.1"],
    ])
      await assert.rejects(
        pinnedRequest({ url: `https://localhost:${port}`, addresses, allowLoopback: true }),
        { code: "unsafe_network_target" },
      );
  assert.equal(connections, 0);
});

test("an https host name is verified against the certificate, not the pinned address", async (t) => {
  let cert: string, key: string;
  const directory = mkdtempSync(join(tmpdir(), "pinned-tls-"));
  try {
    const args =
      "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=alerts.example -addext subjectAltName=DNS:alerts.example -keyout key.pem -out cert.pem";
    execFileSync("openssl", args.split(" "), { cwd: directory, stdio: "ignore" });
    cert = readFileSync(join(directory, "cert.pem"), "utf8");
    key = readFileSync(join(directory, "key.pem"), "utf8");
  } catch {
    t.skip("openssl is not available to create a throwaway certificate");
    return;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const names: unknown[] = [];
  const port = await listen(
    t,
    createTlsServer({ cert, key }, (request, response) => {
      names.push((request.socket as TLSSocket).servername);
      response.end();
    }),
  );
  withoutDns(t);
  const authorities = getCACertificates("default");
  setDefaultCACertificates([...authorities, cert]);
  t.after(() => setDefaultCACertificates(authorities));
  const send = (host: string) =>
    pinnedRequest({
      url: `https://${host}:${port}`,
      addresses: ["::1", "127.0.0.1"],
      allowLoopback: true,
    });
  assert.equal((await send("alerts.example")).status, 200);
  await assert.rejects(send("other.example"), {
    code: "ERR_TLS_CERT_ALTNAME_INVALID",
  });
  assert.deepEqual(names, ["alerts.example"]);
});
