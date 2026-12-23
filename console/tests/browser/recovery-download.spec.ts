import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./fixtures.js";
import { testPassword } from "../harness.js";
import { totp } from "../../server/auth/crypto.js";
import type { AuthSession } from "../../src/api/types.js";

test.use({ timezoneId: "Asia/Kolkata" });

test("recovery codes copy unchanged and download with account, installation and the local date", async ({
  page,
  monitor,
}) => {
  await page.clock.setFixedTime(new Date("2026-10-09T23:30:00+05:30"));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: monitor.origin,
  });
  await page.goto("/login");
  await page.getByLabel("Username", { exact: true }).fill("owner");
  await page.getByLabel("Password", { exact: true }).fill(testPassword);
  const enrollment = page.waitForResponse((response) =>
    response.url().endsWith("/console/auth/enrollment"),
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const { secret } = await (await enrollment).json();
  await page
    .getByLabel("Verification code", { exact: true })
    .fill(totp(secret));
  const verified = page.waitForResponse((response) =>
    response.url().endsWith("/console/auth/verify"),
  );
  await page.getByRole("button", { name: "Verify and continue" }).click();
  const { recoveryCodes: codes } = (await (
    await verified
  ).json()) as AuthSession;
  expect(codes).toHaveLength(10);
  await expect(
    page.getByRole("heading", { name: "Save your recovery codes" }),
  ).toBeVisible();
  // Cross local midnight after enrollment, while the UTC date is still October 9.
  await page.clock.setFixedTime(new Date("2026-10-10T00:30:00+05:30"));
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Copied", exact: true }),
  ).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.replace(/\r\n/g, "\n")).toBe(codes!.join("\n"));
  const downloadButton = page.getByRole("button", {
    name: "Download",
    exact: true,
  });
  await downloadButton.focus();
  const downloaded = page.waitForEvent("download");
  await downloadButton.press("Enter");
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe(
    "pulserill-recovery-codes-owner-2026-10-10.txt",
  );
  const path = await download.path();
  expect(path).not.toBeNull();
  const content = await readFile(path!, "utf8");
  expect(content).toContain("Platform: PulseRill Console");
  expect(content).toContain("Date: 2026-10-10");
  expect(content).toContain("Account: owner");
  expect(content).toContain(`Installation: ${monitor.origin}`);
  expect(content).toContain("Reference: PulseRill / owner / 2026-10-10");
  expect(
    content.split(/\r?\n/).filter((line) => codes!.includes(line)),
  ).toEqual(codes);
  expect(
    await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }),
    ),
  ).not.toContain(codes![0]);
  mkdirSync(
    resolve(process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots"),
    { recursive: true },
  );
  for (const [name, width, height] of [
    ["desktop", 1536, 1024],
    ["mobile", 390, 844],
    ["small-mobile", 320, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await expect(downloadButton).toBeVisible();
    await page.screenshot({
      path: resolve(
        process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
        `recovery-download-${name}.png`,
      ),
      fullPage: true,
      mask: [page.locator(".code-block pre")],
      maskColor: "#f5f9f3",
    });
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  }
  await page.getByRole("button", { name: "I saved my codes" }).click();
  await expect(
    page.getByRole("heading", { name: /A clear view starts here|Overview/ }),
  ).toBeVisible();
});
