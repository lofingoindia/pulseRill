// Review screenshots for the visual polish pass. Not part of the normal suite:
// runs only with PULSERILL_UI_SCREENSHOTS=1, and writes PNGs outside the repo
// (PULSERILL_UI_SCREENSHOT_DIR, default ws6a-screenshots/visual).
import { test, expect, signIn, register, ingest } from "./fixtures.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

const enabled = process.env.PULSERILL_UI_SCREENSHOTS === "1";
const directory =
  process.env.PULSERILL_UI_SCREENSHOT_DIR ??
  "/mnt/project-files/pulserill/ws6a-screenshots/visual";
const scope = "app=restaurant&environment=production";

test.skip(!enabled, "set PULSERILL_UI_SCREENSHOTS=1 to capture review shots");

async function seed(monitor: Parameters<typeof register>[0]) {
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests", "http.errors"],
    labels: { route: ["/orders"] },
  });
  const now = Date.now();
  await ingest(monitor.origin, key.token, "api", "traces", {
    spans: [
      {
        traceId: "1".repeat(32),
        spanId: "1".repeat(16),
        name: "http.request",
        kind: "server",
        start: now - 2000,
        durationMs: 900,
        boundary: "public",
        captureReason: "slow",
        attributes: { route: "/orders" },
      },
      {
        traceId: "2".repeat(32),
        spanId: "2".repeat(16),
        name: "http.request",
        kind: "server",
        start: now - 1500,
        durationMs: 20,
        error: "server_error",
        boundary: "public",
        captureReason: "error",
        attributes: {},
      },
    ],
  });
  // The elevated-errors case from console-ux.spec.ts: 1 of 18 failed, no
  // heartbeat yet.
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: { route: "/orders" }, value: 18 },
      { name: "http.errors", labels: { route: "/orders" }, value: 1 },
    ],
  });
  monitor.evaluate();
}

async function shot(page: Page, name: string, fullPage = false) {
  mkdirSync(directory, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(directory, `${name}.png`), fullPage });
}

async function settled(page: Page) {
  await expect(
    page.getByRole("status", { name: "Loading measurements" }),
  ).toHaveCount(0);
  await page.waitForTimeout(300);
}

for (const scheme of ["light", "dark"] as const)
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const)
    test(`screenshots: ${scheme} ${width}x${height}`, async ({
      page,
      monitor,
      context,
    }) => {
      test.setTimeout(120000);
      await seed(monitor);
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height });
      await signIn(page);
      const tag = `${scheme}-${width}x${height}`;
      await page.goto(`/overview?${scope}`);
      await expect(page.locator(".overview-headline .reason-chip")).toHaveCount(
        3,
      );
      await settled(page);
      await shot(page, `overview-${tag}`);
      await shot(page, `overview-full-${tag}`, true);
      await page.goto(`/services?${scope}`);
      await settled(page);
      await shot(page, `services-${tag}`);
      await page.goto(`/traces?${scope}`);
      await expect(
        page.getByRole("link", { name: /^Open trace / }),
      ).toHaveCount(2);
      await settled(page);
      await shot(page, `traces-${tag}`);
      // A tooltip on the full trace ID.
      if (width > 600) {
        await page
          .getByRole("link", { name: `Open trace ${"1".repeat(32)}` })
          .hover();
        await expect(page.getByRole("tooltip")).toBeVisible();
        await page.waitForTimeout(250);
        await shot(page, `tooltip-${tag}`);
        await page.mouse.move(0, 0);
      }
      // Span dialog with a success toast, then an error toast.
      await page
        .getByRole("link", { name: `Open trace ${"1".repeat(32)}` })
        .click();
      await page
        .getByRole("row", { name: /http\.request/ })
        .first()
        .click();
      const dialog = page.getByRole("dialog");
      await dialog
        .getByRole("button", {
          name: "Copy span labels as JSON",
        })
        .click();
      await expect(
        page.getByText("Span labels copied", { exact: true }),
      ).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, `dialog-toast-success-${tag}`);
      await page.evaluate(() => {
        navigator.clipboard.writeText = () =>
          Promise.reject(new DOMException("Blocked", "NotAllowedError"));
      });
      await dialog
        .getByRole("button", {
          name: "Copy span labels as JSON",
        })
        .click();
      await expect(
        page.getByText("Couldn't copy", { exact: true }),
      ).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, `dialog-toast-error-${tag}`);
    });

test("screenshots: More filters opening, three frames", async ({
  page,
  monitor,
}) => {
  await seed(monitor);
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto(`/traces?${scope}`);
  await settled(page);
  // Slow the real transition down so the middle frame can be captured; the
  // shipped duration is --pr-duration-fast (150 ms).
  // The security policy refuses a style element, as it should.
  await page.evaluate(() => {
    const slow = new CSSStyleSheet();
    slow.replaceSync(":root { --pr-duration-fast: 2400ms !important; }");
    document.adoptedStyleSheets = [slow];
  });
  const filters = page.getByRole("group", { name: "Trace filters" });
  const region = await filters.boundingBox();
  const clip = {
    x: Math.max(0, region!.x - 16),
    y: Math.max(0, region!.y - 16),
    width: 760,
    height: 300,
  };
  mkdirSync(directory, { recursive: true });
  await page.screenshot({
    path: join(directory, "more-filters-1-closed.png"),
    clip,
  });
  await filters.getByRole("button", { name: "More filters" }).click();
  await page.waitForTimeout(180);
  await page.screenshot({
    path: join(directory, "more-filters-2-mid.png"),
    clip,
  });
  await page.waitForTimeout(2400);
  await page.screenshot({
    path: join(directory, "more-filters-3-open.png"),
    clip,
  });
});
