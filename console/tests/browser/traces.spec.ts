import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import {
  test,
  expect,
  signIn,
  register,
  ingest,
  settled,
  selectOption,
} from "./fixtures.js";

const scope = "app=restaurant&environment=production";
const hex = (seed: number, length: number) =>
  seed.toString(16).padStart(length, "0");
// Distinct last eight characters: the list shows the ID's end.
const traceId = (seed: number) => "c".repeat(24) + hex(seed, 8);
const spanId = (seed: number) => hex(seed, 16);

async function noSeriousViolations(page: Page, label: string) {
  await settled(page);
  const audit = await new AxeBuilder({ page }).analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => ({ label, id: v.id, nodes: v.nodes.map((n) => n.target) })),
  ).toEqual([]);
}
// Screenshots (not committed) when PULSERILL_SCREENSHOT_DIR is set.
async function shot(page: Page, name: string, fullPage = false) {
  const directory = process.env.PULSERILL_SCREENSHOT_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await settled(page);
  await page.screenshot({ path: join(directory, name + ".png"), fullPage });
}
async function noHorizontalOverflow(page: Page) {
  // Charts take the new width a moment after the window.
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
}
type V2Span = Record<string, unknown> & { traceId: string; spanId: string };
async function v2(
  monitor: Parameters<typeof register>[0],
  token: string,
  service: string,
  spans: V2Span[],
) {
  for (let at = 0; at < spans.length; at += 1000)
    await ingest(monitor.origin, token, service, "traces", {
      version: 2,
      resource: {
        attributes: { "service.name": service, "service.version": "2.1.0" },
      },
      spans: spans.slice(at, at + 1000),
    });
}

test("traces: find a slow failed request by filters or ID and see why it failed", async ({
  page,
  monitor,
}) => {
  test.setTimeout(120000);
  const api = register(monitor, {
      service: "api",
      displayName: "Web API",
      type: "api",
      // /health is never registered: the SDK still reports it (#201).
      labels: { route: ["/orders"] },
    }),
    worker = register(monitor, {
      service: "billing",
      displayName: "Billing",
      type: "worker",
    });
  const now = Date.now() - 20000;
  const http = (route: string, method = "GET") => ({
    "http.request.method": method,
    "http.route": route,
  });
  // 1: slow and failed: GET /orders -> billing charge throws.
  await v2(monitor, api.token, "api", [
    {
      traceId: traceId(1),
      spanId: spanId(1),
      name: "GET /orders",
      kind: "server",
      start: now,
      durationMs: 1500,
      attributes: { ...http("/orders"), "http.response.status_code": 502 },
      status: { code: "error" },
    },
    {
      traceId: traceId(1),
      spanId: spanId(2),
      parentId: spanId(1),
      name: "SELECT orders",
      kind: "client",
      start: now + 10,
      durationMs: 40,
      attributes: { "db.system.name": "postgresql" },
    },
    // 2: fast and fine.
    {
      traceId: traceId(2),
      spanId: spanId(10),
      name: "GET /orders",
      kind: "server",
      start: now + 100,
      durationMs: 40,
      attributes: http("/orders"),
    },
    // 3: slow /health, fine.
    {
      traceId: traceId(3),
      spanId: spanId(20),
      name: "GET /health",
      kind: "server",
      start: now + 200,
      durationMs: 2500,
      attributes: http("/health"),
    },
    // 4: fast, failed.
    {
      traceId: traceId(4),
      spanId: spanId(30),
      name: "POST /orders",
      kind: "server",
      start: now + 300,
      durationMs: 30,
      attributes: http("/orders", "POST"),
      status: { code: "error", message: "validation failed" },
    },
  ]);
  await v2(monitor, worker.token, "billing", [
    {
      traceId: traceId(1),
      spanId: spanId(3),
      parentId: spanId(1),
      name: "charge card",
      kind: "internal",
      start: now + 60,
      durationMs: 1200,
      status: { code: "error", message: "card declined" },
      events: [
        {
          name: "exception",
          time: now + 1250,
          attributes: {
            "exception.type": "PaymentDeclined",
            "exception.message": "card declined by issuer",
            "exception.stacktrace":
              "PaymentDeclined: card declined by issuer\n    at charge (billing.js:42:11)",
            "exception.escaped": "true",
            "payment.api_key": "sk-live-do-not-show",
          },
        },
        { name: "retry scheduled", time: now + 1255, attributes: {} },
      ],
    },
  ]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page);
  await page.goto(`/traces?${scope}`);
  const rows = page.getByRole("link", { name: /^Open trace / });
  await expect(rows).toHaveCount(4);
  const filters = page.getByRole("group", { name: "Trace filters" });
  // Outcome can never match SDK spans; it is not offered (#155).
  await expect(filters.getByRole("combobox", { name: "Outcome" })).toHaveCount(
    0,
  );
  // The failed and slow trace reads as both in its row.
  const first = page.locator("tr", {
    has: page.getByText(traceId(1).slice(-8)),
  });
  await expect(first).toContainText("GET /orders");
  await expect(first).toContainText("2 failed spans");
  await expect(first.locator(".service-chip")).toHaveText(["api", "billing"]);
  await expect(first.locator(".duration-cell")).toHaveClass(/error/);
  await expect(
    page
      .locator("tr", { has: page.getByText(traceId(3).slice(-8)) })
      .locator(".duration-cell"),
  ).toHaveClass(/slow/);
  await noSeriousViolations(page, "list");
  await shot(page, "traces-list-light-1440");

  // Failed only, slower than 1 s and the route narrow it to trace 1.
  const failed = filters.getByRole("button", { name: "Failed only" });
  await failed.click();
  await expect(failed).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/status=error/);
  await expect(rows).toHaveCount(2);
  await selectOption(page, "Slower than", "1000");
  await expect(page).toHaveURL(/minDurationMs=1000/);
  await expect(rows).toHaveCount(1);
  const route = filters.getByRole("textbox", { name: "Route" });
  await route.fill("/orders");
  await route.press("Enter");
  await expect(page).toHaveURL(/route=%2Forders/);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAccessibleName(
    new RegExp(`Open trace ${traceId(1)}`),
  );
  // Filters live in the URL: a reload keeps them.
  await page.reload();
  await expect(rows).toHaveCount(1);
  await expect(failed).toHaveAttribute("aria-pressed", "true");
  await filters.getByRole("button", { name: "Clear trace filters" }).click();
  await expect(rows).toHaveCount(4);
  await expect(route).toHaveValue("");
  // Any route, registered or not, applied when the field is left; capped
  // at the gateway's 160 characters.
  await route.fill("/health");
  await route.blur();
  await expect(page).toHaveURL(/route=%2Fhealth/);
  await expect(rows).toHaveCount(1);
  await route.fill("/" + "x".repeat(200));
  await expect(route).toHaveValue("/" + "x".repeat(159));
  await filters.getByRole("button", { name: "Clear trace filters" }).click();
  await expect(rows).toHaveCount(4);

  // A custom minimum duration.
  await selectOption(page, "Slower than", "custom");
  const custom = filters.getByRole("textbox", {
    name: "Minimum duration in milliseconds",
  });
  await expect(custom).toBeFocused();
  await custom.fill("2000");
  await custom.press("Enter");
  await expect(page).toHaveURL(/minDurationMs=2000/);
  await expect(rows).toHaveCount(1);
  await filters.getByRole("button", { name: "Clear trace filters" }).click();

  // More filters: a popover, closed by default, Esc returns focus.
  const more = filters.getByRole("button", { name: "More filters" });
  const panel = page.getByRole("dialog", { name: "More filters" });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toBeHidden();
  await more.click();
  await expect(panel).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  const root = panel.getByRole("textbox", { name: "Root operation" });
  await expect(root).toBeFocused();
  await noSeriousViolations(page, "more-filters");
  await root.fill("GET /orders");
  await root.press("Enter");
  await expect(page).toHaveURL(/rootName=GET\+%2Forders/);
  await expect(rows).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(more).toBeFocused();
  await expect(more).toContainText("1 active");
  // Light dismiss.
  await more.click();
  await expect(panel).toBeVisible();
  await page
    .getByRole("heading", { name: "Traces", exact: true })
    .first()
    .click();
  await expect(panel).toBeHidden();
  await filters.getByRole("button", { name: "Clear trace filters" }).click();
  // A row's root operation is one click from a filter.
  await page.getByRole("button", { name: "Show only GET /health" }).click();
  await expect(page).toHaveURL(/rootName=GET\+%2Fhealth/);
  await expect(rows).toHaveCount(1);
  await filters.getByRole("button", { name: "Clear trace filters" }).click();

  // Trace ID lookup: checked inline, accepts a traceparent.
  const lookup = page.getByRole("searchbox", {
    name: "Trace ID or traceparent",
  });
  await lookup.fill("not-a-trace");
  await lookup.press("Enter");
  await expect(lookup).toHaveAttribute("aria-invalid", "true");
  await expect(
    page.getByText("Enter a 32-character trace ID or a traceparent header."),
  ).toBeVisible();
  await lookup.fill(`  00-${traceId(3).toUpperCase()}-${spanId(20)}-01 `);
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId(3)}\\?`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "GET /health",
  );
  // An uppercase ID in the address opens the trace at its canonical URL.
  await page.goto(`/traces/${traceId(3).toUpperCase()}?${scope}`);
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId(3)}\\?${scope}`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "GET /health",
  );
  // An ID that isn't stored explains why.
  await page.goto(`/traces?${scope}`);
  await lookup.fill(traceId(99));
  await lookup.press("Enter");
  await expect(page.getByText("Trace not found")).toBeVisible();
  await expect(page.getByText(/older than the retention period/)).toBeVisible();
  await page.getByRole("link", { name: "Back to traces" }).click();
  await expect(rows).toHaveCount(4);

  // The detail: summary, services, first error in one click.
  await rows.filter({ has: page.getByText(traceId(1).slice(-8)) }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "GET /orders",
  );
  const summary = page.locator(".trace-summary");
  await expect(summary).toContainText("1.5 s");
  await expect(summary).toContainText("3");
  await expect(summary.locator(".service-chip")).toHaveText(["api", "billing"]);
  await expect(page.getByRole("list", { name: "Services" })).toContainText(
    "billing",
  );
  const grid = page.getByRole("treegrid", { name: "Trace waterfall" });
  await expect(grid).toHaveAttribute("aria-rowcount", "4");
  const tree = grid.getByRole("row");
  await expect(tree.nth(1)).toHaveAttribute("aria-level", "1");
  await expect(tree.nth(1)).toHaveAttribute("aria-expanded", "true");
  await expect(grid.getByRole("row", { name: /^charge card/ })).toHaveAttribute(
    "aria-level",
    "2",
  );
  await noSeriousViolations(page, "detail");
  await shot(page, "trace-detail-light-1440");
  // An error row says why it failed, without opening it.
  await expect(
    grid.getByRole("row", { name: /^charge card/ }).locator(".span-reason"),
  ).toHaveText("card declined");
  // Slowest span skips the root that only waited for the spans under it.
  await page.getByRole("button", { name: "Slowest span" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: "GET /orders", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  // First error skips the root that only passed the failure up and lands
  // on the span with the exception; Next error still visits every one.
  await page.getByRole("button", { name: "First error" }).click();
  const charge = page.getByRole("dialog", { name: "charge card" });
  await expect(charge).toBeVisible();
  await charge.getByRole("button", { name: "Next error" }).click();
  const dialog = page.getByRole("dialog", { name: "GET /orders" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Next error" }).click();
  await expect(charge).toBeVisible();
  await expect(charge).toContainText("card declined");
  await expect(charge.locator(".span-exception")).toContainText(
    "PaymentDeclined",
  );
  await expect(charge.locator(".span-exception")).toContainText(
    "at charge (billing.js:42:11)",
  );
  // The exception's other attributes, secrets masked.
  const exception = charge.locator(".span-exception");
  await expect(exception).toContainText("exception.escaped");
  await expect(exception).toContainText("payment.api_key");
  await expect(exception).not.toContainText("sk-live-do-not-show");
  await expect(charge.locator(".span-events")).toContainText("retry scheduled");
  await expect(charge).toContainText("billing");
  // The panel is a drawer on the right, full height.
  const box = (await charge.boundingBox())!;
  expect(box.x + box.width).toBeGreaterThan(1440 - 2);
  expect(box.height).toBeGreaterThan(1000 - 2);
  await noSeriousViolations(page, "span-panel");
  await shot(page, "trace-span-panel-light-1440");
  await page.keyboard.press("Escape");
  await expect(charge).toBeHidden();
  // Focus goes back to the span's row.
  await expect(grid.getByRole("row", { name: /^charge card/ })).toBeFocused();
  // A chevron click makes its row the keyboard's starting point.
  const rootToggle = grid
    .getByRole("row", { name: /^GET \/orders/ })
    .locator(".tree-toggle");
  await rootToggle.click();
  await expect(grid).toHaveAttribute("aria-rowcount", "2");
  await rootToggle.click();
  await expect(grid).toHaveAttribute("aria-rowcount", "4");
  await page.keyboard.press("ArrowDown");
  await expect(grid.getByRole("row", { name: /^SELECT orders/ })).toBeFocused();

  // Keyboard: Up/Down/Home/End, Left/Right fold, Enter opens.
  await page.keyboard.press("Home");
  const rootRow = grid.getByRole("row", { name: /^GET \/orders/ });
  await expect(rootRow).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(rootRow).toHaveAttribute("aria-expanded", "false");
  await expect(grid).toHaveAttribute("aria-rowcount", "2");
  await page.keyboard.press("ArrowRight");
  await expect(grid).toHaveAttribute("aria-rowcount", "4");
  await page.keyboard.press("ArrowRight");
  await expect(grid.getByRole("row", { name: /^SELECT orders/ })).toBeFocused();
  await page.keyboard.press("End");
  await expect(grid.getByRole("row", { name: /^charge card/ })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(rootRow).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "SELECT orders" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  // A span chosen while the panel is still closing opens, not vanishes.
  await grid.getByRole("row", { name: /^charge card/ }).click();
  await expect(charge).toBeVisible();
  await page.keyboard.press("Escape");
  // dispatchEvent skips actionability waits, so it lands inside the
  // 150 ms exit animation.
  await grid
    .getByRole("row", { name: /^SELECT orders/ })
    .dispatchEvent("click");
  await expect(
    page.getByRole("dialog", { name: "SELECT orders" }),
  ).toBeVisible();
  await page.waitForTimeout(400);
  await expect(
    page.getByRole("dialog", { name: "SELECT orders" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // Dark theme, then phone width: cards, a bottom sheet, no overflow.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await noSeriousViolations(page, "detail-dark");
  await shot(page, "trace-detail-dark-1440");
  await page.getByRole("button", { name: "First error" }).click();
  await noSeriousViolations(page, "span-panel-dark");
  await shot(page, "trace-span-panel-dark-1440");
  await page.keyboard.press("Escape");
  await page.goto(`/traces?${scope}`);
  await expect(rows).toHaveCount(4);
  await noSeriousViolations(page, "list-dark");
  await shot(page, "traces-list-dark-1440");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/traces?${scope}`);
    await expect(page.locator(".table-card")).toHaveCount(4);
    await noHorizontalOverflow(page);
    await noSeriousViolations(page, `list-390-${scheme}`);
    await shot(page, `traces-list-${scheme}-390`, true);
    await page.goto(`/traces/${traceId(1)}?${scope}`);
    await expect(grid.getByRole("row", { name: /^charge card/ })).toBeVisible();
    await noHorizontalOverflow(page);
    await noSeriousViolations(page, `detail-390-${scheme}`);
    await shot(page, `trace-detail-${scheme}-390`, true);
    await grid.getByRole("row", { name: /^charge card/ }).click();
    const sheet = page.getByRole("dialog", { name: "charge card" });
    await expect(sheet).toBeVisible();
    await settled(page);
    const sheetBox = (await sheet.boundingBox())!;
    // A bottom sheet: full width, anchored to the bottom.
    expect(sheetBox.width).toBeGreaterThan(390 - 2);
    expect(sheetBox.y + sheetBox.height).toBeGreaterThan(844 - 2);
    expect(
      await sheet.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await noSeriousViolations(page, `sheet-390-${scheme}`);
    await shot(page, `trace-span-sheet-${scheme}-390`);
    await page.keyboard.press("Escape");
  }
});

test("traces: a 2000-span trace renders a bounded window of rows", async ({
  page,
  monitor,
}) => {
  test.setTimeout(120000);
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
  });
  const trace = traceId(0xbeef),
    start = Date.now() - 30000,
    spans: V2Span[] = [];
  // A wide tree, ten children per span (depth 4), like a fan-out batch job.
  for (let i = 0; i < 2000; i++)
    spans.push({
      traceId: trace,
      spanId: spanId(i + 1),
      ...(i ? { parentId: spanId(Math.floor((i - 1) / 10) + 1) } : {}),
      // Index 1110 is the last row in tree order (0 > 10 > 110 > 1110).
      name: i === 1110 ? "last span" : `step ${i}`,
      kind: i ? "internal" : "server",
      start: start + i,
      durationMs: 5 + (i % 7),
      ...(i === 1500 ? { status: { code: "error" } } : {}),
    });
  await v2(monitor, key.token, "api", spans);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page);
  // Records when the first waterfall row is in the DOM, in page time.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (document.querySelector("[role=treegrid] [data-position]")) {
        (window as unknown as { firstRow?: number }).firstRow =
          performance.now();
        observer.disconnect();
      }
    }).observe(document, { childList: true, subtree: true });
  });
  const began = Date.now();
  await page.goto(`/traces/${trace}?${scope}`);
  const grid = page.getByRole("treegrid", { name: "Trace waterfall" });
  await expect(grid.getByRole("row", { name: /^step 0,/ })).toBeVisible();
  const loaded = Date.now() - began;
  // Time from the trace's JSON arriving to the first rows on screen.
  const render = await page.evaluate(() => {
    const entry = performance
      .getEntriesByType("resource")
      .find((item) =>
        /\/console\/api\/traces\/[0-9a-f]{32}/.test(item.name),
      ) as PerformanceResourceTiming | undefined;
    const painted = (window as unknown as { firstRow?: number }).firstRow;
    return entry && painted ? painted - entry.responseEnd : null;
  });
  await expect(grid).toHaveAttribute("aria-rowcount", "2001");
  const rows = grid.locator(".waterfall-viewport [role=row]");
  const count = await rows.count();
  console.log(
    `2000-span trace: ${count} rows in the DOM, page + data + render ${loaded} ms, render after data ${render?.toFixed(0)} ms`,
  );
  expect(count).toBeLessThan(60);
  // A generous bound: the point is that 2000 spans don't mean 2000 rows.
  expect(render).not.toBeNull();
  expect(render!).toBeLessThan(2000);
  // Scrolling reaches the last span, still with a bounded DOM.
  const viewport = grid.locator(".waterfall-viewport");
  await viewport.evaluate((node) => (node.scrollTop = node.scrollHeight));
  await expect(grid.getByRole("row", { name: /^last span,/ })).toBeVisible();
  expect(await rows.count()).toBeLessThan(60);
  await expect(grid.getByRole("row", { name: /^last span,/ })).toHaveAttribute(
    "aria-rowindex",
    "2001",
  );
  // So does the keyboard: Home then End. The focused row is always inside
  // the window, below the sticky top bar, at desktop and phone widths.
  const onScreen = async (name: RegExp) => {
    const row = grid.getByRole("row", { name });
    await expect(row).toBeFocused();
    const place = await row.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return {
        top: box.top,
        bottom: box.bottom,
        bar: document.querySelector(".topbar")?.getBoundingClientRect().bottom,
        height: innerHeight,
      };
    });
    expect(place.top).toBeGreaterThanOrEqual(place.bar ?? 0);
    expect(place.bottom).toBeLessThanOrEqual(place.height);
  };
  for (const [width, height] of [
    [1440, 1000],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(`/traces/${trace}?${scope}`);
    await grid.getByRole("row", { name: /^step 0,/ }).click();
    await page.keyboard.press("Escape");
    // Pressed while the panel is still leaving: the move stays once it's gone.
    await page.keyboard.press("End");
    await expect(page.locator(".span-panel")).toHaveCount(0);
    await onScreen(/^last span,/);
    await page.keyboard.press("Home");
    await onScreen(/^step 0,/);
    // The only error is deep in the tree; one click reaches it.
    await page.getByRole("button", { name: "First error" }).click();
    await expect(page.getByRole("dialog", { name: "step 1500" })).toBeVisible();
    await page.keyboard.press("Escape");
    await onScreen(/^step 1500,/);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await shot(page, "trace-2000-spans-light-1440");
  // Folding the root leaves one row.
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowLeft");
  await expect(grid).toHaveAttribute("aria-rowcount", "2");
});

test("traces: partial traces, producer links and span links, stored or not", async ({
  page,
  monitor,
}) => {
  test.setTimeout(90000);
  const api = register(monitor, {
      service: "api",
      displayName: "Web API",
      type: "api",
    }),
    worker = register(monitor, {
      service: "worker",
      displayName: "Worker",
      type: "worker",
      labels: { engine: ["rabbitmq"], queue: ["orders"] },
      queues: [
        {
          engine: "rabbitmq",
          queue: "orders",
          displayName: "Orders",
          role: "consumer",
          capabilities: [],
          metrics: [],
        },
      ],
    });
  const now = Date.now() - 20000,
    producerTrace = traceId(0x100),
    consumerTrace = traceId(0x200),
    orphanTrace = traceId(0x300),
    linkedTrace = traceId(0x400),
    missingTrace = traceId(0x500),
    partialTrace = traceId(0x600),
    noRoot = traceId(0x700);
  await v2(monitor, api.token, "api", [
    {
      traceId: producerTrace,
      spanId: spanId(0x101),
      name: "POST /orders",
      kind: "server",
      start: now,
      durationMs: 30,
    },
    {
      traceId: producerTrace,
      spanId: spanId(0x102),
      parentId: spanId(0x101),
      name: "publish orders",
      kind: "producer",
      start: now + 5,
      durationMs: 3,
    },
    // A public endpoint: the caller's context became a link.
    {
      traceId: linkedTrace,
      spanId: spanId(0x401),
      name: "GET /public/status",
      kind: "server",
      start: now + 50,
      durationMs: 12,
      attributes: {
        "http.request.header.authorization": "Bearer LINKEDSECRET1",
      },
      links: [
        {
          traceId: missingTrace,
          spanId: spanId(0x501),
          attributes: { "auth.token": "LINKSECRET2" },
        },
        { traceId: producerTrace, spanId: spanId(0x101) },
      ],
    },
    // Partial: the parent of these spans was never stored.
    {
      traceId: partialTrace,
      spanId: spanId(0x601),
      name: "GET /partial",
      kind: "server",
      start: now + 70,
      durationMs: 40,
    },
    {
      traceId: partialTrace,
      spanId: spanId(0x602),
      parentId: spanId(0x6ff),
      name: "orphan work",
      kind: "internal",
      start: now + 80,
      durationMs: 10,
    },
    {
      traceId: noRoot,
      spanId: spanId(0x701),
      parentId: spanId(0x7ff),
      name: "child only",
      kind: "internal",
      start: now + 90,
      durationMs: 10,
    },
  ]);
  await ingest(monitor.origin, worker.token, "worker", "traces", {
    spans: [
      {
        traceId: consumerTrace,
        spanId: spanId(0x201),
        name: "worker.run",
        kind: "worker",
        start: now + 20,
        durationMs: 15,
        boundary: "internal",
        link: producerTrace,
        producer: {
          traceId: producerTrace,
          spanId: spanId(0x102),
          service: "api",
        },
        job: { attempt: 2, queueWaitMs: 12 },
        attributes: { engine: "rabbitmq", queue: "orders" },
      },
      {
        traceId: orphanTrace,
        spanId: spanId(0x301),
        name: "worker.run",
        kind: "worker",
        start: now + 40,
        durationMs: 9,
        boundary: "internal",
        link: missingTrace,
        producer: {
          traceId: missingTrace,
          spanId: spanId(0x502),
          service: "api",
        },
        attributes: { engine: "rabbitmq", queue: "orders" },
      },
    ],
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page);
  const grid = page.getByRole("treegrid", { name: "Trace waterfall" });
  const heading = page.getByRole("heading", { level: 1 });

  // Producer link: stored, so it opens.
  await page.goto(`/traces/${consumerTrace}?${scope}`);
  await grid.getByRole("row", { name: /^worker\.run/ }).click();
  let dialog = page.getByRole("dialog", { name: "worker.run" });
  await expect(dialog.locator(".span-links")).toContainText("Started by api");
  await expect(dialog).toContainText("attempt 2");
  await shot(page, "trace-producer-link-light-1440");
  await dialog.getByRole("link", { name: "Open producer trace" }).click();
  await expect(heading).toHaveText("POST /orders");
  await expect(dialog).toBeHidden();

  // Producer not stored: said plainly, no dead link.
  await page.goto(`/traces/${orphanTrace}?${scope}`);
  await grid.getByRole("row", { name: /^worker\.run/ }).click();
  dialog = page.getByRole("dialog", { name: "worker.run" });
  await expect(dialog).toContainText("its trace isn't stored");
  await expect(
    dialog.getByRole("link", { name: "Open producer trace" }),
  ).toHaveCount(0);

  // Span links from a public endpoint: secrets stay masked in the panel.
  await page.goto(`/traces/${linkedTrace}?${scope}`);
  await grid.getByRole("row", { name: /^GET \/public\/status/ }).click();
  dialog = page.getByRole("dialog", { name: "GET /public/status" });
  const links = dialog.locator(".span-links li");
  await expect(links).toHaveCount(2);
  await expect(links.first()).toContainText(
    `Linked from trace …${missingTrace.slice(-12)}`,
  );
  const leaked = () =>
    page.evaluate(
      (values) =>
        values.filter((value) =>
          document.documentElement.outerHTML.includes(value),
        ),
      ["LINKEDSECRET1", "LINKSECRET2"],
    );
  expect(await leaked()).toEqual([]);
  await expect(
    dialog.getByRole("button", { name: "Reveal value of auth.token" }),
  ).toBeVisible();
  await noSeriousViolations(page, "links");
  await shot(page, "trace-span-links-light-1440");
  // A linked trace that isn't stored: a clear empty state.
  await dialog
    .getByRole("link", { name: `Open linked trace ${missingTrace}` })
    .click();
  await expect(page.getByText("Trace not found")).toBeVisible();
  await page.goBack();
  await grid.getByRole("row", { name: /^GET \/public\/status/ }).click();
  await page
    .getByRole("link", { name: `Open linked trace ${producerTrace}` })
    .click();
  await expect(heading).toHaveText("POST /orders");

  // Partial: a marker in the header and a missing-parent row in the tree.
  await page.goto(`/traces/${partialTrace}?${scope}`);
  await expect(page.locator(".trace-summary")).toContainText("Partial");
  await expect(
    page.getByText(/Some parent spans are missing from this view/),
  ).toBeVisible();
  const gap = grid.getByRole("row", {
    name: `Missing parent span ${spanId(0x6ff)}, 1 spans below`,
  });
  await expect(gap).toHaveAttribute("aria-level", "1");
  await expect(grid.getByRole("row", { name: /^orphan work/ })).toHaveAttribute(
    "aria-level",
    "2",
  );
  await noSeriousViolations(page, "partial");
  await shot(page, "trace-partial-light-1440");
  // The list only flags a missing root. Other gaps appear on detail.
  await page.goto(`/traces?${scope}`);
  await expect(
    page
      .locator("tr", { has: page.getByText(partialTrace.slice(-8)) })
      .getByText("partial", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.locator("tr", { has: page.getByText(noRoot.slice(-8)) }),
  ).toContainText("partial");
});

test("traces: the summary names a few services in full and counts many", async ({
  page,
  monitor,
}) => {
  const now = Date.now() - 20000,
    names = [
      "api",
      "notification-fulfilment-service",
      "warehouse-replenishment-forecast-calculation-worker",
      "zone-service",
    ];
  for (const [at, service] of names.entries()) {
    const { token } = register(monitor, { service, type: "api" });
    // The first trace has the first three services, the second all four.
    for (const trace of at < 3 ? [1, 2] : [2])
      await v2(monitor, token, service, [
        {
          traceId: traceId(trace),
          spanId: spanId(at + 1),
          ...(at ? { parentId: spanId(1) } : {}),
          name: `GET /${service}`,
          kind: "server",
          start: now + at,
          durationMs: 100,
        },
      ]);
  }
  await signIn(page);
  const services = page.locator(".trace-summary .summary-services"),
    chips = services.locator(".service-chip"),
    legend = page.locator(".lane-legend li");
  await page.goto(`/traces/${traceId(1)}?${scope}`);
  await expect(chips).toHaveText(names.slice(0, 3));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await shot(page, `trace-services-${width}`);
    // No name runs over the next one or out of its cell.
    await expect
      .poll(() =>
        chips.evaluateAll((chips) =>
          chips
            .filter((chip) => {
              const text = document.createRange();
              text.selectNodeContents(chip);
              return (
                text.getBoundingClientRect().right >
                chip.getBoundingClientRect().right + 1
              );
            })
            .map((chip) => chip.textContent),
        ),
      )
      .toEqual([]);
    await noHorizontalOverflow(page);
  }
  await page.goto(`/traces/${traceId(2)}?${scope}`);
  await expect(services).toHaveText("4");
  await expect(legend).toHaveText(names);
  await shot(page, "trace-services-many-390");
});
