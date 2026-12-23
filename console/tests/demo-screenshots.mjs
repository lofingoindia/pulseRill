// Capture every Console page from a running tests/demo-server.ts instance.
//   node tests/demo-screenshots.mjs <outDir> [desktop|tablet|mobile|all] [light|dark]
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [outDir = "screenshots", which = "desktop", theme = "light", only] =
  process.argv.slice(2);
const { origin, cookie } = JSON.parse(
  readFileSync(
    `.local/demo-session-${process.env.DEMO_PORT ?? 4300}.json`,
    "utf8",
  ),
);
const [name, value] = cookie.split("=");
const q = "app=restaurant&environment=production&range=6h";
export const pages = [
  ["01-overview", `/overview?${q}`],
  ["02-applications", `/applications`],
  ["03-application-workspace", `/applications/restaurant?${q}`],
  ["04-services", `/services?${q}`],
  ["05-service-detail", `/services/web-api?${q}`],
  ["06-service-metrics", `/services/web-api?${q}&tab=metrics`],
  ["07-service-performance", `/services/web-api?${q}&tab=performance`],
  ["08-service-incidents", `/services/checkout-api?${q}&tab=incidents`],
  ["09-service-traces", `/services/web-api?${q}&tab=traces`],
  ["10-service-integration", `/services/web-api?${q}&tab=integration`],
  ["11-service-credentials", `/services/web-api?${q}&tab=credentials`],
  ["12-service-settings", `/services/web-api?${q}&tab=settings`],
  ["13-service-activity", `/services/web-api?${q}&tab=activity`],
  ["14-databases", `/databases?${q}`],
  ["15-queues", `/queues?${q}`],
  ["16-workers", `/queues?${q}&view=workers`],
  ["17-performance", `/performance?${q}`],
  ["18-traces", `/traces?${q}`],
  ["19-trace-detail", `/traces/4bf92f3577b34da6a3ce929d0e0e4736?${q}`],
  ["20-incidents", `/incidents?${q}&status=all`],
  ["21-incident-detail", `/incidents/1?${q}`],
  ["22-integrations", `/integrations?${q}`],
  ["23-settings-policy", `/settings?${q}`],
  ["24-settings-capacity", `/settings?${q}&section=capacity`],
  ["25-settings-metrics", `/settings?${q}&section=metrics`],
  ["26-settings-audit", `/settings?${q}&section=audit`],
  ["27-settings-access", `/settings?${q}&section=access`],
  ["28-account", `/account?${q}`],
];
const viewports = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1112 },
  mobile: { width: 390, height: 844 },
};
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? undefined,
});
for (const size of which === "all" ? Object.keys(viewports) : [which]) {
  const context = await browser.newContext({
    viewport: viewports[size],
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addCookies([{ name, value, url: origin }]);
  await context.addInitScript((theme) => {
    try {
      localStorage.setItem("pulserill-theme", theme);
    } catch {}
  }, theme);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const dir = join(outDir, `${size}-${theme}`);
  mkdirSync(dir, { recursive: true });
  await page.goto(origin + pages[0][1], { waitUntil: "networkidle" });
  for (const [file, path] of pages) {
    if (only && !file.includes(only)) continue;
    // Client-side navigation, as the sidebar does: full reloads for every page
    // would exceed the collector's real per-minute request limit.
    await page.evaluate((url) => {
      history.pushState({}, "", url);
      dispatchEvent(new PopStateEvent("popstate"));
    }, path);
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(4000);
    await page.screenshot({
      path: join(dir, `${file}.png`),
      fullPage: true,
      animations: "disabled",
    });
  }
  await context.clearCookies();
  await page.goto(origin + "/login", { waitUntil: "networkidle" });
  await page.screenshot({ path: join(dir, `00-login.png`) });
  if (errors.length) console.log(size, "console errors:", [...new Set(errors)]);
  await context.close();
}
await browser.close();
console.log("done", outDir);
