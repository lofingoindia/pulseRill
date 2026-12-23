import { randomBytes } from "node:crypto";
import type { Registration } from "../../src/api/types.js";
import {
  test,
  expect,
  register,
  signIn,
  ingest,
  selectOption,
} from "./fixtures.js";

test("queue pagination keeps its cursor and open detail refreshes the exact engine tuple", async ({
  page,
  monitor,
}) => {
  const rabbit = (
    queue: string,
    displayName = queue,
  ): NonNullable<Registration["queues"]>[number] => ({
    engine: "rabbitmq" as const,
    queue,
    displayName,
    role: "observer" as const,
    metrics: ["queue.ready"],
    capabilities: ["ready"],
  });
  const tuples: NonNullable<Registration["queues"]> = [
    rabbit("orders", "Rabbit Orders"),
    {
      engine: "bullmq" as const,
      queue: "orders",
      displayName: "Bull Orders",
      role: "observer" as const,
      metrics: ["queue.waiting"],
      capabilities: ["waiting"],
    },
    ...Array.from({ length: 8 }, (_, i) => rabbit(`q-${i}`)),
  ];
  const issued = register(monitor, {
    service: "queues-one",
    type: "worker",
    metricNames: ["queue.ready", "queue.waiting"],
    labels: {
      engine: ["rabbitmq", "bullmq"],
      queue: tuples.map((value) => value.queue),
    },
    queues: tuples,
  });
  const extra = Array.from({ length: 11 }, (_, i) => rabbit(`extra-${i}`));
  register(monitor, {
    service: "queues-two",
    type: "worker",
    metricNames: ["queue.ready"],
    labels: { engine: ["rabbitmq"], queue: extra.map((value) => value.queue) },
    queues: extra,
  });
  await ingest(monitor.origin, issued.token, "queues-one", "queues", {
    queues: [
      {
        engine: "rabbitmq",
        queue: "orders",
        observedAt: Date.now() - 50,
        capabilities: [
          {
            name: "ready",
            state: "available",
            source: "queue",
            value: 1,
            unit: "count",
          },
        ],
      },
      {
        engine: "bullmq",
        queue: "orders",
        observedAt: Date.now() - 10,
        capabilities: [
          {
            name: "waiting",
            state: "available",
            source: "queue",
            value: 42,
            unit: "count",
          },
        ],
      },
    ],
  });
  await signIn(page);
  await page.goto("/queues?app=restaurant&environment=production");
  await page.getByRole("button", { name: /^Rabbit Orders\b/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog
      .getByRole("row")
      .filter({ hasText: "ready" })
      .getByRole("cell")
      .nth(1),
  ).toHaveText("1 count");
  await expect(dialog.getByText("waiting", { exact: true })).toHaveCount(0);
  const oldNote = await dialog
    .locator(".queue-detail-section > p")
    .textContent();
  await ingest(monitor.origin, issued.token, "queues-one", "queues", {
    queues: [
      {
        engine: "rabbitmq",
        queue: "orders",
        observedAt: Date.now() - 1,
        capabilities: [
          {
            name: "ready",
            state: "available",
            source: "queue",
            value: 9,
            unit: "count",
          },
        ],
      },
    ],
  });
  await expect(
    dialog
      .getByRole("row")
      .filter({ hasText: "ready" })
      .getByRole("cell")
      .nth(1),
  ).toHaveText("9 count");
  await expect(dialog.locator(".queue-detail-section > p")).not.toHaveText(
    oldNote!,
  );
  await dialog.getByRole("button", { name: "Close" }).click();
  const next = page.waitForResponse(
    (response) =>
      response.url().includes("/console/api/queues?") &&
      new URL(response.url()).searchParams.has("cursor"),
  );
  await page.getByRole("button", { name: "Next page", exact: true }).click();
  expect((await next).status()).toBe(200);
  await expect(page).toHaveURL(/cursor=q1_/);
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await page.getByRole("button", { name: "First page", exact: true }).click();
  await expect(page).not.toHaveURL(/cursor=/);
  await expect(page.locator("tbody tr")).toHaveCount(20);
});

test("gauge-only onboarding verifies first data with an instance-preserving query and exposes read errors", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "seed", type: "api" });
  await signIn(page);
  await page.goto("/services?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Add service", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Service name", { exact: true }).fill("Gauge Source");
  await dialog.getByRole("button", { name: "Continue", exact: true }).click();
  await dialog
    .locator("summary")
    .filter({ hasText: "Advanced registration" })
    .click();
  await dialog
    .getByLabel("Configure advanced registration", { exact: true })
    .check();
  const checked = await dialog
    .locator('input[name="metric"]:checked')
    .evaluateAll((inputs) =>
      inputs.map((input) => (input as HTMLInputElement).value),
    );
  for (const metric of checked)
    await dialog.getByLabel(metric, { exact: true }).uncheck();
  await dialog.getByLabel("http.active", { exact: true }).check();
  await dialog
    .getByRole("button", { name: "Create service", exact: true })
    .click();
  await expect(
    dialog.getByText("Gauge Source is registered", { exact: true }),
  ).toBeVisible();
  const issued = monitor.store.issue({
    role: "ingest",
    owner: "browser-gauge-test",
    scopes: [{ app: "restaurant", environment: "production" }],
    service: "gauge-source",
  });
  const read = page.waitForResponse(
    (response) =>
      response.url().includes("/console/api/metrics?") &&
      new URL(response.url()).searchParams.get("service") === "gauge-source" &&
      response.status() === 200 &&
      response.request().method() === "GET",
  );
  await ingest(monitor.origin, issued.token, "gauge-source", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    dependencies: [],
    capabilities: [],
  });
  await ingest(monitor.origin, issued.token, "gauge-source", "metrics", {
    metrics: [{ name: "http.active", value: 7, labels: {} }],
  });
  expect(new URL((await read).url()).searchParams.has("aggregate")).toBe(false);
  await expect(
    dialog.getByText("Receiving authenticated telemetry", { exact: true }),
  ).toBeVisible();
  await page.route("**/console/api/metrics?**", (route) =>
    route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: "query_bound" }),
    }),
  );
  monitor.store.bump();
  monitor.publish();
  await expect(dialog.getByText(/The request was rejected/)).toBeVisible();
  await page.unroute("**/console/api/metrics?**");
  monitor.store.bump();
  monitor.publish();
  await expect(dialog.getByText(/The request was rejected/)).toHaveCount(0);
});

test("service connection freshness follows the same environment policy as collector health", async ({
  page,
  monitor,
}) => {
  const scope = { app: "restaurant", environment: "production" },
    key = register(monitor, {
      service: "slow-source",
      type: "api",
      displayName: "Slow source",
    });
  const policy = monitor.store.policy(scope);
  monitor.store.changeSettings(
    scope,
    policy.revision,
    { ...policy.policy, staleSeconds: 600 },
    "Review expected source freshness",
    "operator",
    randomBytes(16).toString("hex"),
  );
  const old = Date.now() - 180000;
  await ingest(monitor.origin, key.token, "slow-source", "heartbeat", {
    start: old,
    end: old,
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
  });
  monitor.evaluate();
  await signIn(page);
  await page.goto("/services?app=restaurant&environment=production");
  const card = page.getByRole("row").filter({ hasText: "Slow source" });
  await expect(card.getByText("Receiving", { exact: true })).toBeVisible();
  const latest = monitor.store.policy(scope);
  monitor.store.changeSettings(
    scope,
    latest.revision,
    { ...latest.policy, staleSeconds: 30 },
    "Review shorter source freshness",
    "operator",
    randomBytes(16).toString("hex"),
  );
  monitor.evaluate();
  monitor.publish();
  await expect(card.getByText("Stale data", { exact: true })).toBeVisible();
});

test("all standard chart ranges negotiate bounded data and structured events remain accessible across tied-time pages", async ({
  page,
  monitor,
}) => {
  const issued = register(monitor, {
    service: "event-api",
    type: "api",
    metricNames: ["http.duration", "http.requests"],
  });
  const at = Date.now() - 1;
  for (let batch = 0; batch < 3; batch++)
    await ingest(monitor.origin, issued.token, "event-api", "events", {
      start: at,
      end: at,
      events: Array.from({ length: 20 }, () => ({
        code: "timeout",
        severity: "warning",
        durationMs: 25,
      })),
    });
  await ingest(monitor.origin, issued.token, "event-api", "metrics", {
    metrics: [{ name: "http.requests", value: 3, labels: {} }],
  });
  await signIn(page);
  await page.goto(
    "/performance?app=restaurant&environment=production&metric=http.requests",
  );
  for (const [range, length] of [
    ["15m", 0.25],
    ["1h", 1],
    ["6h", 6],
    ["24h", 24],
    ["7d", 168],
    ["30d", 720],
  ] as const) {
    // The page opens on 1h, so leave it before choosing it.
    if (range === "1h")
      await page.goto(
        "/performance?app=restaurant&environment=production&metric=http.requests&range=15m",
      );
    // Only the chosen range's answer: one still on its way for the range
    // before, or for a page just left, is not it.
    const response = page.waitForResponse((value) => {
      const url = new URL(value.url()),
        asked = (name: string) => Number(url.searchParams.get(name));
      return (
        url.pathname === "/console/api/metrics" &&
        url.searchParams.get("metric") === "http.requests" &&
        url.searchParams.get("limit") === "250" &&
        asked("to") - asked("from") === length * 3600000
      );
    });
    await selectOption(page, "Time range", range);
    const result = await response;
    expect(result.status()).toBe(200);
    expect(new URL(result.url()).searchParams.get("downsample")).toBe("1");
    const body = await result.json();
    expect(body.data.points.length).toBeLessThanOrEqual(250);
    expect(
      body.data.points.reduce(
        (sum: number, point: { value: number }) => sum + point.value,
        0,
      ),
    ).toBe(3);
  }
  await page.goto(
    "/services/event-api?app=restaurant&environment=production&tab=events",
  );
  const events = page
    .locator("section.panel")
    .filter({ has: page.getByRole("heading", { name: "Diagnostic events" }) });
  await expect(events).toBeVisible();
  await expect(events.locator("tbody tr")).toHaveCount(50);
  await expect(events.locator("tbody tr").first()).toContainText("timeout");
  await expect(events.locator("tbody tr").first()).toContainText("Warning");
  await events.getByRole("button", { name: "Next page", exact: true }).click();
  await expect(page).toHaveURL(/cursor=/);
  await expect(events.locator("tbody tr")).toHaveCount(10);
  await events.getByRole("button", { name: "First page", exact: true }).click();
  await expect(events.locator("tbody tr")).toHaveCount(50);
});
