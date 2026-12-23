import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, openSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  qualificationDirectory,
  qualificationReport,
} from "./qualification-directory.mjs";

const directory = qualificationDirectory("messaging-adapters");
const selected = process.env.PULSERILL_MESSAGING_TEST_ENGINE ?? "all";
assert.ok(["all", "rabbitmq", "bullmq"].includes(selected));
const report = {
  completed: false,
  productionQualified: false,
  performanceAcceptance: false,
  checks: [],
  sourceSha256: {},
  startedAt: new Date().toISOString(),
};
for (const path of [
  "dist/sdk/index.js",
  "dist/sdk/rabbitmq.js",
  "dist/sdk/bullmq.js",
  "dist/tests/native/rabbitmq.test.js",
  "dist/tests/native/bullmq.test.js",
  "dist/tests/rabbitmq-native-fixture.js",
  "dist/tests/bullmq-native-fixture.js",
])
  report.sourceSha256[path] = createHash("sha256")
    .update(readFileSync(path))
    .digest("hex");
const save = () => writeFileSync(qualificationReport(), JSON.stringify(report));
save();
try {
  for (const engine of selected === "all"
    ? ["rabbitmq", "bullmq"]
    : [selected]) {
    const path = join(directory, engine + ".private.log");
    const log = openSync(path, "wx", 0o600);
    try {
      const child = spawn(
        process.execPath,
        [
          "--test",
          "--test-reporter=tap",
          "--test-concurrency=1",
          resolve(`dist/tests/native/${engine}.test.js`),
        ],
        { env: process.env, windowsHide: true, stdio: ["ignore", log, log] },
      );
      const [code] = await once(child, "exit");
      const content = readFileSync(path, "utf8");
      const counts = Object.fromEntries(
        ["tests", "pass", "fail", "skipped", "cancelled"].map((name) => [
          name,
          Number(
            content.match(new RegExp(`^# ${name} (\\d+)$`, "m"))?.[1] ?? NaN,
          ),
        ]),
      );
      report.checks.push({
        engine,
        passed: code === 0,
        counts,
        cases: content
          .split(/\r?\n/)
          .filter((line) => /^\s*# Subtest: [\w ()/.,:>=+-]{1,240}$/.test(line))
          .map((line) => line.trim().slice(11)),
        ...(code !== 0
          ? {
              failure: {
                code: content.match(/\bcode: ['"]([A-Z_0-9]+)['"]/m)?.[1],
                location: content.match(
                  /(?:tests|src|sdk)[\\/][\w\\/.-]+\.js:\d+:\d+/,
                )?.[0],
                safeMessages: [...content.matchAll(/error: ['"]((?:Native|Verified|Missing|Unexpected)[a-zA-Z0-9 .:/_-]{1,150})['"]/g)].map((match) => match[1]),
                locations: [...content.matchAll(/(?:tests|src|sdk)[\\/][\w\\/.-]+\.js:\d+:\d+/g)].slice(-10).map((match) => match[0]),
                actual: content.match(/^\s*actual: (-?\d+(?:\.\d+)?|true|false)\s*$/m)?.[1],
                expected: content.match(/^\s*expected: (-?\d+(?:\.\d+)?|true|false)\s*$/m)?.[1],
              },
            }
          : {}),
      });
      if (engine === "bullmq") {
        const finalLine = content
          .split(/\r?\n/)
          .find((line) => /^# \{"nativeBullQualification":true,/.test(line));
        if (finalLine) {
          const final = JSON.parse(finalLine.slice(2));
          report.bullmqNative = {
            passed: final.passed,
            cleanupPassed: final.cleanupPassed,
            cases: final.cases,
            versions: final.versions,
            performance: final.performance,
            commandCost: final.commandCost,
          };
        }
      }
      save();
      assert.ok(Object.values(counts).every(Number.isSafeInteger));
      assert.ok(counts.tests > 0);
      assert.equal(counts.skipped, 0);
      assert.equal(counts.cancelled, 0);
      assert.equal(code, 0);
    } finally {
      closeSync(log);
    }
  }
  report.completed = true;
} catch (error) {
  report.failure = { code: String(error.code ?? error.name) };
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString();
  save();
  console.log(
    JSON.stringify({ completed: report.completed, checks: report.checks }),
  );
}
