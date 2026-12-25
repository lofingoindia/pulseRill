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

const webToken = "eyJhbGciOi.eyJzdWIiOi.S3CRETsig";
/** Random integers below a bound, the same ones in every run. */
function randomIntegers() {
  let state = 2463534242;
  return (below: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % below;
  };
}
/** Strings of 2 to 16 random `parts`, the same ones in every run. */
function* texts(parts: string[], count: number) {
  const random = randomIntegers();
  while (count--)
    yield Array.from({ length: 2 + random(15) }, () => parts[random(parts.length)]).join("");
}
test("URL credentials and web tokens are matched exactly as by the plain, slower patterns", () => {
  // Written as the grammar reads: a scheme, then the URL; a token's three parts.
  const url = /([a-z][a-z0-9+.-]*)(:\/\/[^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi;
  const token = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
  const userInfo = (part: string) => part.replace(/:\/\/[^\s/?#]*@/g, `://${redacted}@`);
  // "?" and "#" in a parameter start those of a further URL in it.
  const parameters = (part = "") =>
    part.replace(/([?#&]token=)[^&]*/g, `$1${redacted}`).split("&").map(userInfo).join("&");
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
        (_match, scheme, start, query, fragment) =>
          scheme + userInfo(start) + parameters(query) + parameters(fragment),
      ),
    );
  assert.ok(changed > 500, `${changed} URLs were redacted`);
  changed = 0;
  for (const text of texts(["eyJ", "eyJabcd", ".", ".abcd", "abcd", "a", "_", "-", " "], 20000))
    same(text, redactText(text), text.replace(token, redacted));
  assert.ok(changed > 500, `${changed} tokens were redacted`);
});

test("no secret in a recognized place survives, whatever else is in the text", () => {
  const random = randomIntegers();
  const pick = <T>(items: T[]) => items[random(items.length)];
  let secrets = 0;
  const secret = () => `S3CRET${secrets++}`;
  const url = (nested = false): string => {
    const parameter = () =>
      pick([
        () => `${pick(["token", "sig", "api_key", "X-Amz-Signature"])}=${secret()}`,
        () => `password=${secret()}@${secret()}`,
        // Sent as they are by some clients: a quote, a backslash, an "@".
        () => `${pick(["q", "page"])}=${pick(["1", "", '{app="web"}', '{"a":"b"}', "CORP\\ann", "é", "a@b"])}`,
        () => (nested ? "x=1" : `next=${url(true)}`),
      ])();
    return [
      pick(["https://", "redis://"]),
      pick(["", `u:${secret()}@`, `:${secret()}@${secret()}@`]),
      pick(["h", "h:6379/p"]),
      pick(["", `?${parameter()}`, `?${parameter()}&${parameter()}`]),
      pick(["", "", `#access_token=${secret()}`]),
    ].join("");
  };
  const text = () =>
    pick([
      () => url(),
      () => url() + pick([",", ";", "|", " "]) + url(),
      () => `Bearer ${secret()}x`,
      () => `run --password=${secret()} --token ${secret()}${pick([" -v", ""])}`,
      () => "words",
    ])();
  const value = (depth: number): unknown =>
    pick<() => unknown>([text, text, () => 5, () => null, () => [text(), text()], () => (depth ? object(depth - 1) : text())])();
  const object = (depth: number) =>
    Object.fromEntries(
      Array.from({ length: 1 + random(4) }, () =>
        random(3)
          ? [pick(["a", "url", "note"]), value(depth)]
          : [
              pick(["password", "authorization", "db_password"]),
              pick([
                `${secret()} ${secret()}`,
                url() + secret(),
                `a"b${secret()}`,
                [`[${secret()}"; `, 5, `${secret()} ${secret()}\\`],
                // Its members go by their own names.
                [{ note: "{", password: secret() }, [url()]],
              ]),
            ],
      ),
    );
  for (let index = 0; index < 20000; index++) {
    const json = random(3) > 0;
    const sent = json ? JSON.stringify(object(2)) : text();
    const stored = redactText(sent);
    assert.ok(!stored.includes("S3CRET"), `${sent}\n${stored}`);
    if (json) assert.doesNotThrow(() => JSON.parse(stored), `${sent}\n${stored}`);
  }
  assert.ok(secrets > 20000, `${secrets} secrets were made`);
});

test("the credentials of every URL in a run without whitespace are redacted", () => {
  for (const [text, expected] of [
    // The user info ends at the last "@", as URL parsers read it.
    ["redis://u:S3CR@ET@h1/0", `redis://${redacted}@h1/0`],
    // It ends with its parameter, too.
    [
      "https://h1?next=https://h2&user=e@f&password=S3CR@ET&page=2",
      `https://h1?next=https://h2&user=e@f&password=${redacted}&page=2`,
    ],
    // A quote or a backslash in a parameter does not end the URL.
    ['http://h1?q={app="x"}&token=S3CRET', `http://h1?q={app="x"}&token=${redacted}`],
    [
      JSON.stringify({ a: 'http://h1?user=A\\b&q="x"&token=S3CRET', b: "c" }),
      JSON.stringify({ a: `http://h1?user=A\\b&q="x"&token=${redacted}`, b: "c" }),
    ],
    // A list of strings is a value like any other.
    ['{"set-cookie":["a=S3CRET; Path=/","b"],"b":["c"]}', `{"set-cookie":"${redacted}","b":["c"]}`],
    ['{"a":[",",":"],"password":"S3CRET"}', `{"a":[",",":"],"password":"${redacted}"}`],
    ['["x",":[",{"cookie":["S3CRET"]}]', `["x",":[",{"cookie":"${redacted}"}]`],
    ['{"cookie":[{"name":"a"}],"b":1}', '{"cookie":[{"name":"a"}],"b":1}'],
    ['{"cookie":["a",["b"]],"b":1}', '{"cookie":["a",["b"]],"b":1}'],
    ['{\n  "cookie" : [\n    "S3CRET"\n  ]\n}', `{\n  "cookie" : "${redacted}"\n}`],
    // What looks like a list inside another one does not hide a list after it.
    ['{"x":["a"token":[1"],"token":["S3CRET"],"b":"{"}', `{"x":["a"token":[1"],"token":"${redacted}","b":"{"}`],
    ['"token":[1,"token":[ 1","password":["S3CRET"],"q{"', `"token":[1,"token":[ 1","password":"${redacted}","q{"`],
    // Not JSON, although it begins like it: the URL runs on.
    [
      '{"a":"http://h?q={"b":"c"}&token=S3CRET","d":"e"}',
      `{"a":"http://h?q={"b":"c"}&token=${redacted}`,
    ],
    // A string that ends in a backslash.
    ['{"a":"http://h?token=S3CRET\\\\","b":"c"}', `{"a":"http://h?token=${redacted}","b":"c"}`],
    // Members come first: the argument would take the quotes of the next one.
    [
      '{"cmd":"run --token S3CRET","password":"S3CRET S3CRET"}',
      `{"cmd":"run --token ${redacted}","password":"${redacted}"}`,
    ],
    // A URL whose last parameter is a credential does not take the quote.
    [
      '{"password":"https://h1?next=https://h2?token=S3CRET&code=S3CRET&sig=1","b":"c"}',
      `{"password":"${redacted}","b":"c"}`,
    ],
    ['{"a":"http://h1?token=S3CRET","b":"c"}', `{"a":"http://h1?token=${redacted}","b":"c"}`],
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
    // JSON in a JSON string: a credential runs on to the end of the string.
    [
      JSON.stringify({ note: '{"a":"http://h1?a=1","b":"http://h2?token=S3CRET","pin":"x"}', b: "c" }),
      JSON.stringify({ note: `{"a":"http://h1?a=1","b":"http://h2?token=${redacted}`, b: "c" }),
    ],
    ['{"a":"http://h1","b":"redis://h2","c":"e@f g"}', '{"a":"http://h1","b":"redis://h2","c":"e@f g"}'],
    ['{"url":"https://h","email":"e@f"}', '{"url":"https://h","email":"e@f"}'],
    // Not JSON: a quote is a character of the password.
    [`redis://u:S3"CR'ET@h1/0`, `redis://${redacted}@h1/0`],
  ]) {
    assert.equal(redactText(text), expected);
    // A long OTLP value is redacted like a short one, before the cut.
    const attributes = [{ key: "note", value: { stringValue: text + " ".repeat(5000) } }];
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
      (expected + " ".repeat(5000)).slice(0, 2048),
    );
  }
});

test("credentials are redacted in JSON whose end was cut off, too", () => {
  for (const [text, expected] of [
    // A string or list runs to the end.
    ['{"a":1,"password":"S3CRET S3CRET', `{"a":1,"password":"${redacted}"`],
    ['{"a":1,"cookie":["S3CRET; Path=/","S3CR ET', `{"a":1,"cookie":"${redacted}"`],
    // Nothing tells where a URL or an argument ends: what they take along must
    // not be the name or the scheme of a credential.
    [
      '{"cmd":"run --token S3CRET","password":"S3CRET S3CRET","b":"c',
      `{"cmd":"run --token ${redacted}`,
    ],
    [
      '{"a":"http://h?x=1","b":"http://h?token=S3CRET","c":"Bearer S3CRETS3CRET","d":"e',
      `{"a":"http://h?x=1","b":"http://h?token=${redacted} ${redacted}","d":"e`,
    ],
  ])
    assert.equal(redactText(text), expected);
  assert.equal(redactText("Token postgresql://u:S3CRET@h"), `Token postgresql://${redacted}@h`);
});

test("the query of a request is redacted like that of a URL", () => {
  const query = `next=https://h&user=e@f&q="x"&jwt=${webToken}&password=S3CR@ET&page=2`;
  const expected = `next=https://h&user=e@f&q="x"&jwt=${redacted}&password=${redacted}&page=2`;
  assert.equal(redactText(`http://h/p?${query}`), `http://h/p?${expected}`);
  const span = {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    name: "x",
    kind: "server",
    start: 1,
    durationMs: 1,
  };
  for (const attributes of [{ "url.query": query }, { "http.target": `/p?${query}` }])
    assert.equal(
      normalizeSpanV2(spanV2Schema.parse({ ...span, attributes })).attributes["url.query"],
      expected,
    );
  const attributes = { "url.path": `/p?${query}` };
  assert.deepEqual(normalizeSpanV2(spanV2Schema.parse({ ...span, attributes })).attributes, {
    "url.path": `/p?${expected}`,
  });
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
    member: '"a":"'.repeat(size / 5),
    quotes: '\\"'.repeat(size / 2),
    lists: '"a":[' + '"b" x":[ \\"c",'.repeat(size / 14),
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
  assert.equal(cost("a://" + "b@".repeat(size)).result, `a://${redacted}@`);
  const header = "eyJ" + "a".repeat(size);
  assert.equal(redactText(`${header} ${header}.payload.signature`), `${header} ${redacted}`);
});
