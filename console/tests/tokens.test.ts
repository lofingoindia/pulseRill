// Contrast floors for tokens that axe can't check (or only checks on the pages
// it visits): control boundaries are non-text, so WCAG 1.4.11 asks 3:1 against
// every surface they sit on; text pairs need 4.5:1 (WCAG 1.4.3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) =>
  readFileSync(new URL(`../src/styles/${path}`, import.meta.url), "utf8");
const css = read("tokens.css");

function block(selector: string): Record<string, string> {
  const start = css.indexOf(selector + " {");
  assert.ok(start >= 0, selector);
  const body = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries(
    [...body.matchAll(/(--pr-[\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map(
      ([, name, value]) => [name, value],
    ),
  );
}

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

const light = block(":root");
const dark = { ...light, ...block(':root[data-theme="dark"]') };

for (const [theme, tokens] of [
  ["light", light],
  ["dark", dark],
] as const)
  test(`form-control edges reach 3:1 in ${theme}`, () => {
    const edge = tokens["--pr-control-border"];
    assert.ok(edge, "--pr-control-border is defined");
    for (const surface of [
      "--pr-surface",
      "--pr-canvas",
      "--pr-sunken",
      "--pr-hover",
    ]) {
      const ratio = contrast(edge, tokens[surface]);
      assert.ok(ratio >= 3, `${surface}: ${ratio.toFixed(2)}:1`);
    }
  });

const textPairs: [ink: string, ground: string][] = [
  // Placeholders, drawn at full strength on the field.
  ["--pr-muted", "--pr-surface"],
  ["--pr-muted", "--pr-login-glow"],
  // The waterfall's duration label on its surface tab (traces.css em.inside).
  ["--pr-text-secondary", "--pr-surface"],
  // Status badges and tone chips: each ink on the surface and its soft fill.
  ...(["ok", "warn", "error", "neutral", "info", "idle"] as const).flatMap(
    (tone): [string, string][] => [
      [`--pr-${tone}`, "--pr-surface"],
      [`--pr-${tone}`, `--pr-${tone}-soft`],
    ],
  ),
];

for (const [theme, tokens] of [
  ["light", light],
  ["dark", dark],
] as const)
  test(`text pairs reach 4.5:1 in ${theme}`, () => {
    for (const [ink, ground] of textPairs) {
      assert.ok(tokens[ink] && tokens[ground], `${ink} / ${ground} defined`);
      const ratio = contrast(tokens[ink], tokens[ground]);
      assert.ok(ratio >= 4.5, `${ink} on ${ground}: ${ratio.toFixed(2)}:1`);
    }
  });

test("form controls draw their edge with --pr-control-border", () => {
  const components = read("components.css");
  for (const selector of [".search input,", ".select-trigger {"]) {
    const start = components.indexOf(selector);
    assert.ok(start >= 0, selector);
    const rule = components.slice(start, components.indexOf("}", start));
    assert.match(
      rule,
      /border: 1px solid var\(--pr-control-border\)/,
      selector,
    );
  }
  for (const file of ["components.css", "login-base.css", "login.css"])
    assert.doesNotMatch(
      read(file),
      /input[^{}]*\{[^}]*border: 1px solid var\(--pr-border-strong\)/,
      file,
    );
});

test("placeholders are not faded below their token", () => {
  for (const file of ["components.css", "login-base.css", "login.css"])
    for (const [, rule] of read(file).matchAll(
      /::placeholder[^{]*\{([^}]*)\}/g,
    ))
      assert.doesNotMatch(rule, /opacity:\s*0?\.\d/, file);
});

test("the waterfall label never sits on a series fill", () => {
  const traces = read("pages/traces.css");
  const start = traces.indexOf(".waterfall-track > em.inside {");
  assert.ok(start >= 0);
  const rule = traces.slice(start, traces.indexOf("}", start));
  assert.match(rule, /background: var\(--pr-surface\)/);
  assert.match(rule, /color: var\(--pr-text-secondary\)/);
});

test("the browser's theme-color starts as each theme's surface", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const colors = [
    ...html.matchAll(
      /<meta\s+name="theme-color"\s+media="\(prefers-color-scheme: (light|dark)\)"\s+content="([^"]+)"/g,
    ),
  ].map(([, theme, color]) => [theme, color]);
  assert.deepEqual(colors, [
    ["light", light["--pr-surface"]],
    ["dark", dark["--pr-surface"]],
  ]);
});
