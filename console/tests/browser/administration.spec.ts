import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
} from "./fixtures.js";
import type {
  CustomDefinitions,
  Diagnostics,
  Envelope,
  User,
} from "../../src/api/types.js";
import { totp } from "../../server/auth/crypto.js";
import { testPassword } from "../harness.js";
import AxeBuilder from "@axe-core/playwright";

test("I: source suspension is distinct from revocation; metadata, custom byte histograms and diagnostic Start/Stop persist", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, { service: "api", type: "api" });
  await signIn(page);
  const path =
    "/services/api?app=restaurant&environment=production&tab=settings";
  await page.goto(path);
  await page.getByRole("button", { name: "Edit limits" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Enable service ingestion").uncheck();
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed source maintenance suspension");
  await dialog.getByRole("button", { name: "Save audited change" }).click();
  await expect(dialog).toHaveCount(0);
  expect(
    (
      await fetch(monitor.origin + "/v1/ingest/heartbeat", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key.token,
          "content-type": "application/json",
        },
        body: "{}",
      })
    ).ok,
  ).toBe(false);
  await page.getByRole("button", { name: "Edit limits" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("Enable service ingestion").check();
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed return from source maintenance");
  await dialog.getByRole("button", { name: "Save audited change" }).click();
  await expect(dialog).toHaveCount(0);
  await ingest(monitor.origin, key.token, "api", "heartbeat", {
    status: "Healthy",
    reason: "process_alive",
    capabilities: [],
    dependencies: [],
  });
  await page.getByRole("button", { name: "Edit description" }).click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Description", { exact: true })
    .fill("Reviewed source description");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed service description change");
  await dialog.getByRole("button", { name: "Save audited change" }).click();
  await expect(
    page.getByRole("heading", { name: "api", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Reviewed source description").first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Configure sampling" }).click();
  dialog = page.getByRole("dialog");
  // Pick a rate the dialog accepts: from the service's ordinary rate (its
  // min, which follows the SDK's default sampling) up to the diagnostic
  // ceiling (its max). The midpoint on the field's 0.001 step stays valid
  // even when the two are equal.
  const rateField = dialog.getByLabel("Desired rate (fraction)");
  const min = Number(await rateField.getAttribute("min")),
    max = Number(await rateField.getAttribute("max"));
  expect(min).toBeGreaterThan(0);
  expect(max).toBeGreaterThanOrEqual(min);
  const rate = Math.min(
    max,
    Math.max(min, Math.round(((min + max) / 2) * 1000) / 1000),
  );
  await rateField.fill(String(rate));
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed temporary diagnostic request");
  await dialog.getByRole("button", { name: "Save audited change" }).click();
  await expect(dialog).toHaveCount(0);
  let data = (
    (await (
      await page.request.get(
        "/console/api/diagnostics?app=restaurant&environment=production&service=api",
      )
    ).json()) as Envelope<Diagnostics>
  ).data;
  expect(data.desired.active).toBe(true);
  // The stored request is the rate we chose, and it is what applies now.
  expect(data.desired.rate).toBe(rate);
  expect(data.desired.ordinaryRate).toBe(min);
  expect(data.desired.effectiveRate).toBe(rate);
  expect(data.appliedCoverage).toBe("unobserved");
  await page.getByRole("button", { name: "Configure sampling" }).click();
  dialog = page.getByRole("dialog");
  await selectOption(dialog, /^Action/, "stop");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed diagnostic investigation complete");
  await dialog.getByRole("button", { name: "Save audited change" }).click();
  await expect(dialog).toHaveCount(0);
  data = (
    (await (
      await page.request.get(
        "/console/api/diagnostics?app=restaurant&environment=production&service=api",
      )
    ).json()) as Envelope<Diagnostics>
  ).data;
  expect(data.desired.active).toBe(false);
  await page.goto(
    "/settings?app=restaurant&environment=production&section=metrics",
  );
  await page.getByRole("button", { name: "Register definition" }).click();
  dialog = page.getByRole("dialog");
  // An empty submit focuses the first failing field in DOM order, even when
  // it is a custom select rather than a text field.
  await dialog.getByRole("button", { name: "Save definition" }).click();
  await expect(
    dialog.getByRole("combobox", { name: "Owning service" }),
  ).toBeFocused();
  await expect(dialog.getByLabel("Metric name")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  // Start again from a clean form.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Register definition" }).click();
  dialog = page.getByRole("dialog");
  await selectOption(dialog, "Owning service", "api");
  await dialog.getByLabel("Metric name").fill("custom.response_bytes");
  await selectOption(dialog, /^Kind/, "histogram");
  await selectOption(dialog, /^Unit/, "bytes");
  await dialog
    .getByLabel("Description", { exact: true })
    .fill("Reviewed response size samples");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed bounded response size histogram");
  await dialog.getByRole("button", { name: "Save definition" }).click();
  await expect(dialog).toHaveCount(0);
  const definition = (
    (await (
      await page.request.get(
        "/console/api/metric-definitions?app=restaurant&environment=production&service=api",
      )
    ).json()) as Envelope<CustomDefinitions>
  ).data.definitions[0].definition;
  await ingest(monitor.origin, key.token, "api", "metrics", {
    metrics: [
      {
        name: definition.name,
        definitionRevision: definition.revision,
        labels: {},
        count: 2,
        sum: 1280,
        buckets: [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ],
  });
  await page.goto(
    "/performance?app=restaurant&environment=production&service=api&metric=custom.response_bytes",
  );
  // The custom byte histogram is summarised from its two accepted samples.
  await expect(
    page.getByText("custom.response_bytes p95", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("2 samples", { exact: true })).toBeVisible();
  await page.getByLabel("Compare with previous period").click();
  await expect(page.getByLabel("Compare with previous period")).toBeChecked();
  await expect(
    page.getByText("No data in the previous period", { exact: true }),
  ).toBeVisible();
});

test("J: Owner provisions scoped Viewer with MFA (confirming their password) and manages access", async ({
  page,
  monitor,
  browser,
}) => {
  register(monitor, { service: "api", type: "api" });
  await signIn(page);
  await page.goto(
    "/account?app=restaurant&environment=production&section=operators",
  );
  await page.getByRole("button", { name: "Add operator" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Username", { exact: true }).fill("new-viewer");
  await dialog.getByLabel("restaurant / production", { exact: true }).check();
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed limited monitoring operator access");
  await dialog.getByLabel("Current password").fill(testPassword);
  const provisioning = page.waitForResponse(
    (r) =>
      r.url().endsWith("/console/auth/users") &&
      r.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Save secure change" }).click();
  const created = (await (await provisioning).json()) as {
    user: User;
    temporaryPassword: string;
  };
  await expect(
    page.getByRole("heading", { name: "One-time operator setup credential" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "I stored it securely" }).click();
  const context = await browser.newContext({ baseURL: monitor.origin });
  try {
    const viewer = await context.newPage();
    await viewer.goto("/login");
    await viewer.getByLabel("Username", { exact: true }).fill("new-viewer");
    await viewer
      .getByLabel("Password", { exact: true })
      .fill(created.temporaryPassword);
    await viewer.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      viewer.getByRole("heading", { name: "Choose a permanent password" }),
    ).toBeVisible();
    await viewer
      .getByLabel("Permanent password")
      .fill("Viewer-permanent-password-2026");
    const enrollment = viewer.waitForResponse(
      (r) =>
        r.url().endsWith("/console/auth/enrollment") &&
        r.request().method() === "POST",
    );
    await viewer.getByRole("button", { name: "Set password" }).click();
    const secret = (await (await enrollment).json()).secret as string;
    await viewer.getByLabel("Verification code").fill(totp(secret));
    await viewer.getByRole("button", { name: "Verify and continue" }).click();
    await viewer.getByRole("button", { name: "I saved my codes" }).click();
    await viewer.goto("/settings?app=restaurant&environment=production");
    await expect(
      viewer.getByRole("button", { name: "Edit policy" }),
    ).toHaveCount(0);
    await page
      .getByRole("row")
      .filter({ hasText: "new-viewer" })
      .getByRole("button", { name: "Manage access" })
      .click();
    dialog = page.getByRole("dialog");
    await dialog.getByLabel("Enable operator access").uncheck();
    await dialog
      .getByLabel("Audit reason")
      .fill("Reviewed monitoring operator suspension");
    await dialog.getByLabel("Current password").fill(testPassword);
    await dialog.getByRole("button", { name: "Save secure change" }).click();
    await expect(
      viewer.getByRole("heading", { name: "Welcome to PulseRill" }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
  await page.getByRole("button", { name: "Add operator" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("Username", { exact: true }).fill("another-viewer");
  await dialog.getByLabel("restaurant / production", { exact: true }).check();
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed another limited monitoring operator");
  await dialog.getByLabel("Current password").fill(testPassword);
  await dialog.getByRole("button", { name: "Save secure change" }).click();
  await expect(
    page.getByRole("heading", { name: "One-time operator setup credential" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "I stored it securely" }).click();
  expect(
    monitor.store.one(
      "SELECT id FROM console_users WHERE username='another-viewer'",
    ),
  ).toBeDefined();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Sign out of PulseRill?" })
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Welcome to PulseRill" }),
  ).toBeVisible();
  const a11y = await new AxeBuilder({ page }).analyze();
  expect(
    a11y.violations.map((v) => ({
      id: v.id,
      nodes: v.nodes.map((n) => n.target),
    })),
  ).toEqual([]);
});
