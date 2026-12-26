import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test, expect, register } from "./fixtures.js";
import { testPassword } from "../harness.js";
import { totp } from "../../server/auth/crypto.js";
import { createUser } from "../../server/auth/identity.js";
import type { AuthSession } from "../../src/api/types.js";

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

test("signing in opens the page that was asked for, after every step and after the session ends", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await createUser(
    monitor.store,
    "viewer",
    testPassword,
    "Viewer",
    [{ app: "restaurant", environment: "production" }],
    true,
  );
  const heading = page.getByRole("heading", { name: "Welcome to PulseRill" }),
    asked = "/services/api?app=restaurant&environment=production&tab=traces";
  const credentials = async (password: string) => {
    await page.getByLabel("Username", { exact: true }).fill("viewer");
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  };
  // A temporary password, then MFA enrollment and recovery codes.
  await page.goto(asked);
  await expect(heading).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
  await credentials(testPassword);
  const password = "Chosen-permanent-password-2026",
    enrollment = page.waitForResponse("**/console/auth/enrollment");
  await page.getByLabel("Permanent password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Set password" }).click();
  const { secret } = (await (await enrollment).json()) as { secret: string };
  const verified = page.waitForResponse("**/console/auth/verify");
  await page.getByLabel("Verification code").fill(totp(secret));
  await page.getByRole("button", { name: "Verify and continue" }).click();
  const { recoveryCodes } = (await (await verified).json()) as AuthSession;
  await page.getByRole("button", { name: "I saved my codes" }).click();
  await expect(page).toHaveURL(asked);
  await expect(page.getByRole("heading", { name: "api" })).toBeVisible();

  // Each code works once, and so does each recovery code.
  const signInAgain = async () => {
    await credentials(password);
    await page.getByLabel("Verification code").fill(recoveryCodes!.pop()!);
    await page.getByRole("button", { name: "Verify and continue" }).click();
  };
  await page.goto("/incidents?app=restaurant&environment=production");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  // The live stream notices within five seconds.
  monitor.store.run("DELETE FROM console_sessions");
  await expect(heading).toBeVisible();
  // It survives a reload of the sign-in page.
  await page.reload();
  await signInAgain();
  await expect(page).toHaveURL(
    "/incidents?app=restaurant&environment=production",
  );

  // Signing out on purpose starts over.
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(heading).toBeVisible();
  await signInAgain();
  await expect(page).toHaveURL(/\/overview(\?|$)/);

  // Another site is never opened, whatever the page's history says.
  await page.context().clearCookies();
  await page.goto("/login");
  await page.evaluate(() =>
    history.replaceState({ usr: { from: "//evil.example/" }, key: "x" }, ""),
  );
  await page.reload();
  await signInAgain();
  await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:\d+\/overview(\?|$)/);
});
