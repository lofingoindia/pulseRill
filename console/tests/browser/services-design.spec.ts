import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
} from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const evidence = process.env.PULSERILL_SCREENSHOT_DIR;
async function capture(page: Parameters<typeof signIn>[0], name: string) {
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true });
  await page.evaluate(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    return document.fonts.ready;
  });
  await expect(page.locator(".topbar")).toBeInViewport();
  await page.screenshot({
    path: join(evidence, name + ".png"),
    animations: "disabled",
  });
}
async function audit(page: Parameters<typeof signIn>[0]) {
  const result = await new AxeBuilder({ page }).analyze();
  expect(
    result.violations.map((v) => ({
      id: v.id,
      targets: v.nodes.map((n) => n.target),
    })),
  ).toEqual([]);
}

test("Services: visual inventory preserves filters, evidence, disclosures, scope and Viewer isolation", async ({
  page,
  monitor,
  browser,
}) => {
  await page.setViewportSize({ width: 1536, height: 1024 });
  const session = await signIn(page);
  for (const kind of ["application", "environment"]) {
    const created = await page.request.post("/console/api/registrations", {
      headers: { Origin: monitor.origin, "X-CSRF-Token": session.csrf },
      data: {
        kind,
        app: "restaurant",
        environment: "production",
        displayName: "Example application",
        revision: 0,
        reason: "Isolated inventory design fixture",
      },
    });
    expect(created.ok()).toBe(true);
  }
  await page.goto("/services?app=restaurant&environment=production");
  await expect(
    page.getByText("Connect your first service", { exact: true }),
  ).toBeVisible();
  await capture(page, "services-empty-desktop");
  await audit(page);
  await page
    .locator(".page-header")
    .getByRole("button", { name: "Add service", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Add a service" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  for (const [service, type] of [
    ["mysql-primary", "mysql"],
    ["redis-notification-bus", "redis"],
    ["scheduled-worker", "worker"],
  ] as const)
    register(monitor, { service, type });
  const key = register(monitor, {
    service: "web-api",
    type: "api",
    metricNames: ["http.duration"],
    dependencies: ["mysql-primary"],
  });
  await ingest(monitor.origin, key.token, "web-api", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
  });
  await ingest(monitor.origin, key.token, "web-api", "metrics", {
    metrics: [
      {
        name: "http.duration",
        labels: {},
        count: 18,
        sum: 500,
        buckets: [0, 0, 10, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ],
  });
  monitor.evaluate();
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  const inventory = page.locator(".service-inventory table");
  const rows = inventory.locator("tbody tr");
  await expect(rows).toHaveCount(4);
  const column = async (title: string) =>
    (await inventory.locator("thead th").allTextContents()).indexOf(title);
  const cell = async (row: ReturnType<typeof rows.filter>, title: string) =>
    row.locator("td").nth(await column(title));
  const mysql = rows.filter({
    has: page.getByRole("link", { name: /mysql-primary · mysql/ }),
  });
  await expect(await cell(mysql, "Health")).toHaveText("No heartbeat");
  await expect(await cell(mysql, "Connection")).toHaveText("Awaiting SDK");
  await expect(await cell(mysql, "p95 (last\u00a05\u00a0min)")).toHaveText("—");
  const web = rows.filter({
    has: page.getByRole("link", { name: /web-api · api/ }),
  });
  await expect(await cell(web, "Health")).toHaveText("Healthy");
  await expect(await cell(web, "Connection")).toHaveText("Receiving");
  await expect(await cell(web, "p95 (last\u00a05\u00a0min)")).toHaveText(
    "47.2 ms",
  );
  await expect(
    (await cell(web, "Depends on")).getByRole("link", {
      name: "mysql-primary",
    }),
  ).toHaveAttribute("href", /app=restaurant.*environment=production/);
  await capture(page, "services-populated-desktop");
  await audit(page);
  // Health chips filter the inventory and are reflected in the URL.
  const health = page.getByRole("group", { name: "Filter by health" });
  await health.getByRole("button", { name: /No heartbeat/ }).click();
  await expect(page).toHaveURL(/health=Unknown/);
  await expect(rows).toHaveCount(3);
  await health.getByRole("button", { name: /No heartbeat/ }).click();
  await expect(rows).toHaveCount(4);
  await page.getByLabel("Search services").fill("REDIS");
  await expect(rows).toHaveCount(1);
  await expect(
    rows.getByRole("link", { name: /redis-notification-bus/ }),
  ).toBeVisible();
  await selectOption(page, "Type", "api");
  await expect(
    page.getByText("No matching services", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(rows).toHaveCount(4);
  await selectOption(page, "Type", "worker");
  await expect(rows).toHaveCount(1);
  await expect(
    rows.getByRole("link", { name: /scheduled-worker/ }),
  ).toBeVisible();
  await selectOption(page, "Type", "");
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
    if (width < 760)
      await expect(page.locator(".service-inventory .table-card")).toHaveCount(
        4,
      );
    await capture(page, `services-populated-${name}`);
    await audit(page);
  }
  await page.setViewportSize({ width: 1536, height: 1024 });
  await web.getByRole("link", { name: /web-api · api/ }).click();
  await expect(page).toHaveURL(
    /\/services\/web-api\?app=restaurant.*environment=production/,
  );

  await monitor.operator("Viewer");
  const viewerContext = await browser.newContext({ baseURL: monitor.origin });
  try {
    const viewer = await viewerContext.newPage();
    await signIn(viewer, "viewer");
    await viewer.goto("/services?app=restaurant&environment=production");
    await expect(
      viewer.locator(".service-inventory table tbody tr"),
    ).toHaveCount(4);
    await expect(
      viewer.getByRole("button", { name: "Add service", exact: true }),
    ).toHaveCount(0);
    await viewer.goto("/services?app=hotel&environment=production");
    await expect(
      viewer
        .getByRole("alert")
        .filter({ hasText: /cannot access/ })
        .first(),
    ).toBeVisible();
    await expect(
      viewer.locator(".service-inventory table tbody tr"),
    ).toHaveCount(0);
  } finally {
    await viewerContext.close();
  }
});
