import assert from "node:assert/strict";
import { test } from "node:test";
import { deniedReason, encodeDenials, maxAdmissionGroups } from "../src/trace-admission.js";

test("large partial exports retain each resource refusal within the gateway message limit", () => {
  for (const size of [0,1,2,3,12001,20000,maxAdmissionGroups]) {
    const codes = Array.from({length:size},(_,i)=>i%3);
    const encoded = encodeDenials(codes);
    assert.equal(encoded.length,Math.ceil(size/3));
    assert.match(encoded,/^[A-Za-z0-9_-]{0,64000}$/);
    assert(Buffer.byteLength(JSON.stringify({token:"0".repeat(64),proposed:{cutoff:Date.now(),denied:encoded}})) < 70000);
    for (let i=0;i<=size;i++)
      assert.equal(deniedReason(encoded,i),[undefined,"source_disabled","unknown_source"][codes[i]]);
  }
  const sparse:number[] = [];
  sparse[12000] = 2;
  assert.equal(deniedReason(encodeDenials(sparse),11999),undefined);
  assert.equal(deniedReason(encodeDenials(sparse),12000),"unknown_source");
});
