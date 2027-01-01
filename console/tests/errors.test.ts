import { test } from "node:test";
import assert from "node:assert/strict";
import { plainError } from "../src/lib/errors.js";
import { ApiError } from "../src/api/client.js";

test("common load failures read as short plain text", () => {
  const timeout = new DOMException(
    "The operation was aborted due to timeout",
    "TimeoutError",
  );
  assert.equal(plainError(timeout).text, "The request timed out.");
  assert.match(plainError(timeout).detail ?? "", /aborted due to timeout/);
  assert.equal(
    plainError(new TypeError("Failed to fetch")).text,
    "Network problem. Check your connection.",
  );
  assert.equal(
    plainError(new ApiError(401, "session_expired")).text,
    "Your session ended. Sign in again.",
  );
  assert.equal(
    plainError(new ApiError(403, "scope_denied")).text,
    "You don't have access to this.",
  );
  assert.equal(
    plainError(new ApiError(503, "collector_unavailable")).text,
    "Couldn't reach the collector.",
  );
  assert.equal(
    plainError(new ApiError(502, "bad_gateway")).text,
    "Couldn't reach the collector.",
  );
  // It was reached: what is missing is ClickHouse, or a free place.
  assert.match(
    plainError(new ApiError(503, "clickhouse_unavailable")).text,
    /^ClickHouse is unavailable\./,
  );
  assert.match(
    plainError(new ApiError(503, "trace_busy")).text,
    /^Trace searches are busy\./,
  );
  const detail = plainError(new ApiError(502, "bad_gateway")).detail ?? "";
  assert.match(detail, /HTTP 502/);
  assert.match(detail, /bad_gateway/);
});

test("unknown errors never show raw internals as the main text", () => {
  const odd = plainError(new Error("x".repeat(200)));
  assert.equal(odd.text, "Something went wrong.");
  assert.equal(odd.detail, "x".repeat(200));
});

test("a sign-in refused by the collector's front says it is busy, not unreachable", () => {
  assert.equal(
    new ApiError(503, "auth_busy").message,
    "Sign-in is busy right now. Try again in a few seconds.",
  );
});
