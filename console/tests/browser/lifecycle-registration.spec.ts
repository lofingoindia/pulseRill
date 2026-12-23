import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  test,
  expect,
  signIn,
  register,
  ingest,
  selectOption,
} from "./fixtures.js";
import type { Registration, Envelope, KeyChange } from "../../src/api/types.js";

async function fillJson(
  dialog: import("@playwright/test").Locator,
  name: string,
  value: unknown,
) {
  await dialog
    .getByRole("button", { name: `Edit as JSON for ${name}` })
    .click();
  await dialog.getByLabel(`${name} as JSON`).fill(JSON.stringify(value));
}

test("Console alone onboards the complete four-source sample app contract including 35 HTTP routes", async ({
  page,
  monitor,
}) => {
  const contracts = JSON.parse(
    readFileSync(
      new URL("../fixtures/business-app-registration.json", import.meta.url),
      "utf8",
    ),
  ) as Registration[];
  await signIn(page);
  await page.getByRole("link", { name: "Create an application" }).click();
  await page
    .getByRole("button", { name: "Create application", exact: true })
    .click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Display name").fill("business app");
  await dialog.getByLabel("First environment").fill("development");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed independent sample app monitoring contract");
  await dialog
    .getByRole("button", { name: "Create application", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  const keys: string[] = [];
  for (const contract of contracts) {
    await page.goto("/services?app=business-app&environment=development");
    await page
      .locator(".page-header")
      .getByRole("button", { name: "Add service", exact: true })
      .click();
    dialog = page.getByRole("dialog");
    await dialog
      .getByLabel("Service name", { exact: true })
      .fill(contract.service);
    await expect(dialog.getByLabel("Integration profile")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Continue", exact: true }).click();
    await selectOption(
      dialog,
      "Integration profile",
      contract.type === "worker" ? "worker" : contract.type,
    );
    if (contract.labels.route)
      await dialog
        .getByLabel("Approved HTTP route templates")
        .fill(contract.labels.route.join("\n"));
    await dialog
      .locator("summary")
      .filter({ hasText: "Advanced registration" })
      .click();
    await dialog
      .getByLabel("Configure advanced registration", { exact: true })
      .check();
    const defaults = await dialog
      .locator('input[name="metric"]:checked')
      .evaluateAll((inputs) =>
        inputs.map((input) => (input as HTMLInputElement).value),
      );
    for (const metric of defaults)
      if (!(contract.metricNames as string[]).includes(metric))
        await dialog.getByLabel(metric, { exact: true }).uncheck();
    for (const metric of contract.metricNames)
      await dialog.getByLabel(metric, { exact: true }).check();
    await fillJson(dialog, "Approved labels", contract.labels);
    await dialog
      .getByLabel("Dependencies")
      .fill(contract.dependencies.join("\n"));
    if (contract.queues) await fillJson(dialog, "Queues", contract.queues);
    if (contract.diagnostics)
      await fillJson(dialog, "Diagnostic allowlists", contract.diagnostics);
    await dialog
      .getByRole("button", { name: "Review complete registration" })
      .click();
    await expect(
      dialog.getByText("Registration review · re-review after changing fields"),
    ).toBeVisible();
    const savedResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/console/onboarding") &&
        response.request().method() === "POST",
    );
    await dialog
      .getByRole("button", { name: "Create service", exact: true })
      .click();
    expect((await savedResponse).status()).toBe(200);
    await expect(
      dialog.getByText(`${contract.service} is registered`, { exact: true }),
    ).toBeVisible();
    const saved = monitor.store.service(contract)!;
    // Metric allowlists are sets; checkbox/catalog order is not a contract field.
    expect({ ...saved, metricNames: [...saved.metricNames].sort() }).toEqual({
      ...contract,
      metricNames: [...contract.metricNames].sort(),
    });
    const issuance = page.waitForResponse(
      (response) =>
        response.url().endsWith("/console/api/credentials") &&
        response.request().method() === "POST",
    );
    await dialog
      .getByRole("button", { name: "Generate ingest key", exact: true })
      .click();
    const key = ((await (await issuance).json()) as Envelope<KeyChange>).data;
    expect(key.credential.service).toBe(contract.service);
    expect(key.credential.scopes).toEqual([
      { app: contract.app, environment: contract.environment },
    ]);
    keys.push(key.token!);
    await dialog.getByRole("link", { name: "Open service dashboard" }).click();
    expect(await page.locator("body").textContent()).not.toContain(key.token!);
  }
  expect(new Set(keys).size).toBe(4);
  expect(
    monitor.store.service({
      app: "business-app",
      environment: "development",
      service: "web-api",
    })!.labels.route,
  ).toHaveLength(35);
});

test("individual key disable, re-enable, revoke and hide govern actual HTTP ingestion and retain history", async ({
  page,
  monitor,
}) => {
  const original = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
    labels: {},
  });
  const second = register(monitor, {
    service: "api",
    type: "api",
    metricNames: ["http.requests"],
    labels: {},
  });
  await ingest(monitor.origin, original.token, "api", "metrics", {
    metrics: [{ name: "http.requests", labels: {}, value: 7 }],
  });
  await signIn(page);
  await page.goto(
    "/services/api?app=restaurant&environment=production&tab=credentials",
  );
  const row = page.getByRole("row").filter({ hasText: original.id });
  const send = async (token: string) =>
    (
      await page.request.post("/v1/ingest/metrics", {
        headers: { authorization: "Bearer " + token },
        data: {
          version: 1,
          app: "restaurant",
          environment: "production",
          service: "api",
          instance: "browser-lifecycle",
          boot: randomUUID(),
          sequence: 1,
          start: Math.floor((Date.now() - 1) / 60000) * 60000,
          end: Date.now() - 1,
          metrics: [{ name: "http.requests", labels: {}, value: 1 }],
        },
      })
    ).status();
  for (const [button, submit, expected] of [
    ["Disable", "Disable key", 401],
    ["Re-enable", "Re-enable key", 200],
    ["Revoke", "Revoke permanently", 401],
    ["Hide obsolete key", "Hide obsolete key", 401],
  ] as const) {
    await row.getByRole("button", { name: button, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByLabel("Audit reason")
      .fill("Reviewed browser individual key lifecycle");
    const mutation = page.waitForResponse(
      (response) =>
        response.url().endsWith("/console/api/credentials") &&
        response.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: submit, exact: true }).click();
    expect((await mutation).status()).toBe(200);
    await expect(dialog).toHaveCount(0);
    expect(await send(original.token)).toBe(expected);
    expect(await send(second.token)).toBe(200);
    expect(await page.locator("body").textContent()).not.toContain(
      original.token,
    );
  }
  await expect(row).toHaveCount(0);
  expect(
    monitor.store.one("SELECT id FROM credentials WHERE id=?", original.id),
  ).toBeTruthy();
  expect(
    monitor.store.one<{ n: number }>("SELECT COUNT(*) n FROM receipts")!.n,
  ).toBe(6);
  expect(
    monitor.store.one<{ n: number }>(
      "SELECT COUNT(*) n FROM audit WHERE kind='credential'",
    )!.n,
  ).toBe(4);
});

test("reviewed service settings edit queue capabilities and every supported label with an optimistic revision", async ({
  page,
  monitor,
}) => {
  const tuple = {
    engine: "sql-jobs" as const,
    queue: "scheduled-dispatch",
    role: "consumer" as const,
    displayName: "Scheduled dispatch",
    metrics: ["queue.waiting" as const],
    capabilities: ["waiting" as const],
  };
  register(monitor, {
    service: "worker",
    type: "worker",
    metricNames: ["queue.waiting"],
    labels: { engine: ["sql-jobs"], queue: ["scheduled-dispatch"] },
    queues: [tuple],
  });
  const revision = monitor.store.sourcePolicy({
    app: "restaurant",
    environment: "production",
    service: "worker",
  }).revision;
  await signIn(page);
  await page.goto(
    "/services/worker?app=restaurant&environment=production&tab=settings",
  );
  await page
    .getByRole("button", { name: "Edit registration", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Approved operation values").fill("dispatch");
  await dialog.getByLabel("Approved stage values").fill("membership");
  // Field by field: a bad value is named under its own field and nothing is
  // sent; the JSON view shows the same contract.
  const card = dialog.getByRole("group", { name: "Scheduled dispatch" });
  const capabilities = card.getByLabel("Capabilities");
  await expect(capabilities).toHaveValue("waiting");
  await capabilities.fill("waiting\nnot valid!");
  await dialog.getByLabel("Audit reason").fill("Reviewed bounded change");
  await dialog
    .getByRole("button", { name: "Save audited change", exact: true })
    .click();
  await expect(capabilities).toBeFocused();
  await expect(capabilities).toHaveAccessibleDescription(
    /Check "not valid!": start with a letter or digit/,
  );
  await capabilities.fill("waiting\nactive");
  await expect(capabilities).not.toHaveAttribute("aria-invalid", "true");
  await dialog.getByRole("button", { name: "Edit as JSON for Queues" }).click();
  const json = dialog.getByLabel("Queues as JSON");
  expect(JSON.parse(await json.inputValue())).toEqual([
    { ...tuple, capabilities: ["waiting", "active"] },
  ]);
  // Broken JSON can't be turned back into fields, or sent.
  await json.fill('[{"engine":');
  await expect(
    dialog.getByRole("button", { name: "Edit as fields for Queues" }),
  ).toBeDisabled();
  await dialog
    .getByRole("button", { name: "Save audited change", exact: true })
    .click();
  await expect(json).toHaveAccessibleDescription(/This is not valid JSON\.$/);
  await json.fill(
    JSON.stringify([{ ...tuple, capabilities: ["waiting", "active"] }]),
  );
  await dialog
    .getByRole("button", { name: "Edit as fields for Queues" })
    .click();
  await expect(card.getByLabel("Capabilities")).toHaveValue("waiting\nactive");
  // A second card for the same queue is refused next to its name; removing it
  // leaves the first one as it was.
  await dialog.getByRole("button", { name: "Add queue" }).click();
  const second = dialog.getByRole("group", { name: "Queue 2" });
  await second.getByLabel("Queue display name").fill("Twin");
  const twin = dialog.getByRole("group", { name: "Twin" });
  await selectOption(twin, "Engine", "sql-jobs");
  await twin.getByLabel("Queue name").fill("scheduled-dispatch");
  await dialog
    .getByRole("button", { name: "Save audited change", exact: true })
    .click();
  await expect(twin.getByLabel("Queue name")).toHaveAccessibleDescription(
    /This queue is already listed\.$/,
  );
  await twin.getByRole("button", { name: "Remove Twin" }).click();
  await expect(card).toHaveCount(1);
  await dialog.getByRole("button", { name: "Set allowlists" }).click();
  await dialog.getByLabel("Reasons").fill("worker_idle");
  await dialog.getByLabel("Diagnostic capabilities").fill("read_only_snapshot");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed bounded queue and source capability update");
  const saving = page.waitForResponse(
    (response) =>
      response.url().endsWith("/console/api/registrations") &&
      response.request().method() === "POST",
  );
  await dialog
    .getByRole("button", { name: "Save audited change", exact: true })
    .click();
  expect((await saving).status()).toBe(200);
  await expect(dialog).toHaveCount(0);
  // The settings page lists the contract as names and values, not JSON.
  await page.getByText("Approved metrics and labels").click();
  const contract = page.locator(".contract-summary");
  await expect(contract).toContainText("Scheduled dispatch");
  await expect(contract).toContainText("SQL jobs");
  await expect(contract).not.toContainText("{");
  const saved = monitor.store.service({
    app: "restaurant",
    environment: "production",
    service: "worker",
  })!;
  expect(saved.labels.operation).toEqual(["dispatch"]);
  expect(saved.labels.stage).toEqual(["membership"]);
  expect(saved.queues![0].capabilities).toEqual(["waiting", "active"]);
  expect(saved.diagnostics).toEqual({
    reasons: ["worker_idle"],
    events: [],
    spans: [],
    capabilities: ["read_only_snapshot"],
  });
  expect(monitor.store.sourcePolicy(saved).revision).toBe(revision + 1);
});

test("key revision conflict is visible without retry and Viewer cannot mutate lifecycle", async ({
  page,
  monitor,
}) => {
  const key = register(monitor, {
    service: "api",
    type: "api",
    metricNames: [],
    labels: {},
  });
  const session = await signIn(page);
  await page.goto(
    "/services/api?app=restaurant&environment=production&tab=credentials",
  );
  await page
    .getByRole("row")
    .filter({ hasText: key.id })
    .getByRole("button", { name: "Disable", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Audit reason")
    .fill("Reviewed stale credential dialog");
  expect(
    (
      await page.request.post("/console/api/credentials", {
        headers: { origin: monitor.origin, "x-csrf-token": session.csrf },
        data: {
          action: "disable",
          app: "restaurant",
          environment: "production",
          id: key.id,
          revision: 1,
          reason: "Concurrent reviewed credential suspension",
        },
      })
    ).status(),
  ).toBe(200);
  const mutation = page.waitForResponse(
    (response) =>
      response.url().endsWith("/console/api/credentials") &&
      response.request().method() === "POST",
  );
  await dialog
    .getByRole("button", { name: "Disable key", exact: true })
    .click();
  expect((await mutation).status()).toBe(409);
  // A rejected change is an error toast; the dialog stays open to retry.
  const rejected = page
    .getByRole("region", { name: "Notifications" })
    .getByRole("alert");
  await expect(rejected).toContainText("Change not saved");
  await expect(rejected).toContainText(
    "This configuration changed. Refresh it and review the latest revision before saving.",
  );
  await expect(dialog).toBeVisible();
  expect(
    monitor.store.one<{ n: number }>(
      "SELECT COUNT(*) n FROM audit WHERE kind='credential'",
    )!.n,
  ).toBe(1);
  await dialog
    .getByRole("button", { name: "Close dialog", exact: true })
    .click();
  await monitor.operator("Viewer");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Sign out of PulseRill?" })
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Welcome to PulseRill" }),
  ).toBeVisible();
  await signIn(page, "viewer");
  await page.goto(
    "/services/api?app=restaurant&environment=production&tab=credentials",
  );
  await expect(
    page.getByRole("heading", { name: "Service ingest keys" }),
  ).toBeVisible();
  for (const name of [
    "Issue key",
    "Disable",
    "Re-enable",
    "Revoke",
    "Hide obsolete key",
  ])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
});

test("the fields save every label value the collector accepts", async ({
  page,
  monitor,
}) => {
  const labels = {
    method: ["PROPFIND"],
    operation: ["Place order", "Place order"],
  };
  register(monitor, { service: "api", type: "api", labels });
  await signIn(page);
  await page.goto(
    "/services/api?app=restaurant&environment=production&tab=settings",
  );
  await page
    .getByRole("button", { name: "Edit registration", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Display name", { exact: true }).fill("Orders API");
  await dialog.getByLabel("Audit reason").fill("Reviewed new display name");
  await dialog.getByLabel("Approved stage values").fill("x".repeat(161));
  const save = dialog.getByRole("button", {
    name: "Save audited change",
    exact: true,
  });
  await save.click();
  await expect(
    dialog.getByLabel("Approved stage values"),
  ).toHaveAccessibleDescription(/use at most 160 characters\.$/);
  await dialog.getByLabel("Approved stage values").fill("");
  await save.click();
  await expect(dialog).toHaveCount(0);
  const stored = monitor.store.service({
    app: "restaurant",
    environment: "production",
    service: "api",
  });
  expect(stored).toMatchObject({ displayName: "Orders API", labels });
});
