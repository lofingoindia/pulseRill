import { test, expect, signIn, register, ingest } from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const evidence = process.env.PULSERILL_SCREENSHOT_DIR;
const query = "app=restaurant&environment=production";

async function navigate(page: Parameters<typeof signIn>[0], url: string) {
  // Keep one browser document, as real sidebar/section navigation does. Reloading
  // every asset for dozens of screenshots would exhaust the real rate limit.
  await page.evaluate((url) => {
    history.pushState({}, "", url);
    dispatchEvent(new PopStateEvent("popstate"));
  }, url);
  const route = url.split("?")[0].split("/").filter(Boolean);
  const titles: Record<string, string> = {
    services: route.length > 1 ? "web-api" : "Services",
    databases: "Databases",
    queues: "Queues & Workers",
    performance: "Performance",
    // The detail is titled by its root operation.
    traces: route.length > 1 ? "worker.run" : "Traces",
    incidents: route.length > 1 ? `Incident #${route[1]}` : "Incidents",
    integrations: "Integrations",
    settings: "Settings",
    account: "Account & security",
  };
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    titles[route[0]],
  );
}

async function capture(
  page: Parameters<typeof signIn>[0],
  name: string,
  fullPage = false,
) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    return document.fonts.ready;
  });
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true });
  await page.screenshot({
    path: join(evidence, name + ".png"),
    animations: "disabled",
    fullPage,
  });
}

async function audit(page: Parameters<typeof signIn>[0], name: string) {
  // Contrast is measured on settled frames: wait for finite entrance
  // animations (dialogs, popovers) to finish; ignore infinite loaders.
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
    result.violations.map((value) => ({
      id: value.id,
      targets: value.nodes.map((node) => node.target),
    })),
    name,
  ).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    name + " document overflow",
  ).toBe(true);
}

// The route loop makes 30+ navigations in well under a minute, faster than
// any person, and can exhaust the collector's real fixed-window read limit
// (120/minute per user). Interactive checks after it start in a fresh window.
async function nextRateWindow(page: Parameters<typeof signIn>[0]) {
  await page.waitForTimeout(60000 - (Date.now() % 60000) + 250);
}

async function choose(
  page: Parameters<typeof signIn>[0],
  label: string,
  option: string,
) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

for (const [size, width, height] of [
  ["desktop", 1536, 1024],
  ["mobile", 390, 844],
  ["small", 320, 740],
] as const) {
  test(`Dashboard redesign: ${size} navigation, evidence, detail dialogs and administration`, async ({
    page,
    monitor,
  }) => {
    test.setTimeout(240000);
    const db = register(monitor, {
      service: "mysql-primary",
      type: "mysql",
      metricNames: ["db.duration"],
      labels: { operation: ["query"] },
    });
    const web = register(monitor, {
      service: "web-api",
      type: "api",
      metricNames: ["http.requests", "http.duration"],
      labels: { route: ["/orders"], method: ["GET"] },
      dependencies: ["mysql-primary"],
    });
    const worker = register(monitor, {
      service: "scheduled-worker",
      type: "worker",
      metricNames: ["worker.duration", "queue.ready"],
      labels: { engine: ["rabbitmq"], queue: ["orders"], operation: ["run"] },
      queues: [
        {
          engine: "rabbitmq",
          queue: "orders",
          displayName: "Orders queue",
          role: "observer",
          capabilities: ["ready", "oldest_message_age"],
          metrics: ["queue.ready"],
        },
      ],
    });
    await ingest(monitor.origin, db.token, "mysql-primary", "heartbeat", {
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
    await ingest(monitor.origin, db.token, "mysql-primary", "metrics", {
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
    await ingest(monitor.origin, web.token, "web-api", "metrics", {
      metrics: [
        {
          name: "http.requests",
          labels: { route: "/orders", method: "GET" },
          value: 18,
        },
        {
          name: "http.duration",
          labels: { route: "/orders", method: "GET" },
          count: 18,
          sum: 500,
          buckets: [0, 0, 10, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
      ],
    });
    await ingest(monitor.origin, worker.token, "scheduled-worker", "queues", {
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
            {
              name: "oldest_message_age",
              state: "unsupported",
              source: "queue",
            },
          ],
        },
      ],
    });
    await ingest(monitor.origin, worker.token, "scheduled-worker", "traces", {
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
    for (let observation = 0; observation < 3; observation++) {
      await ingest(
        monitor.origin,
        worker.token,
        "scheduled-worker",
        "heartbeat",
        {
          status: "Down",
          reason: "unavailable",
          capabilities: [],
          dependencies: [],
        },
      );
      monitor.evaluate();
    }
    const incident = monitor.store.one<{ id: number; resolved: number | null }>(
      "SELECT id,resolved FROM incidents WHERE service='scheduled-worker'",
    )!;
    expect(incident).toBeDefined();
    await signIn(page);
    await page.setViewportSize({ width, height });
    await page.getByRole("button", { name: "Switch to dark mode" }).click();
    const routes = [
      ["services", "services"],
      ["service-detail", "services/web-api"],
      ["service-metrics", "services/web-api", "tab=metrics"],
      ["service-performance", "services/web-api", "tab=performance"],
      ["service-incidents", "services/web-api", "tab=incidents"],
      ["service-traces", "services/web-api", "tab=traces"],
      ["service-integration", "services/web-api", "tab=integration"],
      ["service-activity", "services/web-api", "tab=activity"],
      ["service-settings", "services/web-api", "tab=settings"],
      ["credentials", "services/web-api", "tab=credentials"],
      ["databases", "databases"],
      ["queues", "queues"],
      ["workers", "queues", "view=workers"],
      ["performance", "performance"],
      ["traces", "traces"],
      ["trace-detail", `traces/${"a".repeat(32)}`],
      ["incidents", "incidents"],
      ["incident-detail", `incidents/${incident.id}`],
      ["integrations", "integrations"],
      ["settings-policy", "settings"],
      ["settings-capacity", "settings", "section=capacity"],
      ["settings-metrics", "settings", "section=metrics"],
      ["settings-audit", "settings", "section=audit"],
      ["settings-preferences", "settings", "section=preferences"],
      ["account-security", "account"],
      ["account-operators", "account", "section=operators"],
      ["account-activity", "account", "section=activity"],
    ];
    for (const [name, route, extra] of routes) {
      await navigate(page, `/${route}?${query}${extra ? "&" + extra : ""}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expect(
        page.getByRole("status", { name: "Loading measurements" }),
      ).toHaveCount(0);
      await expect(
        page.getByText("The Console could not render", { exact: false }),
      ).toHaveCount(0);
      await capture(page, `${name}-${size}`);
      await audit(page, name);
    }
    await nextRateWindow(page);
    await navigate(page, `/queues?${query}`);
    await page
      // The row button names the queue and its broker identity.
      .getByRole("button", { name: /^Orders queue\b/ })
      .click();
    await expect(
      page.getByRole("dialog", { name: "Orders queue", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("status", { name: "Loading measurements" }),
    ).toHaveCount(0);
    await capture(page, `queue-details-${size}`);
    await audit(page, "queue dialog");
    await page.keyboard.press("Escape");
    await navigate(page, `/traces/${"a".repeat(32)}?${query}`);
    await page
      .getByRole("row", { name: /worker.run, Background job/ })
      .click();
    await expect(
      page.getByRole("dialog", { name: "worker.run", exact: true }),
    ).toBeVisible();
    await audit(page, "span dialog");
    await capture(page, `span-details-${size}`);
    await page.keyboard.press("Escape");
    await navigate(page, `/services/web-api?${query}`);
    if (width <= 760) await choose(page, "Service sections", "Metrics");
    else await page.getByRole("tab", { name: "Metrics", exact: true }).click();
    await choose(page, "Service metric", "http.requests");
    await expect(
      page.getByRole("img", { name: /^http.requests/ }),
    ).toBeVisible();
    await navigate(page, `/integrations?${query}`);
    await choose(page, "Integration source", "web-api · api");
    // Setup steps are a visible numbered sequence, not collapsed sections.
    const environmentStep = page.locator(".setup-steps > li").filter({
      has: page.getByRole("heading", { name: "Configure your environment" }),
    });
    await expect(environmentStep).toBeVisible();
    await expect(
      environmentStep.getByRole("button", { name: "Copy", exact: true }),
    ).toBeVisible();
    await capture(page, `integration-configuration-${size}`);
    await audit(page, "integration configuration");
    for (const guide of [
      "Generic HTTP",
      "Database adapters",
      "Queues & jobs",
    ]) {
      if (width <= 760) await choose(page, "Integration guides", guide);
      else await page.getByRole("tab", { name: guide, exact: true }).click();
      await capture(page, `integration-${guide.split(" ")[0]}-${size}`);
      await audit(page, guide);
    }
    await navigate(page, `/incidents/${incident.id}?${query}`);
    await page
      .getByRole("button", { name: "Acknowledge incident", exact: true })
      .click();
    const acknowledgment = page.getByRole("dialog", {
      name: "Acknowledge incident",
    });
    await acknowledgment
      .getByLabel("Audit reason")
      .fill("Reviewed unavailable worker evidence");
    await acknowledgment
      .getByRole("button", { name: "Record acknowledgment" })
      .click();
    await expect(acknowledgment).toHaveCount(0);
    await expect(page.locator(".timeline")).toContainText("Acknowledged");
    await expect(page.locator(".timeline")).toContainText(
      "Reviewed unavailable worker evidence",
    );
    expect(
      monitor.store.one<{ resolved: number | null }>(
        "SELECT resolved FROM incidents WHERE id=?",
        incident.id,
      )?.resolved,
    ).toBeNull();
    await navigate(page, `/settings?${query}`);
    await page
      .getByRole("button", { name: "Edit policy", exact: true })
      .click();
    await audit(page, "policy dialog");
    await capture(page, `settings-edit-${size}`);
    await page.keyboard.press("Escape");
    await navigate(page, `/account?${query}&section=operators`);
    await page.getByRole("button", { name: "Add operator" }).click();
    await audit(page, "operator dialog");
    await capture(page, `account-add-operator-${size}`);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Switch to light mode" }).click();
    if (size === "desktop")
      await page.setViewportSize({ width: 1024, height: 900 });
    for (const route of [
      "services",
      "databases",
      "performance",
      "settings",
      "account",
    ]) {
      await navigate(page, `/${route}?${query}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expect(
        page.getByRole("status", { name: "Loading measurements" }),
      ).toHaveCount(0);
      await capture(
        page,
        `${route}-light-${size === "desktop" ? "tablet" : size}`,
      );
      await audit(page, `${route} light`);
    }
  });
}
