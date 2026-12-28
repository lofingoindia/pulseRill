// Run via scripts/run-qualification.sh on a disposable Linux Docker host.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { qualificationDirectory, qualificationReport } from "./qualification-directory.mjs";

const { PULSERILL_QA_DISPOSABLE, PULSERILL_QA_OLD_IMAGE, PULSERILL_QA_NEW_IMAGE } = process.env;
if (PULSERILL_QA_DISPOSABLE !== "1" || !PULSERILL_QA_OLD_IMAGE || !PULSERILL_QA_NEW_IMAGE ||
    PULSERILL_QA_OLD_IMAGE === PULSERILL_QA_NEW_IMAGE) throw Error("Use two distinct local images on a disposable host");
const dir = qualificationDirectory("upgrade");
const log = join(dir, "checks.log");
const { status } = spawnSync("bash", ["scripts/qualify-clickhouse-upgrade.sh"], {
  env: { ...process.env, RESULTS: log, TMPDIR: dir },
  stdio: ["ignore", "ignore", "inherit"],
});
const checks = readFileSync(log, "utf8").split("\n").filter(line => /^[0-9]{2}:[0-9]{2}:[0-9]{2} (PASS|FAIL) /.test(line));
const completed = status === 0 && checks.length > 0 && !checks.some(line => line.includes(" FAIL "));
writeFileSync(qualificationReport(), JSON.stringify({ completed, checks }, null, 2));
if (!completed) process.exitCode = 1;
