import assert from "node:assert/strict";
import fs from "node:fs";

// Callers admit the destination through qualificationReport() or an owned fixture.
// A killed writer must leave the preceding complete checkpoint readable.
export function writeQualificationReport(path, report) {
  const content = JSON.stringify(report);
  assert.ok(
    Buffer.byteLength(content) <= 4 * 1024 ** 2,
    "Qualification report exceeds the compact evidence limit",
  );
  const pending = path + ".pending";
  fs.writeFileSync(pending, content, { mode: 0o600 });
  fs.renameSync(pending, path);
}
