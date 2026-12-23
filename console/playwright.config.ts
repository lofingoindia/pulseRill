import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 12000 },
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: `http://127.0.0.1:${process.env.PULSERILL_E2E_PORT ?? 4197}`,
    viewport: { width: 1440, height: 1000 },
    // Playwright's bundled Chromium by default (`npx playwright install
    // chromium`); CHROMIUM_PATH or PULSERILL_E2E_BROWSER points at another
    // Chromium-based executable, such as Edge on Windows.
    launchOptions: {
      executablePath:
        process.env.CHROMIUM_PATH ||
        process.env.PULSERILL_E2E_BROWSER ||
        undefined,
    },
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
