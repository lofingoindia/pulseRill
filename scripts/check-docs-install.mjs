// Runs every SDK install command written in the docs against a freshly packed
// SDK, so a command that only works on the author's machine (or 404s on the
// registry) fails here instead of for a reader. Also checks that the docs name
// this release's tag and image, which exist only for the version in package.json.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npm =
  process.env.npm_execpath ||
  join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
const version = JSON.parse(readFileSync(join(root, "sdk/package.json"), "utf8")).version;
const tarball = `pulserill-sdk-${version}.tgz`;

const run = (args, cwd) => {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 4194304,
  });
  if (result.error || result.status !== 0)
    throw Error(`${args.slice(1).join(" ")} failed in ${cwd}:\n${result.stderr || result.stdout}`);
  return result.stdout;
};

// Sources a reader copies install commands from: Markdown (tracked, or new and
// not ignored, so a new guide is checked before its first commit) and the
// Console's onboarding snippet.
const listed = spawnSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "*.md", "console/src/features/integrations/snippets.ts"],
  { cwd: root, encoding: "utf8" },
);
// Guides whose whole point is installing the SDK: each must keep at least one
// SDK install command, so a rewrite that drops or rewords it (for example to a
// form this check does not recognise) fails here instead of going unchecked.
const required = ["docs/quickstart.md", "docs/typescript-sdk.md"];
if (listed.status !== 0) throw Error("git ls-files failed");
const files = [...new Set(listed.stdout.split("\n").filter(Boolean))];

const commands = [];
for (const file of files) {
  readFileSync(join(root, file), "utf8")
    .split("\n")
    .forEach((line, index) => {
      for (const match of line.matchAll(/npm (?:install|i) ([^`\n\\]*)/g)) {
        const tokens = match[1].split("#")[0].trim().split(/\s+/).filter(Boolean);
        const packages = tokens.filter((token) => !token.startsWith("-"));
        if (!packages.some((token) => /pulserill-sdk|@pulserill\/sdk/.test(token))) continue;
        commands.push({ where: `${file}:${index + 1}`, tokens });
      }
    });
}

const problems = [];
for (const { where, tokens } of commands)
  for (const token of tokens) {
    if (token.startsWith("-")) continue;
    if (!/pulserill-sdk|@pulserill\/sdk/.test(token))
      problems.push(`${where}: installs ${token} beside the SDK; keep SDK install lines SDK-only`);
    else if (!/^(\/|\.\.?\/|~\/)/.test(token))
      problems.push(`${where}: ${token} is not a path, so npm looks it up on the registry (404)`);
    else if (!/\/pulserill-sdk-(<version>|\d+\.\d+\.\d+)\.tgz$/.test(token))
      problems.push(`${where}: ${token} is not a pulserill-sdk-<version>.tgz archive`);
    else if (!token.endsWith("/pulserill-sdk-<version>.tgz") && !token.endsWith(`/${tarball}`))
      problems.push(`${where}: ${token} names an old SDK version; current is ${version} (or write <version>)`);
  }
const release = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
for (const file of [...files.filter((name) => /^(README\.md|(docs|deploy)\/.*)$/.test(name)), "deploy/.env.example"])
  readFileSync(join(root, file), "utf8")
    .split("\n")
    .forEach((line, index) => {
      for (const [named, found] of line.matchAll(/(?:--branch v|pulserill[:-])(\d+\.\d+\.\d+)/g))
        if (found !== release)
          problems.push(`${file}:${index + 1}: ${named} is not the current release ${release} (or write <version>)`);
    });
if (!commands.length) problems.push("no SDK install command found in the docs");
for (const file of required)
  if (!commands.some(({ where }) => where.startsWith(`${file}:`)))
    problems.push(`${file}: no SDK install command (npm install /path/to/pulserill-sdk-<version>.tgz) found`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}

// Build and pack exactly as the docs say, then run each command in an empty
// project, with the doc's own flags and its placeholder path pointing at the
// packed archive, and import the installed package. The path's form and the
// archive name are checked above, since the placeholder itself is replaced.
const directory = mkdtempSync(join(tmpdir(), "pulserill-docs-install-"));
try {
  run([join(root, "scripts/build-monitor-sdk.mjs")], root);
  const packed = JSON.parse(run([npm, "pack", "./sdk", "--json", "--pack-destination", directory], root))[0];
  if (packed.filename !== tarball)
    throw Error(`npm pack ./sdk wrote ${packed.filename}; the docs promise ${tarball}`);
  for (const [index, { where, tokens }] of commands.entries()) {
    const consumer = join(directory, `consumer-${index}`);
    mkdirSync(consumer);
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
    const args = tokens.map((token) => (token.startsWith("-") ? token : join(directory, tarball)));
    try {
      run(
        [npm, "install", ...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(directory, "npm-cache")],
        consumer,
      );
      run(["--input-type=module", "-e", 'const { MonitorClient } = await import("@pulserill/sdk"); if (typeof MonitorClient !== "function") process.exit(1);'], consumer);
    } catch (error) {
      throw Error(`${where}: ${error.message}`);
    }
  }
  console.log(`Docs install check passed: ${commands.length} SDK install commands ran against ${tarball}.`);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
