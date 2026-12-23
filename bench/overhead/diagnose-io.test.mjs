import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./diagnose-io.mjs", import.meta.url));
const smoke = ["--variants", "none", "--rounds", "1", "--requests", "5", "--queries", "2", "--concurrency", "1"];
const unpinned = ["--service-core=", "--db-core=", "--driver-core="];
const run = (args, env = process.env) =>
  spawnSync(process.execPath, [script, ...smoke, ...args], { encoding: "utf8", env, timeout: 30000 });

test("a CPU that does not exist is refused by option name", () => {
  for (const name of ["service-core", "db-core", "driver-core"]) {
    const { status, stderr } = run([...unpinned.filter((option) => !option.startsWith(`--${name}`)), `--${name}`, "99999"]);
    assert.equal(status, 2, stderr);
    assert.match(stderr, new RegExp(`^--${name} 99999: not a list of CPUs`));
  }
});

test("without taskset it says so, and still runs unpinned", () => {
  const env = { ...process.env, PATH: "/nonexistent" };
  const pinned = run([], env);
  assert.equal(pinned.status, 2, pinned.stderr);
  assert.match(pinned.stderr, /^taskset \(util-linux\) is needed/);
  const { status, stdout, stderr } = run(unpinned, env);
  assert.equal(status, 0, stderr);
  assert.equal(JSON.parse(stdout).results[0].requestsPerRound, 5);
});
