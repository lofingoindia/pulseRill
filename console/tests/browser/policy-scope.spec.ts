import { test, expect, register, signIn } from "./fixtures.js";

test("environment policy editor closes across same-page browser history scope changes", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  register(monitor, { service: "api", type: "api" }, "hotel");
  await signIn(page);
  await page.goto("/settings?app=restaurant&environment=production");
  await expect(
    page.getByRole("button", { name: "Edit policy", exact: true }),
  ).toBeVisible();
  const restaurant = monitor.store.policy({
    app: "restaurant",
    environment: "production",
  });
  const hotel = monitor.store.policy({
    app: "hotel",
    environment: "production",
  });
  expect(restaurant.revision).toBe(hotel.revision);

  // Both entries are in the same document; Settings stays mounted on the old source.
  await page.evaluate(() => {
    history.pushState({}, "", "/settings?app=hotel&environment=production");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.locator(".settings-scope")).toHaveText(
    "hotel / production",
  );
  await page.goBack();
  await expect(page).toHaveURL(/app=restaurant/);
  await page.getByRole("button", { name: "Edit policy", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Mark stale after").fill("300");
  await dialog
    .getByLabel("Audit reason")
    .fill("Must stay bound to original environment");

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived!: () => void;
  const requested = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  await page.route("**/console/api/settings?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("app") === "hotel") {
      arrived();
      await gate;
    }
    await route.continue();
  });
  try {
    await page.goForward();
    await requested;
    await expect(page).toHaveURL(/app=hotel/);
    // Must close during loading too, before the other scope's same revision arrives.
    await expect(dialog).toHaveCount(0);
  } finally {
    release();
  }
  await expect(
    page.getByRole("button", { name: "Edit policy", exact: true }),
  ).toBeVisible();
  expect(
    monitor.store.policy({ app: "restaurant", environment: "production" }),
  ).toEqual(restaurant);
  expect(
    monitor.store.policy({ app: "hotel", environment: "production" }),
  ).toEqual(hotel);

  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Edit policy", exact: true }).click();
  await page.getByRole("dialog").getByLabel("Mark stale after").fill("300");
  await page
    .getByRole("dialog")
    .getByLabel("Audit reason")
    .fill("Reviewed original environment policy");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Save environment policy" })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(
    monitor.store.policy({ app: "restaurant", environment: "production" })
      .policy.staleSeconds,
  ).toBe(300);
  expect(
    monitor.store.policy({ app: "hotel", environment: "production" }),
  ).toEqual(hotel);
});

test("environment policy editor blocks a draft after a concurrent revision change", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  const session = await signIn(page);
  await page.goto("/settings?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Edit policy", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Mark stale after").fill("300");
  const scope = { app: "restaurant", environment: "production" };
  const before = monitor.store.policy(scope);
  const changed = await page.request.post("/console/api/settings", {
    headers: { Origin: monitor.origin, "X-CSRF-Token": session.csrf },
    data: {
      ...scope,
      revision: before.revision,
      policy: { ...before.policy, alertsEnabled: false },
      reason: "Concurrent reviewed policy update",
    },
  });
  expect(changed.status()).toBe(200);
  await expect(
    dialog.getByText(/changed this policy while you were editing/),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Save environment policy" }),
  ).toBeDisabled();
  expect(monitor.store.policy(scope).policy.staleSeconds).toBe(
    before.policy.staleSeconds,
  );
  expect(monitor.store.policy(scope).revision).toBe(before.revision + 1);
});

test("without a receiver, Settings and the incident page say that no alert is sent", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  const { store } = monitor;
  const now = Date.now();
  const incident = Number(
    store.run(
      "INSERT INTO incidents(app,environment,service,status,reason,opened,updated) VALUES('restaurant','production','api','Down','probe_failed',?,?)",
      now,
      now,
    ).lastInsertRowid,
  );
  store.run(
    "INSERT INTO alerts(incident,event,due) VALUES(?,'opened',?)",
    incident,
    now,
  );
  await signIn(page);
  await page.goto("/settings?app=restaurant&environment=production");
  const setting = page
    .locator(".policy-list > div")
    .filter({ hasText: "External alerts" });
  await expect(setting.locator("strong")).toHaveText("No receiver");
  await expect(setting).toContainText("incidents appear only in this Console");
  await page.goto(
    `/incidents/${incident}?app=restaurant&environment=production`,
  );
  await expect(
    page.getByText("No alert receiver is configured."),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", { name: "Not sent: no receiver" }),
  ).toBeVisible();
});
