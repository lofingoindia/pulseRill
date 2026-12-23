import { test, expect, signIn, register } from "./fixtures.js";
import { harness } from "../harness.js";

test("M: a slow actual HTTP collector response times out visibly, retains same-scope evidence and recovers manually", async ({
  browser,
}) => {
  let slow = false;
  const monitor = await harness(undefined, {
    origin: "http://127.0.0.1:4198",
    beforeMount: (app) =>
      app.addHook("preHandler", async (request) => {
        if (
          slow &&
          request.routeOptions.url === "/console/api/:resource" &&
          (request.params as { resource: string }).resource === "services"
        )
          await new Promise((resolve) => setTimeout(resolve, 16000));
      }),
  });
  register(monitor, {
    service: "api",
    type: "api",
    displayName: "Observed API",
  });
  await monitor.app.listen({ host: "127.0.0.1", port: 4198 });
  const context = await browser.newContext({ baseURL: monitor.origin });
  try {
    const page = await context.newPage();
    await signIn(page);
    await page.goto("/services?app=restaurant&environment=production");
    await expect(
      page.getByRole("link", { name: /Observed API/ }),
    ).toBeVisible();
    slow = true;
    await page.getByRole("button", { name: "Refresh monitoring data" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: /it may be stale/ }),
    ).toBeVisible({ timeout: 20000 });
    await expect(
      page.getByRole("link", { name: /Observed API/ }),
    ).toBeVisible();
    slow = false;
    await page.getByRole("button", { name: "Refresh monitoring data" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: /it may be stale/ }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: /Observed API/ }),
    ).toBeVisible();
  } finally {
    slow = false;
    await context.close();
    await monitor.cleanup();
  }
});
