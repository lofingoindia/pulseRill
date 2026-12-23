import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
  settled,
} from "./fixtures.js";
import { request as http, type Page } from "@playwright/test";
import { MonitorClient } from "../../../sdk/dist/index.js";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { KeyChange, Envelope, Settings } from "../../src/api/types.js";

// Client-side navigation, as the sidebar does. The first load above proves the
// production assets; reloading them for every route would exceed the Console's
// real per-minute request limit.
const titles: Record<string, string> = {
  applications: "Applications",
  services: "Services",
  databases: "Databases",
  queues: "Queues & Workers",
  performance: "Performance",
  traces: "Traces",
  incidents: "Incidents",
  integrations: "Integrations",
  settings: "Settings",
  account: "Account & security",
};
async function navigate(page: Page, url: string) {
  await page.evaluate((url) => {
    history.pushState({}, "", url);
    dispatchEvent(new PopStateEvent("popstate"));
  }, url);
}

test("A: first Owner enrolls MFA, reaches independent dashboard and logout denies private APIs", async ({
  page,
  monitor,
}) => {
  expect((await page.request.get("/console/api/catalog")).status()).toBe(401);
  await page.emulateMedia({ colorScheme: "dark" });
  const session = await signIn(page);
  expect(session.recoveryCodes).toHaveLength(10);
  await expect(
    page.getByRole("heading", { name: "Connect your first application" }),
  ).toBeVisible();
  const cookies = await page.context().cookies();
  expect(cookies[0].httpOnly).toBe(true);
  expect(cookies[0].sameSite).toBe("Strict");
  let logoutRequests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/console/auth/logout")) logoutRequests++;
  });
  for (const [width, height] of [
    [1440, 1000],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    if (width < 1000) {
      await page.getByRole("button", { name: "Switch to light mode" }).click();
      await page.getByRole("button", { name: "Open navigation" }).click();
    }
    const trigger = page.getByRole("button", { name: "Sign out", exact: true });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Sign out of PulseRill?" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Cancel", exact: true }),
    ).toBeFocused();
    expect(logoutRequests).toBe(0);
    // Audit the settled dialog, not a frame of its entrance animation.
    await dialog.evaluate((element) =>
      Promise.all(
        element.getAnimations({ subtree: true }).map((value) => value.finished),
      ),
    );
    const audit = await new AxeBuilder({ page }).analyze();
    expect(
      audit.violations.map((value) => ({
        id: value.id,
        nodes: value.nodes.map((node) => node.target),
      })),
    ).toEqual([]);
    const screenshots = process.env.PULSERILL_SCREENSHOT_DIR;
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      await page.screenshot({
        path: resolve(screenshots, `logout-confirmation-${width}.png`),
        animations: "disabled",
      });
    }
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect((await page.request.get("/console/auth/session")).status()).toBe(
      200,
    );
    await trigger.click();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(logoutRequests).toBe(0);
  }
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  const confirmation = page.getByRole("dialog", {
    name: "Sign out of PulseRill?",
  });
  // A failed revocation must leave a visible recovery path, not pretend success.
  await page.route("**/console/auth/logout", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "collector_unavailable" }),
    }),
  );
  await confirmation
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(confirmation.getByRole("alert")).toContainText("unavailable");
  expect((await page.request.get("/console/auth/session")).status()).toBe(200);
  await page.unroute("**/console/auth/logout");
  await confirmation
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Welcome to PulseRill" }),
  ).toBeVisible();
  expect(logoutRequests).toBe(2);
  expect((await page.request.get("/console/api/catalog")).status()).toBe(401);
  expect(monitor.store.all("SELECT * FROM console_users")).toHaveLength(1);
});

test("B: real application → environment → service → one-time key → detached compiled SDK telemetry", async ({
  page,
  monitor,
}) => {
  await signIn(page);
  await page.getByRole("link", { name: "Create an application" }).click();
  await page
    .getByRole("button", { name: "Create application", exact: true })
    .click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Display name").fill("Restaurant");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed restaurant monitoring setup");
  await dialog.getByRole("button", { name: "Create application" }).click();
  await expect(dialog).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", { name: "Services", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Add service", exact: true })
    .first()
    .click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("Service name").fill("Orders API");
  await dialog.getByLabel(/Description/).fill("Approved order endpoint");
  await dialog.getByRole("button", { name: "Continue", exact: true }).click();
  await dialog
    .getByRole("button", { name: "Create service", exact: true })
    .click();
  await expect(dialog.getByText("Orders API is registered")).toBeVisible();
  const issuance = page.waitForResponse(
    (response) =>
      response.url().includes("/console/api/credentials") &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Generate ingest key" }).click();
  const key = ((await (await issuance).json()) as Envelope<KeyChange>).data;
  expect(key.token).toBeTruthy();
  await expect(
    dialog.getByText("Source environment · contains one-time ingest secret"),
  ).toBeVisible();
  const client = new MonitorClient({
    endpoint: monitor.origin,
    token: key.token!,
    app: "restaurant",
    environment: "production",
    service: "orders-api",
    instance: "detached-1",
    timers: false,
    runtimeMetrics: false,
  });
  const handler = client.request("/health", async () => new Response("OK"));
  for (let i = 0; i < 3; i++)
    await handler(new Request("http://source.local/health"));
  client.heartbeat("Healthy", "process_alive");
  await client.flush();
  await client.shutdown();
  monitor.evaluate();
  monitor.publish();
  await expect(
    dialog.getByText("Authenticated heartbeat received"),
  ).toBeVisible();
  await expect(
    dialog.getByText("Registered measurements received"),
  ).toBeVisible();
  await dialog.getByRole("link", { name: "Open service dashboard" }).click();
  await expect(
    page.getByRole("heading", { name: "Orders API", exact: true }),
  ).toBeVisible();
  // The service description is shown in the detail header.
  await expect(
    page.getByText("Approved order endpoint", { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }),
    ),
  ).not.toContain(key.token!);
  expect(await page.locator("body").textContent()).not.toContain(key.token!);
  const metric = await page.request.get(
    "/console/api/metrics?app=restaurant&environment=production&service=orders-api&metric=http.requests&aggregate=1",
  );
  expect((await metric.json()).data.points[0].value).toBe(3);
});

test("C: browser key issue, rotation overlap, revoke and preserved history", async ({
  page,
  monitor,
}) => {
  const original = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
    labels: {},
  });
  await ingest(monitor.origin, original.token, "api", "metrics", {
    metrics: [{ name: "http.requests", labels: {}, value: 7 }],
  });
  await signIn(page);
  await page.goto(
    "/services/api?app=restaurant&environment=production&tab=credentials",
  );
  await expect(
    page.getByRole("heading", { name: "Service ingest keys" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Issue key", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed additional API ingest key");
  const issuance = page.waitForResponse(
    (response) =>
      response.url().includes("/console/api/credentials") &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Issue and reveal key" }).click();
  const issued = ((await (await issuance).json()) as Envelope<KeyChange>).data;
  await page.getByRole("button", { name: "I stored the key securely" }).click();
  const row = page.getByRole("row").filter({ hasText: issued.credential.id });
  await row.getByRole("button", { name: "Rotate", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed safe overlapping API rotation");
  const rotation = page.waitForResponse(
    (response) =>
      response.url().includes("/console/api/credentials") &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Rotate and reveal key" }).click();
  const rotated = ((await (await rotation).json()) as Envelope<KeyChange>).data;
  expect(rotated.previous?.active).toBe(true);
  await page.getByRole("button", { name: "I stored the key securely" }).click();
  await ingest(monitor.origin, issued.token!, "api", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
  });
  await ingest(monitor.origin, rotated.token!, "api", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
  });
  await row.getByRole("button", { name: "Revoke", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Audit reason")
    .fill("Replacement source credential verified");
  await dialog.getByRole("button", { name: "Revoke permanently" }).click();
  await expect(row.getByText("Permanently revoked")).toBeVisible();
  const rejected = await fetch(monitor.origin + "/v1/ingest/heartbeat", {
    method: "POST",
    headers: {
      authorization: "Bearer " + issued.token!,
      "content-type": "application/json",
    },
    body: "{}",
  });
  expect(rejected.status).toBe(401);
  expect(
    (
      await (
        await page.request.get(
          "/console/api/metrics?app=restaurant&environment=production&metric=http.requests",
        )
      ).json()
    ).data.points[0].value,
  ).toBe(7);
  expect(
    await (
      await page.request.get(
        "/console/api/credentials?app=restaurant&environment=production",
      )
    ).text(),
  ).not.toContain(rotated.token!);
});

test("D: actual database/worker/queue measurements and retained partial waterfall use correct capabilities", async ({
  page,
  monitor,
}) => {
  const db = register(monitor, {
      service: "mysql",
      type: "mysql",
      metricNames: ["db.duration"],
      labels: { operation: ["query"] },
    }),
    worker = register(monitor, {
      service: "worker",
      type: "worker",
      metricNames: ["worker.duration", "queue.ready"],
      labels: { engine: ["rabbitmq"], queue: ["orders"], operation: ["run"] },
      queues: [
        {
          engine: "rabbitmq",
          queue: "orders",
          displayName: "Orders queue",
          role: "observer",
          capabilities: ["ready", "unacknowledged", "oldest_message_age"],
          metrics: ["queue.ready"],
        },
      ],
    });
  await ingest(monitor.origin, db.token, "mysql", "heartbeat", {
    status: "Healthy",
    reason: "connected",
    capabilities: [
      {
        name: "connections",
        state: "available",
        source: "server",
        value: 8,
        unit: "count",
      },
      { name: "query_digests", state: "permission_denied", source: "server" },
    ],
    dependencies: [],
  });
  await ingest(monitor.origin, db.token, "mysql", "metrics", {
    metrics: [
      {
        name: "db.duration",
        labels: { operation: "query" },
        count: 2,
        sum: 15,
        buckets: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ],
  });
  await ingest(monitor.origin, worker.token, "worker", "queues", {
    queues: [
      {
        engine: "rabbitmq",
        queue: "orders",
        observedAt: Date.now() - 100,
        capabilities: [
          {
            name: "ready",
            state: "available",
            source: "queue",
            value: 4,
            unit: "count",
          },
          { name: "oldest_message_age", state: "unsupported", source: "queue" },
        ],
      },
    ],
  });
  await ingest(monitor.origin, worker.token, "worker", "metrics", {
    metrics: [
      {
        name: "worker.duration",
        labels: { operation: "run" },
        count: 1,
        sum: 50,
        buckets: [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ],
  });
  await ingest(monitor.origin, worker.token, "worker", "traces", {
    spans: [
      {
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
        parentId: "c".repeat(16),
        name: "worker.run",
        kind: "worker",
        start: Date.now() - 1000,
        durationMs: 30,
        error: "failed",
        attributes: { operation: "run" },
      },
    ],
  });
  await signIn(page);
  mkdirSync(
    resolve(process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots"),
    { recursive: true },
  );
  await page.goto("/databases?app=restaurant&environment=production");
  await expect(
    page.getByRole("cell", { name: "permission denied", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("cell", { name: "8 count" })).toBeVisible();
  await expect(page.getByRole("img", { name: /db.duration/ })).toBeVisible();
  await page.screenshot({
    path: resolve(
      process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
      "database-evidence.png",
    ),
    fullPage: true,
  });
  await page.goto("/queues?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Orders queue" }).click();
  await expect(
    page.getByRole("cell", { name: "not reported", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", { name: "unsupported", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("status", { name: "Loading measurements" }),
  ).toHaveCount(0);
  await page.screenshot({
    path: resolve(
      process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
      "queue-evidence.png",
    ),
    fullPage: true,
  });
  await page.goto(
    `/traces/${"a".repeat(32)}?app=restaurant&environment=production`,
  );
  await expect(
    page.getByText(/Partial trace: some parent spans weren.t stored/),
  ).toBeVisible();
  await expect(page.getByRole("row", { name: /worker.run/ })).toBeVisible();
  await page.screenshot({
    path: resolve(
      process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
      "trace-evidence.png",
    ),
    fullPage: true,
  });
  await page.goto(
    "/performance?app=restaurant&environment=production&service=worker&metric=worker.duration",
  );
  await expect(page.getByText("1 samples", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("img", { name: /worker.duration/ }),
  ).toBeVisible();
  await page.screenshot({
    path: resolve(
      process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
      "worker-evidence.png",
    ),
    fullPage: true,
  });
});

test("E/F: settings mutation is audited through SSE; Viewer cannot mutate or access another application", async ({
  page,
  monitor,
  browser,
}) => {
  register(monitor, { service: "api", type: "api" });
  register(monitor, { service: "api", type: "api" }, "hotel");
  const session = await signIn(page);
  await page.goto("/settings?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Edit policy", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/Send external alerts/).uncheck();
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed environment alert delivery policy");
  await dialog.getByRole("button", { name: "Save environment policy" }).click();
  await page.getByRole("tab", { name: "Audit history", exact: true }).click();
  await expect(
    page.getByRole("cell", {
      name: "Reviewed environment alert delivery policy",
    }),
  ).toBeVisible();
  await monitor.operator("Viewer");
  const viewerContext = await browser.newContext({ baseURL: monitor.origin });
  const viewerPage = await viewerContext.newPage();
  const viewer = await signIn(viewerPage, "viewer");
  await viewerPage.goto("/settings?app=restaurant&environment=production");
  await expect(
    viewerPage.getByRole("button", { name: "Edit policy", exact: true }),
  ).toHaveCount(0);
  const foreign = await viewerPage.request.get(
    "/console/api/traces?app=hotel&environment=production",
  );
  expect(foreign.status()).toBe(403);
  await viewerPage.goto("/services?app=hotel&environment=production");
  await expect(
    viewerPage
      .getByRole("alert")
      .filter({ hasText: /cannot access/ })
      .first(),
  ).toBeVisible();
  const settings = (await (
    await page.request.get(
      "/console/api/settings?app=restaurant&environment=production",
    )
  ).json()) as Envelope<Settings>;
  const denied = await viewerPage.request.post("/console/api/settings", {
    headers: { Origin: monitor.origin, "X-CSRF-Token": viewer.csrf },
    data: {
      app: "restaurant",
      environment: "production",
      revision: settings.data.revision,
      policy: settings.data.policy,
      reason: "Viewer attempts policy change",
    },
  });
  expect(denied.status()).toBe(403);
  expect(session.csrf).toBeTruthy();
  await viewerContext.close();
});

test("G: real disconnected collector, reconnect, session revocation and bounded custom-range validation", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await page.goto("/services?app=restaurant&environment=production");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await page.context().setOffline(true);
  await expect(page.getByText(/Live updates are disconnected/)).toBeVisible();
  // Announced once, by the banner; the pill's status text only shows it.
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(
    page.getByRole("status").filter({ hasText: /Disconnected/ }),
  ).toHaveCount(1);
  await expect(page.locator(".stream-state > span:last-child")).toHaveAttribute(
    "aria-hidden",
    "true",
  );
  await page.context().setOffline(false);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await monitor.stop();
  await expect(page.getByText(/Live updates are disconnected/)).toBeVisible();
  await monitor.restart();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await selectOption(page, "Time range", "custom");
  const dialog = page.getByRole("dialog");
  // One day, with the end time before the start time, typed as on a phone
  // number pad (no ":"): the times are read as 10:00 and 09:00.
  await dialog.locator('[role="gridcell"][aria-current="date"]').click();
  await dialog.getByLabel("From time, 24-hour").fill("1000");
  await dialog.getByLabel("To time, 24-hour").fill("900");
  await dialog.getByRole("button", { name: "Apply range" }).click();
  await expect(dialog.getByLabel("From time, 24-hour")).toHaveValue("10:00");
  await expect(dialog.getByLabel("To time, 24-hour")).toHaveValue("09:00");
  await expect(dialog.getByRole("alert")).toContainText("valid past interval");
  await page.keyboard.press("Escape");
  monitor.store.run("DELETE FROM console_sessions");
  await expect(
    page.getByRole("heading", { name: "Welcome to PulseRill" }),
  ).toBeVisible();
  expect((await page.request.get("/console/api/catalog")).status()).toBe(401);
});

test("H: production assets, all navigation, responsive screenshots, keyboard and axe accessibility", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    displayName: "Orders API",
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
  await signIn(page);
  await page.goto("/overview?app=restaurant&environment=production");
  await expect(
    page.getByRole("heading", { name: "Overview", exact: true }),
  ).toBeVisible();
  const requests = page.locator(".kpi").filter({ hasText: /^Requests/ });
  await expect(requests.locator("strong")).toHaveText("18");
  mkdirSync(
    resolve(process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots"),
    { recursive: true },
  );
  await page.screenshot({
    path: resolve(
      process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
      "overview-desktop.png",
    ),
    fullPage: true,
  });
  const result = await new AxeBuilder({ page }).analyze();
  expect(
    result.violations.map((value) => ({
      id: value.id,
      nodes: value.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
  for (const route of [
    "applications",
    "services",
    "databases",
    "queues",
    "performance",
    "traces",
    "incidents",
    "integrations",
    "settings",
    "account",
  ]) {
    await navigate(page, `/${route}?app=restaurant&environment=production`);
    await expect(page.locator("h1")).toHaveText(titles[route]);
    await expect(
      page.getByText(
        /The Console could not render this view|This page could not be loaded/,
      ),
    ).toHaveCount(0);
    await expect(
      page.getByRole("status", { name: "Loading measurements" }),
    ).toHaveCount(0);
    await settled(page);
    const audit = await new AxeBuilder({ page }).analyze();
    expect(
      audit.violations.map((v) => ({
        route,
        id: v.id,
        nodes: v.nodes.map((n) => n.target),
      })),
    ).toEqual([]);
    await page.screenshot({
      path: resolve(
        process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
        `${route}-desktop.png`,
      ),
      fullPage: true,
    });
  }
  await page.goto("/overview?app=restaurant&environment=production");
  for (const [name, width, height] of [
    ["tablet", 834, 1112],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(
      page.getByRole("heading", { name: "Overview", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: resolve(
        process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
        `overview-${name}.png`,
      ),
      fullPage: true,
    });
  }
  for (const route of [
    "applications",
    "services",
    "databases",
    "queues",
    "performance",
    "traces",
    "incidents",
    "integrations",
    "settings",
    "account",
  ]) {
    await navigate(page, `/${route}?app=restaurant&environment=production`);
    await expect(page.locator("h1")).toHaveText(titles[route]);
    await expect(
      page.getByRole("status", { name: "Loading measurements" }),
    ).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: resolve(
        process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
        `${route}-mobile.png`,
      ),
      fullPage: true,
    });
  }
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(
    page.getByRole("navigation", { name: "Primary navigation" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Services", exact: true }).click();
  await page.getByRole("button", { name: "Add service", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.screenshot({
    path: resolve(
      process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
      "onboarding-mobile.png",
    ),
    fullPage: true,
  });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Add service", exact: true }),
  ).toBeFocused();
  const anonymous = await http.newContext({ baseURL: monitor.origin });
  const html = await anonymous.get("/services/api");
  expect(html.status()).toBe(200);
  expect(await html.text()).toContain("PulseRill Console");
  const assets = (await html.text()).match(/src="([^"]+\.js)"/)?.[1];
  expect(assets).toBeTruthy();
  expect((await anonymous.get(assets!)).status()).toBe(200);
  expect((await anonymous.get("/console/api/catalog")).status()).toBe(401);
  await anonymous.dispose();
});
