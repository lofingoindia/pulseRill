import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fixtureDirectory } from "./owned-directory.js";

test("a lost publish acknowledgement does not imply the owned business commit failed", async () => {
  // Actual example HTTP/database boundary; no broker, business data or monitoring transport.
  const { applicationDatabase, httpApplication } = createRequire(import.meta.url)(
    resolve("examples/messaging/common.mjs"));
  const allocation = fixtureDirectory("business-ack-");
  const db = applicationDatabase(allocation.directory);
  let app: { url: string; close(): Promise<void> } | undefined;
  try {
    app = await httpApplication({ resource: "/orders", apiKey: "owned-key", database: db,
      healthy: () => true, enqueue: async (id: string) => { db.commit(id); throw Error("publish_uncertain"); } });
    const id = randomUUID();
    const headers = { authorization: "Bearer owned-key", "content-type": "application/json" };
    const response = await fetch(app!.url + "/orders", { method: "POST", headers, body: JSON.stringify({ id }) });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "publish_uncertain");
    const read = await fetch(app!.url + "/orders/" + id, { headers });
    assert.equal(read.status, 200);
    assert.equal((await read.json()).id, id);
    const original = db.read(id);
    db.commit(id);
    assert.deepEqual(db.read(id), original, "owner retry identity remains idempotent");
  } finally { await app?.close(); db.close(); allocation.cleanup(); }
});
