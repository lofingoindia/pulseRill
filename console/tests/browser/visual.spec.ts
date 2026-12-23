// Standing UI rules (docs/ui-rules.md): custom tooltips, toasts for transient
// feedback, motion that honours reduced motion, and contrast in both themes.
import { test, expect, signIn, register, ingest } from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

type Monitor = Parameters<typeof register>[0];

async function seedTraces(monitor: Monitor) {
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
  // Same elevated-errors data as console-ux.spec.ts, for the Overview audit.
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: { route: "/orders" }, value: 18 },
      { name: "http.errors", labels: { route: "/orders" }, value: 1 },
    ],
  });
  monitor.evaluate();
}

async function noSeriousViolations(page: Page, route: string) {
  const audit = await new AxeBuilder({ page }).analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => ({
        route,
        id: v.id,
        nodes: v.nodes.map((n) => n.target),
      })),
  ).toEqual([]);
}

const traces = "/traces?app=restaurant&environment=production";

test("visual: tooltip shows on hover and keyboard focus, Esc dismisses", async ({
  page,
  monitor,
}) => {
  await seedTraces(monitor);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto(traces);
  const link = page.getByRole("link", { name: `Open trace ${"1".repeat(32)}` });
  await expect(link).toBeVisible();
  await expect(link).not.toHaveAttribute("title");
  const tip = page.getByRole("tooltip").filter({ hasText: "1".repeat(32) });
  // Described even while hidden, so screen readers get the full ID.
  const describedBy = await link.getAttribute("aria-describedby");
  expect(describedBy).toBeTruthy();
  await expect(page.locator(`[id="${describedBy}"]`)).toHaveText(
    "1".repeat(32),
  );
  await expect(tip).toBeHidden();
  await link.hover();
  await expect(tip).toBeVisible();
  // Inside the viewport, next to its trigger.
  const [box, anchor] = await Promise.all([
    tip.boundingBox(),
    link.boundingBox(),
  ]);
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1440);
  expect(Math.abs(box!.y + box!.height - anchor!.y)).toBeLessThan(20);
  await page.mouse.move(0, 0);
  await expect(tip).toBeHidden();
  // Keyboard: Tab onto the link shows it at once; Esc hides it and keeps focus.
  await page
    .getByRole("heading", { name: "Traces", exact: true })
    .first()
    .click();
  for (let step = 0; step < 80; step++) {
    if (await link.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(link).toBeFocused();
  await expect(tip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
  await expect(link).toBeFocused();
  // Icon buttons in the top bar use the same tooltip.
  await page.getByRole("button", { name: "Refresh monitoring data" }).hover();
  await expect(
    page.getByRole("tooltip").filter({ hasText: "Refresh data" }),
  ).toBeVisible();
});

test("visual: copy feedback goes through toasts (success leaves, errors stay, no duplicates)", async ({
  page,
  monitor,
  context,
}) => {
  test.setTimeout(90000);
  await seedTraces(monitor);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto(traces);
  await page
    .getByRole("link", { name: `Open trace ${"1".repeat(32)}` })
    .click();
  await page
    .getByRole("row", { name: /http\.request/ })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  const copy = dialog.getByRole("button", {
    name: "Copy span labels as JSON",
  });
  await copy.click();
  const region = page.getByRole("region", { name: "Notifications" });
  await expect(region).toHaveAttribute("aria-live", "polite");
  const success = region.getByRole("status").filter({
    hasText: "Span labels copied",
  });
  await expect(success).toBeVisible();
  // While a modal is open, toasts sit bottom right on desktop, above the
  // modal but clear of its header and close button.
  const box = (await success.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(900 - 60);
  expect(box.x + box.width).toBeGreaterThan(1440 - 60);
  const close = (await dialog
    .getByRole("button", { name: "Close span" })
    .boundingBox())!;
  const overlaps =
    box.x < close.x + close.width &&
    close.x < box.x + box.width &&
    box.y < close.y + close.height &&
    close.y < box.y + box.height;
  expect(overlaps).toBe(false);
  // Nothing transient is left inline in the dialog.
  await expect(dialog.locator(".notice")).toHaveCount(0);
  // Success leaves on its own.
  await expect(success).toBeHidden({ timeout: 8000 });

  // Clipboard blocked: an error toast that stays until dismissed.
  await page.evaluate(() => {
    navigator.clipboard.writeText = () =>
      Promise.reject(new DOMException("Blocked", "NotAllowedError"));
  });
  await copy.click();
  await copy.click();
  const failure = region.getByRole("alert").filter({
    hasText: "Couldn't copy",
  });
  // The same message twice is one toast, not a stack of copies.
  await expect(failure).toHaveCount(1);
  await expect(failure).toHaveClass(/error/);
  await page.waitForTimeout(9500);
  await expect(failure).toBeVisible();
  await failure.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(failure).toHaveCount(0);

  // Mobile: toasts sit at the bottom, full width.
  await page.setViewportSize({ width: 390, height: 844 });
  await copy.click();
  const mobile = region.getByRole("alert").first();
  await expect(mobile).toBeVisible();
  const mobileBox = (await mobile.boundingBox())!;
  expect(mobileBox.y + mobileBox.height).toBeGreaterThan(844 - 40);
  expect(mobileBox.width).toBeGreaterThan(390 - 40);
});

test("visual: panels and menus animate, and reduced motion turns it off", async ({
  page,
  monitor,
}) => {
  await seedTraces(monitor);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto(traces);
  const filters = page.getByRole("group", { name: "Trace filters" });
  const panel = page.getByRole("dialog", { name: "More filters" });
  const durations = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((node) => getComputedStyle(node).transitionDuration);
  expect(await durations(".more-filters-panel")).toMatch(/0\.15s/);
  expect(await durations(".select-menu")).toMatch(/0\.15s/);
  await filters.getByRole("button", { name: "More filters" }).click();
  await expect(panel).toBeVisible();
  await expect(panel).toHaveCSS("opacity", "1");

  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const selector of [".more-filters-panel", ".select-menu"])
    expect(
      (await durations(selector))
        .split(",")
        .every((value) => value.trim() === "0s"),
      selector,
    ).toBe(true);
  // Closing is immediate too: no exit transition keeps it on screen.
  await filters.getByRole("button", { name: "More filters" }).click();
  await expect(panel).toBeHidden();
});

for (const scheme of ["light", "dark"] as const)
  test(`visual: no serious axe findings on Overview and Traces in ${scheme} theme`, async ({
    page,
    monitor,
  }) => {
    await seedTraces(monitor);
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page);
    await page.goto("/overview?app=restaurant&environment=production");
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    await expect(page.locator(".overview-headline .reason-chip")).toHaveCount(
      3,
    );
    await expect(
      page.getByRole("status", { name: "Loading measurements" }),
    ).toHaveCount(0);
    await noSeriousViolations(page, `overview-${scheme}`);
    await page.goto(traces);
    await expect(page.getByRole("link", { name: /^Open trace / })).toHaveCount(
      2,
    );
    await noSeriousViolations(page, `traces-${scheme}`);
    // Open menu and panel states are audited too.
    await page
      .getByRole("group", { name: "Trace filters" })
      .getByRole("button", { name: "More filters" })
      .click();
    // Audit the settled panel, not a frame of its opening fade.
    await page
      .locator(".more-filters-panel")
      .evaluate((element) =>
        Promise.all(
          element
            .getAnimations({ subtree: true })
            .map((animation) => animation.finished),
        ),
      );
    await noSeriousViolations(page, `traces-filters-${scheme}`);
  });
