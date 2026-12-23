import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./owned-directory.js";

// Each sample is written with a "~" in it, so this file passes the check itself.
const plain = (sample: string) => sample.replaceAll("~", "");

test("the hygiene check reports each planted private or Windows-only line and nothing else", () => {
  const { directory, cleanup } = fixtureDirectory("pulserill-hygiene-");
  try {
    mkdirSync(join(directory, "scripts"));
    for (const file of ["check-hygiene.sh", "hygiene-allowlist.txt"])
      copyFileSync(join("scripts", file), join(directory, "scripts", file));
    const git = (...args: string[]) =>
      assert.equal(spawnSync("git", args, { cwd: directory }).status, 0, `git ${args.join(" ")}`);
    git("init", "--quiet");
    const check = (lines: string[]) => {
      writeFileSync(join(directory, "sample.md"), lines.map(plain).join("\n") + "\n");
      git("add", "sample.md");
      const { status, stdout } = spawnSync("bash", ["scripts/check-hygiene.sh"], { cwd: directory, encoding: "utf8" });
      const reported = new Set([...stdout.matchAll(/^sample\.md:(\d+): /gm)].map((match) => Number(match[1])));
      return { status, reported: [...reported].sort((a, b) => a - b) };
    };

    const planted = [
      "cmd~.exe /c build",
      "run: cmd~ /C build",
      "pw~sh -File x.ps1",
      "exec pw~sh",
      "power~shell -NoProfile",
      "power~shell.exe",
      "cd C:~\\",
      "C:~\\1x",
      '"D:~\\\\path"',
      "D:~\\path",
      "E:~/work",
      "C:~\\Us~ers\\someone",
      "```power~shell",
      "Set-~Location x",
      "$en~v:PATH",
      "npm~.cmd test",
      "health-~monitor",
      "/Us~ers/someone",
      "/ho~me/someone/",
      "someone~@company.dev",
      "Lofin~go",
      "https://github.com/lofin~goindia/pulseRill-private",
      "https://github.com/lofin~goindia/other",
      "https://github.com/lofin~goindia/pulseRill by Lofin~go",
    ];
    const bad = check(planted);
    assert.equal(bad.status, 1);
    assert.deepEqual(
      planted.filter((_, index) => !bad.reported.includes(index + 1)),
      [],
      "planted lines the check missed",
    );

    const fine = check([
      "git clone https://github.com/lofin~goindia/pulseRill.git",
      "See https://github.com/lofin~goindia/pulseRill.",
      "[issues](https://github.com/lofin~goindia/pulseRill/issues)",
      "https://collector.example/v1/traces and http://127.0.0.1:4187",
      "someone@example.com",
      'log("name:\\n")',
    ]);
    assert.deepEqual(fine, { status: 0, reported: [] });
  } finally {
    cleanup();
  }
});
