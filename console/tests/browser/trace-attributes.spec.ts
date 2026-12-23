import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { test, expect, signIn, register, ingest, settled } from "./fixtures.js";

const scope = "?app=restaurant&environment=production";
const v2Trace = "a".repeat(32),
  v1Trace = "b".repeat(32);
const longUrl = "https://shop.example.test/c/42?" + "q=lamp&".repeat(30);

async function noSeriousViolations(page: Page, label: string) {
  await settled(page);
  const audit = await new AxeBuilder({ page }).analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => ({ label, id: v.id, nodes: v.nodes.map((n) => n.target) })),
  ).toEqual([]);
}
// Screenshots (not committed) start at the attributes, the part under review.
async function capture(page: Page, name: string) {
  const directory = process.env.PULSERILL_SCREENSHOT_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.locator("dialog .dialog-body").evaluate((body) => {
    const heading = body.querySelector(".span-attributes")!;
    body.scrollTop +=
      heading.getBoundingClientRect().top - body.getBoundingClientRect().top;
  });
  await settled(page);
  await page.screenshot({ path: join(directory, name + ".png") });
}
async function openSpan(page: Page, trace: string, name: RegExp) {
  await page.goto(`/traces/${trace}${scope}`);
  await page.getByRole("row", { name }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}
function group(dialog: Locator, heading: string) {
  return dialog.locator(".attribute-group", {
    has: dialog.page().getByRole("heading", { name: heading, exact: true }),
  });
}

test("traces: a v2 span shows grouped attributes and its resource; v1 keeps labels", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    labels: { route: ["/orders"] },
  });
  const now = Date.now();
  await ingest(monitor.origin, key.token, "api", "traces", {
    version: 2,
    resource: {
      attributes: {
        "service.name": "api",
        "service.version": "1.4.2",
        "deployment.environment.name": "production",
        "telemetry.sdk.language": "nodejs",
      },
    },
    spans: [
      {
        traceId: v2Trace,
        spanId: "1".repeat(16),
        name: "GET /c/:id",
        kind: "server",
        start: now - 2000,
        durationMs: 120,
        attributes: {
          "http.request.method": "GET",
          "http.route": "/c/:id",
          "http.response.status_code": 200,
          "url.full": longUrl,
          "pulserill.boundary": "public",
          "feature.flags": ["beta", "fast-checkout"],
          "cache.hit": false,
        },
      },
      {
        traceId: v2Trace,
        spanId: "2".repeat(16),
        parentId: "1".repeat(16),
        name: "SELECT orders",
        kind: "client",
        start: now - 1980,
        durationMs: 40,
        attributes: { "db.system.name": "postgresql" },
      },
    ],
  });
  await ingest(monitor.origin, key.token, "api", "traces", {
    spans: [
      {
        traceId: v1Trace,
        spanId: "3".repeat(16),
        name: "http.request",
        kind: "server",
        start: now - 1500,
        durationMs: 20,
        attributes: { route: "/orders" },
      },
    ],
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page);

  let dialog = await openSpan(page, v2Trace, /GET \/c\/:id/);
  const http = group(dialog, "HTTP");
  await expect(http.locator("dt")).toHaveText([
    "http.request.method",
    "http.response.status_code",
    "http.route",
    "url.full",
  ]);
  await expect(http.locator("dd").nth(1)).toHaveText("200");
  await expect(group(dialog, "PulseRill")).toContainText("public");
  const other = group(dialog, "Other");
  await expect(other).toContainText("[beta, fast-checkout]");
  await expect(other).toContainText("false");
  await expect(
    dialog.getByRole("heading", { name: "Database", exact: true }),
  ).toHaveCount(0);
  const resource = group(dialog, "Resource");
  await expect(resource).toContainText("service.version");
  await expect(resource).toContainText("1.4.2");
  await expect(resource).toContainText("deployment.environment.name");
  // Raw labels JSON is not shown for a v2 span.
  await expect(dialog.getByText("Span labels")).toHaveCount(0);

  // The long value starts collapsed; the control expands it by keyboard.
  const value = http.locator(".attribute-value", { hasText: "shop.example" });
  const expand = http
    .locator("dd")
    .filter({ hasText: "shop.example" })
    .getByRole("button");
  await expect(expand).toHaveAccessibleName("Show all of url.full");
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  const collapsed = (await value.boundingBox())!.height;
  await expand.focus();
  await page.keyboard.press("Enter");
  await expect(expand).toHaveAttribute("aria-expanded", "true");
  await expect(expand).toHaveAccessibleName("Show less of url.full");
  expect((await value.boundingBox())!.height).toBeGreaterThan(collapsed);
  await expect(value).toHaveText(longUrl);
  await page.keyboard.press("Enter");
  await expect(expand).toHaveAttribute("aria-expanded", "false");

  await noSeriousViolations(page, "span-light");
  await capture(page, "span-attributes-light-1440");

  // The child span groups under Database.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page
    .getByRole("row", { name: /SELECT orders/ })
    .first()
    .click();
  await expect(group(dialog, "Database")).toContainText("postgresql");

  // v1 spans keep the short labels block.
  dialog = await openSpan(page, v1Trace, /http\.request/);
  await expect(
    dialog.getByRole("heading", { name: "Span labels" }),
  ).toBeVisible();
  const labels = dialog.locator(".attribute-list > div");
  await expect(labels.filter({ hasText: "route" })).toContainText("/orders");
  await expect(dialog.locator(".attribute-group")).toHaveCount(0);

  await page.emulateMedia({ colorScheme: "dark" });
  dialog = await openSpan(page, v2Trace, /GET \/c\/:id/);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(group(dialog, "HTTP")).toBeVisible();
  await noSeriousViolations(page, "span-dark");
  await capture(page, "span-attributes-dark-1440");

  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    dialog = await openSpan(page, v2Trace, /GET \/c\/:id/);
    await expect(group(dialog, "Resource")).toBeVisible();
    await settled(page);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    // Nothing in the dialog sticks out sideways either.
    expect(
      await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await capture(page, `span-attributes-${scheme}-390`);
  }
});

test("traces: secret-looking attributes stay masked until revealed and never copy", async ({
  page,
  monitor,
}) => {
  const trace = "c".repeat(32);
  // The collector redacts the common credentials before it stores a span. These
  // names are only masked by the Console, so their values reach the page.
  const secrets = {
    authKey: "AUTHKEYSECRET9",
    signature: "sha256=SIGNATURESECRET9",
    connection: "CONNECTIONSECRET9",
    urlTicket: "URLTICKETSECRET9",
  };
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
  });
  await ingest(monitor.origin, key.token, "api", "traces", {
    version: 2,
    resource: { attributes: { "service.name": "api" } },
    spans: [
      {
        traceId: trace,
        spanId: "4".repeat(16),
        name: "POST /checkout",
        kind: "server",
        start: Date.now() - 2000,
        durationMs: 80,
        attributes: {
          "http.request.method": "POST",
          "http.request.header.x-auth-key": secrets.authKey,
          "http.request.header.x-hub-signature-256": [secrets.signature],
          "http.request.header.content-type": "application/json",
          connection_string: secrets.connection,
          "url.full": `https://shop.example.test/checkout?ticket=${secrets.urlTicket}&page=2`,
          "server.address": "shop.example.test",
          "network.protocol.version": "1.1",
          "app.note": "",
          "app.padding": "   ",
          "app.greeting": "שלום world",
          "gen_ai.usage.input_tokens": 512,
        },
      },
    ],
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: monitor.origin,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page);

  const leaked = () =>
    page.evaluate(
      (values) =>
        values.filter((value) =>
          document.documentElement.outerHTML.includes(value),
        ),
      Object.values(secrets),
    );

  const dialog = await openSpan(page, trace, /POST \/checkout/);
  const http = group(dialog, "HTTP");
  await expect(http.locator("dt")).toHaveText([
    "http.request.header.content-type",
    "http.request.header.x-auth-key",
    "http.request.header.x-hub-signature-256",
    "http.request.method",
    "url.full",
  ]);
  // Connection details sit in their own group, not under HTTP.
  await expect(group(dialog, "Connection").locator("dt")).toHaveText([
    "network.protocol.version",
    "server.address",
  ]);
  // Masked by default: no secret anywhere in the page, the rest readable.
  expect(await leaked()).toEqual([]);
  const row = (name: string) =>
    dialog.locator(".attribute-list > div", {
      has: page.getByText(name, { exact: true }),
    });
  await expect(row("url.full")).toContainText(
    "https://shop.example.test/checkout?ticket=••••••••&page=2",
  );
  await expect(row("http.request.header.content-type")).toContainText(
    "application/json",
  );
  await expect(
    row("http.request.header.content-type").getByRole("button"),
  ).toHaveCount(0);
  await expect(row("gen_ai.usage.input_tokens")).toContainText("512");
  await expect(row("app.note")).toContainText("empty string");
  await expect(row("app.padding")).toContainText("whitespace ×3");
  await expect(row("app.greeting").locator(".attribute-value")).toHaveAttribute(
    "dir",
    "auto",
  );
  await expect(dialog.getByRole("button", { name: /^Reveal/ })).toHaveCount(4);

  await noSeriousViolations(page, "secrets-light");

  // Reveal is per row, a toggle, and works from the keyboard.
  const reveal = dialog.getByRole("button", {
    name: "Reveal value of http.request.header.x-auth-key",
  });
  await expect(reveal).toHaveAttribute("aria-pressed", "false");
  await reveal.click();
  await expect(reveal).toHaveAttribute("aria-pressed", "true");
  await expect(row("http.request.header.x-auth-key")).toContainText(
    secrets.authKey,
  );
  expect(await leaked()).toEqual([secrets.authKey]);
  // Esc hides the value again and leaves the dialog open.
  await reveal.focus();
  await page.keyboard.press("Escape");
  await expect(reveal).toHaveAttribute("aria-pressed", "false");
  await expect(dialog).toBeVisible();
  expect(await leaked()).toEqual([]);
  const urlReveal = dialog.getByRole("button", {
    name: "Reveal value of url.full",
  });
  await urlReveal.focus();
  await page.keyboard.press("Space");
  await expect(urlReveal).toHaveAttribute("aria-pressed", "true");
  await expect(row("url.full")).toContainText(secrets.urlTicket);

  // Copy leaves secrets out even while one is revealed, and says so.
  await dialog.getByRole("button", { name: "Copy attributes as JSON" }).click();
  await expect(page.getByText("Secret values left out.")).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  for (const secret of Object.values(secrets))
    expect(copied).not.toContain(secret);
  const parsed = JSON.parse(copied) as Record<string, unknown>;
  expect(parsed["url.full"]).toBe(
    "https://shop.example.test/checkout?ticket=••••••••&page=2",
  );
  expect(parsed["http.request.method"]).toBe("POST");

  // Revealing is not kept: reopening the span shows the masks again.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.emulateMedia({ colorScheme: "dark" });
  const reopened = await openSpan(page, trace, /POST \/checkout/);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(
    reopened.getByRole("button", { name: /^Reveal/ }).first(),
  ).toHaveAttribute("aria-pressed", "false");
  expect(await leaked()).toEqual([]);
  await noSeriousViolations(page, "secrets-dark");
  await reopened
    .getByRole("button", { name: "Reveal value of connection_string" })
    .click();
  await noSeriousViolations(page, "secrets-dark-revealed");
  await capture(page, "span-attributes-secrets-dark-1440");
});
