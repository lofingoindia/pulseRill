import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { fixture } from "./fixture.js";
import { attrs, nanos, otlpRequest, spanId, traceId } from "./otlp-encode.js";
import { createStorageRuntime } from "../src/storage-runtime.js";

// Requests no ordinary client sends, over raw sockets. Whatever arrives, the
// process stays up, every storage slot comes back and other callers are served.

/** A storage runtime with the fixture routes, and how to call it byte by byte. */
async function started(env: NodeJS.ProcessEnv = {}, mount: { release?: SharedArrayBuffer } = {}) {
  const f = fixture({ NODE_ENV: "test", HM_REQUESTS_PER_MINUTE: "1000", ...env });
  f.store.close();
  const runtime = await createStorageRuntime({
    config: f.config,
    timers: false,
    background: false,
    mount: {
      module: new URL("./storage-runtime-mount.js", import.meta.url).href,
      options: mount,
    },
  });
  const failures: string[] = [];
  runtime.app.server.on("storageFailure", (reason: string) => failures.push(reason));
  const endpoint = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  const port = Number(new URL(endpoint).port);
  return {
    f,
    runtime,
    endpoint,
    port,
    settings: "/v1/settings?" + new URLSearchParams(f.scope),
    /** Sends bytes on a connection of their own; resolves with all it answers. */
    send(data: string) {
      return new Promise<string>((resolve, reject) => {
        let answer = "";
        const socket = connect(port, "127.0.0.1", () => socket.write(data, "latin1"));
        socket.setTimeout(8000, () => socket.destroy(Error("no answer")));
        socket.on("data", (chunk) => (answer += chunk.toString("latin1")));
        socket.on("error", reject);
        socket.on("close", () => resolve(answer));
      });
    },
    /** Every slot and byte is back, nothing failed and storage answers. */
    async recovered() {
      let { execution } = await runtime.snapshot();
      const busy = () => execution.pending || execution.uploading;
      for (const until = Date.now() + 5000; busy() && Date.now() < until; ) {
        await pause(10);
        ({ execution } = await runtime.snapshot());
      }
      assert.deepEqual(failures, []);
      assert.deepEqual(
        [execution.active, execution.pending, execution.bytes, execution.uploading],
        [0, 0, 0, 0],
      );
      const ready = await fetch(endpoint + "/readyz");
      await ready.body?.cancel();
      assert.equal(ready.status, 200);
    },
    async close() {
      await runtime.close();
      f.destroy();
    },
  };
}
const status = (answer: string) => Number(answer.split(" ")[1]);
/** Replaces the call the front reaches the storage owner with, until `undo`. */
function upstream(replacement: typeof http.request) {
  const original = http.request;
  const set = (value: typeof http.request) => {
    http.request = value;
    syncBuiltinESMExports();
  };
  set(replacement);
  return { undo: () => set(original) };
}

test("a request whose headers the public listener accepts is served, with the headers the front adds", async () => {
  const r = await started();
  try {
    const { active } = r.runtime.limits;
    const seen = new Set<number>();
    // Around Node's 16 KiB limit, more requests than there are storage slots.
    for (let padding = 15900; padding <= 16400; padding += 20) {
      const answer = await r.send(
        `GET ${r.settings} HTTP/1.1\r\nHost: x\r\nCookie: ${"a".repeat(padding)}\r\nConnection: close\r\n\r\n`,
      );
      // Only the public listener's own 431 is sent before any hook runs.
      const refusedByFront = !answer.includes("x-content-type-options");
      assert.equal(status(answer), refusedByFront ? 431 : 401, `${padding}: ${answer}`);
      seen.add(status(answer));
    }
    assert.deepEqual([...seen].sort(), [401, 431], "both sides of the limit were tried");
    // Node reads at most 1000 header lines; three are named here.
    const lines = Array.from({ length: 997 }, (_, i) => `h${i}: 1\r\n`).join("");
    for (let i = 0; i <= active; i++) {
      const answer = await r.send(
        `GET ${r.settings} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ${r.f.read.token}\r\n${lines}\r\n`,
      );
      assert.equal(status(answer), 200, answer);
    }
    await r.recovered();
  } finally {
    await r.close();
  }
});

test("an Expect header is the front's to answer and never reaches the storage owner", async () => {
  const r = await started();
  try {
    // HTTP/1.0 has no expectations: the header means nothing there.
    for (let i = 0; i <= r.runtime.limits.active; i++)
      assert.equal(
        status(await r.send(`GET ${r.settings} HTTP/1.0\r\nHost: x\r\nExpect: x\r\n\r\n`)),
        401,
      );
    const continued = await r.send(
      `POST /v1/ingest/metrics HTTP/1.1\r\nHost: x\r\nConnection: close\r\nExpect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`,
    );
    assert.match(continued, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 401 /);
    await r.recovered();
  } finally {
    await r.close();
  }
});

test("an answer the private HTTP parser gives, without any handler, returns its storage slot", async () => {
  const r = await started();
  // No request reaches that parser in such a shape any more, so make one.
  const { request } = http;
  const patched = upstream(((options: http.RequestOptions, callback: () => void) =>
    request(
      { ...options, headers: { ...(options.headers as object), expect: "x" } },
      callback,
    )) as typeof http.request);
  try {
    for (let i = 0; i <= r.runtime.limits.active; i++)
      assert.equal((await fetch(r.endpoint + "/fixture/client")).status, 417);
    patched.undo();
    await r.recovered();
  } finally {
    patched.undo();
    await r.close();
  }
});

test("an answer lost after the storage owner reported its work done is refused, not left open", async () => {
  const r = await started();
  try {
    for (const [method, error] of [
      ["GET", "storage_unavailable"],
      ["POST", "storage_outcome_unknown"],
    ]) {
      const response = await fetch(r.endpoint + "/fixture/lost-answer", {
        method,
        signal: AbortSignal.timeout(5000),
      });
      assert.deepEqual([response.status, await response.json()], [503, { error }]);
    }
    await r.recovered();
  } finally {
    await r.close();
  }
});

test("callers that reset their connection cost neither the process nor a storage slot", async () => {
  // Behind a trusted proxy the caller's address is worked out another way.
  for (const env of [{}, { HM_TRUSTED_PROXIES: "127.0.0.1" }]) {
    const r = await started(env);
    try {
      const reset = () =>
        new Promise<void>((resolve) => {
          const socket = connect(r.port, "127.0.0.1", () =>
            socket.write(`GET ${r.settings} HTTP/1.1\r\nHost: x\r\n\r\n`, () =>
              socket.resetAndDestroy(),
            ),
          );
          socket.on("error", () => {});
          socket.on("close", () => resolve());
        });
      for (let i = 0; i < 200; i++) await reset();
      await Promise.all(
        Array.from({ length: 40 }, async () => {
          for (let i = 0; i < 10; i++) await reset();
        }),
      );
      await r.recovered();
    } finally {
      await r.close();
    }
  }
});

test("a request the front cannot send to the storage owner is refused and returns its storage slot", async () => {
  const r = await started();
  const patched = upstream(() => {
    throw Error("cannot send");
  });
  try {
    for (const path of [r.settings, "/console/auth/login"])
      for (let i = 0; i <= r.runtime.limits.active; i++) {
        const response = await fetch(r.endpoint + path, { method: "POST" });
        assert.deepEqual(
          [response.status, await response.json()],
          [503, { error: "storage_not_started" }],
        );
      }
    patched.undo();
    await r.recovered();
  } finally {
    patched.undo();
    await r.close();
  }
});

test("a long storage stall refuses requests and ends; it does not cost the storage channel", async () => {
  const r = await started();
  try {
    const read = async () => {
      const response = await fetch(r.endpoint + "/fixture/client");
      return [response.status, ((await response.json()) as { error?: string }).error];
    };
    // Leaves idle connections to the storage owner. Node would close them 6 s
    // later, which is during the stall.
    await Promise.all([read(), read(), read()]);
    const stall = fetch(r.endpoint + "/fixture/busy?ms=6500", { method: "POST" });
    await pause(100);
    assert.deepEqual(await read(), [503, "storage_timeout"]);
    assert.equal((await stall).status, 503);
    await r.recovered();
  } finally {
    await r.close();
  }
});

test("requests that outlive their callers do not cost the storage channel its connections", async () => {
  // The public limit on connections, below the requests in progress.
  const release = new SharedArrayBuffer(4);
  const r = await started({ HM_MAX_CONNECTIONS: "10" }, { release });
  try {
    for (let i = 0; i < 24; i++)
      await new Promise<void>((resolve) => {
        const socket = connect(r.port, "127.0.0.1", () =>
          socket.write("POST /console/auth/login HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n"),
        );
        socket.on("close", () => resolve());
        setTimeout(() => socket.destroy(), 20);
      });
    assert.ok((await r.runtime.snapshot()).execution.pending > 10);
    Atomics.store(new Int32Array(release), 0, 1);
    await r.recovered();
  } finally {
    Atomics.store(new Int32Array(release), 0, 1);
    await r.close();
  }
});

test("an open stream holds no storage slot and does not delay stopping, however its path is spelled", async () => {
  const r = await started();
  const gone = new AbortController();
  try {
    // As many as one credential may hold, more than there are storage slots.
    for (const path of ["/v1/stream", "/v1/%73tream"])
      for (let i = 0; i < 5; i++) {
        const response = await fetch(r.endpoint + path + "?" + new URLSearchParams(r.f.scope), {
          headers: { authorization: "Bearer " + r.f.read.token },
          signal: gone.signal,
        });
        assert.equal(response.status, 200, `${path} ${i}`);
        assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
      }
    await r.recovered();
    const stopping = performance.now();
    await r.runtime.close();
    assert.ok(performance.now() - stopping < r.runtime.limits.drainMs - 1000);
  } finally {
    gone.abort();
    await r.close();
  }
});

test("a stream whose caller left before it opened is closed, and a HEAD request opens none", async () => {
  const r = await started();
  const reading = new AbortController();
  try {
    const stream = "/v1/stream?" + new URLSearchParams(r.f.scope);
    const authorization = "Authorization: Bearer " + r.f.read.token;
    const headers = { authorization: "Bearer " + r.f.read.token };
    // One credential may hold ten streams.
    for (let i = 0; i < 12; i++) {
      const head = await fetch(r.endpoint + stream, { method: "HEAD", headers });
      assert.equal(head.status, 404);
    }
    for (let i = 0; i < 40; i++)
      await new Promise<void>((resolve) => {
        const socket = connect(r.port, "127.0.0.1", () =>
          socket.write(`GET ${stream} HTTP/1.1\r\nHost: x\r\n${authorization}\r\n\r\n`, () =>
            socket.destroy(),
          ),
        );
        socket.on("close", () => resolve());
      });
    await r.recovered();
    // The last of them may still be closing.
    let opened = 0;
    for (const until = Date.now() + 5000; opened !== 200 && Date.now() < until; ) {
      const response = await fetch(r.endpoint + stream, { headers, signal: reading.signal });
      opened = response.status;
      if (opened !== 200) await pause(50);
    }
    assert.equal(opened, 200, "every place for a stream is taken");
  } finally {
    reading.abort();
    await r.close();
  }
});

test("an OTLP export is one however its path is spelled: its limit and its error format apply", async () => {
  const r = await started();
  try {
    const headers = { "content-type": "application/json" };
    const post = (body: string) =>
      fetch(r.endpoint + "/v1/%74races", { method: "POST", headers, body });
    assert.equal((await post("{}")).status, 401);
    assert.equal((await r.runtime.snapshot()).execution.traceWritePeak, 1);
    const refused = await post("x".repeat(r.f.config.otlpDecodedBytes + 1));
    assert.equal(refused.status, 413);
    assert.match(((await refused.json()) as { message: string }).message, /^body_limit/);
    await r.recovered();
  } finally {
    await r.close();
  }
});

test("a request that does not arrive in time gets 408 within seconds of its deadline; a steady one is served", async () => {
  const r = await started();
  try {
    const { server } = r.runtime.app;
    /** Sends `start`, then `part` every 200 ms, `parts` times or until answered. */
    const trickle = (start: string, part: string, parts = Infinity) =>
      new Promise<string>((resolve, reject) => {
        let answer = "";
        const socket = connect(r.port, "127.0.0.1", () => socket.write(start));
        const timer = setInterval(() => {
          if (parts-- > 0) socket.write(part);
          else clearInterval(timer);
        }, 200);
        const overdue = setTimeout(() => socket.destroy(Error("no answer")), 8000);
        socket.on("data", (chunk) => (answer += chunk));
        socket.on("error", reject);
        socket.on("close", () => {
          clearInterval(timer);
          clearTimeout(overdue);
          resolve(answer);
        });
      });
    const post = `POST /v1/traces HTTP/1.1\r\nHost: x\r\nConnection: close\r\n`;
    // Three seconds: longer than Node waits between two looks at the deadlines.
    const steady = await trickle(post + "Content-Length: 15\r\n\r\n", "x", 15);
    assert.equal(status(steady), 401, steady);
    assert.deepEqual([server.headersTimeout, server.requestTimeout], [10000, 10000]);
    // The rest checks how soon a request past them is noticed.
    server.headersTimeout = server.requestTimeout = 1000;
    const started = performance.now();
    for (const answer of await Promise.all([
      trickle(post + "X: ", "x"),
      trickle(post + "Transfer-Encoding: chunked\r\n\r\n", "1\r\nx\r\n"),
    ]))
      assert.equal(status(answer), 408, answer);
    assert.ok(performance.now() - started < 6000);
    await r.recovered();
  } finally {
    await r.close();
  }
});

test("stalled uploads share a budget: past it the oldest is refused, and a sender that keeps going is served", async () => {
  const r = await started();
  const stalled: ReturnType<typeof stall>[] = [];
  /** Announces a body, sends all but its end and waits for what it is answered. */
  const stall = (path: string, bytes: number) => {
    let answer = "";
    const socket = connect(r.port, "127.0.0.1", () =>
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${bytes}\r\n\r\n${"x".repeat(bytes - 1)}`,
      ),
    );
    socket.on("error", () => {});
    socket.on("data", (chunk) => (answer += chunk));
    return { socket, answer: () => answer };
  };
  const uploading = async () => (await r.runtime.snapshot()).execution.uploading as number;
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 5000; !(await done()) && Date.now() < end; ) await pause(10);
    assert.ok(await done());
  };
  try {
    const { uploadBytes, uploadFreeBytes } = r.runtime.limits;
    const native = r.f.config.traceBodyBytes,
      otlp = r.f.config.otlpDecodedBytes;
    // Fills the budget, one after another so that their order is known.
    let held = 0;
    for (const [path, bytes] of [
      ["/v1/ingest/traces", native],
      ["/v1/traces", otlp],
      ["/v1/traces", otlp],
      ["/v1/traces", otlp],
      ["/v1/traces", uploadBytes - native - 3 * otlp + 5 * uploadFreeBytes],
    ] as const) {
      stalled.push(stall(path, bytes));
      held += bytes - 1 - uploadFreeBytes;
      await until(async () => (await uploading()) === held);
    }
    assert.ok(held <= uploadBytes && held > uploadBytes - 100);
    assert.deepEqual(
      stalled.map((upload) => upload.answer()),
      ["", "", "", "", ""],
    );
    // An exporter's requests of about 400 KB each.
    const values = Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => ["k" + i, "x".repeat(2000)]),
    );
    const send = async () => {
      const spans = Array.from({ length: 14 }, () => ({
        traceId: traceId(),
        spanId: spanId(),
        name: "work",
        kind: 1,
        startTimeUnixNano: nanos(Date.now() - 500),
        endTimeUnixNano: nanos(Date.now() - 100),
        attributes: attrs(values),
        status: {},
      }));
      const resource = {
        "service.name": "api",
        "service.namespace": "restaurant",
        "deployment.environment.name": "test",
      };
      const body = JSON.stringify(otlpRequest([{ resource, spans }]));
      assert.ok(body.length > 5 * uploadFreeBytes);
      const response = await fetch(r.endpoint + "/v1/traces", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + r.f.ingest.token,
        },
        body,
      });
      assert.deepEqual([response.status, await response.json()], [200, {}]);
    };
    for (let i = 0; i < 3; i++) await send();
    // Only the oldest had to go, and it was told so. Its memory is free again.
    await until(() => stalled[0].answer().endsWith("}"));
    const [head, body] = stalled[0].answer().split("\r\n\r\n");
    assert.match(head, /^HTTP\/1\.1 503 /);
    assert.match(head, /\r\nretry-after: 1\r\n/i);
    assert.deepEqual(JSON.parse(body), { error: "storage_capacity" });
    assert.deepEqual(
      stalled.slice(1).map((upload) => upload.answer()),
      ["", "", "", ""],
    );
    assert.equal(await uploading(), held - (native - 1 - uploadFreeBytes));
    // It may still send the rest: its connection is not reset, but goes on.
    stalled[0].socket.write("xGET /readyz HTTP/1.1\r\nHost: x\r\n\r\n");
    await until(() => /}HTTP\/1\.1 200 /.test(stalled[0].answer()));
    // One more large upload pushes out the next oldest, an export.
    stalled.push(stall("/v1/traces", otlp));
    await until(() => stalled[1].answer().endsWith("}"));
    const [exportHead, status] = stalled[1].answer().split("\r\n\r\n");
    assert.match(exportHead, /^HTTP\/1\.1 503 [^]*\r\nretry-after: 1\r\n/i);
    assert.deepEqual(JSON.parse(status), { code: 14, message: "storage_capacity" });
    await send();
    // Senders that leave take their bytes with them.
    for (const { socket } of stalled) socket.destroy();
    await until(async () => (await uploading()) === 0);
    await r.recovered();
  } finally {
    for (const { socket } of stalled) socket.destroy();
    await r.close();
  }
});

test("a body counts against the upload budget only while the front keeps it", async () => {
  const r = await started();
  try {
    const bytes = 3 * r.runtime.limits.uploadFreeBytes;
    const head = (start: string, ...lines: string[]) =>
      [start + " HTTP/1.1", "Host: x", "Connection: close", ...lines, "", ""].join("\r\n");
    const json = "Content-Type: application/json";
    const part = "x".repeat(bytes);
    const chunk = `${bytes.toString(16)}\r\n${part}\r\n`;
    for (const [data, expected] of [
      [head("POST /v1/ingest/metrics", json, "Content-Length: " + bytes) + part, 401],
      // Over the route's limit, which only shows as it arrives.
      [
        head("POST /v1/ingest/metrics", json, "Transfer-Encoding: chunked") +
          chunk.repeat(3) +
          "0\r\n\r\n",
        413,
      ],
      // Refused before any of the body is read.
      [head("POST /v1/ingest/metrics", "Content-Type: @", "Content-Length: " + bytes) + part, 415],
    ] as const) {
      assert.equal(status(await r.send(data)), expected);
      await r.recovered();
    }
    // The front ignores the body of a GET request, here an unfinished one.
    const held = r.send(head("GET /fixture/hold", "Content-Length: " + 2 * bytes) + part);
    await pause(500);
    const { execution } = await r.runtime.snapshot();
    assert.deepEqual([execution.active, execution.uploading], [1, 0]);
    assert.equal(status(await held), 200);
    await r.recovered();
  } finally {
    await r.close();
  }
});

for (const proxies of ["", "127.0.0.0/8"])
  test(`malformed header values are answered like any others${proxies && ", also from a trusted proxy"}`, async () => {
    const r = await started({ HM_TRUSTED_PROXIES: proxies });
    try {
      for (const [lines, expected] of [
        // What the parser itself refuses.
        ["Content-Length: 5", 400],
        ["Transfer-Encoding: gzip", 400],
        ["Authorization: Bearer a\0b", 400],
        ["no colon", 400],
        // What only means something to a handler.
        ["Host: y", 401],
        ["Content-Type: @@", 415],
        ["Content-Type:", 415],
        ["Content-Encoding: gzip, gzip", 401],
        ["Authorization: Bearer \xe9\xff", 401],
        ["Authorization:", 401],
        ["Cookie: \x80=\xff; =; ;;", 401],
        ["Set-Cookie: a\r\nSet-Cookie: b", 401],
        ["Trailer: x\r\nTE: trailers", 401],
        // What the front sets for itself, or takes a caller's address from.
        ["X-Pulserill-Request: 1\r\nX-Pulserill-Transport: a", 401],
        ["X-Forwarded-For: 1.2.3.4, \xe9\r\nX-Forwarded-For: ::ffff", 401],
      ] as const) {
        const type = lines.startsWith("Content-Type") ? "" : "Content-Type: application/json\r\n";
        const answer = await r.send(
          `POST /v1/traces HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${type}Content-Length: 2\r\n${lines}\r\n\r\n{}`,
        );
        assert.equal(status(answer), expected, `${lines}: ${answer}`);
      }
      await r.recovered();
    } finally {
      await r.close();
    }
  });

/** mulberry32: a seed names the same requests on every run. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hostileBodies = [
  "",
  "{",
  "null",
  "[]",
  "{}",
  '{"__proto__":{"a":1}}',
  "\0".repeat(500),
  "[".repeat(100000),
  "x".repeat(300000),
  gzipSync("{}"),
  gzipSync("{}").subarray(0, 12),
  gzipSync(Buffer.alloc(6e6)),
  Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]),
].map((body) => Buffer.from(body));

/** One connection: its bytes, cut short or not, in how many parts, and when it ends. */
function hostileConnection(rng: () => number, tokens: string[]) {
  const chance = (p: number) => rng() < p;
  const pick = <T>(values: readonly T[]) => values[Math.floor(rng() * values.length)];
  const request = () => {
    const body = pick(hostileBodies);
    const path = pick([
      "/v1/ingest/metrics",
      "/v1/ingest/traces",
      "/v1/traces",
      "/v1/%74races",
      "/v1/traces/" + "a".repeat(32),
      "/v1/stream",
      "/v1/strea%6d",
      "/v1/settings",
      "/readyz",
      "/%zz",
      "//",
      "*",
      "http://x/v1/traces",
      "/\xe9",
    ]);
    const query = pick(["", "?app=restaurant&environment=test", "?x=%ff", "?" + "a=1&".repeat(50)]);
    const method = pick(["GET", "GET", "POST", "POST", "HEAD", "PUT", "OPTIONS", "TRACE", "NOPE"]);
    const chunked = chance(0.25);
    const length = body.length + (chance(0.05) ? 10 : chance(0.05) ? -3 : 0);
    const maybe = (p: number, ...lines: string[]) => (chance(p) ? lines : []);
    const head = [
      `${method} ${path}${query} HTTP/1.${chance(0.05) ? 0 : 1}`,
      "Host: x",
      ...maybe(0.8, "Authorization: Bearer " + pick(tokens)),
      ...maybe(
        0.85,
        "Content-Type: " +
          pick(["application/json", "application/json", "application/x-protobuf", "@@", ""]),
      ),
      ...maybe(0.3, "Content-Encoding: " + pick(["gzip", "br", "gzip, gzip"])),
      ...maybe(0.1, "Expect: " + pick(["100-continue", "x"])),
      ...maybe(0.05, "Connection: upgrade", "Upgrade: websocket"),
      ...maybe(0.05, "X-Pulserill-Request: 1", "X-Pulserill-Transport: a"),
      ...maybe(0.05, "X-Forwarded-For: 1.2.3.4, \xe9"),
      ...maybe(0.05, "Cookie: " + "a".repeat(16000 + Math.floor(rng() * 400))),
      ...maybe(0.05, "Content-Length: 5"),
      ...maybe(0.1, "Connection: close"),
      ...(chunked ? ["Transfer-Encoding: chunked"] : maybe(0.95, "Content-Length: " + length)),
      "",
      "",
    ].join("\r\n");
    const chunk = body.length ? [body.length.toString(16) + "\r\n", body, "\r\n"] : [];
    const parts = chunked ? [...chunk, chance(0.9) ? "0\r\n\r\n" : "zz\r\n"] : [body];
    return Buffer.concat([Buffer.from(head, "latin1"), ...parts.map((part) => Buffer.from(part))]);
  };
  const data = Buffer.concat(
    Array.from({ length: chance(0.2) ? 1 + Math.floor(rng() * 6) : 1 }, request),
  );
  return {
    data: data.subarray(0, chance(0.15) ? Math.floor(rng() * data.length) : data.length),
    parts: chance(0.1) ? 5 : 1,
    lifetime: pick([0, 1, 5, 20, 100, 200]),
    reset: chance(0.3),
  };
}

for (const seed of [1, 2, 3])
  test(`whatever bytes arrive, the process stays up and every slot comes back (seed ${seed})`, async () => {
    const r = await started();
    try {
      const rng = random(seed);
      const tokens = [r.f.ingest.token, r.f.read.token, "bad"];
      let answered = 0;
      for (let round = 0; round < 10; round++) {
        await Promise.all(
          Array.from({ length: 40 }, async () => {
            const { data, parts, lifetime, reset } = hostileConnection(rng, tokens);
            const socket = connect(r.port, "127.0.0.1");
            const closed = new Promise((resolve) => socket.on("close", resolve));
            // The collector may close first; that is an answer too.
            socket.on("error", () => {});
            socket.on("data", () => answered++);
            const part = Math.ceil(data.length / parts);
            for (let sent = 0; sent < data.length; sent += part) {
              socket.write(data.subarray(sent, sent + part));
              if (parts > 1) await pause(3);
            }
            await pause(lifetime);
            if (reset) socket.resetAndDestroy();
            else socket.destroy();
            await closed;
          }),
        );
        await r.recovered();
      }
      assert.ok(answered > 100, `${answered} answers`);
    } finally {
      await r.close();
    }
  });
