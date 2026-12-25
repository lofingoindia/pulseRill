// The way from an alert to its cause: links that keep the service and the
// time, charts that show when errors started, and zooming into that moment.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import {
  test,
  expect,
  signIn,
  register,
  ingest,
  settled,
  selectOption,
  e2eOrigin,
} from "./fixtures.js";

const minute = 60000,
  scope = "app=restaurant&environment=production";
type Monitor = Parameters<typeof register>[0];

/** An API with a request count for each of the last minutes, and its errors. */
function recordMinutes(
  monitor: Monitor,
  service: string,
  minutes: { requests: number; errors?: number }[],
  metricNames = ["http.requests", "http.errors", "http.duration"],
) {
  const key = register(monitor, {
      service,
      type: "api",
      metricNames: metricNames as never,
      labels: { route: ["/orders", "/other"] },
    }),
    credential = monitor.store.authenticate(`Bearer ${key.token}`),
    first = Math.floor(Date.now() / minute) * minute - minutes.length * minute,
    boot = randomUUID(),
    labels = { route: "/orders" };
  minutes.forEach(({ requests, errors }, index) => {
    const start = first + index * minute;
    if (requests)
      monitor.store.ingestMetrics(
        {
          version: 1,
          app: "restaurant",
          environment: "production",
          service,
          instance: "one",
          boot,
          sequence: index + 1,
          start,
          end: start + 1000,
          metrics: [
            { name: "http.requests", labels, value: requests },
            ...(errors
              ? [{ name: "http.errors" as const, labels, value: errors }]
              : []),
            ...(metricNames.includes("http.duration")
              ? [
                  {
                    name: "http.duration" as const,
                    labels,
                    count: requests,
                    sum: requests * 20,
                    buckets: [0, 0, requests, ...Array<number>(10).fill(0)],
                  },
                ]
              : []),
          ],
        },
        credential,
        start + 1000,
      );
  });
  return { ...key, first };
}
const panel = (page: Page, name: string) =>
  page
    .locator(".panel")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
const range = (page: Page) => {
  const { searchParams } = new URL(page.url());
  return {
    from: Number(searchParams.get("from")),
    to: Number(searchParams.get("to")),
  };
};
/** Presses the mouse at one share of a chart's width and lets go at another. */
async function drag(chart: Locator, from: number, to: number, below = 0) {
  const page = chart.page(),
    box = (await chart.locator(".u-over").boundingBox())!,
    middle = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * from, middle);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width * ((from + to) / 2),
    middle + below / 2,
    { steps: 3 },
  );
  await page.mouse.move(box.x + box.width * to, middle + below, { steps: 3 });
  await page.mouse.up();
}
/** Axe and no sideways scrolling, in both themes and on a phone, and a
 *  screenshot of each when a directory is given. */
async function look(page: Page, name: string) {
  const directory = process.env.PULSERILL_SCREENSHOT_DIR;
  for (const [scheme, width] of [
    ["light", 1440],
    ["dark", 1440],
    ["light", 390],
  ] as const) {
    // No transitions: axe must not read a colour that is still changing.
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 1000 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    await settled(page);
    const audit = await new AxeBuilder({ page }).analyze();
    expect(
      audit.violations.map(({ id, nodes }) => ({
        id,
        targets: nodes.map((node) => node.target),
      })),
      `${name} ${scheme} ${width}`,
    ).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    if (directory) {
      mkdirSync(directory, { recursive: true });
      await page.screenshot({
        path: join(directory, `${name}-${scheme}-${width}.png`),
        fullPage: true,
      });
    }
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: null });
  await page.setViewportSize({ width: 1440, height: 1000 });
}

test("investigation: an incident opens its service's metrics and failed traces at the time it happened", async ({
  page,
  monitor,
}) => {
  const key = recordMinutes(monitor, "api", [{ requests: 10 }]);
  for (let observation = 0; observation < 3; observation++) {
    await ingest(monitor.origin, key.token, "api", "heartbeat", {
      status: "Down",
      reason: "unavailable",
      capabilities: [],
      dependencies: [],
    });
    monitor.evaluate();
  }
  const incident = monitor.store.one<{ id: number; opened: number }>(
    "SELECT id,opened FROM incidents WHERE service='api'",
  )!;
  await signIn(page);
  const open = () =>
    page.goto(`/incidents/${incident.id}?${scope}&range=24h&status=open`);
  await open();
  const metrics = page.getByRole("link", { name: "Metrics", exact: true }),
    failed = page.getByRole("link", { name: "Failed traces", exact: true });
  await expect(failed).toBeVisible();
  await look(page, "incident");
  await metrics.click();
  await expect(page).toHaveURL(/\/services\/api\?/);
  const seen = range(page);
  expect(seen.from).toBe(incident.opened - 15 * minute);
  // Still open: up to now, and a little on for the minutes to come.
  expect(Math.abs(seen.to - Date.now() - 5 * minute)).toBeLessThan(minute);
  await expect(panel(page, "Error rate").getByRole("img")).toBeVisible();
  // Its end has not come yet; the range dialog takes it as now.
  await selectOption(page, "Time range", "custom");
  await page.getByRole("button", { name: "Apply range" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const resolved = incident.opened + 10 * minute;
  monitor.store.db
    .prepare("UPDATE incidents SET resolved=? WHERE id=?")
    .run(resolved, incident.id);
  await open();
  await expect(page.locator(".lifecycle")).toHaveText("Resolved");
  await failed.click();
  await expect(page).toHaveURL(/\/traces\?/);
  expect(range(page)).toEqual({
    from: incident.opened - 15 * minute,
    to: resolved + 5 * minute,
  });
  const { searchParams } = new URL(page.url());
  expect(searchParams.get("service")).toBe("api");
  await expect(
    page.getByRole("button", { name: "Failed only", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByText("No failed traces in this time range"),
  ).toBeVisible();
  await expect(page.locator(".empty")).toContainText(
    "stop reporting without a failed request",
  );
  await expect(page.locator(".empty")).not.toContainText("Traces are kept");
  await look(page, "no-failed-traces");

  // An incident from before the traces that are still kept.
  const old = Date.now() - 60 * 24 * 60 * minute;
  monitor.store.db
    .prepare("UPDATE incidents SET opened=?,resolved=? WHERE id=?")
    .run(old, old + minute, incident.id);
  await open();
  await failed.click();
  await expect(page.locator(".empty")).toContainText(
    /Traces are kept for \d+ h, and this range starts before that\./,
  );
});

test("investigation: a route on the Performance page leads to its traces in the same range", async ({
  page,
  monitor,
}) => {
  const key = recordMinutes(monitor, "api", [{ requests: 10 }]);
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [{}, { route: "unmatched" }, { route: "other" }].map((labels) => ({
      name: "http.requests",
      labels,
      value: 1,
    })),
  });
  await ingest(monitor.origin, key.token, "api", "traces", {
    version: 2,
    resource: { attributes: { "service.name": "api" } },
    spans: ["/orders", "/other"].map((route, index) => ({
      traceId: String(index + 1).repeat(32),
      spanId: String(index + 1).repeat(16),
      name: `GET ${route}`,
      kind: "server",
      start: Date.now() - 1000,
      durationMs: 20,
      attributes: { "http.route": route },
    })),
  });
  await signIn(page);
  const from = Date.now() - 30 * minute,
    to = Date.now() + minute;
  await page.goto(
    `/performance?${scope}&metric=http.requests&from=${from}&to=${to}`,
  );
  const routes = panel(page, "Services and routes");
  // What has no route of its own cannot be looked up by it.
  for (const name of ["No route", "unmatched", "other"])
    await expect(routes.getByText(name, { exact: true })).toBeVisible();
  await expect(routes.getByRole("link")).toHaveCount(1);
  await look(page, "performance-routes");
  await routes.getByRole("link", { name: "/orders" }).click();
  await expect(page).toHaveURL(/\/traces\?/);
  expect(range(page)).toEqual({ from, to });
  await expect(page.locator(".trace-link")).toHaveCount(1);
  await expect(page.locator(".trace-link strong")).toHaveText("GET /orders");
});

test("investigation: a chart draws the value between two times without data", async ({
  page,
  monitor,
}) => {
  recordMinutes(monitor, "api", [
    { requests: 20 },
    { requests: 0 },
    { requests: 20 },
    { requests: 0 },
    { requests: 20 },
  ]);
  await signIn(page);
  await page.goto(`/performance?${scope}&metric=http.requests`);
  const chart = page.locator(".metric-chart").first();
  await expect(chart).toHaveAttribute("aria-label", /\. 3 points/);
  // No line leads to a minute between two gaps, so it has a point.
  const drawn = () =>
    chart.locator("canvas").evaluate((node) => {
      const canvas = node as HTMLCanvasElement,
        { data } = canvas
          .getContext("2d")!
          .getImageData(0, 0, canvas.width, canvas.height),
        probe = document.createElement("canvas").getContext("2d")!;
      probe.fillStyle = getComputedStyle(node)
        .getPropertyValue("--pr-chart-1")
        .trim();
      probe.fillRect(0, 0, 1, 1);
      const colour = probe.getImageData(0, 0, 1, 1).data;
      let pixels = 0;
      for (let i = 0; i < data.length; i += 4)
        if ([0, 1, 2, 3].every((part) => data[i + part] === colour[part]))
          pixels++;
      return pixels;
    });
  await expect.poll(drawn).toBeGreaterThan(20);
});

test("investigation: charts show when errors started, on the Overview and on the service", async ({
  page,
  monitor,
}) => {
  const quiet = { requests: 20 };
  recordMinutes(monitor, "api", [
    quiet,
    { requests: 0 },
    { requests: 0 },
    quiet,
    { requests: 0 },
    { requests: 20, errors: 5 },
  ]);
  recordMinutes(monitor, "web", Array(6).fill({ requests: 0 }));
  recordMinutes(monitor, "counter", [{ requests: 4 }], ["http.requests"]);
  register(monitor, {
    service: "db",
    type: "mysql",
    metricNames: ["db.duration"],
  });
  await signIn(page);
  await page.goto(`/overview?${scope}&service=api`);
  const rate = panel(page, "Error rate"),
    chart = rate.getByRole("img", { name: /^Error rate/ });
  await expect(chart).toHaveAttribute("aria-label", /\. 3 points/);
  await chart.focus();
  const value = rate.getByRole("tooltip").locator("strong");
  for (const expected of ["0%", "—", "0%", "—", "25%"]) {
    await expect(value).toHaveText(expected);
    await page.keyboard.press("ArrowRight");
  }
  await page.goto(`/overview?${scope}`);
  await expect(rate.getByRole("img")).toBeVisible();
  // One line for all services: nothing to tell apart.
  await expect(rate.locator(".chart-legend")).toHaveCount(0);
  await look(page, "overview");

  await page.goto(`/services/api?${scope}`);
  for (const name of ["Requests", "Error rate", "Latency"])
    await expect(panel(page, name).getByRole("img")).toBeVisible();
  await look(page, "service");
  // Nothing is claimed about errors a service cannot report.
  await page.goto(`/services/counter?${scope}`);
  await expect(panel(page, "Requests").getByRole("img")).toBeVisible();
  await expect(panel(page, "Error rate")).toHaveCount(0);
  await expect(panel(page, "Latency")).toHaveCount(0);
  await page.goto(`/services/db?${scope}`);
  await expect(panel(page, "db.duration · p95")).toBeVisible();
  await expect(panel(page, "Requests")).toHaveCount(0);
});

test("investigation: the Overview shows to the minute when one of thirty services started to fail", async ({
  page,
  monitor,
}) => {
  const services = Array.from({ length: 30 }, (_, index) =>
    recordMinutes(
      monitor,
      `service-${index}`,
      Array.from({ length: 60 }, (_, at) => ({
        requests: 20,
        errors: index === 7 && at >= 40 ? 15 : 0,
      })),
    ),
  );
  const { first: from } = services.at(-1)!;
  await signIn(page);
  await page.goto(`/overview?${scope}&from=${from}&to=${from + 60 * minute}`);
  const rate = panel(page, "Error rate"),
    chart = rate.getByRole("img", { name: /^Error rate/ });
  await expect(chart).toHaveAttribute(
    "aria-label",
    /\. 60 points in 60 second buckets/,
  );
  await expect(rate.locator(".chart-legend")).toHaveCount(0);
  await chart.focus();
  const value = rate.getByRole("tooltip").locator("strong");
  // The 40th minute is the last good one, 20 minutes before the end.
  for (let at = 0; at < 39; at++) await page.keyboard.press("ArrowRight");
  await expect(value).toHaveText("0%");
  await page.keyboard.press("ArrowRight");
  await expect(value).toHaveText("2.5%");
  await page.keyboard.press("End");
  await expect(value).toHaveText("2.5%");
  // The volume keeps a line per service, and the figure above it their sum.
  await expect(
    panel(page, "Request volume").locator(".chart-legend"),
  ).toBeVisible();
  await expect(
    page
      .locator(".kpi")
      .filter({ hasText: /^Requests/ })
      .locator("strong"),
  ).toHaveText("36,000");
  await look(page, "overview-thirty-services");
});

test("investigation: dragging over a chart zooms the page to that time, and Back undoes it", async ({
  page,
  monitor,
}) => {
  const { first: from } = recordMinutes(
    monitor,
    "api",
    Array.from({ length: 60 }, (_, index) => ({ requests: 10 + index })),
  );
  await signIn(page);
  const to = from + 60 * minute,
    url = `/performance?${scope}&metric=http.requests&from=${from}&to=${to}`;
  await page.goto(url);
  const chart = page.locator(".metric-chart").first(),
    points = (count: number) =>
      expect(chart).toHaveAttribute(
        "aria-label",
        new RegExp(`\\. ${count} points`),
      );
  await points(60);
  // A click, and a hand that slips while clicking, only inspect.
  await drag(chart, 0.5, 0.5);
  await drag(chart, 0.5, 0.505);
  expect(range(page)).toEqual({ from, to });
  await expect(chart.locator(".u-select")).toHaveCSS("width", "0px");

  await drag(chart, 0.25, 0.5);
  await expect.poll(() => range(page).from).toBe(from + 15 * minute);
  const zoomed = range(page);
  expect([30 * minute, 31 * minute]).toContain(zoomed.to - from);
  await points((zoomed.to - zoomed.from) / minute);
  await expect(
    page.getByRole("combobox", { name: "Time range" }),
  ).toContainText("–");
  await page.goBack();
  await expect.poll(() => range(page)).toEqual({ from, to });
  await points(60);

  // From right to left, past the axis and below the chart.
  await drag(chart, 0.25, -0.2, 260);
  await expect.poll(() => range(page).to).toBeLessThan(to);
  expect(range(page).from).toBe(from);
  expect([15 * minute, 16 * minute]).toContain(range(page).to - from);
  await page.goBack();
  await points(60);
  await drag(chart, 0.75, 1.5);
  await expect.poll(() => range(page).from).toBe(from + 45 * minute);
  expect(range(page).to).toBe(to);
});

test("investigation: a refresh while someone drags leaves the selection alone", async ({
  page,
  monitor,
}) => {
  recordMinutes(
    monitor,
    "api",
    Array.from({ length: 60 }, () => ({ requests: 10 })),
  );
  await signIn(page);
  await page.goto(`/performance?${scope}&metric=http.requests`);
  const chart = page.locator(".metric-chart").first();
  await expect(chart.locator("canvas")).toBeVisible();
  const box = (await chart.locator(".u-over").boundingBox())!,
    middle = box.y + box.height / 2,
    selection = chart.locator(".u-select"),
    before = Date.now();
  await page.mouse.move(box.x + box.width * 0.25, middle);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, middle, { steps: 4 });
  const width = await selection.evaluate((node) => node.clientWidth);
  expect(width).toBeGreaterThan(100);
  for (let i = 0; i < 2; i++) {
    const read = page.waitForResponse("**/console/api/metrics?**");
    await page
      .getByRole("button", { name: "Refresh monitoring data" })
      .evaluate((button) => (button as HTMLButtonElement).click());
    await read;
  }
  await expect(page.locator(".updating")).toHaveCount(0);
  expect(await selection.evaluate((node) => node.clientWidth)).toBe(width);
  await page.mouse.up();
  await expect(page).toHaveURL(/range=custom/);
  const { from, to } = range(page);
  // A quarter of the hour, in whole minutes, that began 45 minutes ago.
  expect(to - from).toBeGreaterThanOrEqual(15 * minute);
  expect(to - from).toBeLessThanOrEqual(17 * minute);
  expect(Math.abs(before - 45 * minute - from)).toBeLessThan(2 * minute);
});

test("investigation: a tap on a chart inspects it and never zooms", async ({
  browser,
  monitor,
}) => {
  recordMinutes(
    monitor,
    "api",
    Array.from({ length: 60 }, () => ({ requests: 10 })),
  );
  const context = await browser.newContext({
    baseURL: e2eOrigin,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });
  try {
    const page = await context.newPage();
    await signIn(page);
    await page.goto(`/performance?${scope}&metric=http.requests`);
    const chart = page.locator(".metric-chart").first(),
      url = page.url();
    await expect(chart.locator("canvas")).toBeVisible();
    await chart.scrollIntoViewIfNeeded();
    const box = (await chart.locator(".u-over").boundingBox())!;
    for (const share of [0.8, 0.2])
      await page.touchscreen.tap(
        box.x + box.width * share,
        box.y + box.height / 2,
      );
    await expect(
      page.locator(".chart-visual").first().getByRole("tooltip"),
    ).toBeVisible();
    expect(page.url()).toBe(url);
  } finally {
    await context.close();
  }
});

test("investigation: the Overview lists problems first and stays put while it loads", async ({
  page,
  monitor,
}) => {
  const services = Array.from({ length: 12 }, (_, index) => {
    const service = `service-${String(index).padStart(2, "0")}`;
    return {
      index,
      service,
      key: recordMinutes(monitor, service, [{ requests: 10 }]),
    };
  });
  for (let observation = 0; observation < 3; observation++) {
    for (const { index, service, key } of services)
      if (index !== 10)
        await ingest(monitor.origin, key.token, service, "heartbeat", {
          status: index === 11 ? "Down" : index === 9 ? "Degraded" : "Healthy",
          reason: index === 11 ? "unavailable" : "connected",
          capabilities: [],
          dependencies: [],
        });
    monitor.evaluate();
  }
  await signIn(page);
  await page.addInitScript(() => {
    const moved: number[] = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        moved.push((entry as unknown as { value: number }).value);
    }).observe({ type: "layout-shift", buffered: true });
    Object.assign(window, { __moved: moved });
  });
  // The answers come one by one, the ones that change the layout last.
  const answers = ["requests", "overview", "incidents-recent", "availability"],
    waiting = new Map<string, (() => void)[]>();
  const nameOf = (address: string) => {
    const url = new URL(address);
    return url.searchParams.get("metric") === "http.requests"
      ? "requests"
      : url.pathname.split("/").at(-1)! +
          (url.searchParams.get("limit") === "6" ? "-recent" : "");
  };
  await page.route("**/console/api/**", async (route) => {
    const name = nameOf(route.request().url());
    await new Promise<void>((resolve) => {
      if (answers.includes(name))
        waiting.set(name, [...(waiting.get(name) ?? []), resolve]);
      else resolve();
    });
    await route.continue();
  });
  for (const [size, width, height] of [
    ["desktop", 1440, 900],
    ["phone", 390, 844],
  ] as const)
    await test.step(size, async () => {
      waiting.clear();
      await page.setViewportSize({ width, height });
      await page.goto(`/overview?${scope}`);
      const top = async (locator: Locator) =>
        Math.round((await locator.boundingBox())!.y);
      const kpis = page.locator(".kpi-row"),
        charts = page.locator(".chart-row"),
        requests = page
          .locator(".kpi")
          .filter({ has: page.getByText("Requests", { exact: true }) });
      await expect(requests.getByText("Loading…")).toBeVisible();
      await expect(page.getByText("Loading current health…")).toBeVisible();
      const place = await top(kpis),
        below = await top(page.locator(".overview-grid"));
      for (const name of answers) {
        await expect
          .poll(() => waiting.get(name)?.length ?? 0)
          .toBeGreaterThan(0);
        // Nothing is shown below a table of unknown length.
        await expect(charts).toHaveCount(name === "availability" ? 1 : 0);
        const answered = page.waitForResponse(
          (response) => nameOf(response.url()) === name,
        );
        waiting
          .get(name)!
          .splice(0)
          .forEach((go) => go());
        await answered;
        // The history starts inside the range, which the card says.
        if (name === "requests")
          await expect(requests).toContainText(/^Requests120.*Recorded since /);
        if (name === "incidents-recent")
          await expect(page.locator(".service-link")).toHaveCount(10);
      }
      await expect(page.locator(".checks-chip")).toBeVisible();
      await expect(page.locator(".status-strip").first()).toBeVisible();
      await expect(charts.locator("canvas")).toHaveCount(3);
      expect(await top(kpis)).toBe(place);
      expect(await top(page.locator(".overview-grid"))).toBe(below);
      expect(
        await page.evaluate(() =>
          (window as unknown as { __moved: number[] }).__moved.reduce(
            (sum, value) => sum + value,
            0,
          ),
        ),
      ).toBeLessThan(0.05);
      const table = panel(page, "Services");
      await expect(table.locator(".service-link small")).toHaveText([
        /^service-11 /,
        /^service-09 /,
        /^service-10 /,
        ...Array.from(
          { length: 7 },
          (_, index) => new RegExp(`^service-0${index} `),
        ),
      ]);
      await expect(table.getByText("10 of 12")).toBeVisible();
      await expect(
        table.getByRole("link", { name: "All services" }),
      ).toBeVisible();
    });
  // Another range is read: the charts keep their place under the table.
  await page.setViewportSize({ width: 1440, height: 900 });
  waiting.clear();
  const chart = page.locator(".chart-row").first();
  const place = (await chart.boundingBox())!.y;
  await selectOption(page, "Time range", "15m");
  await expect(page.locator(".overview-services .skeleton")).toBeVisible();
  expect(Math.abs((await chart.boundingBox())!.y - place)).toBeLessThan(3);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
test("investigation: the Overview shows services and charts while the list of past incidents hangs", async ({
  page,
  monitor,
}) => {
  recordMinutes(monitor, "api", [{ requests: 10 }]);
  await signIn(page);
  await page.route("**/console/api/**/incidents?**", () => {
    // Never answered.
  });
  await page.goto(`/overview?${scope}`);
  await expect(page.locator(".service-link")).toHaveCount(1, { timeout: 5000 });
  await expect(page.locator(".chart-row canvas").first()).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
