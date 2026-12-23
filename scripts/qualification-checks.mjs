import assert from "node:assert/strict";

// A failed final assertion must not discard independent history/recovery checks.
// Only bounded names and scalar error evidence cross the private report boundary.
export async function collectQualificationChecks(checks, onResult = () => {}) {
  assert.ok(Array.isArray(checks) && checks.length > 0 && checks.length <= 32);
  const names = new Set();
  for (const check of checks) {
    assert.ok(/^[a-z][a-z0-9_.-]{0,79}$/.test(check.name));
    assert.ok(!names.has(check.name), "Duplicate qualification check");
    assert.equal(typeof check.run, "function");
    names.add(check.name);
  }
  const results = [];
  for (const { name, run } of checks) {
    let result;
    try {
      await run();
      result = { name, passed: true };
    } catch (error) {
      const code = String(error?.code ?? error?.name ?? "Error");
      result = {
        name,
        passed: false,
        failure: {
          code: /^[A-Za-z_0-9]{1,64}$/.test(code) ? code : "Error",
          ...(Number.isFinite(error?.actual) ||
          typeof error?.actual === "boolean"
            ? { actual: error.actual }
            : {}),
          ...(Number.isFinite(error?.expected) ||
          typeof error?.expected === "boolean"
            ? { expected: error.expected }
            : {}),
        },
      };
    }
    results.push(result);
    // Evidence-write failure is fatal; it must not be relabelled as check success.
    await onResult(result);
  }
  return results;
}
