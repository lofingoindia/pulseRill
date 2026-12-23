// Capture Login at fixed viewports, or compare against a previous capture.
//   node tests/login-pixels.mjs <dir> [compareDir]
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, compare] = process.argv.slice(2);
const { origin } = JSON.parse(
  readFileSync(
    `.local/demo-session-${process.env.DEMO_PORT ?? 4300}.json`,
    "utf8",
  ),
);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? undefined,
});
mkdirSync(dir, { recursive: true });
let different = 0;
for (const [name, width, height] of [
  ["desktop", 1536, 1024],
  ["tablet", 834, 1112],
  ["mobile", 390, 844],
  ["small", 320, 740],
]) {
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width, height },
      colorScheme: theme,
    });
    await page.goto(origin + "/login", { waitUntil: "networkidle" });
    await page.evaluate(() => document.fonts.ready);
    const file = join(dir, `login-${name}-${theme}.png`);
    const image = await page.screenshot({
      path: file,
      fullPage: true,
      animations: "disabled",
    });
    if (compare) {
      const prior = readFileSync(join(compare, `login-${name}-${theme}.png`));
      if (!prior.equals(image)) {
        different++;
        console.log("DIFFERENT", name, theme);
      }
    }
    await page.close();
  }
}
await browser.close();
console.log(compare ? `${different} differing captures` : "captured");
