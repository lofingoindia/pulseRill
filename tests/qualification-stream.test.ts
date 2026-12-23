import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { openQualificationStream } from "../scripts/qualification-stream.mjs";

for (const mode of ["normal", "disconnect", "deadline"] as const) {
  test(
    `qualification SSE retains ${mode} outcome independently of cleanup`,
    { timeout: 5000 },
    async (t) => {
      let response: ServerResponse | undefined;
      const server = createServer((_request, reply) => {
        response = reply;
        if (mode === "deadline") return;
        reply.writeHead(200, { "Content-Type": "text/event-stream" });
        reply.write("event: snapshot\ndata: {}\n\n");
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((accept) => server.close(() => accept()));
      });
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const failures: { phase: string; code: string }[] = [],
        events: string[] = [];
      const connect = () =>
        openQualificationStream(
          `http://127.0.0.1:${address.port}/stream`,
          {},
          (event) => events.push(event),
          (phase, code) => failures.push({ phase, code }),
          mode === "deadline" ? 50 : 5000,
        );
      if (mode === "deadline") {
        await assert.rejects(connect(), { name: "AbortError" });
        assert.deepEqual(failures, [{ phase: "connect", code: "20" }]);
        return;
      }
      const stream = await connect();
      const deadline = performance.now() + 1000;
      while (!events.length) {
        assert.ok(performance.now() < deadline);
        await new Promise((accept) => setTimeout(accept, 5));
      }
      if (mode === "normal") stream.controller.abort();
      else response!.destroy();
      await stream.done;
      assert.equal(events.length, 1);
      assert.equal(failures.length, mode === "normal" ? 0 : 1);
      if (mode === "disconnect") {
        assert.equal(failures[0]!.phase, "read");
        assert.match(failures[0]!.code, /UND_ERR_SOCKET|ECONNRESET/);
      }
    },
  );
}
