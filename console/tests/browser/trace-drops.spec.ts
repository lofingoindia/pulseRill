// Dropped spans (#224) and the history kept, by the trace list. The
// collector's capacity response is extended in the browser so each state can
// be shown on demand.
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import type { TraceDrops } from "../../src/api/types.js";
import { test, expect, register, signIn, settled } from "./fixtures.js";

const scope = "app=restaurant&environment=production";
const HOUR = 3600000;

/** Serve capacity with `dropped` set, or removed when undefined. */
async function withDrops(page: Page, dropped: TraceDrops | undefined) {
  await page.route("**/console/api/capacity?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (dropped) body.data.traces.dropped = dropped;
    else delete body.data.traces.dropped;
    await route.fulfill({ response, json: body });
  });
}

test("trace history: failed traces kept for longer are named, and only then", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  let failedEffectiveHours: number | undefined = 31.4;
  const shorten = (traces: Record<string, unknown>) =>
    Object.assign(traces, {
      effectiveHours: 2.5,
      failedEffectiveHours,
      evictedTraces: 81234,
      lastEvictedAt: Date.now(),
    });
  await page.route(/\/console\/api\/(capacity|settings)\?/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    shorten((body.data.capacity ?? body.data).traces);
    await route.fulfill({ response, json: body });
  });
  const tag = page.getByRole("link", { name: /Trace history shortened/ }),
    tip = page.getByRole("tooltip").filter({ hasText: "2.5 h of 48 h are kept." }),
    card = page
      .locator(".capacity-card")
      .filter({ hasText: "Trace history kept" });
  await page.goto(`/traces?${scope}`);
  await tag.focus();
  await expect(tip).toContainText("Failed traces go back 31.4 h.");
  await tag.click();
  await expect(card).toContainText("2.5 h");
  await expect(card).toContainText("failed traces go back 31.4 h");
  // An empty list explains itself with the history of the traces it is about.
  const empty = page.locator(".empty"),
    since = (hours: number, status = "") =>
      `/traces?${scope}${status}&from=${Date.now() - hours * HOUR}&to=${Date.now() - (hours - 1) * HOUR}`;
  await page.goto(since(20, "&status=error"));
  await expect(empty).toContainText("No failed traces in this time range");
  await settled(page);
  await expect(empty).not.toContainText("deleted");
  await page.goto(since(40, "&status=error"));
  await expect(empty).toContainText("Failed traces older than 31.4 h may have been deleted.");
  await page.goto(since(20, "&minDurationMs=1000"));
  await expect(empty).toContainText("Traces are kept for 2.5 h, and");
  // As far back as the others, or not reported by an older collector.
  for (failedEffectiveHours of [2.5, undefined]) {
    await page.goto(`/traces?${scope}`);
    await tag.focus();
    await expect(tip).toBeVisible();
    await expect(tip).not.toContainText("Failed traces");
    await page.goto(`/settings?${scope}&section=capacity`);
    await expect(card).toContainText("oldest removed for space");
    await expect(card).not.toContainText("failed traces");
  }
});

test("trace drops: nothing extra from an older collector", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await withDrops(page, undefined);
  await page.goto(`/traces?${scope}`);
  await settled(page);
  await expect(page.locator(".drop-chip")).toHaveCount(0);
  await expect(page.locator(".trace-drops")).toHaveCount(0);
});

test("trace drops: a calm chip when nothing dropped", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await withDrops(page, {
    windowHours: 24,
    spans: 0,
    traces: 0,
    reasons: {},
    hourly: [],
  });
  await page.goto(`/traces?${scope}`);
  const chip = page.locator(".drop-chip");
  await expect(chip).toHaveText("0 dropped");
  await expect(chip).toHaveClass(/tone-ok/);
  await expect(page.locator(".drop-spark")).toHaveCount(0);
  // Keyboard reaches the explanation.
  await chip.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("tooltip").filter({ hasText: /Nothing dropped/ }),
  ).toBeVisible();
});

for (const scheme of ["light", "dark"] as const)
  test(`trace drops: warning chip, sparkline and reasons in ${scheme} theme`, async ({
    page,
    monitor,
  }) => {
    register(monitor, { service: "api", type: "api" });
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page);
    const thisHour = Math.floor(Date.now() / HOUR) * HOUR;
    await withDrops(page, {
      windowHours: 24,
      spans: 1250,
      traces: 41,
      reasons: {
        trace_quota: { spans: 1200, traces: 41 },
        brand_new_reason: { spans: 50, traces: 0 },
      },
      hourly: [
        { hour: thisHour - 2 * HOUR, spans: 1000, traces: 30 },
        { hour: thisHour, spans: 250, traces: 11 },
      ],
    });
    await page.goto(`/traces?${scope}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    const drops = page.getByRole("group", {
      name: "Dropped in the last 24 hours",
    });
    await expect(drops.locator(".drop-chip")).toHaveText(
      /41 traces\s*·\s*1,250 spans/,
    );
    await expect(drops.locator(".drop-chip")).toHaveClass(/tone-warning/);
    // 24 bars, two of them filled, the peak full height.
    const bars = drops.locator(".drop-spark > i");
    await expect(bars).toHaveCount(24);
    await expect(drops.locator(".drop-spark > i.on")).toHaveCount(2);
    await expect(
      drops.getByRole("img", { name: /per hour.*peak 1,000/ }),
    ).toBeVisible();
    // Reasons: plain words, largest first, unknown codes still readable.
    await expect(drops.locator(".drop-reason")).toHaveText([
      /Over traces\/min limit: 1,200 spans\s*1,200/,
      /Brand new reason: 50 spans\s*50/,
    ]);
    // The custom tooltip explains the fix; no native title tooltip.
    await drops.locator(".drop-chip").hover();
    await expect(
      page.getByRole("tooltip").filter({ hasText: /HM_MAX_TRACES_PER_MINUTE/ }),
    ).toBeVisible();
    await expect(drops.locator("[title]")).toHaveCount(0);
    await settled(page);
    const audit = await new AxeBuilder({ page })
      .include(".trace-drops")
      .analyze();
    expect(
      audit.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical",
      ),
    ).toEqual([]);
    // Mobile: the indicator wraps instead of widening the page.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(drops).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
