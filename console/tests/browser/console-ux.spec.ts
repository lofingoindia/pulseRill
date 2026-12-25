import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
} from "./fixtures.js";
import { testPassword } from "../harness.js";
import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";

// Serious and critical axe findings only; minor/moderate are tracked elsewhere.
async function noSeriousViolations(page: Page, route: string) {
  const audit = await new AxeBuilder({ page }).analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => ({
        route,
        id: v.id,
        nodes: v.nodes.map((n) => n.target),
      })),
  ).toEqual([]);
}
// Fails with the elements that stick out, so a regression names its cause.
async function noHorizontalOverflow(page: Page) {
  expect(
    await page.evaluate(() =>
      document.documentElement.scrollWidth <= window.innerWidth
        ? []
        : [...document.querySelectorAll("body *")]
            .filter(
              (node) =>
                node.getBoundingClientRect().right > window.innerWidth + 1,
            )
            .slice(0, 8)
            .map(
              (node) =>
                `${node.tagName.toLowerCase()}.${[...node.classList].join(".")} right=${Math.round(node.getBoundingClientRect().right)}`,
            ),
    ),
  ).toEqual([]);
}

test("ux: Performance lists the busiest routes, says how many there are and names requests without one", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: {}, value: 500 },
      ...Array.from({ length: 119 }, (_, index) => ({
        name: "http.requests",
        labels: { route: `/route-${index + 1}` },
        value: index + 1,
      })),
    ],
  });
  await signIn(page);
  await page.goto(
    "/performance?app=restaurant&environment=production&metric=http.requests",
  );
  const table = page.getByRole("table", { name: "Route comparison" }),
    rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(100);
  await expect(rows.first()).toContainText("No route");
  await expect(rows.nth(1)).toContainText("/route-119");
  await expect(rows.last()).toContainText("/route-21");
  const label = page.getByText("Top 100 of 120 by volume.");
  await expect(label).toContainText("Choose a service");
  await page.goto(
    "/performance?app=restaurant&environment=production&metric=http.requests&service=api&route=%2Froute-7",
  );
  await expect(rows).toHaveCount(1);
  await expect(label).toHaveCount(0);
});

test("ux: Overview explains a non-zero error rate when no heartbeat has arrived", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests", "http.errors"],
    labels: { route: ["/orders"] },
  });
  // Requests and one failure, but no heartbeat: the service shows No heartbeat.
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: { route: "/orders" }, value: 18 },
      { name: "http.errors", labels: { route: "/orders" }, value: 1 },
    ],
  });
  monitor.evaluate();
  await page.setViewportSize({ width: 1536, height: 1024 });
  await signIn(page);
  await page.goto("/overview?app=restaurant&environment=production");
  const kpi = (label: string) =>
    page
      .locator(".kpi")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator("strong");
  await expect(kpi("Error rate")).toHaveText("5.56%");
  const headline = page.locator(".overview-headline");
  await expect(headline).toContainText("Elevated errors");
  await expect(headline).not.toContainText("Waiting");
  await expect(headline).toHaveClass(/warning/);
  // Visual first: one short chip per reason, coloured by severity.
  const chips = headline.locator(".reason-chip");
  await expect(chips).toHaveText([
    "5.6% errors",
    "Low traffic",
    "No heartbeat",
  ]);
  // 18 requests can't make it Degraded, so the chip and the KPI card are
  // amber like the headline, never red.
  await expect(chips.first()).toHaveClass(/tone-warning/);
  await expect(
    page.locator(".kpi").filter({ hasText: "Error rate" }),
  ).toHaveClass(/\bwarn\b/);
  await expect(chips.nth(2)).toHaveClass(/tone-unknown/);
  // The services table says the same in plain words: no heartbeat, but
  // requests are arriving, never "Unknown" or "Awaiting first data".
  const row = page
    .getByRole("table", { name: "Services and their current health" })
    .getByRole("row", { name: /Web API/ });
  await expect(row).toContainText("No heartbeat");
  await expect(row).toContainText("Requests arriving");
  await expect(row).not.toContainText("Unknown");
  // Screen readers get the full reason as one sentence; the chips are hidden
  // from them so nothing is read twice.
  await expect(headline.locator(".reason-chips")).toHaveAttribute(
    "aria-hidden",
    "true",
  );
  await expect(headline.locator(".sr-only")).toHaveText(
    ": 5.6% of requests failed in the last hour (1 of 18) · Low traffic · No heartbeat yet",
  );
  // The long sentence exists only as visually hidden text now.
  await expect(
    page.getByText("5.6% of requests failed in the last hour (1 of 18)"),
  ).toHaveClass("sr-only");
  await noSeriousViolations(page, "overview");
});

test("ux: a section that failed to load recovers with Try again, and the headline never guesses", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests", "http.errors"],
    labels: { route: ["/orders"] },
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: { route: "/orders" }, value: 40 },
      { name: "http.errors", labels: { route: "/orders" }, value: 0 },
    ],
  });
  monitor.evaluate();
  // The collector answers 503 for the request counter until we let it through.
  let failing = true;
  await page.route(
    (url) =>
      url.pathname === "/console/api/metrics" &&
      url.searchParams.get("metric") === "http.requests",
    (route) =>
      failing
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "collector_unavailable" }),
          })
        : route.continue(),
  );
  await signIn(page);
  await page.goto("/overview?app=restaurant&environment=production");
  const volume = page
    .locator(".panel")
    .filter({ has: page.getByRole("heading", { name: "Request volume" }) });
  const alert = volume.getByRole("alert");
  await expect(alert).toContainText("Couldn't load.");
  await expect(alert).toContainText("Couldn't reach the collector.");
  // The headline says the counts are unknown instead of claiming none.
  const headline = page.locator(".overview-headline");
  await expect(headline.locator(".reason-chip")).toContainText([
    "Couldn't load requests",
  ]);
  await expect(headline).not.toContainText("No requests");
  await expect(headline).not.toContainText("No errors");
  await expect(headline).not.toContainText("Requests are arriving");
  await expect(headline).not.toHaveClass(/\bhealthy\b/);
  // Recover, then retry from inside the alert.
  failing = false;
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(alert).toHaveCount(0);
  await expect(volume.getByRole("img").first()).toBeVisible();
  await expect(headline.locator(".reason-chip")).toHaveText([
    "No heartbeat",
    "No errors",
  ]);
  // Requests arrive but nothing has sent a heartbeat: neutral, never green.
  await expect(headline).toContainText(
    "Requests are arriving · no heartbeat yet",
  );
  await expect(headline).toHaveClass(/\bunknown\b/);
  await expect(headline.locator(".tone-healthy")).toHaveCount(0);
  await expect(headline).not.toContainText("Couldn't load");
  await expect(
    page
      .locator(".kpi")
      .filter({ has: page.getByText("Requests", { exact: true }) })
      .locator("strong"),
  ).toHaveText("40");
});

test("ux: opening More filters never takes focus away from a field someone already reached", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  // Hold animation frames, so work the panel leaves for a later frame runs
  // when the test says so, as it does on a slow machine.
  await page.addInitScript(() => {
    const held: FrameRequestCallback[] = [];
    let holding = false;
    const real = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) =>
      holding ? held.push(callback) : real(callback);
    Object.assign(window, {
      holdFrames: () => (holding = true),
      releaseFrames: () => {
        holding = false;
        held.splice(0).forEach((callback) => callback(performance.now()));
      },
    });
  });
  const frames = (name: "holdFrames" | "releaseFrames") =>
    page.evaluate((name) => {
      (window as unknown as Record<string, () => void>)[name]();
    }, name);
  await signIn(page);
  await page.goto("/traces?app=restaurant&environment=production");
  const filters = page.getByRole("group", { name: "Trace filters" });
  await frames("holdFrames");
  await filters.getByRole("button", { name: "More filters" }).click();
  const reason = filters.getByRole("combobox", { name: "Why it was kept" });
  await expect(reason).toBeVisible();
  // Opening the panel puts the keyboard in its first field.
  await expect(
    filters.getByRole("textbox", { name: "Root operation" }),
  ).toBeFocused();
  await reason.focus();
  await frames("releaseFrames");
  await expect(reason).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    reason.locator("..").getByRole("option", { name: "Slow", exact: true }),
  ).toBeVisible();
});

test("ux: trace filters use plain labels and still filter", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
  });
  const now = Date.now();
  await ingest(monitor.origin, key.token, "api", "traces", {
    spans: [
      {
        traceId: "1".repeat(32),
        spanId: "1".repeat(16),
        name: "http.request",
        kind: "server",
        start: now - 2000,
        durationMs: 900,
        boundary: "public",
        captureReason: "slow",
        attributes: {},
      },
      {
        traceId: "2".repeat(32),
        spanId: "2".repeat(16),
        name: "http.request",
        kind: "server",
        start: now - 1500,
        durationMs: 20,
        error: "server_error",
        boundary: "public",
        captureReason: "error",
        attributes: {},
      },
    ],
  });
  await page.setViewportSize({ width: 1536, height: 1024 });
  await signIn(page);
  await page.goto("/traces?app=restaurant&environment=production");
  const rows = page.getByRole("link", { name: /^Open trace / });
  await expect(rows).toHaveCount(2);
  // A filtered search stops after a bounded number of traces. The page says
  // so instead of "no traces match", and goes on where the search stopped.
  const newest = Date.now();
  await page.route("**/console/api/traces?*", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (!query.has("status") || query.has("cursor")) return route.continue();
    const response = await route.fetch();
    return route.fulfill({
      response,
      json: {
        ...(await response.json()),
        data: [],
        nextCursor: `${newest}:${"f".repeat(32)}`,
      },
    });
  });
  await page.goto("/traces?app=restaurant&environment=production&status=error");
  await expect(
    page.getByText("No matches among the newest traces searched"),
  ).toBeVisible();
  await expect(page.getByText("No traces match these filters")).toHaveCount(0);
  await page.getByRole("button", { name: "Search older traces" }).click();
  await expect(rows).toHaveCount(1);
  await page.unroute("**/console/api/traces?*");
  await page.goto("/traces?app=restaurant&environment=production");
  await expect(rows).toHaveCount(2);
  const filters = page.getByRole("group", { name: "Trace filters" });
  // Raw API keys never show as labels or options.
  await expect(filters).not.toContainText("captureReason");
  // Why it was kept and Span type sit behind More filters, a popover.
  await filters.getByRole("button", { name: "More filters" }).click();
  await expect(
    filters.getByRole("combobox", { name: "Why it was kept" }),
  ).toBeVisible();
  await expect(
    filters.getByRole("combobox", { name: "Span type" }),
  ).toBeVisible();
  const reason = filters.getByRole("combobox", { name: "Why it was kept" });
  await reason.press("ArrowDown");
  const container = reason.locator("..");
  for (const label of ["Sampled", "Error", "Slow", "Not recorded (older SDK)"])
    await expect(
      container.getByRole("option", { name: label, exact: true }),
    ).toBeVisible();
  await expect(
    container.getByRole("option", { name: "slow", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await selectOption(page, "Why it was kept", "slow");
  await expect(page).toHaveURL(/captureReason=slow/);
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(
    filters.getByRole("combobox", { name: "Why it was kept" }),
  ).toBeHidden();
  // The full trace ID shows in a custom tooltip, never a native title.
  await expect(rows.first()).not.toHaveAttribute("title");
  await rows.first().hover();
  await expect(
    page.getByRole("tooltip").filter({ hasText: "1".repeat(32) }),
  ).toBeVisible();
  await page.mouse.move(0, 0);
  await filters.getByRole("button", { name: "More filters" }).click();
  await expect(
    filters.getByRole("combobox", { name: "Entry point" }),
  ).toBeVisible();
  await noSeriousViolations(page, "traces");
  // The detail shows the same plain labels instead of raw values.
  await rows.first().click();
  await page
    .getByRole("row", { name: /http\.request/ })
    .first()
    .click();
  const detail = page.getByRole("dialog");
  await expect(
    detail.getByText("Why it was kept", { exact: true }),
  ).toBeVisible();
  await expect(detail.getByText("Slow", { exact: true })).toBeVisible();
  await expect(
    detail.getByText("Public request", { exact: true }),
  ).toBeVisible();
});

test("ux: Overview and Traces have no horizontal overflow at 390 px", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests", "http.errors"],
    labels: { route: ["/orders"] },
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: { route: "/orders" }, value: 18 },
      { name: "http.errors", labels: { route: "/orders" }, value: 1 },
    ],
  });
  monitor.evaluate();
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.goto("/overview?app=restaurant&environment=production");
  // The headline chips must wrap, not overflow.
  await expect(
    page.locator(".overview-headline .reason-chip").last(),
  ).toHaveText("No heartbeat");
  await noHorizontalOverflow(page);
  await noSeriousViolations(page, "overview-mobile");
  await page.goto(
    "/traces?app=restaurant&environment=production&captureReason=legacy&boundary=legacy",
  );
  await expect(
    page.getByRole("heading", { name: "Traces", exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("status", { name: "Loading measurements" }),
  ).toHaveCount(0);
  await noHorizontalOverflow(page);
  await noSeriousViolations(page, "traces-mobile");
});

test("ux: the Performance page shows event-loop stalls, with the metric's whole name at 390 px", async ({
  page,
  monitor,
}) => {
  const metric = "process.event_loop_max_ms";
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests", "process.event_loop_ms", metric],
    labels: {},
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "process.event_loop_ms", labels: {}, value: 0.8 },
      {
        name: metric,
        labels: {},
        count: 4,
        sum: 489,
        buckets: [3, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0],
      },
    ],
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.goto("/performance?app=restaurant&environment=production");
  await selectOption(page, "Performance metric", metric);
  const latency = page.locator(".perf-kpis > div").last();
  await expect(latency).toContainText("450 ms");
  await expect(latency).toContainText("4 samples");
  expect(
    await latency.evaluate((cell) => cell.scrollWidth <= cell.clientWidth),
  ).toBe(true);
});

test("ux: Overview shows each queue's backlog and age, and sampling states carry their tone", async ({
  page,
  monitor,
}) => {
  const queue = (name: string) => ({
    engine: "rabbitmq" as const,
    queue: name,
    displayName: `${name} queue`,
    role: "observer" as const,
    capabilities: ["ready", "oldest_message_age"],
    metrics: ["queue.ready" as const],
  });
  const key = register(monitor, {
    service: "worker",
    type: "worker",
    metricNames: ["queue.ready"],
    labels: { engine: ["rabbitmq"], queue: ["orders", "silent"] },
    queues: [queue("orders"), queue("silent")],
  });
  await ingest(monitor.origin, key.token, "worker", "queues", {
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
            value: 42,
            unit: "count",
          },
          {
            name: "oldest_message_age",
            state: "available",
            source: "queue",
            value: 120,
            unit: "seconds",
          },
        ],
      },
    ],
  });
  await ingest(monitor.origin, key.token, "worker", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
    sampling: {
      revision: 0,
      ordinaryCeiling: 0.001,
      ordinaryRate: 0.001,
      diagnosticCeiling: 0.001,
      maxDiagnosticSeconds: 60,
      appliedRate: 0.001,
      expiresAt: null,
    },
  });
  monitor.evaluate();
  await signIn(page);
  await page.goto("/overview?app=restaurant&environment=production");
  const row = (name: string) =>
    page.locator(".queue-list li", { hasText: `${name} queue` });
  await expect(row("orders")).toContainText("42");
  await expect(row("orders")).toContainText("ready · oldest 2m");
  const token = (name: string) =>
    page.locator(".app-shell").evaluate((shell, name) => {
      const probe = document.createElement("i");
      probe.style.color = `var(${name})`;
      shell.append(probe);
      const { color } = getComputedStyle(probe);
      probe.remove();
      return color;
    }, name);
  await expect(row("orders").locator(".status")).toHaveText("Reported");
  await expect(row("orders").locator(".status-dot")).toHaveCSS(
    "background-color",
    await token("--pr-ok"),
  );
  // Nothing measured is said as such, never as an empty queue.
  await expect(row("silent")).toContainText("Not reported");
  await expect(row("silent")).not.toContainText("ready");

  await page.goto(
    "/services/worker?app=restaurant&environment=production&tab=settings",
  );
  const state = page
    .getByRole("table", { name: "Sampling applied by each instance" })
    .locator(".status");
  await expect(state).toHaveText(/Limited|Applied/);
  await expect(state.locator(".status-dot")).toHaveCSS(
    "background-color",
    await token(
      (await state.textContent()) === "Applied" ? "--pr-ok" : "--pr-warn",
    ),
  );
  await page.goto(
    "/settings?app=restaurant&environment=production&section=capacity",
  );
  // All of the trace history kept is good news, not a full disk.
  const history = page.getByRole("meter", { name: "Trace history kept" });
  await expect(history).toHaveAttribute("aria-valuetext", "100%");
  await expect(history).not.toHaveClass(/down/);
  await page.getByText("Ingestion limits per minute").click();
  await expect(page.getByText("Whole collector")).toBeVisible();
});

const queuesWorker = {
  service: "worker",
  type: "worker" as const,
  metricNames: ["http.requests" as const],
};

test("ux: on a touch screen every control is at least 44 px high", async ({
  browser,
  monitor,
}) => {
  test.setTimeout(180000);
  const api = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
  });
  register(monitor, { ...queuesWorker, dependencies: ["api"] });
  register(monitor, { service: "db", type: "mysql" });
  await ingest(monitor.origin, api.token, "api", "traces", {
    version: 2,
    resource: { attributes: { "service.name": "api" } },
    spans: [
      {
        traceId: "ab".repeat(16),
        spanId: "1".repeat(16),
        name: "GET /orders",
        kind: "server",
        start: Date.now() - 5000,
        durationMs: 40,
      },
    ],
  });
  monitor.store.run(
    "INSERT INTO incidents(app,environment,service,status,reason,opened,updated) VALUES('restaurant','production','api','Down','source_down',?,?)",
    Date.now(),
    Date.now(),
  );
  const context = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    baseURL: monitor.origin,
  });
  const page = await context.newPage();
  await signIn(page);
  const small = async (where: string, width: number) =>
    (
      await page
        .locator(
          "button, summary, input, textarea, .button, [role=tab], [role=option], a[href]",
        )
        .evaluateAll((elements) =>
          elements
            .map((element) => {
              // A checkbox is tapped through its label.
              const target = element.matches("[type=checkbox], [type=radio]")
                ? (element.closest("label") ?? element)
                : element;
              const box = target.getBoundingClientRect();
              return {
                name: `${element.className} ${element.getAttribute("aria-label") ?? element.textContent}`,
                height: Math.round(box.height),
                hidden:
                  // A link within a sentence is as high as its line.
                  (element.matches("a") &&
                    Array.from(element.parentElement!.childNodes).some(
                      (node) =>
                        node.nodeType === Node.TEXT_NODE &&
                        node.textContent!.trim(),
                    )) ||
                  !element.checkVisibility({
                    opacityProperty: true,
                    visibilityProperty: true,
                  }) ||
                  box.width < 2 ||
                  Boolean(
                    element.closest("[inert], [popover]:not(:popover-open)"),
                  ),
              };
            })
            .filter((value) => !value.hidden && value.height < 44)
            .map((value) => `${value.height} px: ${value.name}`),
        )
    ).map((value) => `${where} ${width} ${value}`);
  // A tablet is wider than the phone layout, and still used with a finger.
  const found: string[] = [];
  const check = async (where: string) => {
    for (const width of [1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator(".skeleton")).toHaveCount(0);
      found.push(...(await small(where, width)));
    }
  };
  for (const route of [
    "overview",
    "applications",
    "services",
    "applications/restaurant",
    "services/worker",
    "services/api",
    "services/worker?tab=settings",
    "services/worker?tab=credentials",
    "databases",
    "queues",
    "performance",
    "traces",
    `traces/${"ab".repeat(16)}`,
    "incidents",
    "incidents/1",
    "integrations",
    "settings",
    "settings?section=metrics",
    "account?section=operators",
  ]) {
    const [path, query = ""] = route.split("?");
    await page.goto(`/${path}?app=restaurant&environment=production&${query}`);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await check(route);
  }
  await page.getByRole("button", { name: "Add operator" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await check("dialog");
  expect(found).toEqual([]);
  await context.close();
});

test("ux: a table is rendered once, in the layout the width calls for", async ({
  page,
  monitor,
}) => {
  register(monitor, queuesWorker);
  await signIn(page);
  await page.goto("/services?app=restaurant&environment=production");
  const links = page.locator("main a[href*='/services/worker']");
  await expect(page.getByRole("table")).toBeVisible();
  await expect(links).toHaveCount(1);
  await expect(page.locator(".table-card")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".table-card")).toHaveCount(1);
  await expect(links).toHaveCount(1);
  await expect(page.locator("table")).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByRole("table")).toBeVisible();
});

test("ux: a cold load fetches the shell and the opened page during the session check", async ({
  page,
  monitor,
}) => {
  register(monitor, queuesWorker);
  await signIn(page);
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/console/auth/session", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/services/worker?app=restaurant&environment=production", {
    waitUntil: "commit",
  });
  await expect(page.getByText("Connecting to PulseRill")).toBeVisible();
  await expect
    .poll(() => scripts.filter((url) => /\/(shell|detail)-/.test(url)).length)
    .toBeGreaterThanOrEqual(2);
  // Icons come as one file.
  expect(scripts.filter((url) => /\/icons-/.test(url))).toHaveLength(1);
  release();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(new Set(scripts).size).toBeLessThan(25);
});

test("ux: a field's hint and error describe it without becoming part of its name", async ({
  page,
  monitor,
}) => {
  register(monitor, queuesWorker);
  await signIn(page);
  await page.goto(
    "/settings?app=restaurant&environment=production&section=metrics",
  );
  await page.getByRole("button", { name: "Register definition" }).click();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByRole("textbox", {
    name: "Metric name",
    exact: true,
  });
  await expect(name).toHaveAccessibleDescription(/^Starts with custom\./);
  await expect(
    dialog.getByRole("combobox", { name: "Kind", exact: true }),
  ).toHaveAccessibleDescription(/^Counts events/);
  const reason = dialog.getByRole("textbox", {
    name: "Audit reason",
    exact: true,
  });
  await reason.fill("short");
  await dialog.getByRole("button", { name: "Save definition" }).click();
  // Still the same names, now with the error after the hint.
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(name).toHaveAccessibleDescription(/^Starts with .* Required\.$/);
  await expect(reason).toHaveAccessibleDescription(
    /^10–240 characters\. .* Use at least 10 characters\.$/,
  );
  await name.fill("custom.orders");
  await expect(name).not.toHaveAttribute("aria-invalid", "true");
  await expect(name).toHaveAccessibleDescription(
    /^Starts with [^]*underscores\.$/,
  );
  await selectOption(dialog, "Kind", "gauge");
  await expect(
    dialog.getByRole("checkbox", {
      name: "Allow negative values",
      exact: true,
    }),
  ).toHaveAccessibleDescription(/^For balances/);
});

test("ux: a custom metric's labels are edited as rows and saved as reviewed", async ({
  page,
  monitor,
}) => {
  register(monitor, queuesWorker);
  await signIn(page);
  await page.goto(
    "/settings?app=restaurant&environment=production&section=metrics",
  );
  await page.getByRole("button", { name: "Register definition" }).click();
  const dialog = page.getByRole("dialog");
  await selectOption(dialog, "Owning service", "worker");
  await dialog.getByLabel("Metric name").fill("custom.orders");
  await dialog.getByLabel("Description").fill("Orders completed");
  await dialog.getByLabel("Maximum series").fill("4");
  await dialog.getByLabel("Audit reason").fill("Reviewed order counter");
  const save = dialog.getByRole("button", { name: "Save definition" });
  for (let i = 0; i < 4; i++)
    await dialog.getByRole("button", { name: "Add label" }).click();
  await expect(
    dialog.getByRole("button", { name: "Add label" }),
  ).toBeDisabled();
  for (let i = 0; i < 2; i++)
    await dialog
      .getByRole("button", { name: /^Remove label/ })
      .last()
      .click();
  const names = dialog.getByLabel("Label name"),
    values = dialog.getByLabel("Allowed values");
  await names.nth(0).fill("Region");
  await names.nth(1).fill("region");
  await values.nth(0).fill("eu\nus\neu");
  await save.click();
  await expect(names.nth(0)).toHaveAccessibleDescription(
    /Start with a lowercase letter/,
  );
  await expect(values.nth(0)).toHaveAccessibleDescription(
    /"eu" is listed twice\.$/,
  );
  await expect(values.nth(1)).toHaveAccessibleDescription(/Required\.$/);
  await names.nth(0).fill("region");
  await values.nth(0).fill("eu\nus");
  await save.click();
  await expect(names.nth(1)).toHaveAccessibleDescription(
    /This label is already listed\.$/,
  );
  // JSON cannot hold a name twice, or none: one label would be lost there.
  const json = dialog.getByRole("button", { name: /^Edit as JSON/ });
  await values.nth(1).fill("asia");
  await json.click();
  await expect(names.nth(1)).toBeFocused();
  await expect(names.nth(1)).toHaveAccessibleDescription(
    /This label is already listed\.$/,
  );
  await names.nth(1).fill("");
  await json.click();
  await expect(names.nth(1)).toHaveAccessibleDescription(/Required\.$/);
  await expect(values.nth(1)).toHaveValue("asia");
  await names.nth(1).fill("market");
  await json.click();
  expect(JSON.parse(await dialog.getByLabel(/as JSON$/).inputValue())).toEqual({
    region: ["eu", "us"],
    market: ["asia"],
  });
  await dialog.getByRole("button", { name: /^Edit as fields/ }).click();
  // Removing the first row keeps the second one's own values.
  await names.nth(1).fill("channel");
  await values.nth(1).fill("web");
  await dialog.getByRole("button", { name: "Remove label region" }).click();
  await expect(names).toHaveValue("channel");
  await expect(values).toHaveValue("web");
  await noSeriousViolations(page, "custom metric dialog");
  await save.click();
  await expect(dialog).toHaveCount(0);
  // A registered label can gain values, but not be renamed or removed.
  await page.getByRole("button", { name: "Edit custom.orders" }).click();
  await expect(names).toHaveAttribute("readonly", "");
  await expect(
    dialog.getByRole("button", { name: /^Remove label/ }),
  ).toHaveCount(0);
  // A new label cannot take a registered one's name, on either side of it.
  await dialog.getByRole("button", { name: "Add label" }).click();
  await names.nth(1).fill("other");
  await json.click();
  await dialog
    .getByLabel(/as JSON$/)
    .fill('{"other": ["x"], "channel": ["web"]}');
  await dialog.getByRole("button", { name: /^Edit as fields/ }).click();
  await names.nth(0).fill("channel");
  await json.click();
  await expect(names.nth(0)).toHaveAccessibleDescription(
    /This label is already listed\.$/,
  );
  await dialog.getByRole("button", { name: /^Remove label/ }).click();
  await values.fill("web\napp");
  await dialog.getByLabel("Audit reason").fill("Reviewed app channel");
  await save.click();
  await expect(dialog).toHaveCount(0);
  const stored = (await (
    await page.request.get(
      "/console/api/metric-definitions?app=restaurant&environment=production",
    )
  ).json()) as {
    data: { definitions: { definition: { labels: unknown } }[] };
  };
  expect(stored.data.definitions[0].definition.labels).toEqual({
    channel: ["web", "app"],
  });
});

test("ux: nothing the Console draws needs an inline style or anything else its security policy refuses", async ({
  page,
  monitor,
  refused,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
    labels: { route: ["/orders"] },
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      { name: "http.requests", labels: { route: "/orders" }, value: 18 },
    ],
  });
  const start = Date.now() - 5000,
    traceId = "ab".repeat(16);
  await ingest(monitor.origin, key.token, "api", "traces", {
    version: 2,
    resource: { attributes: { "service.name": "api" } },
    spans: [
      {
        traceId,
        spanId: "1".repeat(16),
        name: "GET /orders",
        kind: "server",
        start,
        durationMs: 40,
      },
      {
        traceId,
        spanId: "2".repeat(16),
        parentId: "1".repeat(16),
        name: "SELECT orders",
        kind: "client",
        start: start + 5,
        durationMs: 20,
      },
    ],
  });
  const login = await page.goto("/login");
  const headers = login!.headers();
  expect(headers["content-security-policy"]).toContain("style-src 'self';");
  expect(headers["content-security-policy"]).toContain("object-src 'none'");
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
  expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  // Proof that a refusal is noticed here at all.
  await page.evaluate(() =>
    document.body.insertAdjacentHTML("beforeend", '<i style="top:0"></i>'),
  );
  await expect.poll(() => refused.splice(0).join()).toContain("style-src");

  await page.getByLabel("Username", { exact: true }).fill("owner");
  await page.getByLabel("Password", { exact: true }).fill(testPassword);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const code = page.getByRole("img", { name: /QR/ });
  await expect(code).toBeVisible();
  expect(
    await code.evaluate((image) => (image as HTMLImageElement).naturalWidth),
  ).toBeGreaterThan(0);
  await page.context().clearCookies();
  await signIn(page);
  const scope = "app=restaurant&environment=production";
  await page.goto(`/performance?${scope}&metric=http.requests`);
  const chart = page.locator(".metric-chart").first();
  await chart.hover();
  await chart.focus();
  await expect(page.getByRole("tooltip").first()).toBeVisible();
  await selectOption(page, "Time range", "custom");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto(`/traces/${traceId}?${scope}`);
  await page.getByRole("row", { name: /^SELECT orders/ }).click();
  await expect(
    page.getByRole("dialog", { name: "SELECT orders" }),
  ).toBeVisible();
  await page.goto(`/settings?${scope}&section=metrics`);
  await page.getByRole("button", { name: "Register definition" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("ux: a rise against the previous period is red for failures and latency, not for volume", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    metricNames: [
      "http.requests",
      "http.errors",
      "http.duration",
      "db.duration",
    ],
  });
  const { store } = monitor,
    credential = store.authenticate(`Bearer ${key.token}`),
    from = Math.floor(Date.now() / 60000) * 60000 - 3600000,
    boot = randomUUID();
  // The start of the previous period, and a moment in the current one.
  for (const [index, start] of [from - 900000, from + 300000].entries())
    store.ingestMetrics(
      {
        version: 1,
        app: "restaurant",
        environment: "production",
        service: "api",
        instance: "one",
        boot,
        sequence: index + 1,
        start,
        end: start + 1000,
        metrics: [
          { name: "http.requests", labels: {}, value: 100 * (index + 1) },
          { name: "http.errors", labels: {}, value: 10 * (index + 1) },
          {
            name: "http.duration",
            labels: {},
            count: 10,
            sum: 500,
            buckets: [
              ...Array(3 + index).fill(0),
              10,
              ...Array(9 - index).fill(0),
            ],
          },
          {
            name: "db.duration",
            labels: {},
            count: 10 * index,
            sum: 500 * index,
            buckets: [...Array(3).fill(0), 10 * index, ...Array(9).fill(0)],
          },
        ],
      },
      credential,
      start + 1000,
    );
  await signIn(page);
  for (const [metric, colour] of [
    ["http.requests", "flat"],
    ["http.errors", "worse"],
    ["http.duration", "worse"],
  ]) {
    await page.goto(
      `/performance?app=restaurant&environment=production&metric=${metric}&from=${from}&to=${from + 900000}&compare=previous`,
    );
    const delta = page.locator(".delta");
    await expect(delta).toHaveText(/^\+[\d.]+% vs previous$/);
    await expect(delta).toHaveClass(`delta ${colour}`);
  }
  // No percentile to compare with: the card keeps its sample count.
  await page.goto(
    `/performance?app=restaurant&environment=production&metric=db.duration&from=${from}&to=${from + 900000}&compare=previous`,
  );
  await expect(page.locator(".perf-kpis small").last()).toHaveText(
    "10 samples",
  );
});

test("ux: a chart draws the one hourly point that holds a short past range", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
  });
  const { store } = monitor,
    hour = Math.floor(Date.now() / 3600000) * 3600000 - 86400000,
    from = hour + 1200000,
    to = from + 900000;
  store.ingestMetrics(
    {
      version: 1,
      app: "restaurant",
      environment: "production",
      service: "api",
      instance: "one",
      boot: randomUUID(),
      sequence: 1,
      start: from,
      end: from + 1000,
      metrics: [{ name: "http.requests", labels: {}, value: 9 }],
    },
    store.authenticate(`Bearer ${key.token}`),
    from + 1000,
  );
  // As after eviction or their own retention.
  store.run("DELETE FROM rollups WHERE resolution<3600000");
  await signIn(page);
  await page.goto(
    `/performance?app=restaurant&environment=production&metric=http.requests&from=${from}&to=${to}`,
  );
  const canvas = page.locator(".metric-chart canvas").first();
  await expect(canvas).toBeVisible();
  // Grid and labels are grey: a saturated pixel belongs to the series.
  await expect
    .poll(() =>
      canvas.evaluate((node: HTMLCanvasElement) => {
        const { data } = node
          .getContext("2d")!
          .getImageData(0, 0, node.width, node.height);
        let coloured = 0;
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b, alpha] = data.subarray(i, i + 4);
          if (alpha > 200 && Math.max(r, g, b) - Math.min(r, g, b) > 60)
            coloured++;
        }
        return coloured;
      }),
    )
    .toBeGreaterThan(5);
});

test("ux: every point of a chart can be inspected, also in a range that starts inside a minute", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
  });
  const { store } = monitor,
    credential = store.authenticate(`Bearer ${key.token}`),
    first = Math.floor(Date.now() / 60000) * 60000 - 3600000,
    boot = randomUUID();
  for (let minute = 0; minute < 5; minute++) {
    const start = first + minute * 60000;
    store.ingestMetrics(
      {
        version: 1,
        app: "restaurant",
        environment: "production",
        service: "api",
        instance: "one",
        boot,
        sequence: minute + 1,
        start,
        end: start + 1000,
        metrics: [{ name: "http.requests", labels: {}, value: 11 + minute }],
      },
      credential,
      start + 1000,
    );
  }
  await signIn(page);
  await page.goto(
    `/performance?app=restaurant&environment=production&metric=http.requests&from=${first + 40000}&to=${first + 300000}`,
  );
  const visual = page.locator(".chart-visual").first(),
    chart = visual.locator(".metric-chart"),
    value = visual.getByRole("tooltip").locator("strong");
  await expect(chart).toHaveAttribute("aria-label", /\. 5 points in 60 second/);
  await expect(chart.locator("canvas")).toBeVisible();
  await chart.focus();
  for (const expected of ["11", "12", "13", "14", "15"]) {
    await expect(value).toHaveText(expected);
    await page.keyboard.press("ArrowRight");
  }
  await page.keyboard.press("Home");
  await expect(value).toHaveText("11");
  await chart.blur();
  await expect(value).toHaveCount(0);
  const plot = (await chart.locator(".u-over").boundingBox())!;
  await page.mouse.move(plot.x + 2, plot.y + plot.height / 2);
  await expect(value).toHaveText("11");
});

test("ux: what someone inspects in a chart stays, with current values, when the data refreshes", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [{ name: "http.requests", labels: {}, value: 1 }],
  });
  // Thirty minutes of data of which each refresh can change the values, the
  // range and the number of series.
  const now = Math.floor(Date.now() / 60000) * 60000;
  let added = 0,
    later = 0,
    instances = 1;
  await page.route("**/console/api/metrics?**", async (route) => {
    const response = await route.fetch(),
      body = await response.json();
    const point = body.data.points[0];
    if (!point) return route.fulfill({ response });
    body.data = {
      ...body.data,
      from: now - 1800000 + later,
      to: now + later,
      resolution: 60000,
      points: Array.from({ length: instances }, (_, instance) =>
        Array.from({ length: 30 }, (_, minute) => ({
          ...point,
          instance: `node-${instance}`,
          bucket: now - 1800000 + minute * 60000,
          value: minute + added,
        })),
      )
        .flat()
        .filter(({ bucket }) => bucket >= now - 1800000 + later),
    };
    await route.fulfill({ response, json: body });
  });
  await signIn(page);
  await page.goto(
    "/performance?app=restaurant&environment=production&metric=http.requests",
  );
  const visual = page.locator(".chart-visual").first(),
    chart = visual.locator(".metric-chart"),
    tooltip = visual.getByRole("tooltip"),
    canvas = chart.locator("canvas");
  await expect(canvas).toBeVisible();
  await canvas.evaluate((node) => node.setAttribute("data-first", ""));
  // Without the pointer: it stays on the chart.
  const refresh = async () => {
    const read = page.waitForResponse("**/console/api/metrics?**");
    await page
      .getByRole("button", { name: "Refresh monitoring data" })
      .evaluate((button) => (button as HTMLButtonElement).click());
    await read;
  };
  const shown = () => tooltip.locator("time").textContent();

  await chart.hover();
  await expect(tooltip).toBeVisible();
  const moment = await shown(),
    value = Number(await tooltip.locator("strong").textContent());
  added = 1000;
  await refresh();
  await expect(tooltip.locator("strong")).toHaveText(
    (value + added).toLocaleString("en"),
  );
  expect(await shown()).toBe(moment);
  // The range moved on: another moment is under the pointer now.
  later = 300000;
  await refresh();
  await expect(tooltip.locator("time")).not.toHaveText(moment!);
  const minutes = (text: string | null) => {
    const [, hour, minute] = /(\d\d):(\d\d):00/.exec(text!)!;
    return Number(hour) * 60 + Number(minute);
  };
  // Midnight may pass in between.
  expect((minutes(await shown()) - minutes(moment) + 1440) % 1440).toBe(5);
  await page.mouse.move(0, 0);
  await expect(tooltip).toHaveCount(0);

  // With the keyboard a moment is chosen, and it stays that moment.
  await chart.focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await expect(tooltip.locator("strong")).toHaveText("1,015");
  const chosen = await shown(),
    left = (await tooltip.boundingBox())!.x;
  added = 2000;
  later = 600000;
  await refresh();
  await expect(tooltip.locator("strong")).toHaveText("2,015");
  expect(await shown()).toBe(chosen);
  await expect
    .poll(async () => (await tooltip.boundingBox())!.x)
    .toBeLessThan(left - 50);
  await page.keyboard.press("ArrowRight");
  await expect(tooltip.locator("strong")).toHaveText("2,016");
  await expect(canvas).toHaveAttribute("data-first", "");
  // Left behind, it does not come back with the next data.
  await chart.evaluate((node) => (node as HTMLElement).blur());
  await expect(tooltip).toHaveCount(0);
  added = 3000;
  await refresh();
  await expect(page.locator(".chart-data").first()).toContainText("3,0");
  await expect(tooltip).toHaveCount(0);
  // Another series needs another plot.
  instances = 2;
  await refresh();
  await expect(
    visual.locator("..").locator(".chart-legend > span"),
  ).toHaveCount(2);
  await expect(canvas).not.toHaveAttribute("data-first", "");
  await chart.focus();
  await expect(tooltip.locator("strong")).toHaveText(["3,010", "3,010"]);
});

test("ux: a signal of the live stream re-renders its status, not the page", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, queuesWorker);
  await ingest(monitor.origin, key.token, "worker", "metrics", {
    metrics: [{ name: "http.requests", labels: {}, value: 1 }],
  });
  await signIn(page);
  await page.addInitScript(() => {
    // A stream the test speaks on.
    const streams: EventTarget[] = [];
    class Stream extends EventTarget {
      onerror: (() => void) | null = null;
      constructor() {
        super();
        streams.push(this);
      }
      close() {}
    }
    // React reports every commit to its developer tools. A component ran in
    // a commit if its node is new in the tree and is marked as having worked.
    type Fiber = {
      type: unknown;
      flags: number;
      child: Fiber | null;
      sibling: Fiber | null;
    };
    let previous = new Set<Fiber>();
    const probe = { rendered: 0 };
    const visit = (fiber: Fiber | null, seen: Set<Fiber>) => {
      for (; fiber; fiber = fiber.sibling) {
        seen.add(fiber);
        if (
          typeof fiber.type === "function" &&
          !previous.has(fiber) &&
          fiber.flags & 1
        )
          probe.rendered++;
        visit(fiber.child, seen);
      }
    };
    Object.assign(window, {
      EventSource: Stream,
      __probe: probe,
      __signal: (at: number) =>
        streams
          .at(-1)!
          .dispatchEvent(
            new MessageEvent("heartbeat", { data: JSON.stringify({ at }) }),
          ),
      __REACT_DEVTOOLS_GLOBAL_HOOK__: {
        supportsFiber: true,
        inject: () => 1,
        onCommitFiberUnmount() {},
        onCommitFiberRoot(_id: number, root: { current: Fiber }) {
          const seen = new Set<Fiber>();
          visit(root.current, seen);
          previous = seen;
        },
      },
    });
  });
  await page.goto("/overview?app=restaurant&environment=production");
  await expect(page.getByText("worker").first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  const status = page.locator(".stream-state");
  await expect(status).toHaveText("Connecting");
  const signal = (at: number) =>
    page.evaluate((at) => {
      const probe = window as unknown as {
        __probe: { rendered: number };
        __signal: (at: number) => void;
      };
      probe.__probe.rendered = 0;
      probe.__signal(at);
      return new Promise<number>((resolve) =>
        setTimeout(() => resolve(probe.__probe.rendered), 200),
      );
    }, at);
  const counts: number[] = [];
  for (let i = 0; i < 5; i++)
    counts.push(await signal(Date.UTC(2026, 0, 1, 10, 0, i)));
  await expect(status).toHaveText("Live");
  await status.hover();
  await expect(page.getByRole("tooltip")).toContainText(/00:04/);
  // The provider, the pill, its tooltip and the notice; the page has far more.
  expect(Math.min(...counts), JSON.stringify(counts)).toBeGreaterThan(0);
  expect(Math.max(...counts), JSON.stringify(counts)).toBeLessThan(10);
});

test("ux: the top bar's controls stay apart on medium screens, however long the names are", async ({
  page,
  monitor,
}) => {
  const scope = {
    app: "restaurant",
    environment: "production-europe-west-secondary",
  };
  monitor.store.register({
    ...scope,
    service: "order-fulfilment-notification-worker",
    displayName: "Order fulfilment and notification worker",
    type: "worker",
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
  });
  await signIn(page);
  monitor.store.run(
    "UPDATE apps SET display_name=? WHERE id=?",
    "Restaurant ordering and delivery platform",
    scope.app,
  );
  const overlaps = () =>
    page.locator(".topbar").evaluate((bar) => {
      const boxes = Array.from(
        bar.querySelectorAll(
          ".select-trigger, .stream-state, .topbar-brand, button:not(.select-trigger)",
        ),
      )
        .map((element) => ({
          name: element.getAttribute("aria-label") ?? element.className,
          box: element.getBoundingClientRect(),
        }))
        .filter(({ box }) => box.width);
      const edge = bar.getBoundingClientRect().right,
        found = boxes
          .filter(({ box }) => box.right > edge)
          .map(({ name }) => `${name} leaves the bar`);
      boxes.forEach((a, i) =>
        boxes.slice(i + 1).forEach((b) => {
          if (
            Math.min(a.box.right, b.box.right) -
              Math.max(a.box.left, b.box.left) >
            0.5
          )
            found.push(`${a.name} over ${b.name}`);
        }),
      );
      return found;
    });
  const month = Date.UTC(2026, 0, 1);
  for (const [service, range, offline] of [
    ["", "", false],
    ["order-fulfilment-notification-worker", "", false],
    // The widest range and status.
    ["", `&range=custom&from=${month}&to=${month + 86400000}`, true],
  ] as const) {
    if (offline)
      await page.route("**/console/stream?**", (route) => route.abort());
    await page.goto(
      `/overview?app=${scope.app}&environment=${scope.environment}&service=${service}${range}`,
    );
    for (const width of [768, 1000, 1001, 1024, 1100, 1200, 1201, 1281, 1401]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator(".stream-state")).toHaveText(
        offline ? "Disconnected" : "Live",
      );
      await expect(page.locator(".topbar")).toContainText(
        "Restaurant ordering",
      );
      // The page changes its layout just after the window does.
      await expect.poll(overlaps, `${width} px`).toEqual([]);
      // What is chosen can still be told apart.
      for (const value of await page.locator(".topbar .select-value").all())
        expect(
          (await value.boundingBox())!.width,
          `${width} px`,
        ).toBeGreaterThan(45);
    }
  }
});

test("ux: the shell and the page read the services once, together", async ({
  page,
  monitor,
}) => {
  register(monitor, queuesWorker);
  await signIn(page);
  let reads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/console/api/services") reads++;
  });
  for (const path of [
    "services",
    "traces",
    "integrations",
    "applications/restaurant",
  ]) {
    await page.goto("about:blank");
    // No live signal that refreshes in between.
    await page.route("**/console/stream?**", (route) => route.abort());
    reads = 0;
    await page.goto(`/${path}?app=restaurant&environment=production`);
    await expect(page.getByText("worker").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(reads, path).toBe(1);
    await page.getByRole("button", { name: "Refresh monitoring data" }).click();
    await expect.poll(() => reads, path).toBe(2);
    await page.waitForLoadState("networkidle");
    expect(reads, path).toBe(2);
  }
  // The page still sees what changes.
  await page.goto("/services?app=restaurant&environment=production");
  await expect(page.getByRole("link", { name: /^worker/ })).toBeVisible();
  register(monitor, { ...queuesWorker, service: "mailer" });
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  await expect(page.getByRole("link", { name: /^mailer/ })).toBeVisible();
});
