// Unit tests of the quick check. Needs a built SDK. Run: npm run test:bench
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compare } from "./abba.mjs";

const script = fileURLToPath(new URL("abba.mjs", import.meta.url));

test("a difference counts only beyond what the A/A case shows of itself, in either direction", () => {
  const aa = { lower: -0.06, upper: 0.02 };
  assert.equal(compare({ lower: 0.07, upper: 0.3 }, aa), "slower");
  assert.equal(compare({ lower: 0.05, upper: 0.3 }, aa), "no difference seen");
  assert.equal(compare({ lower: -0.3, upper: -0.07 }, aa), "faster");
  assert.equal(compare({ lower: -0.3, upper: -0.05 }, aa), "no difference seen");
  assert.equal(compare({ lower: -0.2, upper: 0.2 }, aa), "no difference seen");
});

test("a build that costs more than the one it is compared with is reported and fails", () => {
  const cheap = mkdtempSync(join(tmpdir(), "pulserill-abba-"));
  try {
    writeFileSync(join(cheap, "package.json"), '{"type":"module"}');
    writeFileSync(
      join(cheap, "index.js"),
      `const done = () => {};
export class MonitorClient {
  beginOperation() { return done; }
  request(_route, handler) { return handler; }
  async flush() {}
}
`,
    );
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [script, "--against", cheap, "--case", "labels", "--runs", "4", "--blocks", "30"],
      { encoding: "utf8" },
    );
    assert.match(stdout, /^labels A\/A +-?\d/m, stderr);
    assert.match(stdout, /^labels +\d.* slower$/m);
    assert.equal(status, 1, stderr);
  } finally {
    rmSync(cheap, { recursive: true, force: true });
  }
});

test("bad options are refused before anything is measured", () => {
  for (const args of [["--case", "nope"], ["--runs", "1"], ["--blocks", "x"]])
    assert.equal(spawnSync(process.execPath, [script, ...args]).status, 1);
});
