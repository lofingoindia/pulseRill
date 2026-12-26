import { test, expect, signIn, register, ingest } from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const evidence = process.env.PULSERILL_SCREENSHOT_DIR;
async function capture(
  page: Parameters<typeof signIn>[0],
  name: string,
  fullPage = false,
) {
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true });
  await page.evaluate(() =>
    window.scrollTo({ top: 0, left: 0, behavior: "instant" }),
  );
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(evidence, name + ".png"),
    animations: "disabled",
    fullPage,
  });
}
async function audit(page: Parameters<typeof signIn>[0]) {
  // Measure settled frames, not dialog entrance animations.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (animation) =>
          animation.playState !== "running" ||
          animation.effect?.getTiming().iterations === Infinity,
      ),
  );
  const result = await new AxeBuilder({ page }).analyze();
  expect(
    result.violations.map((v) => ({
      id: v.id,
      targets: v.nodes.map((n) => n.target),
    })),
  ).toEqual([]);
}

test("Applications: empty catalog, failed and successful creation, environment selection and Viewer permissions", async ({
  page,
  monitor,
  browser,
}) => {
  await page.setViewportSize({ width: 1536, height: 1024 });
  await signIn(page);
  await page.getByRole("link", { name: "Applications", exact: true }).click();
  await expect(
    page.getByText("Create your first application", { exact: true }),
  ).toBeVisible();
  await capture(page, "applications-empty-desktop");
  await audit(page);
  const trigger = page.getByRole("button", {
    name: "Create application",
    exact: true,
  });
  await trigger.click();
  let dialog = page.getByRole("dialog", { name: "Create application" });
  await dialog
    .getByLabel("Display name", { exact: true })
    .fill("Sandbox application");
  await expect(
    dialog.getByLabel("Immutable identity", { exact: true }),
  ).toHaveValue("sandbox-application");
  await dialog
    .getByLabel("Immutable identity", { exact: true })
    .fill("custom-identity");
  await dialog
    .getByLabel("Display name", { exact: true })
    .fill("Sandbox updated");
  await expect(
    dialog.getByLabel("Immutable identity", { exact: true }),
  ).toHaveValue("custom-identity");
  await dialog
    .getByLabel("Display name", { exact: true })
    .fill("Sandbox application");
  await dialog
    .getByLabel("Immutable identity", { exact: true })
    .fill("sandbox-application");
  await dialog
    .getByLabel("First environment", { exact: true })
    .fill("development");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed isolated browser application setup");
  await capture(page, "create-application-desktop");
  await audit(page);
  await page.setViewportSize({ width: 320, height: 740 });
  await capture(page, "create-application-small");
  await audit(page);
  await page.setViewportSize({ width: 1536, height: 1024 });
  const reject = async (route: import("@playwright/test").Route) => {
    if (route.request().method() === "POST")
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "collector_unavailable" }),
      });
    else await route.continue();
  };
  await page.route("**/console/api/registrations", reject);
  await dialog
    .getByRole("button", { name: "Create application", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await capture(page, "create-application-error-desktop");
  await page.unroute("**/console/api/registrations", reject);
  // A second-step failure must resume the saved application, without recreating it.
  const rejectEnvironment = async (route: import("@playwright/test").Route) => {
    if (
      route.request().method() === "POST" &&
      route.request().postDataJSON().kind === "environment"
    )
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "collector_unavailable" }),
      });
    else await route.continue();
  };
  await page.route("**/console/api/registrations", rejectEnvironment);
  await dialog
    .getByRole("button", { name: "Create application", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(
    dialog.getByText("Application saved. Finish creating its environment."),
  ).toBeVisible();
  await expect(
    dialog.getByLabel("Immutable identity", { exact: true }),
  ).toBeDisabled();
  await capture(page, "create-application-partial-desktop");
  await page.unroute("**/console/api/registrations", rejectEnvironment);
  await dialog
    .getByRole("button", { name: "Create environment", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(
    /\/applications\/sandbox-application\?app=sandbox-application.*environment=development/,
  );
  await expect(
    page.getByRole("heading", { name: "This environment has no services" }),
  ).toHaveCount(0);
  await expect(
    page.getByText("This environment has no services", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Add environment", exact: true })
    .click();
  dialog = page.getByRole("dialog", { name: "Add environment" });
  await dialog.getByLabel("Display name", { exact: true }).fill("Staging");
  await dialog
    .getByLabel("Audit reason")
    .fill("Separate staging deployment monitoring");
  await dialog
    .getByRole("button", { name: "Create environment", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/environment=staging/);
  await page
    .getByRole("link", { name: "development 0 services", exact: true })
    .click();
  await expect(page).toHaveURL(/environment=development/);
  await expect(
    page.getByRole("link", { name: "development 0 services", exact: true }),
  ).toHaveAttribute("aria-current", "true");
  for (const [service, type] of [
    ["mysql-primary", "mysql"],
    ["redis-notification-bus", "redis"],
    ["scheduled-worker", "worker"],
    ["web-api", "api"],
  ] as const) {
    monitor.store.register({
      app: "sandbox-application",
      environment: "development",
      service,
      displayName: service,
      type,
      metricNames: [],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
  }
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  await expect(
    page.getByRole("link", { name: /web-api web-api/ }),
  ).toBeVisible();
  await expect(
    page.locator(".application-scope-bar .health-summary"),
  ).toBeVisible();
  const registration = page.locator(".application-revisions");
  await expect(registration.getByText(/Application revision/)).toBeHidden();
  await registration.getByText("Registration details", { exact: true }).click();
  await expect(registration.getByText(/Application revision/)).toBeVisible();
  await registration.getByText("Registration details", { exact: true }).click();
  await capture(page, "application-workspace-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await capture(page, "application-workspace-mobile", true);
  await audit(page);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.setViewportSize({ width: 320, height: 740 });
  await capture(page, "application-workspace-small", true);
  await audit(page);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.setViewportSize({ width: 1536, height: 1024 });
  await page
    .getByRole("link", { name: "All applications", exact: true })
    .click();
  // Directory totals: one application, development + staging, four services.
  await expect(page.locator(".page-header p")).toHaveText(
    "1 application · 2 environments · 4 services",
  );
  await expect(page.locator(".application-card .health-summary")).toBeVisible();
  await page
    .getByRole("searchbox", { name: "Search applications" })
    .fill("no-such-application");
  await expect(
    page.getByText("No matching applications", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await capture(page, "applications-populated-desktop");
  await audit(page);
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
    await capture(page, `applications-populated-${name}`);
    await audit(page);
  }
  await monitor.operator("Viewer");
  const viewerContext = await browser.newContext({ baseURL: monitor.origin });
  try {
    const viewer = await viewerContext.newPage();
    await signIn(viewer, "viewer");
    await viewer.goto("/applications");
    await expect(
      viewer.getByRole("button", { name: "Create application" }),
    ).toHaveCount(0);
    await expect(
      viewer.getByText("Sandbox application", { exact: true }),
    ).toHaveCount(0);
    await expect(
      viewer.getByText("Ask an Owner", { exact: false }),
    ).toBeVisible();
  } finally {
    await viewerContext.close();
  }
});

test("Applications: responsive directory, direct workspace links, global scope selection and catalog recovery", async ({
  page,
  monitor,
}) => {
  await page.setViewportSize({ width: 1536, height: 1024 });
  await signIn(page);
  for (const [app, environment, service] of [
    ["commerce", "production", "payments-api"],
    ["commerce", "staging", "checkout-worker"],
    ["commerce", "development", "checkout-api"],
    [
      "commerce",
      "preview-long-environment-name-for-release-validation",
      "preview-api",
    ],
    ["operations", "production", "notifications-worker"],
    [
      "customer-platform",
      "production",
      "customer-profile-synchronization-and-event-delivery-api",
    ],
  ]) {
    monitor.store.register({
      app,
      environment,
      service,
      displayName: service,
      type: "api",
      metricNames: [],
      labels: {},
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
  }
  monitor.store.run(
    "UPDATE apps SET display_name=? WHERE id=?",
    "Commerce",
    "commerce",
  );
  monitor.store.run(
    "UPDATE apps SET display_name=? WHERE id=?",
    "Operations",
    "operations",
  );
  monitor.store.run(
    "UPDATE apps SET display_name=? WHERE id=?",
    "Customer experience and lifecycle management platform",
    "customer-platform",
  );
  await page.goto("/applications");
  await expect(page.locator(".application-card")).toHaveCount(3);
  await expect(
    page.locator(".application-card .health-distribution").first(),
  ).toContainText("No heartbeat");
  await expect(
    page.getByRole("link", { name: "View all 4 environments" }),
  ).toBeVisible();
  await capture(page, "applications-multiple-desktop");
  await audit(page);
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await capture(page, "applications-multiple-dark");
  await audit(page);
  // A direct bookmark must resolve its own application, not the catalog's first scope.
  await page.goto("/applications/customer-platform");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Customer experience and lifecycle management platform",
  );
  await expect(
    page
      .getByRole("link", {
        name: /customer-profile-synchronization-and-event-delivery-api/,
      })
      .first(),
  ).toBeVisible();
  await expect(page).toHaveURL(/app=customer-platform.*environment=production/);
  // Desktop scope controls are always visible in the topbar.
  await page
    .getByRole("combobox", { name: "Application", exact: true })
    .click();
  await page.getByRole("option", { name: "Operations", exact: true }).click();
  await expect(page).toHaveURL(/\/applications\/operations\?app=operations/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Operations",
  );
  await page.keyboard.press("Escape");
  await page.goto("/applications/customer-platform");
  await expect(
    page
      .getByRole("link", {
        name: /customer-profile-synchronization-and-event-delivery-api/,
      })
      .first(),
  ).toBeVisible();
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
    await capture(page, `application-long-content-${name}`, true);
    await audit(page);
  }
  await page.goto("/applications");
  await expect(page.locator(".application-card")).toHaveCount(3);
  await capture(page, "applications-multiple-mobile", true);
  const rejectCatalog = async (route: import("@playwright/test").Route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "collector_unavailable" }),
    });
  await page.route("**/console/api/catalog?*", rejectCatalog);
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  await expect(
    page.getByText("Showing the last available catalog.", { exact: false }),
  ).toBeVisible();
  await expect(page.locator(".application-card")).toHaveCount(3);
  await capture(page, "applications-catalog-error-mobile");
  await page.unroute("**/console/api/catalog?*", rejectCatalog);
  await page.getByRole("button", { name: "Retry catalog" }).click();
  await expect(page.getByRole("button", { name: "Retry catalog" })).toHaveCount(
    0,
  );
  await page.goto("/applications/unavailable-application");
  await expect(
    page.getByText("Application unavailable", { exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Back to applications" }).click();
  await expect(page.locator(".application-card")).toHaveCount(3);
});

test("a closed tooltip never covers the environment links of an application", async ({
  page,
  monitor,
}) => {
  const issued = register(monitor, { service: "api", type: "api" });
  // The third failing heartbeat in a row makes it Down.
  const boot = randomUUID();
  for (let sequence = 1; sequence <= 3; sequence++) {
    await ingest(monitor.origin, issued.token, "api", "heartbeat", {
      boot,
      sequence,
      status: "Down",
      reason: "probe_failed",
      dependencies: [],
      capabilities: [],
    });
    monitor.evaluate();
  }
  await signIn(page);
  await page.goto(
    "/applications/restaurant?app=restaurant&environment=production",
  );
  const environment = page.locator(".application-environment-nav a"),
    tooltip = environment.locator(".tooltip");
  await expect(tooltip).toHaveText("1 service needs attention");
  await capture(page, "application-environments");
  await expect(tooltip).toBeHidden();
  // It still opens for its own mark.
  await tooltip.locator("xpath=preceding-sibling::*[1]").hover();
  await expect(tooltip).toBeVisible();
  await capture(page, "application-environment-tooltip");
  await page.mouse.move(0, 0);
  await expect(tooltip).toBeHidden();
});
