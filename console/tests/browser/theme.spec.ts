import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
  e2eOrigin,
  settled,
} from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

async function capture(page: Parameters<typeof signIn>[0], name: string) {
  const directory = process.env.PULSERILL_SCREENSHOT_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(directory, name + ".png"),
    animations: "disabled",
  });
}

test("theme: neutral dark shell, all routes, accessible dialogs and mobile toggle", async ({
  page,
  monitor,
}) => {
  expect(monitor.origin).toBe(e2eOrigin);
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  // Every structural surface repaints dark (charcoal tokens, not light ones).
  await expect(page.locator("html")).toHaveCSS(
    "background-color",
    "rgb(17, 21, 22)",
  );
  for (const selector of [".sidebar", ".topbar", ".welcome"]) {
    const luminance = await page.locator(selector).evaluate((element) => {
      const [r, g, b] = getComputedStyle(element)
        .backgroundColor.match(/[\d.]+/g)!
        .slice(0, 3)
        .map((value) => Number(value) / 255);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    });
    expect(luminance, selector).toBeLessThan(0.12);
  }
  await capture(page, "theme-dark-overview-empty-desktop");
  const audit = await new AxeBuilder({ page }).analyze();
  expect(
    audit.violations.map((value) => ({
      id: value.id,
      targets: value.nodes.map((node) => node.target),
    })),
  ).toEqual([]);

  await selectOption(page, "Time range", "custom");
  const dialog = page.getByRole("dialog", { name: "Custom time range" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveCSS("background-color", "rgb(24, 29, 30)");
  await expect(dialog.getByRole("button", { name: "Apply range" })).toHaveCSS(
    "background-color",
    "rgb(56, 191, 161)",
  );
  await expect(dialog.getByRole("button", { name: "Apply range" })).toHaveCSS(
    "color",
    "rgb(4, 33, 29)",
  );
  await settled(page);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await capture(page, "theme-dark-range-dialog");
  await page.keyboard.press("Escape");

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
    await page.goto("/" + route);
    await expect(page.locator(".app-shell")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(
      page.getByRole("button", { name: "Switch to light mode" }),
    ).toBeVisible();
    await settled(page);
    expect(
      (await new AxeBuilder({ page }).analyze()).violations.map((value) => ({
        id: value.id,
        targets: value.nodes.map((node) => node.target),
      })),
    ).toEqual([]);
  }
  await page.goto("/overview");
  for (const width of [834, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(
      page.getByRole("button", { name: "Switch to light mode" }),
    ).toBeInViewport();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await capture(page, `theme-dark-overview-${width}`);
    await page.getByRole("button", { name: "Open navigation" }).click();
    await expect(
      page.getByRole("dialog", { name: "Primary navigation" }),
    ).toHaveCSS("background-color", "rgb(12, 16, 17)");
    await page.keyboard.press("Escape");
  }
  await page.getByRole("button", { name: "Switch to light mode" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator(".app-shell")).toHaveCSS(
    "background-color",
    "rgb(244, 246, 246)",
  );
  await capture(page, "theme-light-overview-mobile");
});

test("theme: stored preference, system changes and other tabs stay in sync", async ({
  page,
  context,
  monitor,
}) => {
  expect(monitor.origin).toBe(e2eOrigin);
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Switch to dark mode" }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.goto("/settings?section=preferences");
  await selectOption(page, "Appearance", "system");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await selectOption(page, "Appearance", "light");
  await page.emulateMedia({ colorScheme: "light" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const second = await context.newPage();
  await second.goto("/overview");
  await second.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(
    page.getByRole("combobox", { name: "Appearance", exact: true }),
  ).toHaveText("Dark");
  await second.evaluate(() => localStorage.removeItem("pulserill-theme"));
  await expect(
    page.getByRole("combobox", { name: "Appearance", exact: true }),
  ).toHaveText("System");
  await second.close();
});

test("theme: canvas charts repaint with readable axes and matching series colors", async ({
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
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);
  await page.goto("/overview?app=restaurant&environment=production");
  const chart = page.locator(".metric-chart").first();
  await expect(chart.locator("canvas")).toBeVisible();
  const pixelsWithColor = (rgb: number[]) =>
    chart.locator("canvas").evaluate((canvas, color) => {
      const element = canvas as HTMLCanvasElement;
      const pixels = element
        .getContext("2d")!
        .getImageData(0, 0, element.width, element.height).data;
      let count = 0;
      for (let index = 0; index < pixels.length; index += 4)
        if (
          pixels[index] === color[0] &&
          pixels[index + 1] === color[1] &&
          pixels[index + 2] === color[2] &&
          pixels[index + 3] > 0
        )
          count++;
      return count;
    }, rgb);
  await expect.poll(() => pixelsWithColor([0, 134, 109])).toBeGreaterThan(0);
  await capture(page, "theme-light-overview-populated-desktop");
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect.poll(() => pixelsWithColor([42, 169, 139])).toBeGreaterThan(0);
  await expect.poll(() => pixelsWithColor([0, 134, 109])).toBe(0);
  await chart.focus();
  const tooltip = page.getByRole("tooltip").first();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveCSS("background-color", "rgb(24, 29, 30)");
  // A single series has no legend box; its tooltip swatch carries identity
  // and must match the repainted line colour.
  await expect(tooltip.locator(".series-key line").first()).toHaveCSS(
    "stroke",
    "rgb(42, 169, 139)",
  );
  await page.keyboard.press("ArrowRight");
  await chart.blur();
  expect(
    (await new AxeBuilder({ page }).analyze()).violations.map((value) => ({
      id: value.id,
      targets: value.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
  await capture(page, "theme-dark-overview-populated-desktop");
  await page.goto("/services?app=restaurant&environment=production");
  await expect(
    page.getByRole("heading", { name: "Services", exact: true }),
  ).toBeVisible();
  await capture(page, "theme-dark-services-desktop");
  await page.goto("/services/api?app=restaurant&environment=production");
  await expect(
    page.getByRole("heading", { name: "Web API", exact: true }),
  ).toBeVisible();
  // Unobserved time is a dark hatch in dark mode, never a light fill.
  await expect(page.locator(".availability-track")).toHaveCSS(
    "background-image",
    /rgb\(35, 42, 43\)/,
  );
  expect(
    (await new AxeBuilder({ page }).analyze()).violations.map((value) => ({
      id: value.id,
      targets: value.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
  await capture(page, "theme-dark-service-detail-desktop");
  await page.goto("/overview?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect.poll(() => pixelsWithColor([0, 134, 109])).toBeGreaterThan(0);
});

test("theme: a chart with many series gives each its own line, lists the highest values and uses the theme's crosshair", async ({
  page,
  monitor,
}) => {
  const routes = Array.from({ length: 12 }, (_, i) => `/route-${i + 1}`);
  const key = register(monitor, {
    service: "api",
    displayName: "Web API",
    type: "api",
    metricNames: ["http.requests"],
    labels: { route: routes },
  });
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: routes.map((route, i) => ({
      name: "http.requests",
      labels: { route },
      value: (i + 1) * 10,
    })),
  });
  monitor.evaluate();
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);
  await page.goto(
    "/services/api?app=restaurant&environment=production&tab=metrics",
  );
  const chart = page
    .locator(".chart")
    .filter({ has: page.getByRole("img", { name: /^http.requests/ }) });
  const looks = (scope: string) =>
    chart.locator(`${scope} .series-key line`).evaluateAll((lines) =>
      lines.map((line) => {
        const style = getComputedStyle(line);
        return `${style.stroke} ${style.strokeDasharray}`;
      }),
    );
  await expect(chart.locator(".chart-legend > span")).toHaveCount(12);
  const legend = await looks(".chart-legend");
  expect(new Set(legend).size).toBe(12);
  // Twelve routes do not fit: the eight busiest are listed, highest first,
  // each with the look it has in the legend.
  await chart.getByRole("img").focus();
  const rows = chart.locator(".chart-tooltip > div");
  await expect(rows).toHaveCount(8);
  await expect(rows.first()).toContainText("/route-12");
  await expect(rows.first()).toContainText("120");
  await expect(rows.last()).toContainText("/route-5");
  await expect(chart.locator(".chart-tooltip")).toContainText(
    "+4 more, in the data table",
  );
  const names = await chart.locator(".chart-legend > span").allInnerTexts();
  expect((await looks(".chart-tooltip"))[0]).toBe(
    legend[names.findIndex((name) => name.includes("/route-12"))],
  );
  // The crosshair and the phone's status bar follow the theme.
  const rgb = (color: string) =>
    page.evaluate((color) => {
      const probe = document.createElement("i");
      probe.style.color = color;
      document.body.append(probe);
      const computed = getComputedStyle(probe).color;
      probe.remove();
      return computed;
    }, color);
  const statusBar = async () =>
    Promise.all(
      (
        await page
          .locator('meta[name="theme-color"]')
          .evaluateAll((metas) =>
            metas.map((meta) => (meta as HTMLMetaElement).content),
          )
      ).map(rgb),
    );
  for (const [theme, surface] of [
    ["light", "rgb(255, 255, 255)"],
    ["dark", "rgb(24, 29, 30)"],
  ]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "Switch to dark mode" }).click();
    await expect(chart.locator(".u-cursor-x")).toHaveCSS(
      "border-right-color",
      await rgb("var(--pr-control-border)"),
    );
    expect(await statusBar()).toEqual([surface, surface]);
    await chart.getByRole("img").focus();
    await capture(page, `theme-${theme}-many-series`);
  }
});

test("theme: unavailable browser storage does not prevent dashboard use", async ({
  page,
  monitor,
}) => {
  expect(monitor.origin).toBe(e2eOrigin);
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new DOMException("Unavailable", "SecurityError");
    };
    Storage.prototype.setItem = () => {
      throw new DOMException("Unavailable", "SecurityError");
    };
  });
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});
