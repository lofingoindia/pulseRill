import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { consoleLocation } from "../server/integration/location.js";

test("empty Console location settings are unset, not the working directory", () => {
  for (const blank of ["", "  "]) {
    const location = consoleLocation(
      { HM_CONSOLE_DIST: blank, HM_CONSOLE_ORIGIN: blank },
      4187,
    );
    assert.equal(location.staticDir, resolve("dist"));
    assert.notEqual(location.staticDir, process.cwd());
    assert.equal(location.origin, "http://127.0.0.1:4187");
  }
  assert.deepEqual(consoleLocation({}, 5000), {
    origin: "http://127.0.0.1:5000",
    staticDir: resolve("dist"),
  });
  assert.deepEqual(
    consoleLocation(
      {
        HM_CONSOLE_DIST: "/srv/console",
        HM_CONSOLE_ORIGIN: "https://console.example.com",
      },
      4187,
    ),
    { origin: "https://console.example.com", staticDir: "/srv/console" },
  );
});
