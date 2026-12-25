import test from "node:test";
import assert from "node:assert/strict";
import { redacted, redactText, redactUrls } from "../src/protocol.js";

/** Strings of 2 to 16 random `parts`, the same ones in every run. */
function* texts(parts: string[], count: number) {
  let state = 2463534242;
  const random = (below: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % below;
  };
  while (count--)
    yield Array.from({ length: 2 + random(15) }, () => parts[random(parts.length)]).join("");
}
test("URL credentials and web tokens are matched exactly as by the plain, slower patterns", () => {
  // Written as the grammar reads: a scheme, then the URL; a token's three parts.
  const url = /([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]*@)?([^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi;
  const token = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
  const parameters = (part = "") =>
    part.slice(0, 1) + part.slice(1).replace(/(^|&)(token=)[^&]*/g, `$1$2${redacted}`);
  let changed = 0;
  const same = (text: string, actual: string, expected: string) => {
    assert.equal(actual, expected, JSON.stringify(text));
    if (actual !== text) changed++;
  };
  for (const text of texts(
    ["://", "://", "a", "Http", "1", "+", ":", "@", "/", "?", "#", " ", "u:p@", "token=x", "&"],
    20000,
  ))
    same(
      text,
      redactUrls(text),
      text.replace(
        url,
        (_match, scheme, user, rest, query, fragment) =>
          `${scheme}${user ? redacted + "@" : ""}${rest}${parameters(query)}${parameters(fragment)}`,
      ),
    );
  assert.ok(changed > 500, `${changed} URLs were redacted`);
  changed = 0;
  for (const text of texts(["eyJ", "eyJabcd", ".", ".abcd", "abcd", "a", "_", "-", " "], 20000))
    same(text, redactText(text), text.replace(token, redacted));
  assert.ok(changed > 500, `${changed} tokens were redacted`);
});

test("the names of query parameters are compared decoded, also next to malformed escapes", () => {
  const decoded = (name: string) => {
    try {
      return decodeURIComponent(name);
    } catch {
      return name;
    }
  };
  let changed = 0;
  for (const query of texts(
    ["token", "to%6Ben", "%74oken", "%54", "oken", "%", "%6", "%zz", "%ff", "%C3%A9", "%25", "=", "=", "x", "&", "&"],
    20000,
  )) {
    const expected = query
      .split("&")
      .map((pair) => {
        const [name, ...value] = pair.split("=");
        return value.length && decoded(name).toLowerCase() === "token" ? `${name}=${redacted}` : pair;
      })
      .join("&");
    assert.equal(redactUrls(`http://h?${query}`), `http://h?${expected}`);
    if (expected !== query) changed++;
  }
  assert.ok(changed > 500, `${changed} queries were redacted`);
});

test("redaction takes time in proportion to the text, whatever it contains", () => {
  const size = 131072;
  const cost = (text: string) => {
    // CPU time: a busy machine does not slow it down.
    const start = process.cpuUsage();
    const result = redactText(text);
    const { user, system } = process.cpuUsage(start);
    return { result, ms: (user + system) / 1000 };
  };
  // Runs that match the start of a pattern everywhere and its end nowhere.
  for (const [name, text] of Object.entries({
    scheme: "a".repeat(size) + " ://",
    token: "-eyJaaaa".repeat(size / 8),
    argument: `--${"a_".repeat(8000)}b=x `.repeat(32),
  })) {
    const { result, ms } = cost(text);
    assert.equal(result, text);
    assert.ok(ms < 1000, `${name}: ${ms} ms of CPU for ${text.length} characters`);
  }
  // A long run hides nothing behind it.
  assert.equal(
    redactText(`--${"a_".repeat(size)}password=hunter2 ${"a".repeat(size)}://user:pw@host`),
    `--${"a_".repeat(size)}password=${redacted} ${"a".repeat(size)}://${redacted}@host`,
  );
  const header = "eyJ" + "a".repeat(size);
  assert.equal(redactText(`${header} ${header}.payload.signature`), `${header} ${redacted}`);
});
