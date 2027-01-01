import { test } from "node:test";
import assert from "node:assert/strict";
import { OperationNames, type ClaimOperations } from "../src/trace-operations.js";
import type { TraceRow } from "../src/trace-row.js";

function request(operation: string, service = "api", request_outcome = "success") {
  return { app: "a", environment: "e", service, name: operation, operation, request_outcome } as TraceRow;
}

test("two gateways and a restart share one operation budget per source", async () => {
  const names = new Map<string, Set<string>>();
  let calls = 0;
  const claim: ClaimOperations = async input => {
    calls++;
    assert.deepEqual(Object.keys(input).sort(), ["app","environment","hashes","service"]);
    const known = names.get(input.service) ?? new Set<string>();
    for (const hash of input.hashes) {
      assert.match(hash, /^[a-f0-9]{64}$/);
      if (known.size < 1000) known.add(hash);
    }
    names.set(input.service, known);
    return [...known];
  };
  const first = new OperationNames(claim);
  const second = new OperationNames(claim);
  await first.apply(Array.from({ length: 999 }, (_, i) => request("op" + i)));
  const rows = [request("new"), request("excess"), request("excess", "worker")];
  await second.apply(rows);
  assert.deepEqual(rows.map(r => r.operation), ["new", "(other)", "excess"]);
  assert.equal(rows[1].name, "excess");
  const cold = new OperationNames(claim);
  const after = [request("excess"), request("new"), request("op1")];
  await cold.apply(after);
  assert.deepEqual(after.map(r => r.operation), ["(other)", "new", "op1"]);
  await first.apply([request("op1")]);
  await cold.apply([request("third")]);
  assert.equal(calls, 4);
});

test("known operations survive an outage and only OTLP request aggregates use the fallback", async () => {
  let calls = 0;
  const registry = new OperationNames(async ({hashes}) => {
    if (++calls > 1) throw Error("offline");
    return hashes;
  });
  await registry.apply([request("sdk", "api", "")]);
  assert.equal(calls, 0);
  await registry.apply([request("known")]);
  const rows = [request("unknown"), request("known"), request("sdk", "api", "")];
  await registry.apply(rows);
  assert.deepEqual(rows.map(r => r.operation), ["(other)", "known", "sdk"]);
  assert.equal(rows[0].name, "unknown");
  registry.prune(new Set());
  const again = request("known");
  await registry.apply([again]);
  assert.equal(again.operation, "(other)");
  assert.equal(calls, 2);
});
