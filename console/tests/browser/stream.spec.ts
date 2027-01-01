import { test, expect, signIn, register, ingest, e2ePort } from "./fixtures.js";
import { harness } from "../harness.js";
import { randomUUID } from "node:crypto";

test("an outage of ClickHouse is named, and no service reads as never connected", async ({
  page,
  monitor,
}) => {
  // Like one that sends only traces: it has no heartbeat.
  register(monitor, { service: "checkout", type: "api" });
  const store = monitor.store;
  const row = page.getByRole("row", { name: /checkout/ });
  const open = () =>
    page.goto("/services?app=restaurant&environment=production");
  await signIn(page);
  try {
    store.clickhouseUnavailable = true;
    await open();
    await expect(page.getByText("ClickHouse is not answering.")).toBeVisible();
    await expect(row).toContainText("ClickHouse unavailable");
    await expect(row).not.toContainText("Awaiting");
    store.clickhouseUnavailable = false;
    store.diskStatus = "disk_full";
    await open();
    await expect(
      page.getByText("The ClickHouse disk is almost full."),
    ).toBeVisible();
  } finally {
    store.clickhouseUnavailable = false;
    store.diskStatus = "normal";
  }
  await open();
  await expect(row).toContainText("Awaiting SDK");
  await expect(page.locator(".notice")).toHaveCount(0);
});

// A side port so this spec can run beside the shared fixture's server.
const rotationPort = e2ePort + 2;
test("L: browser reconnects after actual scoped SSE rotation quietly and preserves an authenticated view", async ({
  browser,
}) => {
  const monitor = await harness(undefined, {
    origin: `http://127.0.0.1:${rotationPort}`,
    streamLifetimeMs: 1000,
  });
  await monitor.app.listen({ host: "127.0.0.1", port: rotationPort });
  register(monitor, { service: "api", type: "api" });
  const context = await browser.newContext({ baseURL: monitor.origin });
  try {
    const page = await context.newPage();
    let streams = 0;
    page.on("response", (response) => {
      if (
        new URL(response.url()).pathname === "/console/stream" &&
        response.status() === 200
      )
        streams++;
    });
    await signIn(page);
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    // From here on, record any disconnect notice, alert or status change and
    // any shift of the page content while the server rotates the stream.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __seen: string[] }).__seen = seen;
      const main = document.getElementById("main-content")!;
      const top = main.getBoundingClientRect().top;
      const check = () => {
        if (document.querySelector(".connection-banner, [role=alert]"))
          seen.push("alert");
        if (
          /Disconnected/.test(
            document.querySelector(".stream-state")?.textContent ?? "",
          )
        )
          seen.push("status");
        if (main.getBoundingClientRect().top !== top) seen.push("shift");
      };
      new MutationObserver(check).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    });
    const before = streams;
    await expect
      .poll(() => streams, { timeout: 15000 })
      .toBeGreaterThanOrEqual(before + 3);
    expect(
      await page.evaluate(
        () => (window as unknown as { __seen: string[] }).__seen,
      ),
    ).toEqual([]);
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Overview", exact: true }),
    ).toBeVisible();
    expect((await page.request.get("/console/api/catalog")).status()).toBe(200);
    await expect(page.getByRole("link", { name: /owner Owner/ })).toBeVisible();
  } finally {
    await context.close();
    await monitor.cleanup();
  }
});

test("steady telemetry while the stream is live coalesces refreshes instead of re-reading every resource each change", async ({
  page,
  monitor,
}) => {
  const issued = register(monitor, { service: "api", type: "api" });
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.startsWith("/console/api/"))
      reads.push(url.pathname);
  });
  await signIn(page);
  await page.goto("/?app=restaurant&environment=production");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  // One full refresh: how many reads a single wave costs on this page.
  reads.length = 0;
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  await page.waitForLoadState("networkidle");
  const wave = reads.length;
  expect(wave).toBeGreaterThan(3);
  // 20 s of telemetry, one accepted batch (and so one SSE change) a second.
  // The old client refreshed every 5 s (four or five waves); now changes are
  // coalesced into one refresh per 10 s and the catalog is not re-read.
  reads.length = 0;
  const boot = randomUUID();
  for (let second = 0; second < 20; second++) {
    await ingest(monitor.origin, issued.token, "api", "heartbeat", {
      boot,
      sequence: second + 1,
      status: "Healthy",
      reason: "process_alive",
      dependencies: [],
      capabilities: [],
    });
    await page.waitForTimeout(1000);
  }
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.length).toBeLessThanOrEqual(3 * wave);
  expect(reads.filter((path) => path.endsWith("/catalog"))).toEqual([]);
});

test("an opened page reads its data once, then again when the first refresh is due", async ({
  page,
  monitor,
}) => {
  const issued = register(monitor, { service: "api", type: "api" });
  await ingest(monitor.origin, issued.token, "api", "metrics", {
    metrics: [{ name: "http.requests", labels: {}, value: 1 }],
  });
  await signIn(page);
  await page.clock.install();
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/console/api/")) return;
    // Each refresh moves the range on.
    for (const moving of ["from", "to"]) url.searchParams.delete(moving);
    reads.push(url.pathname + url.search);
  });
  await page.goto("/overview?app=restaurant&environment=production");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  // The stream's first snapshot used to repeat every read after 750 ms.
  await page.waitForTimeout(2000);
  const first = reads.splice(0);
  expect(first.length).toBeGreaterThan(3);
  expect([...first].sort()).toEqual([...new Set(first)].sort());
  // The data may have changed before the stream connected, so it is still
  // read again, ten seconds after the page opened.
  await page.clock.fastForward(10000);
  await expect.poll(() => reads.length).toBeGreaterThan(3);
});
