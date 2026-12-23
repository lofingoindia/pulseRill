import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./fixture.js";

test("collector fixture releases allocation when configuration rejects setup", () => {
  const parent = mkdtempSync(join(tmpdir(), "pulserill-ownership-proof-"));
  const priorTemp = process.env.TEMP,
    priorTmp = process.env.TMP;
  process.env.TEMP = parent;
  process.env.TMP = parent;
  try {
    assert.throws(() => fixture({ HM_ACTOR_KEY: "short" }), /HM_ACTOR_KEY/);
    assert.deepEqual(readdirSync(parent), []);
  } finally {
    if (priorTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = priorTemp;
    if (priorTmp === undefined) delete process.env.TMP;
    else process.env.TMP = priorTmp;
    rmSync(parent, { recursive: true, force: true });
  }
});

test("collector fixture cannot redirect data writes to a caller directory", () => {
  const parent = mkdtempSync(join(tmpdir(), "pulserill-ownership-proof-"));
  const sentinel = join(parent, "valuable.txt");
  writeFileSync(sentinel, "caller-owned");
  let created: ReturnType<typeof fixture> | undefined;
  try {
    assert.throws(() => {
      created = fixture({ HM_DATA_DIR: parent });
    }, /HM_DATA_DIR|owned/i);
    assert.equal(readFileSync(sentinel, "utf8"), "caller-owned");
    assert.deepEqual(readdirSync(parent), ["valuable.txt"]);
  } finally {
    created?.destroy();
    rmSync(parent, { recursive: true, force: true });
  }
});
