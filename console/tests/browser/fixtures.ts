import {
  test as base,
  expect,
  type Page,
  type Locator,
} from "@playwright/test";
import { harness, testPassword } from "../harness.js";
import { totp } from "../../server/auth/crypto.js";
import { randomUUID } from "node:crypto";
import type { AuthSession, Registration } from "../../src/api/types.js";

// One fixed port per run (default 4197); set PULSERILL_E2E_PORT to run spec
// groups side by side. playwright.config.ts derives baseURL from the same value.
export const e2ePort = Number(process.env.PULSERILL_E2E_PORT ?? 4197);
export const e2eOrigin = `http://127.0.0.1:${e2ePort}`;
export const test = base.extend<{
  monitor: Awaited<ReturnType<typeof harness>>;
  /** What the Content-Security-Policy refused in this test's page. */
  refused: string[];
}>({
  // Runs in every test, so each view a test opens is checked.
  refused: [
    async ({ page }, use) => {
      const refused: string[] = [];
      await page.exposeFunction("__refused", (text: string) => {
        refused.push(text);
      });
      await page.addInitScript(() =>
        document.addEventListener("securitypolicyviolation", (event) =>
          (
            window as unknown as { __refused: (text: string) => void }
          ).__refused(
            `${event.effectiveDirective} refused ${event.blockedURI} on ${location.pathname} (${event.sourceFile}:${event.lineNumber})`,
          ),
        ),
      );
      await use(refused);
      expect(refused, "Content-Security-Policy violations").toEqual([]);
    },
    { auto: true },
  ],
  monitor: async ({}, use) => {
    const monitor = await harness(undefined, {
      timers: true,
      origin: e2eOrigin,
    });
    try {
      await monitor.app.listen({ host: "127.0.0.1", port: e2ePort });
      await use(monitor);
    } finally {
      await monitor.cleanup();
    }
  },
});
export { expect };
// Exercise the shared custom combobox through its visible keyboard and option UI.
export async function selectOption(
  scope: Page | Locator,
  label: string | RegExp,
  value: string,
) {
  const control = scope.getByRole("combobox", {
    name: label,
  });
  if (label === "Time range") {
    // Desktop shows scope controls in the topbar; compact layouts keep them
    // behind "Monitoring filters". Wait for the shell before choosing.
    const filters = scope.getByRole("button", {
      name: "Monitoring filters",
      exact: true,
    });
    await expect(control.or(filters).first()).toBeVisible();
    if (!(await control.isVisible())) await filters.click();
  }
  await expect(control).toBeVisible();
  const container = control.locator("..");
  const text = await container
    .locator("select option")
    .evaluateAll(
      (options, value) =>
        options
          .find((option) => (option as HTMLOptionElement).value === value)
          ?.textContent?.trim(),
      value,
    );
  if (text == null)
    throw new Error(`Option ${value} is unavailable in ${label}`);
  await control.press("ArrowDown");
  await container.getByRole("option", { name: text, exact: true }).click();
}
export async function signIn(
  page: Page,
  username = "owner",
  password = testPassword,
) {
  await page.goto("/login");
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  const enrollment = page.waitForResponse(
    (response) =>
      response.url().endsWith("/console/auth/enrollment") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const secret = (await (await enrollment).json()).secret as string;
  await page
    .getByLabel("Verification code", { exact: true })
    .fill(totp(secret));
  const verified = page.waitForResponse(
    (response) =>
      response.url().endsWith("/console/auth/verify") &&
      response.status() === 200,
  );
  await page.getByRole("button", { name: "Verify and continue" }).click();
  const session = (await (await verified).json()) as AuthSession;
  await page.getByRole("button", { name: "I saved my codes" }).click();
  await expect(
    page.getByRole("heading", { name: /A clear view starts here|Overview/ }),
  ).toBeVisible();
  return session;
}
// Axe reads computed colours, so audit settled frames: wait for finite
// entrance animations (dialog and tab-panel fades) to finish; ignore loaders.
export async function settled(page: Page) {
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (animation) =>
          animation.playState !== "running" ||
          animation.effect?.getTiming().iterations === Infinity,
      ),
  );
}
export function register(
  monitor: Awaited<ReturnType<typeof harness>>,
  source: Partial<Registration> & {
    service: string;
    type: Registration["type"];
  },
  app = "restaurant",
) {
  const registration = {
    app,
    environment: "production",
    displayName: source.service,
    metricNames: [],
    labels: {},
    dependencies: [],
    expectedCadenceSeconds: 60,
    ...source,
  };
  monitor.store.register(registration);
  return monitor.store.issue({
    role: "ingest",
    owner: "browser-fixture",
    service: source.service,
    scopes: [{ app, environment: "production" }],
  });
}
export async function ingest(
  url: string,
  token: string,
  source: string,
  kind: string,
  payload: Record<string, unknown>,
  app = "restaurant",
) {
  const end = Date.now() - 1,
    start = Math.floor(end / 60000) * 60000;
  const response = await fetch(url + "/v1/ingest/" + kind, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      version: 1,
      app,
      environment: "production",
      service: source,
      instance: "fixture-1",
      boot: randomUUID(),
      sequence: 1,
      start,
      end,
      ...payload,
    }),
  });
  // Show the server's reason when a fixture payload is rejected.
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}
