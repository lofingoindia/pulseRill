import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { harness } from "./harness.js";

test("Console harness refuses nonempty borrowed data without deleting it", async () => {
  const parent = mkdtempSync(join(tmpdir(), "pulserill-ownership-proof-"));
  const sentinel = join(parent, "valuable.txt");
  writeFileSync(sentinel, "caller-owned");
  let created: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    await assert.rejects(async () => {
      created = await harness(undefined, { directory: parent });
    }, /borrowed|owned|empty/i);
    assert.equal(readFileSync(sentinel, "utf8"), "caller-owned");
  } finally {
    // On the original implementation close resources without its destructive cleanup.
    await created?.close();
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Console harness cleans setup failures before returning a fixture", async () => {
  const parent = mkdtempSync(join(tmpdir(), "pulserill-ownership-proof-"));
  const priorTemp = process.env.TEMP,
    priorTmp = process.env.TMP;
  let app: FastifyInstance | undefined;
  process.env.TEMP = parent;
  process.env.TMP = parent;
  try {
    await assert.rejects(
      harness(undefined, {
        beforeMount: (candidate) => {
          app = candidate;
          throw new Error("controlled setup failure");
        },
      }),
      /controlled setup failure/,
    );
    assert.deepEqual(
      readdirSync(parent),
      [],
      "setup failure must release its owned directory",
    );
  } finally {
    await app?.close();
    if (priorTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = priorTemp;
    if (priorTmp === undefined) delete process.env.TMP;
    else process.env.TMP = priorTmp;
    if (existsSync(parent)) rmSync(parent, { recursive: true, force: true });
  }
});

test("Console harness cleanup preserves empty borrowed directory ownership", async () => {
  const parent = mkdtempSync(join(tmpdir(), "pulserill-ownership-proof-"));
  let created: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    created = await harness(undefined, { directory: parent });
    await created.cleanup();
    assert.equal(
      existsSync(parent),
      true,
      "the caller owns the borrowed directory",
    );
    await created.cleanup();
  } finally {
    await created?.close();
    rmSync(parent, { recursive: true, force: true });
  }
});
