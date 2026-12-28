import { test, expect, signIn } from "./fixtures.js";
import { harness } from "../harness.js";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";

test("K: compiled production entry owns one existing Fastify/SQLite runtime and serves an independent Console", async ({
  browser,
}) => {
  const origin = "http://127.0.0.1:4195",
    fixture = await harness(undefined, { origin });
  await fixture.stop();
  const child = spawn(
    process.execPath,
    [
      process.env.PULSERILL_TEST_SERVER_ENTRY ??
        resolve("dist-server/console/server/main.js"),
    ],
    {
      cwd: resolve("."),
      windowsHide: true,
      env: {
        ...process.env,
        NODE_ENV: "test",
        HM_DATA_DIR: fixture.data,
        HM_HOST: "127.0.0.1",
        HM_PORT: "4195",
        HM_CONSOLE_ORIGIN: origin,
        HM_DISK_HEADROOM_MB: "0",
        HM_REQUESTS_PER_MINUTE: "1000",
        // Nothing listens there. The Console serves without it, although the
        // collector is not ready before it created its tables.
        HM_CLICKHOUSE_URL: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  // Discard protected collector logging; do not persist auth or one-time secrets.
  child.stdout.resume();
  let startupDiagnostic = "";
  child.stderr.on("data", (chunk) => {
    if (startupDiagnostic.length < 8192)
      startupDiagnostic += String(chunk).slice(
        0,
        8192 - startupDiagnostic.length,
      );
  });
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1440, height: 1000 },
  });
  try {
    await expect
      .poll(
        async () => {
          if (child.exitCode !== null) {
            const codes = [
              ...startupDiagnostic.matchAll(
                /\b(?:ERR_[A-Z_]+|MODULE_NOT_FOUND|storage_startup_failed)\b/g,
              ),
            ].map((match) => match[0]);
            throw Error(
              "RUNTIME_STARTUP_CODE:" +
                (codes.join("_") || "RUNTIME_STARTUP_FAILED"),
            );
          }
          try {
            return (await (await fetch(origin + "/readyz")).json()).status;
          } catch {
            return "";
          }
        },
        { timeout: 10000 },
      )
      .toBe("unavailable");
    const page = await context.newPage();
    await page.goto("/login");
    mkdirSync(
      resolve(
        process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
      ),
      { recursive: true },
    );
    await page.screenshot({
      path: resolve(
        process.env.PULSERILL_SCREENSHOT_DIR ?? "test-results/screenshots",
        "login-desktop.png",
      ),
      fullPage: true,
    });
    await expect(
      page.getByRole("heading", { name: "Welcome to PulseRill" }),
    ).toBeVisible();
    const result = await new AxeBuilder({ page }).analyze();
    expect(
      result.violations.map((v) => ({
        id: v.id,
        nodes: v.nodes.map((n) => n.target),
      })),
    ).toEqual([]);
    await signIn(page);
    await expect(
      page.getByRole("heading", { name: "Connect your first application" }),
    ).toBeVisible();
    expect((await page.request.get("/v1/apps")).status()).toBe(401);
    const html = await (await page.request.get("/overview")).text();
    for (const asset of [
      ...html.matchAll(/(?:src|href)="(\/assets\/[^\"]+\.js)"/g),
    ]) {
      const script = await (await page.request.get(asset[1])).text();
      expect(script).not.toContain(fixture.secrets.readToken);
      expect(script).not.toContain(fixture.secrets.adminToken);
      expect(script).not.toContain(fixture.secrets.actorKey);
    }
  } finally {
    await context.close();
    child.kill("SIGTERM");
    await exited;
    await fixture.cleanup();
  }
});
