import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harness } from "./harness.js";

test("anonymous login assets remain available after a rebuild without restarting the server", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pulserill-static-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(
    join(root, "index.html"),
    '<script src="/assets/old.js"></script>',
  );
  writeFileSync(join(root, "assets", "old.js"), "console.log('old');");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = await harness(t, { staticDir: root });
  assert.equal((await h.app.inject("/assets/old.js")).statusCode, 200);

  // Simulate Vite replacing index.html and emitting new hashed files after startup.
  const script = "console.log('new build');";
  const css = ":root { color: gray; }";
  writeFileSync(join(root, "assets", "index-new.js"), script);
  writeFileSync(join(root, "assets", "index-new.css"), css);
  writeFileSync(
    join(root, "index.html"),
    '<script src="/assets/index-new.js"></script><link rel="stylesheet" href="/assets/index-new.css">',
  );
  const login = await h.app.inject("/login");
  assert.equal(login.statusCode, 200);
  assert(login.body.includes("index-new.js"));
  for (const [file, expected, type] of [
    ["index-new.js", script, "text/javascript"],
    ["index-new.css", css, "text/css"],
  ]) {
    const response = await h.app.inject("/assets/" + file);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, expected);
    assert(response.headers["content-type"]?.startsWith(type));
    assert.equal(
      response.headers["cache-control"],
      "public, max-age=31536000, immutable",
    );
    assert.equal(response.headers["x-content-type-options"], "nosniff");
  }
  assert.equal((await h.app.inject("/console/api/catalog")).statusCode, 401);
  assert.equal((await h.app.inject("/v1/apps")).statusCode, 401);
  for (const url of [
    "/assets/missing.js",
    "/assets/%2e%2e%2findex.html",
    "/assets/%2e%2e%5cindex.html",
  ]) {
    const response = await h.app.inject(url);
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error, "console_asset_not_found");
  }
});
