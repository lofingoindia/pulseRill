import test from "node:test";
import assert from "node:assert/strict";
import { decodeOtlpSpan } from "../src/otlp-decode.js";
import {
  normalizeSpanV2,
  redacted,
  redactText,
  redactUrls,
  spanV2Schema,
} from "../src/protocol.js";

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
    part.slice(0, 1) +
    part
      .slice(1)
      .replace(/(^|&)(token=)[^&]*/g, `$1$2${redacted}`)
      // A further URL in this one.
      .replace(/([?#]token=)[^&?#]+/g, `$1${redacted}`);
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
      text
        .replace(
          url,
          (_match, scheme, user, rest, query, fragment) =>
            `${scheme}${user ? redacted + "@" : ""}${rest}${parameters(query)}${parameters(fragment)}`,
        )
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi, `$1${redacted}@`),
    );
  assert.ok(changed > 500, `${changed} URLs were redacted`);
  changed = 0;
  for (const text of texts(["eyJ", "eyJabcd", ".", ".abcd", "abcd", "a", "_", "-", " "], 20000))
    same(text, redactText(text), text.replace(token, redacted));
  assert.ok(changed > 500, `${changed} tokens were redacted`);
});

test("the credentials of every URL in a run without whitespace are redacted", () => {
  for (const [text, expected] of [
    ["redis://u:S3CRET@h1,redis://u:S3CRET@h2", `redis://${redacted}@h1,redis://${redacted}@h2`],
    ["http://h1?a=1,http://h2?token=S3CRET", `http://h1?a=1,http://h2?token=${redacted}`],
    ["http://h1?=http://h2?token=S3CRET&a=1", `http://h1?=http://h2?token=${redacted}&a=1`],
    [
      "http://h1?next=http://u:S3CRET@h2?token=S3CRET&a=1#x=http://h3#token=S3CRET",
      `http://h1?next=http://${redacted}@h2?token=${redacted}&a=1#x=http://h3#token=${redacted}`,
    ],
    // Compact JSON: only the credentials go, whatever the next members are.
    [
      '{"password":"redis://h1?x","b":"redis://u:S3CRET@h2?a=1","c":"http://h3?token=S3CRET","d":"e@f g"}',
      `{"password":"${redacted}","b":"redis://${redacted}@h2?a=1","c":"http://h3?token=${redacted}","d":"e@f g"}`,
    ],
    // JSON in a JSON string: an escaped quote after a credential stays whole.
    [
      JSON.stringify({ note: '{"a":"http://h1?a=1","b":"http://h2?token=S3CRET","pin":"x"}' }),
      JSON.stringify({ note: `{"a":"http://h1?a=1","b":"http://h2?token=${redacted}","pin":"x"}` }),
    ],
    [
      JSON.stringify({ secret: '{"a":"http://h1?a=1","b":"http://h2?token=S3CRET","pin":"S3CRET"}' }),
      `{"secret":"${redacted}"}`,
    ],
    ['{"a":"http://h1","b":"redis://h2","c":"e@f g"}', '{"a":"http://h1","b":"redis://h2","c":"e@f g"}'],
  ]) {
    assert.equal(redactText(text), expected);
    // A long OTLP value is redacted like a short one, before the cut.
    const attributes = [{ key: "note", value: { stringValue: text + " tail".repeat(1000) } }];
    const span = decodeOtlpSpan("json", {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      name: "x",
      kind: 2,
      startTimeUnixNano: "1000000",
      endTimeUnixNano: "2000000",
      attributes,
    });
    assert.equal(
      normalizeSpanV2(spanV2Schema.parse(span)).attributes.note,
      (expected + " tail".repeat(1000)).slice(0, 2048),
    );
  }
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

test("the value of a credential-named name=value in a span or event name is redacted, on both ingest paths", () => {
  const ids = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
  const stored = (name: string) => {
    const event = { name: name.slice(0, 256), time: 1 };
    const native = { ...ids, name: name.slice(0, 512), kind: "server", start: 1, durationMs: 1, events: [event] };
    const otlp = { ...ids, name, kind: 2, startTimeUnixNano: "1000000", endTimeUnixNano: "2000000" };
    const events = [{ name, timeUnixNano: "1000000" }];
    const names = [native, decodeOtlpSpan("json", { ...otlp, events })].map((span) => {
      const { name, events } = normalizeSpanV2(spanV2Schema.parse(span));
      return [name, events[0].name];
    });
    assert.deepEqual(names[0], names[1]);
    return names[0];
  };
  for (const [name, expected] of [
    ["password=hunter2", `password=${redacted}`],
    ["login user=ann&db_password=hunter2&x=1", `login user=ann&db_password=${redacted}&x=1`],
    ["Server=db;Password=hunter2;", `Server=db;Password=${redacted};`],
    ["GET /reset?token=abc HTTP/1.1", `GET /reset?token=${redacted} HTTP/1.1`],
    ["tokens=3 sort=token page=2", "tokens=3 sort=token page=2"],
    ["reset password", "reset password"],
  ])
    assert.deepEqual(stored(name), [expected, expected]);
  const [name] = stored(`${"x ".repeat(245)}password=hunter2${"s".repeat(3000)}`);
  assert.equal(name, `${"x ".repeat(245)}password=${redacted}`);
  // Only names: elsewhere such text can be code.
  const { attributes } = normalizeSpanV2(
    spanV2Schema.parse({
      ...ids,
      name: "x",
      kind: "client",
      start: 1,
      durationMs: 1,
      attributes: { "db.query.text": "SELECT 1 WHERE token=?" },
    }),
  );
  assert.equal(attributes["db.query.text"], "SELECT 1 WHERE token=?");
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
    urls: "a://b:c".repeat(size / 7),
    parameters: "a://?" + "?token".repeat(size / 6) + "x=y",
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
