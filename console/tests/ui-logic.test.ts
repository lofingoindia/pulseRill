import { test } from "node:test";
import assert from "node:assert/strict";
import { modalityFor } from "../src/lib/modality.js";
import { placeTooltip } from "../src/lib/placement.js";
import { claimReload, isChunkLoadError } from "../src/lib/chunk-reload.js";
import { installationFor } from "../src/lib/sdk-install.js";
import { returnPath } from "../src/lib/navigation.js";
import { normaliseTime } from "../src/lib/time-input.js";
import { readFileSync } from "node:fs";

test("only focus-moving keys switch to keyboard modality", () => {
  assert.equal(modalityFor({ type: "keydown", key: "Tab" }), "keyboard");
  assert.equal(modalityFor({ type: "keydown", key: "F6" }), "keyboard");
  // Typing in a field you clicked into keeps the quiet pointer style.
  assert.equal(modalityFor({ type: "keydown", key: "a" }), null);
  assert.equal(modalityFor({ type: "keydown", key: "ArrowLeft" }), null);
  assert.equal(modalityFor({ type: "pointerdown" }), "pointer");
  assert.equal(modalityFor({ type: "focus" }), null);
});

const viewport = { width: 390, height: 844 };
const bubble = { width: 120, height: 30 };

test("tooltip sits centred above its trigger when it fits", () => {
  const place = placeTooltip(
    { top: 200, bottom: 220, left: 100, width: 40 },
    bubble,
    viewport,
  );
  assert.deepEqual(place, { top: 162, left: 60, side: "top" });
});

test("tooltip flips below near the top edge", () => {
  const place = placeTooltip(
    { top: 10, bottom: 40, left: 100, width: 40 },
    bubble,
    viewport,
  );
  assert.equal(place.side, "bottom");
  assert.equal(place.top, 48);
});

test("tooltip stays inside the viewport horizontally", () => {
  const right = placeTooltip(
    { top: 200, bottom: 220, left: 370, width: 16 },
    bubble,
    viewport,
  );
  assert.equal(right.left, viewport.width - bubble.width - 8);
  const left = placeTooltip(
    { top: 200, bottom: 220, left: 0, width: 10 },
    bubble,
    viewport,
  );
  assert.equal(left.left, 8);
});

test("tooltip stays on screen when neither side fits", () => {
  const place = placeTooltip(
    { top: 5, bottom: 835, left: 100, width: 40 },
    bubble,
    viewport,
  );
  assert.equal(place.side, "top");
  assert.equal(place.top, 8);
});

test("a missing chunk after an upgrade reloads once, never in a loop", () => {
  const items = new Map<string, string>();
  const store = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
  assert.equal(claimReload(store, 1_000_000), true);
  // The reloaded page still can't load it: show the reload prompt instead.
  assert.equal(claimReload(store, 1_010_000), false);
  // A later upgrade in the same tab may reload again.
  assert.equal(claimReload(store, 1_100_000), true);
  // No storage means no loop guard, so no automatic reload.
  assert.equal(claimReload(undefined), false);
  const throwing = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {},
  };
  assert.equal(claimReload(throwing), false);
});

test("chunk load failures are told apart from other render errors", () => {
  for (const message of [
    "Failed to fetch dynamically imported module: https://x/assets/page-abc.js",
    "Importing a module script failed.",
    "error loading dynamically imported module",
    "Unable to preload CSS for /assets/page.css",
  ])
    assert.equal(isChunkLoadError(new TypeError(message)), true, message);
  assert.equal(
    isChunkLoadError(new Error("Cannot read properties of undefined")),
    false,
  );
  assert.equal(isChunkLoadError(undefined), false);
});

test("the SDK install snippet names the archive npm pack writes for this SDK version", () => {
  const { version } = JSON.parse(
    readFileSync(new URL("../../sdk/package.json", import.meta.url), "utf8"),
  ) as { version: string };
  const snippet = installationFor(version);
  // A fresh checkout has no TypeScript until its dependencies are installed.
  assert.match(snippet, /^npm ci --ignore-scripts\nnpm run build:sdk$/m);
  assert.match(snippet, /^npm pack \.\/sdk$/m);
  assert.ok(snippet.includes(`pulserill-sdk-${version}.tgz`), snippet);
  assert.doesNotMatch(snippet, /@pulserill\/sdk-/);
});

test("typed times accept phone digits without a colon and normalise to HH:MM", () => {
  for (const [typed, expected] of [
    ["930", "09:30"],
    ["0930", "09:30"],
    ["9:30", "09:30"],
    ["09:30", "09:30"],
    ["2359", "23:59"],
    ["000", "00:00"],
  ])
    assert.equal(normaliseTime(typed), expected, typed);
  // Not a time: left as typed, so the form's field error explains it.
  for (const typed of ["2400", "960", "12:3", "abc", ""])
    assert.equal(normaliseTime(typed), typed, typed);
});

test("signing in returns to the requested page and never leaves the Console", () => {
  const origin = "https://console.example";
  for (const path of [
    "/",
    "/incidents/1?app=shop&environment=production#timeline",
    "/services/a%2Fb?app=shop",
    // Encoded, these are names inside this Console, not another host.
    "/%2F%2Fevil.example",
    "/%5Cevil.example",
    "/overview?next=https://evil.example",
  ])
    assert.equal(returnPath(path, origin), path);
  for (const path of [
    undefined,
    null,
    { from: "/traces" },
    "",
    "traces",
    "//evil.example",
    "//evil.example/overview",
    "///evil.example",
    "/\\evil.example",
    "/\\/evil.example",
    "\\\\evil.example",
    "/\t/evil.example",
    "/\n\\evil.example",
    " //evil.example",
    "/.//evil.example",
    "/x/..//evil.example",
    "/x/%2e%2e//evil.example",
    "/./\\evil.example",
    "//[",
    "https://evil.example/overview",
    "https:evil.example",
    "https://console.example/overview",
    "javascript:alert(1)",
    "data:text/html,x",
  ])
    assert.equal(returnPath(path, origin), "/overview", JSON.stringify(path));
});
