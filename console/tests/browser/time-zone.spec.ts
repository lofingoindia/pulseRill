import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  test,
  expect,
  signIn,
  register,
  ingest,
  settled,
  e2eOrigin,
} from "./fixtures.js";
import type { Availability, MetricPoint } from "../../src/api/types.js";

const minute = 60000,
  hour = 60 * minute;
for (const { zone, from, to, step, ticks, axis, first, repeated } of [
  {
    zone: "Asia/Kolkata",
    from: Date.UTC(2026, 11, 20, 18, 30),
    to: Date.UTC(2026, 11, 23, 18, 30),
    step: 6 * hour,
    // Days begin at local midnight, which is 18:30 UTC.
    ticks: ["Dec 22, 00:00", "Dec 23, 00:00"],
    axis: /, \d\d:00$/,
    first: "Dec 21, 00:00:00 GMT+5:30",
  },
  {
    // Daylight saving time ends at 06:00 UTC: 01:00 to 02:00 comes twice.
    zone: "America/New_York",
    from: Date.UTC(2026, 10, 1, 4),
    to: Date.UTC(2026, 10, 1, 10),
    step: 30 * minute,
    ticks: ["00:00", "01:00", "02:00", "04:00"],
    axis: /^\d\d:(00|30)$/,
    first: "Nov 1, 00:00:00 EDT",
    repeated: ["Nov 1, 01:30:00 EDT", "Nov 1, 01:30:00 EST"],
  },
])
  test(`time: ${zone} reads the same on the axis, in tooltips, tables and status slots`, async ({
    browser,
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
    const context = await browser.newContext({
      baseURL: e2eOrigin,
      timezoneId: zone,
      locale: "en-US",
    });
    try {
      const page = await context.newPage();
      // The axis is drawn: note what is written on every canvas.
      await page.addInitScript(() => {
        const drawn = new Set<string>();
        const write = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, ...at) {
          drawn.add(text);
          write.call(this, text, ...at);
        };
        Object.assign(window, { __drawn: drawn });
      });
      const buckets = Array.from(
        { length: (to - from) / step },
        (_, index) => from + index * step,
      );
      await page.route("**/console/api/metrics?**", (route) =>
        route.fulfill({
          json: {
            sequence: 1,
            data: {
              from,
              to,
              resolution: step,
              points: buckets.map((bucket): MetricPoint => ({
                app: "restaurant",
                environment: "production",
                service: "api",
                instance: "",
                metric: "http.requests",
                labels: {},
                resolution: step,
                bucket,
                value: 5,
                count: 1,
                sum: 5,
                buckets: Array<number>(13).fill(0),
                measured: bucket,
                received: bucket,
                overflow: 0,
                p50: null,
                p95: null,
                p99: null,
                lowSample: true,
              })),
            },
          },
        }),
      );
      await page.route("**/console/api/availability?**", (route) =>
        route.fulfill({
          json: {
            sequence: 1,
            data: buckets.map((bucket): Availability => ({
              app: "restaurant",
              environment: "production",
              service: "api",
              bucket,
              resolution: step,
              samples: 4,
              healthy: 4,
              degraded: 0,
              down: 0,
              idle: 0,
              unknown: 0,
            })),
          },
        }),
      );
      await signIn(page);
      await page.goto(
        `/services/api?app=restaurant&environment=production&from=${from}&to=${to}`,
      );
      const visual = page.locator(".chart-visual").first(),
        tooltip = visual.getByRole("tooltip");
      await expect(visual.locator("canvas")).toBeVisible();
      const drawn = await page.evaluate(() =>
        [...(window as unknown as { __drawn: Set<string> }).__drawn].filter(
          (text) => text.includes(":"),
        ),
      );
      expect(drawn).toEqual(expect.arrayContaining(ticks));
      expect(drawn.filter((text) => !axis.test(text))).toEqual([]);

      await visual.locator(".metric-chart").focus();
      await expect(tooltip.locator("time")).toHaveText(first);
      const times = page
        .locator(".chart-data")
        .first()
        .locator("tbody tr td:first-child");
      await expect(times.first()).toContainText(first);
      const track = page.locator(".availability-track");
      await expect(page.locator(".availability-axis time").first()).toHaveText(
        first,
      );
      await track.focus();
      await expect(page.locator(".availability-readout")).toContainText(first);
      await expect(
        page.locator(".availability-values tbody tr td:first-child").first(),
      ).toContainText(first);
      for (const time of repeated ?? [])
        await expect(times.filter({ hasText: time })).toHaveCount(1);

      const directory = process.env.PULSERILL_SCREENSHOT_DIR;
      if (directory) {
        mkdirSync(directory, { recursive: true });
        for (const [scheme, width] of [
          ["light", 1440],
          ["dark", 1440],
          ["light", 390],
        ] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await page.setViewportSize({ width, height: 1000 });
          await visual.locator(".metric-chart").focus();
          await settled(page);
          await page.screenshot({
            path: join(
              directory,
              `time-${zone.split("/")[1]}-${scheme}-${width}.png`,
            ),
            fullPage: true,
          });
        }
      }
    } finally {
      await context.close();
    }
  });
