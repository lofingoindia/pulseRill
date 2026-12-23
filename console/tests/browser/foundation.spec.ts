import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
  e2eOrigin,
} from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const evidence = process.env.PULSERILL_SCREENSHOT_DIR;
async function capture(page: Parameters<typeof signIn>[0], name: string) {
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true });
  await page.evaluate(() =>
    window.scrollTo({ top: 0, left: 0, behavior: "instant" }),
  );
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(evidence, name + ".png"),
    animations: "disabled",
    fullPage: name.startsWith("login-"),
  });
}
async function accessible(page: Parameters<typeof signIn>[0]) {
  const audit = await new AxeBuilder({ page }).analyze();
  expect(
    audit.violations.map((v) => ({
      id: v.id,
      targets: v.nodes.map((n) => n.target),
    })),
  ).toEqual([]);
}

test("foundation: empty Overview, range validation and modal drawer retain keyboard and scope behavior", async ({
  page,
  monitor,
}) => {
  expect(monitor.origin).toBe(e2eOrigin);
  await page.setViewportSize({ width: 1536, height: 1024 });
  await signIn(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Overview" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Connect your first application" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Create an application" }),
  ).toHaveAttribute("href", "/applications");
  await expect(page.locator(".welcome-steps li")).toHaveCount(3);
  await capture(page, "overview-empty-desktop");
  await accessible(page);
  await selectOption(page, "Time range", "custom");
  const range = page.getByRole("dialog", { name: "Custom time range" });
  // One day, with the end time before the start time.
  await range.locator('[role="gridcell"][aria-current="date"]').click();
  await range.getByLabel("From time, 24-hour").fill("12:00");
  await range.getByLabel("To time, 24-hour").fill("11:00");
  await range.getByRole("button", { name: "Apply range" }).click();
  await expect(range.getByRole("alert")).toContainText("valid past interval");
  await capture(page, "custom-range-error-desktop");
  await accessible(page);
  await page.keyboard.press("Escape");
  await expect(range).toHaveCount(0);
  // Desktop scope controls live in the topbar; focus returns to the range.
  await expect(
    page.getByRole("combobox", { name: "Time range", exact: true }),
  ).toBeFocused();
  // Dismissing invalid input must not leave stale validation in the next dialog.
  await selectOption(page, "Time range", "custom");
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");

  for (const [name, width, height] of [
    ["tablet", 834, 1112],
    ["mobile", 390, 844],
    ["small", 320, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await expect(
      page.getByRole("navigation", { name: "Primary navigation" }),
    ).toHaveCount(0);
    await capture(page, `overview-empty-${name}`);
    const trigger = page.getByRole("button", { name: "Open navigation" });
    await trigger.click();
    const drawer = page.getByRole("dialog", { name: "Primary navigation" });
    await expect(drawer).toBeVisible();
    await expect(
      drawer.getByRole("button", { name: "Close navigation" }),
    ).toBeVisible();
    await expect(
      drawer.getByRole("link", { name: "Overview", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await page.keyboard.press("Shift+Tab");
    expect(
      await drawer.evaluate((element) =>
        element.contains(document.activeElement),
      ),
    ).toBe(true);
    await page.keyboard.press("Tab");
    expect(
      await drawer.evaluate((element) =>
        element.contains(document.activeElement),
      ),
    ).toBe(true);
    await capture(page, `navigation-${name}`);
    await accessible(page);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await drawer.getByRole("button", { name: "Close navigation" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("link", { name: "Services", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Primary navigation" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Services", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.setViewportSize({ width: 1536, height: 1024 });
  await expect(
    page.getByRole("dialog", { name: "Primary navigation" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("navigation", { name: "Primary navigation" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open navigation" }),
  ).toBeHidden();
});

test("foundation: populated Overview uses accepted measurements and scoped links", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests", "http.errors", "http.duration"],
    labels: { route: ["/health"] },
  });
  await ingest(monitor.origin, key.token, "api", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: { route: "/health" }, value: 18 },
      { name: "http.errors", labels: { route: "/health" }, value: 1 },
      {
        name: "http.duration",
        labels: { route: "/health" },
        count: 18,
        sum: 500,
        buckets: [0, 0, 10, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ],
  });
  monitor.evaluate();
  await page.setViewportSize({ width: 1536, height: 1024 });
  await signIn(page);
  await page.goto("/overview?app=restaurant&environment=production");
  await expect(
    page.getByRole("img", { name: /Requests per bucket/ }),
  ).toBeVisible();
  const kpi = (label: string) =>
    page
      .locator(".kpi")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator("strong");
  await expect(kpi("Requests")).toHaveText("18");
  await expect(kpi("Error rate")).toHaveText("5.56%");
  await expect(page.getByRole("link", { name: /Web API/ })).toHaveAttribute(
    "href",
    /app=restaurant.*environment=production/,
  );
  // Technical explanations are disclosed on demand; missing-data semantics remain accessible.
  const values = page.locator(".chart-data").first();
  await expect(values).not.toHaveAttribute("open", "");
  await expect(values.getByText(/Gaps mean nothing was reported/)).toBeHidden();
  await values.getByText("View data", { exact: true }).click();
  await expect(
    values.getByText(/Gaps mean nothing was reported/),
  ).toBeVisible();
  await expect(values.getByRole("table")).toBeVisible();
  await values.getByText("View data", { exact: true }).click();
  // The heartbeat is Healthy, but 1 of 18 requests failed: the headline warns
  // and says why instead of calling the service healthy next to a 5.56% rate.
  await expect(page.locator(".overview-headline")).toContainText(
    "Elevated errors",
  );
  await expect(page.locator(".overview-headline")).toContainText(
    "5.6% of requests failed in the last hour (1 of 18)",
  );
  await expect(
    page
      .locator(".overview-services")
      .getByRole("row", { name: /Web API/ })
      .getByText("Healthy", { exact: true }),
  ).toBeVisible();
  // Missing data is never shown as healthy: the history strip states the
  // observed share of healthy checks, and unreported services show No heartbeat.
  await expect(
    page.getByRole("img", { name: /Web API: .*checks healthy in this range/ }),
  ).toBeVisible();
  await expect(
    page.getByText("A service that stops reporting shows as No heartbeat."),
  ).toBeVisible();
  await capture(page, "overview-populated-desktop");
  await accessible(page);
  for (const [name, width, height] of [
    ["tablet", 834, 1112],
    ["mobile", 390, 844],
    ["small", 320, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await capture(page, `overview-populated-${name}`);
    await accessible(page);
  }
});

test("foundation: frozen Login remains outside authenticated styles", async ({
  page,
  monitor,
}) => {
  expect(monitor.origin).toBe(e2eOrigin);
  await page.goto("/login");
  await expect(
    page.getByRole("heading", { name: "Welcome to PulseRill" }),
  ).toBeVisible();
  for (const [name, width, height] of [
    ["desktop", 1536, 1024],
    ["tablet", 834, 1112],
    ["mobile", 390, 844],
    ["small", 320, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    await capture(page, `login-after-foundation-${name}`);
    expect(await page.locator(".app-shell").count()).toBe(0);
  }
});
