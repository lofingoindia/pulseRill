import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
} from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import { randomBytes } from "node:crypto";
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
    result.violations.map((value) => ({
      id: value.id,
      targets: value.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
}

test("Service details: compact evidence, metric kinds, keyboard inspection, gaps and responsive access", async ({
  page,
  monitor,
  browser,
}) => {
  const db = register(monitor, {
    service: "mysql-primary",
    type: "mysql",
    metricNames: ["db.pool_wait", "db.connections"],
  });
  const web = register(monitor, {
    service: "web-api",
    type: "api",
    metricNames: ["http.duration", "http.requests"],
    dependencies: ["mysql-primary"],
  });
  await signIn(page);
  await page.setViewportSize({ width: 1536, height: 1024 });
  await page.goto("/services/web-api?app=restaurant&environment=production");
  const stat = (label: string) =>
    page
      .locator(".stat")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator("strong");
  // One in each chart: the requests and their latency.
  await expect(
    page.getByText("No data in this range", { exact: true }),
  ).toHaveCount(2);
  await expect(
    page.locator(".service-header").getByText("No heartbeat", { exact: true }),
  ).toBeVisible();
  await expect(stat("Last data")).toHaveText("—");
  await expect(stat("p95 (last 5 min)")).toHaveText("—");
  await capture(page, "service-detail-empty-desktop");
  await audit(page);

  const distribution = {
    count: 18,
    sum: 500,
    buckets: [0, 0, 10, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
  await ingest(monitor.origin, web.token, "web-api", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
  });
  await ingest(monitor.origin, web.token, "web-api", "metrics", {
    metrics: [
      { name: "http.duration", labels: {}, ...distribution },
      { name: "http.requests", labels: {}, value: 18 },
    ],
  });
  await ingest(monitor.origin, db.token, "mysql-primary", "heartbeat", {
    status: "Healthy",
    reason: "connected",
    capabilities: [
      {
        name: "connections",
        state: "available",
        source: "client",
        value: 7,
        unit: "count",
      },
      {
        name: "query_digests",
        state: "permission_denied",
        source: "server",
      },
    ],
    dependencies: [],
  });
  await ingest(monitor.origin, db.token, "mysql-primary", "metrics", {
    metrics: [
      { name: "db.pool_wait", labels: {}, ...distribution },
      { name: "db.connections", labels: {}, value: 7 },
    ],
  });
  monitor.evaluate();
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  const chart = page.getByRole("img", { name: /^http.duration/ });
  await expect(chart).toBeVisible();
  await expect(stat("p95 (last 5 min)")).toHaveText("47.2 ms");
  await expect(page.locator(".availability-column")).not.toHaveCount(0);
  const dependencies = page.locator(".evidence-list");
  await expect(
    dependencies.getByRole("link", { name: "mysql-primary" }),
  ).toHaveAttribute("href", /app=restaurant.*environment=production/);
  await chart.focus();
  await expect(page.getByRole("tooltip")).toContainText("47.2 ms");
  await expect(page.getByRole("tooltip")).toContainText(
    // With the name of the zone.
    /(\d\d:){2}\d\d [A-Z]/,
  );
  await page.keyboard.press("End");
  await expect(page.getByRole("tooltip")).toBeVisible();
  await capture(page, "service-detail-chart-tooltip");
  await page.getByRole("tab", { name: "Overview", exact: true }).focus();
  await expect(page.getByRole("tooltip")).toBeHidden();
  const evidenceDetails = page
    .locator(".evidence-details")
    .filter({ hasText: "How health is decided" });
  await expect(
    evidenceDetails.getByText(
      /Without a fresh heartbeat the status shows No heartbeat/,
    ),
  ).toBeHidden();
  await evidenceDetails
    .getByText("How health is decided", { exact: true })
    .click();
  await expect(
    evidenceDetails.getByText(
      /Without a fresh heartbeat the status shows No heartbeat/,
    ),
  ).toBeVisible();
  await evidenceDetails
    .getByText("How health is decided", { exact: true })
    .click();

  // Controlled visual fixture only: exercise gaps and mixed sample buckets without modifying retained data.
  await page.route("**/console/api/availability?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const to = Number(new URL(route.request().url()).searchParams.get("to"));
    const end = Math.floor(to / 60000) * 60000;
    body.data = [0, 1, 3, 4].map((index) => ({
      app: "restaurant",
      environment: "production",
      service: "web-api",
      bucket: end - (5 - index) * 60000,
      resolution: 60000,
      healthy: index === 3 ? 0 : 2,
      degraded: index === 3 ? 1 : 0,
      down: 0,
      idle: 0,
      unknown: index === 3 ? 1 : 0,
      samples: 2,
    }));
    await route.fulfill({ response, json: body });
  });
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  await expect(page.locator(".availability-column")).toHaveCount(4);
  const track = page.getByRole("img", {
    name: /Status samples over the selected range/,
  });
  await track.focus();
  await expect(page.locator(".availability-readout")).toContainText(
    "healthy 2",
  );
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".availability-readout")).toContainText(
    "degraded 1 · unknown 1",
  );
  const statusValues = page.locator(".availability-values");
  await statusValues.getByText("Show each time slot", { exact: true }).click();
  await expect(statusValues).toHaveAttribute("open", "");
  await expect(statusValues.getByRole("table")).toBeVisible();
  await expect(
    statusValues.getByText(/not\s+the order they happened in/),
  ).toBeVisible();
  await statusValues.getByText("Show each time slot", { exact: true }).click();
  await page.getByRole("tab", { name: "Overview", exact: true }).focus();
  for (const [name, width, height] of [
    ["desktop", 1536, 1024],
    ["tablet", 834, 1112],
    ["mobile", 390, 844],
    ["small", 320, 740],
  ] as const) {
    await page.setViewportSize({ width, height });
    await capture(page, "service-detail-populated-" + name);
    await audit(page);
  }
  await page.unroute("**/console/api/availability?**");
  await page.setViewportSize({ width: 1536, height: 1024 });
  await page.getByRole("tab", { name: "Metrics", exact: true }).click();
  await selectOption(page, "Service metric", "http.requests");
  await expect(page.getByRole("img", { name: /^http.requests/ })).toBeVisible();
  // Counters summarise interval deltas and carry no latency unit.
  await expect(stat("Total in range")).toHaveText("18");
  await expect(
    page.locator(".panel-heading").getByText("http.requests", { exact: true }),
  ).toBeVisible();
  await page.getByRole("img", { name: /^http.requests/ }).focus();
  await expect(page.getByRole("tooltip")).toContainText("18");
  await expect(page.getByRole("tooltip")).not.toContainText("ms");
  await page.getByRole("tab", { name: "Overview", exact: true }).click();

  await dependencies.getByRole("link", { name: "mysql-primary" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "mysql-primary",
  );
  await expect(page.getByRole("img", { name: /^db.pool_wait/ })).toBeVisible();
  const capabilities = page.locator(".capability-list li");
  await expect(capabilities.filter({ hasText: "connections" })).toContainText(
    "7 count",
  );
  await expect(capabilities.filter({ hasText: "query digests" })).toContainText(
    "permission denied",
  );
  await capture(page, "service-detail-capabilities-desktop");
  await page.getByRole("tab", { name: "Metrics", exact: true }).click();
  // Histogram percentiles merge disjoint buckets across instances.
  await expect(stat("p95")).toHaveText("47.2 ms");
  await expect(stat("Samples")).toHaveText("18");
  await selectOption(page, "Service metric", "db.connections");
  await page.getByRole("img", { name: /^db.connections/ }).focus();
  await expect(page.getByRole("tooltip")).toContainText("7");
  await expect(page.getByRole("tooltip")).not.toContainText("ms");
  await audit(page);

  await monitor.operator("Viewer");
  const viewerContext = await browser.newContext({ baseURL: monitor.origin });
  const viewer = await viewerContext.newPage();
  try {
    await signIn(viewer, "viewer");
    await viewer.goto(
      "/services/web-api?app=restaurant&environment=production",
    );
    await expect(viewer.getByRole("heading", { level: 1 })).toHaveText(
      "web-api",
    );
    const forbidden = await viewer.request.get(
      "/console/api/services/web-api?app=foreign&environment=production",
    );
    expect(forbidden.status()).toBe(403);
    await viewer.getByRole("tab", { name: "Ingest keys", exact: true }).click();
    await expect(
      viewer.getByRole("heading", { name: "Service ingest keys" }),
    ).toBeVisible();
    await expect(
      viewer.getByRole("button", { name: /Issue key|Rotate/ }),
    ).toHaveCount(0);
  } finally {
    await viewerContext.close();
  }
});

test("Service traces show the end of their ids, which tells traces of one second apart", async ({
  page,
  monitor,
}) => {
  const web = register(monitor, { service: "web-api", type: "api" });
  const start = "65a1b2c3d4e5f607",
    ends = ["1111111111111111", "2222222222222222"];
  await ingest(monitor.origin, web.token, "web-api", "traces", {
    version: 2,
    resource: { attributes: {} },
    spans: ends.map((end) => ({
      traceId: start + end,
      spanId: end,
      name: "GET /orders",
      kind: "server",
      start: Date.now() - 1000,
      durationMs: 5,
    })),
  });
  await signIn(page);
  await page.goto("/services/web-api?app=restaurant&environment=production");
  await page.getByRole("tab", { name: "Traces", exact: true }).click();
  for (const end of ends)
    await expect(
      page.getByRole("link", { name: `…${end}`, exact: true }),
    ).toHaveAttribute("href", new RegExp(`/traces/${start}${end}\\?`));
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const [name, width, height] of [
      ["desktop", 1536, 1024],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await capture(page, `service-detail-traces-${theme}-${name}`);
      await audit(page);
    }
  }
});

test("Service details: a service that only sends traces shows where its numbers and status come from", async ({
  page,
  monitor,
}) => {
  const { token } = register(monitor, {
    service: "orders",
    type: "api",
    metricNames: ["http.requests", "http.errors", "http.duration"],
  });
  const now = Date.now();
  const span = (status: number) => ({
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    name: "GET /orders/{id}",
    kind: 2, // SERVER
    startTimeUnixNano: `${now - 40}000000`,
    endTimeUnixNano: `${now - 5}000000`,
    attributes: [
      { key: "http.request.method", value: { stringValue: "GET" } },
      { key: "http.response.status_code", value: { intValue: status } },
    ],
  });
  const sent = await fetch(monitor.origin + "/v1/traces", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "orders" } },
            ],
          },
          scopeSpans: [{ spans: [200, 200, 200, 500].map(span) }],
        },
      ],
    }),
  });
  expect(await sent.json()).toEqual({});
  monitor.evaluate();
  await signIn(page);
  await page.setViewportSize({ width: 1536, height: 1024 });
  await page.goto("/services/orders?app=restaurant&environment=production");
  const header = page.locator(".service-header");
  await expect(header.getByText("Healthy", { exact: true })).toBeVisible();
  await expect(
    header.getByText("Receiving traces", { exact: true }),
  ).toBeVisible();
  await expect(header.getByText("Requests arriving")).toBeVisible();
  const stats = page.locator(".stats-strip");
  await expect(stats).toContainText("Traces, no heartbeat");
  await expect(stats).toContainText("1 of 4 traced requests");
  await expect(page.locator(".evidence-list")).toContainText(
    "Serving requests",
  );
  await expect(page.getByRole("img", { name: /^http.requests/ })).toBeVisible();
  // No animations: axe must not read text that still fades in.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByText("How health is decided", { exact: true }).click();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const [name, width, height] of [
      ["desktop", 1536, 1024],
      ["mobile", 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await capture(page, `service-detail-traces-${colorScheme}-${name}`);
      await audit(page);
    }
  }
  await page.goto("/integrations?app=restaurant&environment=production");
  await expect(
    page.getByText("Receiving traces", { exact: true }),
  ).toBeVisible();
});
