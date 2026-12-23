import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fixtureDirectory } from "./owned-directory.js";
import { writeQualificationReport } from "../scripts/qualification-report.mjs";

test("an oversized report cannot overwrite the previous complete checkpoint", (t) => {
  const allocation = fixtureDirectory("pulserill-atomic-report-");
  t.after(() => allocation.cleanup());
  const path = join(allocation.directory, "report.json");
  writeQualificationReport(path, {
    collectorRejections: { "/v1/ingest/traces/429/trace_quota": 1 },
  });
  const before = readFileSync(path, "utf8");
  assert.throws(
    () => writeQualificationReport(path, { body: "x".repeat(4 * 1024 ** 2) }),
    /compact evidence limit/,
  );
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(existsSync(path + ".pending"), false);
});

test(
  "hard termination after the pending write preserves earlier rejection evidence",
  { timeout: 5000 },
  async (t) => {
    const allocation = fixtureDirectory("pulserill-atomic-report-");
    let child: ReturnType<typeof spawn> | undefined;
    t.after(async () => {
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          const exit = once(child, "exit");
          child.kill("SIGKILL");
          await exit;
        }
      } finally {
        allocation.cleanup();
      }
    });
    const path = join(allocation.directory, "report.json");
    const initial = {
      collectorRejections: { "/v1/ingest/traces/429/trace_quota": 1 },
      checkpoint: 1,
    };
    writeQualificationReport(path, initial);
    const worker = join(allocation.directory, "writer.mjs");
    writeFileSync(
      worker,
      `import fs from 'node:fs';
    import {writeQualificationReport} from ${JSON.stringify(new URL("../scripts/qualification-report.mjs", import.meta.url).href)};
    fs.renameSync=()=>{process.send({pendingWritten:true});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);};
    writeQualificationReport(process.argv[2],{collectorRejections:{'/v1/ingest/traces/429/trace_quota':2},body:'x'.repeat(65536)});`,
    );
    child = spawn(process.execPath, [worker, path], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const [message] = await once(child, "message");
    assert.deepEqual(message, { pendingWritten: true });
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    await exit;
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), initial);
    assert.ok(existsSync(path + ".pending"));
  },
);
