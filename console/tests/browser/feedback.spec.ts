import { test, expect, settled, signIn, register } from "./fixtures.js";
import AxeBuilder from "@axe-core/playwright";
import { testPassword } from "../harness.js";
import { createUser } from "../../server/auth/identity.js";

async function openAddOperator(page: import("@playwright/test").Page) {
  await page.goto(
    "/account?app=restaurant&environment=production&section=operators",
  );
  await page.getByRole("button", { name: "Add operator" }).click();
  return page.getByRole("dialog", { name: "Add scoped operator" });
}

test("a change the collector rejects raises an error toast and keeps the form open", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  const dialog = await openAddOperator(page);
  // "owner" already exists, so the real server rejects this one.
  await dialog.getByLabel("Username", { exact: true }).fill("owner");
  await dialog.getByLabel("restaurant / production", { exact: true }).check();
  await dialog
    .getByLabel("Audit reason")
    .fill("Duplicate operator for feedback test");
  // Changing access re-checks the signed-in owner's password.
  await dialog
    .getByLabel("Current password", { exact: true })
    .fill(testPassword);
  const rejected = page.waitForResponse(
    (response) =>
      response.url().endsWith("/console/auth/users") &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Save secure change" }).click();
  expect((await rejected).status()).toBeGreaterThanOrEqual(400);
  const toast = page
    .getByRole("region", { name: "Notifications" })
    .getByRole("alert");
  await expect(toast).toContainText("Couldn't save the change");
  await expect(toast).toHaveClass(/error/);
  // The form keeps its input so it can be corrected, and shows no inline copy.
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Username", { exact: true })).toHaveValue(
    "owner",
  );
  await expect(dialog.locator(".notice.error, .error-text")).toHaveCount(0);
});

test("a text-selection drag that ends on the backdrop keeps the dialog open; a backdrop click closes it", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  const dialog = await openAddOperator(page);
  const field = dialog.getByLabel("Username", { exact: true });
  await field.fill("selection-drag");
  const box = (await field.boundingBox())!;
  await page.mouse.move(box.x + 8, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(6, 6, { steps: 8 });
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue("selection-drag");
  await page.mouse.click(6, 6);
  await expect(dialog).toHaveCount(0);
});

test("after an upgrade removes a view's chunk, the tab reloads once and then offers a reload", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  // The account view's chunks are gone, as after a container upgrade.
  await page.route("**/assets/account-*", (route) =>
    route.fulfill({ status: 404, body: "" }),
  );
  let documents = 0;
  page.on("request", (request) => {
    if (request.resourceType() === "document") documents++;
  });
  await page.getByRole("link", { name: /owner Owner/ }).click();
  // One automatic reload picks up the new build; when the chunk is still
  // missing, the page offers a reload instead of blaming the connection.
  await expect(page.getByText("A new version is available.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
  await expect(page.getByText(/Check your connection/)).toHaveCount(0);
  expect(documents).toBe(1);
  await page.waitForTimeout(1500);
  expect(documents).toBe(1);
});

const notifications = (page: import("@playwright/test").Page) =>
  page.getByRole("region", { name: "Notifications" });

test("changing the password is confirmed on the sign-in page", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await page.goto("/account?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Change password" }).click();
  const dialog = page.getByRole("dialog", { name: "Change password" });
  const next = "Changed-console-password-2026";
  await dialog.getByLabel("Current password", { exact: true }).fill("wrong");
  await dialog.getByLabel("New permanent password").fill(next);
  await dialog.getByRole("button", { name: "Save secure change" }).click();
  await expect(notifications(page).getByRole("alert")).toContainText(
    "Couldn't save the change",
  );
  await dialog
    .getByLabel("Current password", { exact: true })
    .fill(testPassword);
  await dialog.getByRole("button", { name: "Save secure change" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(notifications(page).getByRole("status")).toContainText(
    "Password changed",
  );
  await expect(notifications(page).getByRole("alert")).toHaveCount(0);
  // It is drawn as a toast here too, over the page and readable.
  await settled(page);
  const box = (await notifications(page).getByRole("status").boundingBox())!;
  expect(box.width).toBeGreaterThan(200);
  expect(box.width).toBeLessThan(420);
  const audit = await new AxeBuilder({ page }).analyze();
  expect(
    audit.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    ),
  ).toEqual([]);
  // The old password is gone; the new one signs in as far as MFA.
  await page.getByLabel("Username", { exact: true }).fill("owner");
  await page.getByLabel("Password", { exact: true }).fill(next);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByLabel("Verification code")).toBeVisible();
});

test("an error toast does not follow the operator to the sign-in page", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await page.goto("/account?app=restaurant&environment=production");
  let fail = true;
  await page.route("**/console/auth/logout-all", (route) =>
    fail
      ? route.fulfill({ status: 503, json: { error: "collector_unavailable" } })
      : route.continue(),
  );
  await page.getByRole("button", { name: "Sign out all sessions" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign out every session" });
  const confirm = dialog.getByRole("button", { name: "Revoke all sessions" });
  await confirm.click();
  await expect(notifications(page).getByRole("alert")).toBeVisible();
  // The session ends somewhere else while the error is still on screen.
  fail = false;
  monitor.store.run("DELETE FROM console_sessions");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Refresh monitoring data" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("signing out everywhere is confirmed on the sign-in page", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await page.goto("/account?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Sign out all sessions" }).click();
  await page
    .getByRole("dialog", { name: "Sign out every session" })
    .getByRole("button", { name: "Revoke all sessions" })
    .click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(notifications(page).getByRole("status")).toContainText(
    "Signed out everywhere",
  );
});

test("setting the permanent password is confirmed before MFA enrolment", async ({
  page,
  monitor,
}) => {
  const temporary = "Temporary-password-2026";
  await createUser(
    monitor.store,
    "newcomer",
    temporary,
    "Viewer",
    [{ app: "restaurant", environment: "production" }],
    true,
  );
  await page.goto("/login");
  await page.getByLabel("Username", { exact: true }).fill("newcomer");
  await page.getByLabel("Password", { exact: true }).fill(temporary);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByLabel("Permanent password", { exact: true })
    .fill("Chosen-permanent-password-2026");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(notifications(page).getByRole("status")).toContainText(
    "Permanent password set",
  );
  await expect(page.getByLabel("Verification code")).toBeVisible();
});

for (const outcome of ["success", "failure"] as const)
  test(`what a session reports after its end is not shown on the sign-in page (${outcome})`, async ({
    page,
    monitor,
  }) => {
    register(monitor, { service: "api", type: "api" });
    await signIn(page);
    const dialog = await openAddOperator(page);
    await dialog.getByLabel("Username", { exact: true }).fill("alice.secret");
    await dialog.getByLabel("restaurant / production", { exact: true }).check();
    await dialog.getByLabel("Audit reason").fill("New operator for the test");
    await dialog
      .getByLabel("Current password", { exact: true })
      .fill(testPassword);
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/console/auth/users", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await held;
      await route.fulfill(
        outcome === "success"
          ? {
              json: {
                user: { id: "1", username: "alice.secret" },
                temporaryPassword: "Temporary-password-2026",
              },
            }
          : { status: 503, json: { error: "collector_unavailable" } },
      );
    });
    const asked = page.waitForRequest("**/console/auth/users");
    await dialog.getByRole("button", { name: "Save secure change" }).click();
    await asked;
    // The session ends elsewhere, and this page notices, before the answer.
    monitor.store.run("DELETE FROM console_sessions");
    await page
      .getByRole("button", { name: "Refresh monitoring data" })
      .evaluate((button) => (button as HTMLButtonElement).click());
    await expect(page).toHaveURL(/\/login$/);
    const answered = page.waitForResponse("**/console/auth/users");
    answer();
    await answered;
    // Time for the page to read the answer and to report it.
    await page.waitForTimeout(500);
    // Sooner than a success leaves on its own.
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 1000 });
    await expect(page.getByText("alice.secret")).toHaveCount(0);
  });

test("a success that names someone leaves with the session", async ({
  page,
  monitor,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  const dialog = await openAddOperator(page);
  await dialog.getByLabel("Username", { exact: true }).fill("alice.secret");
  await dialog.getByLabel("restaurant / production", { exact: true }).check();
  await dialog.getByLabel("Audit reason").fill("New operator for the test");
  await dialog
    .getByLabel("Current password", { exact: true })
    .fill(testPassword);
  await dialog.getByRole("button", { name: "Save secure change" }).click();
  const toast = notifications(page).getByText("Operator alice.secret added");
  await expect(toast).toBeVisible();
  // Under the pointer it does not leave on its own.
  await toast.hover();
  monitor.store.run("DELETE FROM console_sessions");
  await page
    .getByRole("button", { name: "Refresh monitoring data" })
    .evaluate((button) => (button as HTMLButtonElement).click());
  await expect(page).toHaveURL(/\/login$/);
  // Sooner than a success leaves on its own.
  await expect(page.locator(".toast")).toHaveCount(0, { timeout: 1000 });
  // The next session reports as usual.
  await createUser(monitor.store, "second", testPassword, "Viewer", [
    { app: "restaurant", environment: "production" },
  ]);
  // From a page of their own: the sign-in returns to the page it interrupted.
  await page.goto("/overview");
  await signIn(page, "second");
  await page.goto("/account?app=restaurant&environment=production");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(notifications(page).getByRole("status")).toContainText(
    "Signed out",
  );
});
