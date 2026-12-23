import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test, expect } from "./fixtures.js";

test("login is responsive and password visibility works with the keyboard without signing in", async ({
  page,
  monitor,
}) => {
  const loginRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/console/auth/login"))
      loginRequests.push(request.url());
  });
  await page.goto("/login");
  await expect(
    page.getByRole("heading", { name: "Welcome to PulseRill" }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const directory = resolve(
    process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
  );
  mkdirSync(directory, { recursive: true });
  for (const [name, width, height] of [
    ["reference", 1536, 1024],
    ["tablet", 834, 1112],
    ["mobile", 390, 844],
    ["small-mobile", 320, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: resolve(directory, `login-${name}.png`),
      fullPage: true,
    });
    const result = await new AxeBuilder({ page }).analyze();
    expect(
      result.violations.map((violation) => ({
        id: violation.id,
        nodes: violation.nodes.map((node) => node.target),
      })),
    ).toEqual([]);
  }
  const password = page.getByLabel("Password", { exact: true });
  await password.fill("Visibility-test-password");
  const reveal = page.getByRole("button", { name: "Show password" });
  await reveal.focus();
  await reveal.press("Enter");
  await expect(password).toHaveAttribute("type", "text");
  await expect(password).toHaveValue("Visibility-test-password");
  await page.getByRole("button", { name: "Hide password" }).press("Space");
  await expect(password).toHaveAttribute("type", "password");
  expect(loginRequests).toHaveLength(0);
  expect(monitor.store.all("SELECT * FROM console_sessions")).toHaveLength(0);
  await page.getByLabel("Username", { exact: true }).fill("owner");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeEnabled();
  expect(loginRequests).toHaveLength(1);
});
