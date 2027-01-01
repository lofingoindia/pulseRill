import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  test,
  expect,
  signIn,
  selectOption,
  e2eOrigin,
  settled,
} from "./fixtures.js";
import type { Page } from "@playwright/test";

async function capture(page: Page, name: string) {
  const directory = process.env.PULSERILL_SCREENSHOT_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(directory, name + ".png") });
}
async function accessible(page: Page, label: string) {
  // Axe reads computed colours: audit settled frames, not a dialog's fade-in.
  await settled(page);
  const result = await new AxeBuilder({ page }).analyze();
  expect(
    result.violations
      .filter((value) => ["serious", "critical"].includes(value.impact ?? ""))
      .map((value) => ({
        id: value.id,
        nodes: value.nodes.map((node) => node.target),
      })),
    label,
  ).toEqual([]);
}
const luminance = (color: string) => {
  const [r, g, b] = color
    .match(/[\d.]+/g)!
    .slice(0, 3)
    .map((value) => Number(value) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

for (const [name, scheme, stored] of [
  ["system dark", "dark", null],
  ["stored dark on a light system", "light", "dark"],
] as const)
  test(`theme boot: ${name} paints dark before the app loads`, async ({
    browser,
    monitor,
  }) => {
    expect(monitor.origin).toBe(e2eOrigin);
    const context = await browser.newContext({
      colorScheme: scheme,
      baseURL: e2eOrigin,
    });
    const page = await context.newPage();
    await page.addInitScript((value) => {
      if (value) localStorage.setItem("pulserill-theme", value);
      const record = () => {
        const root = document.documentElement;
        (window as unknown as { boot: unknown }).boot = {
          theme: root.dataset.theme,
          background: getComputedStyle(root).backgroundColor,
          scheme: getComputedStyle(root).colorScheme,
          app: Boolean(document.querySelector("#root")?.childElementCount),
        };
      };
      document.addEventListener("DOMContentLoaded", record, { once: true });
    }, stored);
    await page.goto("/login");
    const boot = await page.evaluate(
      () =>
        (
          window as unknown as {
            boot: {
              theme: string;
              background: string;
              scheme: string;
              app: boolean;
            };
          }
        ).boot,
    );
    // React hasn't rendered yet; the boot script has already set the theme.
    expect(boot.app).toBe(false);
    expect(boot.theme).toBe("dark");
    expect(boot.scheme).toBe("dark");
    expect(luminance(boot.background), JSON.stringify(boot)).toBeLessThan(0.12);
    await context.close();
  });

test("login follows the theme, keeps a quiet pointer focus and shows design-system field errors", async ({
  page,
  monitor,
}) => {
  expect(monitor.origin).toBe(e2eOrigin);
  const logins: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/console/auth/login"))
      logins.push(request.url());
  });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.goto("/login");
      await expect(
        page.getByRole("heading", { name: "Welcome to PulseRill" }),
      ).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
      const card = await page
        .locator(".auth-inner")
        .evaluate((element) => getComputedStyle(element).borderColor);
      const form = await page
        .locator(".auth-layout")
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      if (scheme === "dark") {
        expect(luminance(form)).toBeLessThan(0.12);
        expect(luminance(card)).toBeLessThan(0.25);
      } else expect(luminance(form)).toBeGreaterThan(0.85);
      // Same accent as the dashboard (--pr-accent in each theme).
      await expect(
        page.getByRole("button", { name: "Sign in", exact: true }),
      ).toHaveCSS(
        "background-color",
        scheme === "dark" ? "rgb(56, 191, 161)" : "rgb(15, 122, 104)",
      );
      await accessible(page, `login ${scheme} ${width}`);
      await capture(page, `login-${scheme}-${width}`);
    }
  }

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/login");
  const username = page.getByLabel("Username", { exact: true });
  // A click focuses quietly: accent border, no halo, no outline ring.
  await username.click();
  await expect(username).toHaveCSS("box-shadow", "none");
  await expect(username).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  // The keyboard gets the clear ring.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(username).toBeFocused();
  await expect(username).not.toHaveCSS("box-shadow", "none");
  await expect(username).toHaveCSS("outline-style", "solid");

  // No native bubble: the form doesn't validate natively, and the field
  // shows its own message, linked for screen readers.
  await expect(page.locator(".auth-inner form")).toHaveAttribute(
    "novalidate",
    "",
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(username).toHaveAttribute("aria-invalid", "true");
  await expect(username).toBeFocused();
  await expect(username).toHaveAccessibleDescription("Required.");
  await expect(page.locator(".field-error")).toHaveCount(2);
  await username.fill("ow");
  await page.getByLabel("Password", { exact: true }).fill("x");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(username).toHaveAccessibleDescription(
    "Use at least 3 characters.",
  );
  await expect(page.locator(".field-error")).toHaveCount(1);
  await capture(page, "login-field-error");
  await username.fill("owner");
  await expect(page.locator(".field-error")).toHaveCount(0);
  expect(logins).toHaveLength(0);
});

test("tabs, custom checkbox, date-time range and danger button in both themes", async ({
  page,
  monitor,
}) => {
  expect(monitor.origin).toBe(e2eOrigin);
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);

  // WAI-ARIA tabs on the account page.
  await page.goto("/account");
  const tablist = page.getByRole("tablist", { name: "Account sections" });
  await expect(tablist).toBeVisible();
  const security = tablist.getByRole("tab", { name: "Security & sessions" });
  await expect(security).toHaveAttribute("aria-selected", "true");
  await expect(security).toHaveAttribute("tabindex", "0");
  await expect(
    page.getByRole("tabpanel", { name: "Security & sessions" }),
  ).toBeVisible();
  await security.focus();
  await page.keyboard.press("ArrowRight");
  const second = tablist.getByRole("tab").nth(1);
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(security).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("End");
  const last = tablist.getByRole("tab", { name: "Security activity" });
  await expect(last).toBeFocused();
  await expect(
    page.getByRole("tabpanel", { name: "Security activity" }),
  ).toBeVisible();
  await page.keyboard.press("Home");
  await expect(security).toBeFocused();
  await expect(security).toHaveAttribute("aria-selected", "true");

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    // Let colour transitions from the theme switch settle before axe.
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await accessible(page, `account ${scheme}`);
    await capture(page, `tabs-account-${scheme}`);
    await page.getByRole("button", { name: "Sign out all sessions" }).click();
    const dialog = page.getByRole("dialog");
    const danger = dialog.getByRole("button", { name: "Revoke all sessions" });
    await expect(danger).toBeVisible();
    await accessible(page, `danger dialog ${scheme}`);
    await capture(page, `danger-dialog-${scheme}`);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }

  // In-app field errors: the operator form's username pattern, the
  // required audit reason and current password, with no native bubble.
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("tab", { name: "Operators" }).click();
  await page.getByRole("button", { name: "Add operator" }).click();
  const create = page.getByRole("dialog");
  await create.getByLabel("Username").fill("a b");
  await create.getByRole("button", { name: "Save secure change" }).click();
  const user = create.getByLabel("Username");
  await expect(user).toHaveAttribute("aria-invalid", "true");
  await expect(user).toBeFocused();
  await expect(create.getByLabel("Audit reason")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  // Username pattern, audit reason and the required current password.
  await expect(create.getByLabel("Current password")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(create.locator(".field-error")).toHaveCount(3);
  await accessible(page, "operator form errors");
  await capture(page, "operator-field-errors");
  await page.keyboard.press("Escape");
  await expect(create).toHaveCount(0);

  // Custom checkbox: drawn by the design system, still a real checkbox.
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/performance");
  const compare = page.getByRole("checkbox", {
    name: "Compare with previous period",
  });
  await expect(compare).toHaveCSS("appearance", "none");
  await compare.focus();
  await page.keyboard.press("Space");
  await expect(compare).toBeChecked();
  await expect(compare).toHaveCSS("background-color", "rgb(15, 122, 104)");
  await capture(page, "checkbox-checked-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(compare).toHaveCSS("background-color", "rgb(56, 191, 161)");
  await capture(page, "checkbox-checked-dark");

  // Date-time range: no native picker; a keyboard-usable calendar grid.
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await selectOption(page, "Time range", "custom");
    const range = page.getByRole("dialog", { name: "Custom time range" });
    await expect(range.locator('input[type="datetime-local"]')).toHaveCount(0);
    const grid = range.getByRole("grid");
    await expect(grid).toBeVisible();
    // Let the dialog's entry animation finish before axe reads colours.
    await page.waitForTimeout(300);
    await accessible(page, `range ${scheme}`);
    await capture(page, `date-range-${scheme}`);
    if (scheme === "light") {
      const today = grid.locator('[aria-current="date"]');
      // Keys pressed in quick succession all count, across months too.
      await today.click();
      await page.keyboard.press("PageUp");
      await page.keyboard.press("PageUp");
      await expect(range.getByRole("heading", { level: 3 })).toHaveText(
        await page.evaluate(() => {
          const now = new Date();
          return new Date(
            now.getFullYear(),
            now.getMonth() - 2,
          ).toLocaleDateString(undefined, { month: "long", year: "numeric" });
        }),
      );
      // So does one after a click on a day of the month before or after.
      const outside = grid.locator(".outside").first();
      while (!(await outside.count())) await page.keyboard.press("PageUp");
      await outside.click();
      await expect(grid.locator(":focus")).toHaveCount(1);
      while (!(await today.count())) await page.keyboard.press("PageDown");
      await today.click();
      await expect(today).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("Enter");
      await expect(grid.locator('[aria-selected="true"]')).toHaveCount(1);
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      await expect(grid.locator('[aria-selected="true"]')).toHaveCount(2);
      // Future days can't be picked.
      await page.keyboard.press("PageDown");
      await expect(grid.locator(":focus")).toHaveAttribute(
        "aria-current",
        "date",
      );
      const from = range.getByLabel("From time, 24-hour");
      await from.fill("25:00");
      await range.getByRole("button", { name: "Apply range" }).click();
      await expect(from).toHaveAttribute("aria-invalid", "true");
      await expect(range.locator(".field-error")).toContainText(
        "Use 24-hour time",
      );
      await from.fill("08:30");
      await range.getByLabel("To time, 24-hour").fill("09:15");
      await range.getByRole("button", { name: "Apply range" }).click();
      await expect(range).toHaveCount(0);
      const url = new URL(page.url());
      const start = new Date(Number(url.searchParams.get("from")));
      const end = new Date(Number(url.searchParams.get("to")));
      expect(start.getHours() * 60 + start.getMinutes()).toBe(8 * 60 + 30);
      expect(end.getHours() * 60 + end.getMinutes()).toBe(9 * 60 + 15);
      expect(Math.round((end.getTime() - start.getTime()) / 3600000)).toBe(
        24 + 1,
      );
    } else await page.keyboard.press("Escape");
  }
});

test.describe("touch", () => {
  test.use({ hasTouch: true });
  test("a tap runs a named button without popping its tooltip; a tap on a hint shows it", async ({
    page,
    monitor,
  }) => {
    expect(monitor.origin).toBe(e2eOrigin);
    await signIn(page);
    const tooltips = page.locator('[role="tooltip"]:popover-open');
    await page.getByRole("button", { name: "Switch to dark mode" }).tap();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(tooltips).toHaveCount(0);
    // The stream pill has no action: a tap explains it.
    await page.locator(".stream-state").tap();
    await expect(tooltips).toHaveCount(1);
    await expect(tooltips).toContainText(/Last signal|Awaiting stream/);
  });
});
