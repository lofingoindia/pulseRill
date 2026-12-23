import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";

// Only disposable independent regressions. Native databases have their own
// labelled coordinator; no developer environment/bootstrap command runs here.
const directory = qualificationDirectory("regressions");
const selected = process.env.PULSERILL_REGRESSION_SET ?? "all";
assert.ok(["all", "root", "console", "browser"].includes(selected));
const rootOnly = process.env.PULSERILL_ROOT_ONLY;
assert.ok(
  !rootOnly ||
    [
      "storage-runtime",
      "maintenance",
      "sdk-delivery",
      "business-acknowledgement",
      "sdk-backpressure",
      "qualification-checks",
      "qualification-report",
    ].includes(rootOnly),
);
const browserOnly = process.env.PULSERILL_BROWSER_ONLY;
assert.ok(
  !browserOnly ||
    [
      "runtime",
      "audit-correctness",
      "policy-scope",
      "session-activity",
    ].includes(browserOnly),
);
const report = {
  completed: false,
  passed: false,
  selected,
  rootOnly,
  browserOnly,
  checks: [],
  sourceSha256: {},
  startedAt: new Date().toISOString(),
};
const save = () => writeFileSync(qualificationReport(), JSON.stringify(report));
const hash = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
for (const path of [
  "src/store.ts",
  "src/server.ts",
  "src/storage-runtime.ts",
  "src/storage-worker.ts",
  "src/main.ts",
  "sdk/index.ts",
  "console/server/gateway/collector.ts",
  "console/server/main.ts",
  "scripts/run-qualification.sh",
  "scripts/qualify-regressions.mjs",
])
  report.sourceSha256[path] = hash(resolve(path));
const suiteFiles = (root, extension) =>
  readdirSync(root)
    .filter((name) => name.endsWith(extension))
    .sort()
    .map((name) => join(root, name));
function safeFailure(content) {
  return {
    ownedControl: [
      ...content.matchAll(
        /# (owned_[a-z_]+(?: [a-z_]+=[A-Za-z_0-9]+)*|(?:start|stop) took \d+ ms)/g,
      ),
    ]
      .map((match) => match[1])
      .slice(-16),
    code:
      content.match(/\bcode: ['"]([A-Z_0-9]+)['"]/m)?.[1] ??
      content.match(/RUNTIME_STARTUP_CODE:([A-Z_0-9]+)/)?.[1],
    messageCode: content.match(/\berror: ['"]([a-z_]{1,96})['"]/m)?.[1],
    stackLocations: [
      ...content.matchAll(
        /(?:tests|src|sdk|server)[\\/][\w\\/.-]+\.(?:[mc]?js|tsx?):\d+:\d+/g,
      ),
    ]
      .slice(-8)
      .map((match) => match[0]),
    location: content.match(
      /(?:tests|src|sdk|server)[\\/][\w\\/.-]+\.(?:[mc]?js|tsx?):\d+:\d+/,
    )?.[0],
    actual: content.match(/^\s*actual: (-?\d+(?:\.\d+)?|true|false)\s*$/m)?.[1],
    expected: content.match(
      /^\s*expected: (-?\d+(?:\.\d+)?|true|false)\s*$/m,
    )?.[1],
  };
}
async function command(name, cwd, args, env = {}, kind = "command") {
  const logPath = join(directory, name + ".private.log");
  const fd = openSync(logPath, "wx", 0o600);
  let code;
  try {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
    [code] = await once(child, "exit");
  } finally {
    closeSync(fd);
  }
  assert.ok(
    statSync(logPath).size <= 16 * 1048576,
    "Private regression log bound",
  );
  const content = readFileSync(logPath, "utf8");
  const check = { name, passed: code === 0, exitCode: code };
  if (kind === "tap") {
    check.counts = Object.fromEntries(
      ["tests", "pass", "fail", "cancelled", "skipped"].map((key) => [
        key,
        Number(content.match(new RegExp(`^# ${key} (\\d+)$`, "m"))?.[1] ?? NaN),
      ]),
    );
    check.passed &&=
      Object.values(check.counts).every(Number.isSafeInteger) &&
      check.counts.tests > 0 &&
      check.counts.fail === 0 &&
      check.counts.cancelled === 0 &&
      check.counts.skipped === 0;
  }
  if (!check.passed) check.failure = safeFailure(content);
  report.checks.push(check);
  save();
  assert.ok(check.passed, name + " failed");
}
function captureBrowser(path) {
  if (!existsSync(path)) return;
  assert.ok(statSync(path).size <= 16 * 1048576);
  const browser = JSON.parse(readFileSync(path, "utf8"));
  report.browser = { stats: browser.stats, cases: [] };
  function visit(suites) {
    for (const suite of suites) {
      for (const spec of suite.specs ?? [])
        for (const test of spec.tests ?? [])
          report.browser.cases.push({
            file: spec.file,
            line: spec.line,
            status: test.status,
            outcomes: test.results.map((result) => ({
              status: result.status,
              duration: result.duration,
              failure: result.error
                ? safeFailure(result.error.stack ?? result.error.message ?? "")
                : undefined,
            })),
          });
      visit(suite.suites ?? []);
    }
  }
  visit(browser.suites);
  save();
}
save();
try {
  if (["all", "root"].includes(selected)) {
    const files = rootOnly
      ? [resolve(`dist/tests/${rootOnly}.test.js`)]
      : suiteFiles(resolve("dist/tests"), ".test.js");
    assert.ok(files.length > 0);
    await command(
      "root-unit",
      resolve("."),
      ["--test", "--test-reporter=tap", "--test-concurrency=1", ...files],
      {},
      "tap",
    );
  }
  const consoleRepo = resolve("console");
  if (["all", "console"].includes(selected))
    await command(
      "console-unit",
      consoleRepo,
      [
        "--import",
        "tsx",
        "--test",
        "--test-reporter=tap",
        "--test-concurrency=1",
        ...suiteFiles(join(consoleRepo, "tests"), ".test.ts"),
      ],
      {},
      "tap",
    );
  if (["all", "browser"].includes(selected)) {
    for (const [name, config] of [
      ["console-ui-types", "tsconfig.json"],
      ["console-browser-types", "tsconfig.browser-tests.json"],
    ])
      await command(name, consoleRepo, [
        "node_modules/typescript/bin/tsc",
        "--noEmit",
        "--project",
        config,
      ]);
    const assets = join(directory, "console-assets");
    await command("console-current-build", consoleRepo, [
      "node_modules/vite/bin/vite.js",
      "build",
      "--outDir",
      assets,
    ]);
    const server = join(directory, "console-server");
    await command("console-current-server-build", consoleRepo, [
      "node_modules/typescript/bin/tsc",
      "--project",
      "tsconfig.server.json",
      "--outDir",
      server,
    ]);
    const browserResult = join(directory, "browser.private.json");
    try {
      await command(
        "console-browser",
        consoleRepo,
        [
          "node_modules/@playwright/test/cli.js",
          "test",
          ...(browserOnly ? [`${browserOnly}.spec.ts`] : []),
          "--reporter=json",
          "--output",
          join(directory, "browser-results"),
        ],
        {
          PULSERILL_TEST_STATIC_DIR: assets,
          HM_CONSOLE_DIST: assets,
          PULSERILL_TEST_SERVER_ENTRY: join(server, "console/server/main.js"),
          PULSERILL_SCREENSHOT_DIR: join(directory, "screenshots"),
          PLAYWRIGHT_JSON_OUTPUT_FILE: browserResult,
        },
      );
    } finally {
      captureBrowser(browserResult);
    }
    assert.ok(report.browser?.stats.expected > 0);
    assert.equal(report.browser.stats.unexpected, 0);
    assert.equal(report.browser.stats.flaky, 0);
    assert.equal(report.browser.stats.skipped, 0);
  }
  report.completed = report.passed = true;
} catch (error) {
  report.failure = {
    code: String(error.code ?? error.name),
    location: error.stack?.match(/qualify-regressions\.mjs:\d+:\d+/)?.[0],
  };
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString();
  save();
  console.log(
    JSON.stringify({ completed: report.completed, checks: report.checks }),
  );
}
