import { test, expect, signIn } from "./fixtures.js";

test("passive reads and synthetic events cannot renew idle time; trusted activity renews once", async ({
  page,
  monitor,
}) => {
  await signIn(page);
  // Reload resets the browser's activity throttle without a trusted input event.
  await page.reload();
  await expect(
    page.getByRole("heading", { name: /A clear view starts here|Overview/ }),
  ).toBeVisible();
  let requests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/console/auth/activity")
      requests++;
  });
  const before = Date.now() - 61000;
  monitor.store.run("UPDATE console_sessions SET touched=?", before);
  const touched = () =>
    monitor.store.one<{ touched: number }>(
      "SELECT MAX(touched) AS touched FROM console_sessions",
    )!.touched;
  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" })),
  );
  expect((await page.request.get("/console/auth/session")).status()).toBe(200);
  expect((await page.request.get("/console/api/catalog")).status()).toBe(200);
  expect(requests).toBe(0);
  expect(touched()).toBe(before);
  const renewed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/console/auth/activity" &&
      response.request().method() === "POST",
  );
  await page.keyboard.press("Shift");
  expect((await renewed).status()).toBe(200);
  expect(requests).toBe(1);
  expect(touched()).toBeGreaterThan(before);
  const after = touched();
  await page.keyboard.press("Shift");
  expect((await page.request.get("/console/auth/session")).status()).toBe(200);
  expect(requests).toBe(1);
  expect(touched()).toBe(after);
});
