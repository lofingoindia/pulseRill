import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attributeEntries,
  formatAttribute,
  groupAttributes,
  groupOf,
  isLongValue,
  isSecretKey,
  maskAttribute,
  maskUrl,
  redactAttributes,
  secretMask,
} from "../src/lib/attributes.js";

test("attribute keys group by semantic-convention prefix", () => {
  assert.equal(groupOf("http.request.method"), "http");
  assert.equal(groupOf("url.path"), "http");
  assert.equal(groupOf("user_agent.original"), "http");
  // Connection details are not HTTP-specific.
  assert.equal(groupOf("server.address"), "connection");
  assert.equal(groupOf("client.address"), "connection");
  assert.equal(groupOf("network.peer.port"), "connection");
  assert.equal(groupOf("db.system.name"), "database");
  assert.equal(groupOf("messaging.destination.name"), "messaging");
  assert.equal(groupOf("pulserill.boundary"), "pulserill");
  assert.equal(groupOf("feature.flag"), "other");
  // A prefix match needs the dot: "dbx" is not a database key.
  assert.equal(groupOf("dbx.thing"), "other");
  assert.equal(groupOf("http"), "other");
});

test("values format as copyable text", () => {
  assert.equal(formatAttribute("GET"), "GET");
  assert.equal(formatAttribute(""), "");
  assert.equal(formatAttribute(200), "200");
  assert.equal(formatAttribute(0.25), "0.25");
  assert.equal(formatAttribute(8080), "8080");
  assert.equal(formatAttribute(true), "true");
  assert.equal(formatAttribute(false), "false");
  assert.equal(formatAttribute(["a", "b"]), "[a, b]");
  assert.equal(formatAttribute([1, 2]), "[1, 2]");
  assert.equal(formatAttribute([true]), "[true]");
  assert.equal(formatAttribute([]), "[]");
});

test("groups come in a fixed order, sorted, and skip empty groups", () => {
  const groups = groupAttributes({
    "z.custom": 1,
    "http.route": "/c/:id",
    "pulserill.boundary": "public",
    "http.request.method": "GET",
    "url.scheme": "https",
  });
  assert.deepEqual(
    groups.map((group) => [group.group, group.label]),
    [
      ["http", "HTTP"],
      ["pulserill", "PulseRill"],
      ["other", "Other"],
    ],
  );
  assert.deepEqual(
    groups[0].entries.map((entry) => entry.key),
    ["http.request.method", "http.route", "url.scheme"],
  );
  assert.deepEqual(groups[2].entries, [{ key: "z.custom", value: "1" }]);
});

test("empty or missing attributes give no groups", () => {
  assert.deepEqual(groupAttributes({}), []);
  assert.deepEqual(groupAttributes(), []);
  assert.deepEqual(attributeEntries(undefined), []);
});

test("secret-looking keys are recognised by their last segments", () => {
  for (const key of [
    "authorization",
    "http.request.header.authorization",
    "http.request.header.proxy-authorization",
    "HTTP.Request.Header.Authorization",
    "http.request.header.cookie",
    "http.response.header.set-cookie",
    "password",
    "db.password",
    "user_passwd",
    "smtp.pwd",
    "client_secret",
    "app.secret",
    "token",
    "access_token",
    "refresh-token",
    "id.token",
    "bearerToken",
    "auth_token",
    "http.request.header.x-amz-security-token",
    "api_key",
    "apiKey",
    "x-api-key",
    "http.request.header.x-api-key",
    "service.apikey",
    "private_key",
    "tls.privateKey",
    "credential",
    "aws.credentials",
    "sessionid",
    "session_id",
    "webhook.signature",
    "aws_secret_access_key",
    "db.connection_string",
    "db.connectionString",
    "ConnectionString",
    "sql.dsn",
    "sentry.DSN",
    "storage.accountKey",
    "azure.account_key",
    "signing_key",
    "app.encryption_key",
    "hmac_key",
    "kms.master_key",
    "jwt",
    "auth.jwt",
    "github_pat",
    "db.pass",
    "params[password]",
    "headers[Authorization]",
    "form[api_key]",
    // Headers and RPC metadata whose name ends in "key", and Honeycomb's.
    "http.request.header.x-auth-key",
    "http.request.header.x-functions-key",
    "http.request.header.ocp-apim-subscription-key",
    "http.request.header.x-rapidapi-key",
    "http.response.header.x-apikey",
    "http.request.header.x-honeycomb-team",
    "rpc.grpc.request.metadata.x-auth-key",
    "rpc.connect_rpc.request.metadata.x-honeycomb-team",
    // Environment variables named for a key, secret, token or password.
    "env.STRIPE_KEY",
    "process.env.SIGNING_SECRET",
    "process.env.GH_TOKEN",
    "env.DB_PASSWORD",
    "app.jsessionid",
  ])
    assert.equal(isSecretKey(key), true, key);
});

test("ordinary keys are not secrets", () => {
  for (const key of [
    "http.request.header.content-type",
    "http.request.method",
    "user.id",
    "enduser.id",
    "db.statement",
    "db.query.text",
    "url.full",
    "token_count",
    "llm.token_count.prompt",
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.output_tokens",
    "password_length",
    "secret.name",
    "cache.key",
    "messaging.kafka.message.key",
    "token.type",
    "tokenizer",
    "cookie.count",
    "authorization.scheme",
    // OpenTelemetry's session correlation id, and an environment's working
    // directory (PWD); other "pwd" keys stay masked as passwords.
    "session.id",
    "app.session.id",
    "browser.session.id",
    "process.env.pwd",
    "process.env.PWD",
    "params[page]",
    // Header names ending in "key" that hold no secret, and plain headers.
    "http.request.header.idempotency-key",
    "http.request.header.sec-websocket-key",
    "http.request.header.x-request-id",
    "rpc.grpc.request.metadata.x-request-id",
    // Other environment variables, and "key" outside headers and env.
    "env.DATABASE_HOST",
    "process.env.NODE_ENV",
    "app.env.region",
    "",
  ])
    assert.equal(isSecretKey(key), false, key);
});

test("secret values mask whole, at a fixed width", () => {
  assert.equal(
    maskAttribute("http.request.header.authorization", "Bearer abc"),
    secretMask,
  );
  assert.equal(maskAttribute("api_key", "x".repeat(400)), secretMask);
  assert.equal(
    maskAttribute("http.request.header.cookie", ["a=1", "b=2"]),
    secretMask,
  );
  assert.equal(maskAttribute("password", 1234), secretMask);
  // A number under a "token" key is a counter, not a secret.
  assert.equal(maskAttribute("llm.usage.token", 512), undefined);
  // A boolean is never a secret, and "true" or "false" under a "pass" key is
  // a test result; other values under such keys stay masked.
  assert.equal(maskAttribute("test.case.result.pass", true), undefined);
  assert.equal(maskAttribute("test.case.result.pass", "false"), undefined);
  assert.equal(maskAttribute("db.pass", "hunter2"), secretMask);
  assert.equal(maskAttribute("app.secret", false), undefined);
  assert.equal(maskAttribute("app.session.id", "4bf92f35"), undefined);
  assert.equal(
    maskAttribute("http.request.header.x-functions-key", ["fk"]),
    secretMask,
  );
  assert.equal(maskAttribute("env.STRIPE_KEY", "sk_test_1"), secretMask);
  // Empty values have nothing to hide.
  assert.equal(maskAttribute("password", ""), undefined);
  assert.equal(maskAttribute("http.request.method", "GET"), undefined);
  // db.statement can carry a secret, but its key doesn't say so: shown as sent.
  assert.equal(maskAttribute("db.statement", "SELECT 'hunter2'"), undefined);
});

test("URLs keep their shape with only the secret parts masked", () => {
  const m = secretMask;
  assert.equal(
    maskUrl("https://shop.test/c/42?token=abc123&page=2"),
    `https://shop.test/c/42?token=${m}&page=2`,
  );
  assert.equal(
    maskUrl("https://u:hunter2@db.test:5432/x?a=1"),
    `https://u:${m}@db.test:5432/x?a=1`,
  );
  // A userinfo without a password is masked whole when it reads as a token,
  // and shown when it reads as a user name.
  assert.equal(
    maskUrl("https://ghp_abc@git.test/o/r"),
    `https://${m}@git.test/o/r`,
  );
  assert.equal(
    maskUrl(`https://${"a1B2".repeat(5)}@git.test/o/r`),
    `https://${m}@git.test/o/r`,
  );
  assert.equal(
    maskUrl("postgres://app_user@db.test/app"),
    "postgres://app_user@db.test/app",
  );
  assert.equal(
    maskAttribute("db.connection.url", "postgres://user@db.test/app"),
    undefined,
  );
  // Nested schemes (JDBC) are URLs too.
  assert.equal(
    maskAttribute(
      "spring.datasource.url",
      "jdbc:postgresql://db.test:5432/app?user=app&password=pw",
    ),
    `jdbc:postgresql://db.test:5432/app?user=app&password=${m}`,
  );
  assert.equal(
    maskAttribute("db.connection.url", "jdbc:mysql://root:pw@db.test/app"),
    `jdbc:mysql://root:${m}@db.test/app`,
  );
  // A Java session id, as a query or a path parameter.
  assert.equal(
    maskUrl("https://shop.test/cart;jsessionid=A1B2?x=1&JSESSIONID=C3#f"),
    `https://shop.test/cart;jsessionid=${m}?x=1&JSESSIONID=${m}#f`,
  );
  assert.equal(
    maskAttribute("url.path", "/cart;jsessionid=A1B2"),
    `/cart;jsessionid=${m}`,
  );
  assert.equal(
    maskUrl(
      "/cb?code=1&Access-Token=z&X-Amz-Signature=s&sig=q#access_token=t&state=ok",
    ),
    `/cb?code=${m}&Access-Token=${m}&X-Amz-Signature=${m}&sig=${m}#access_token=${m}&state=ok`,
  );
  // Bare key, auth and code parameters are secrets inside a query string.
  assert.equal(
    maskUrl("/maps?key=k1&auth=a1&code=c1&zoom=3&keyword=lamp"),
    `/maps?key=${m}&auth=${m}&code=${m}&zoom=3&keyword=lamp`,
  );
  assert.equal(
    maskUrl("/s?q[password]=p&q[page]=2"),
    `/s?q[password]=${m}&q[page]=2`,
  );
  // The userinfo runs to the last "@" before the path, so a raw "@" in a
  // password does not leak its tail.
  assert.equal(
    maskUrl("postgres://app:p@ss@word@db.test:5432/app?sslmode=require"),
    `postgres://app:${m}@db.test:5432/app?sslmode=require`,
  );
  assert.equal(
    maskUrl("https://tok@en@git.test/o/r?x=@y"),
    `https://${m}@git.test/o/r?x=@y`,
  );
  assert.equal(
    maskUrl("/p?api%5Fkey=k&flag&token="),
    `/p?api%5Fkey=${m}&flag&token=`,
  );
  assert.equal(maskUrl("password=p&q=lamp", true), `password=${m}&q=lamp`);
  // A plain path or an "@" after the host is left alone.
  assert.equal(
    maskUrl("https://shop.test/u/@ana?q=1"),
    "https://shop.test/u/@ana?q=1",
  );
  assert.equal(
    maskAttribute("url.full", "https://shop.test/?q=lamp"),
    undefined,
  );
  assert.equal(
    maskAttribute("url.query", "token=t&page=2"),
    `token=${m}&page=2`,
  );
  assert.equal(maskAttribute("http.target", "/a?apikey=k"), `/a?apikey=${m}`);
  assert.equal(
    maskAttribute("http.url", "http://h/?refresh_token=r"),
    `http://h/?refresh_token=${m}`,
  );
  // Any value shaped like a URL is masked the same way, whatever its key.
  assert.equal(
    maskAttribute("db.connection.url", "postgres://app:pw@db.test/app"),
    `postgres://app:${m}@db.test/app`,
  );
  assert.equal(
    maskAttribute("app.callback", "https://hook.test/cb?code=c&state=s"),
    `https://hook.test/cb?code=${m}&state=s`,
  );
  assert.equal(
    maskAttribute("app.redirect", "/login?next=/home&token=t"),
    `/login?next=/home&token=${m}`,
  );
  assert.equal(
    maskAttribute("app.mirrors", ["https://a.test/", "https://u:p@b.test/"]),
    `[https://a.test/, https://u:${m}@b.test/]`,
  );
  // Clean URLs and prose that merely mentions a parameter are shown as sent.
  assert.equal(
    maskAttribute("app.callback", "https://hook.test/cb?x=1"),
    undefined,
  );
  assert.equal(
    maskAttribute("app.note", "rotate it with ?token=new later"),
    undefined,
  );
  // A connection string's key masks it whole.
  assert.equal(
    maskAttribute("db.connection_string", "Server=db.test;Password=pw"),
    m,
  );
  assert.equal(maskAttribute("session.id", "4bf92f35"), undefined);
});

test("a userinfo password runs to the last @, so raw / ? # in it stay masked; connection-string passwords, PHPSESSID, ticket and signature headers are masked", () => {
  const m = secretMask;
  for (const [value, masked] of [
    [
      "postgres://app:ab/cd+ef==@db.test:5432/x",
      `postgres://app:${m}@db.test:5432/x`,
    ],
    ["redis://:pa#ss@cache.test:6379", `redis://:${m}@cache.test:6379`],
    ["redis://:pa?ss@cache.test:6379", `redis://:${m}@cache.test:6379`],
    ["https://u:p@ss/w@h.test/x?q=1", `https://u:${m}@h.test/x?q=1`],
    // A port, then an "@" in the query: more than the password is masked,
    // the safe direction.
    ["https://h.test:8443/x?e=a@b.test", `https://h.test:${m}@b.test`],
    // A port, then an "@" in the query and secret parameters after it: the
    // whole tail is masked, never shown past the "@".
    [
      "https://api.test:8443/cb?email=a@b.test&code=OAUTHCODE123",
      `https://api.test:${m}`,
    ],
    [
      "https://api.test:8443/v1?user=x@y.test&access_token=T1",
      `https://api.test:${m}`,
    ],
    [
      "https://hooks.test:443/n?to=ops@corp.test&sig=S1&signature=S2",
      `https://hooks.test:${m}`,
    ],
    [
      "https://h.test:443/p?e=a@b.test#access_token=T1",
      `https://h.test:${m}@b.test#access_token=${m}`,
    ],
    // A port, then an "@" in the query or fragment followed by something
    // host-like and a "/": the tail kept is still query, so its secret
    // parameters are masked.
    [
      "https://api.test:8443/files?path=/home/a@b.test/docs&token=SECRET1",
      `https://api.test:${m}@b.test/docs&token=${m}`,
    ],
    [
      "https://api.test:8443/x?repo=git@git.test/org/repo.git&access_token=SECRET2",
      `https://api.test:${m}@git.test/org/repo.git&access_token=${m}`,
    ],
    [
      "https://h.test:8443/cb?return=https://user@app.test/home&code=SECRET3",
      `https://h.test:${m}@app.test/home&code=${m}`,
    ],
    [
      "https://h.test:443/cb#state=a@b.test/x&access_token=SECRET4",
      `https://h.test:${m}@b.test/x&access_token=${m}`,
    ],
    [
      "http://[2001:db8::1]:8080/x?email=a@[::1]/&token=SECRET14",
      `http://[2001:db8::1]:${m}@[::1]/&token=${m}`,
    ],
    [
      "https://user:PW19@host.test/p?email=a@b.test/x&code=SECRET19",
      `https://user:${m}@b.test/x&code=${m}`,
    ],
    [
      "https://h.test:443/cb?email=a@b.test?code=C1",
      `https://h.test:${m}@b.test?code=${m}`,
    ],
    // The first "@" before any ":", "/", "?" or "#": a userinfo with no
    // password, masked by the user-name rule.
    [
      "https://ghp_TOKEN20xxxxxxxxxxxxxxxxx@host.test:443/p?e=a@b.test&code=C2",
      `https://${m}@host.test:443/p?e=a@b.test&code=${m}`,
    ],
    [
      "https://deploy@host.test:443/p?e=a@b.test&code=C3",
      `https://deploy@host.test:443/p?e=a@b.test&code=${m}`,
    ],
    // A user name with a raw "@" and a password with a raw "/", "?" or "#".
    [
      "https://user@corp.test:Pa/55X@host.test/x",
      `https://user@corp.test:${m}@host.test/x`,
    ],
    [
      "https://user@corp.test:Pa?55X@host.test/x",
      `https://user@corp.test:${m}@host.test/x`,
    ],
    [
      "https://user@corp.test:Pa#55X@host.test/x",
      `https://user@corp.test:${m}@host.test/x`,
    ],
    // An IPv6 literal's colons are not a password's.
    [
      "http://[2001:db8::1]/x?email=a@b.test&token=T1",
      `http://[2001:db8::1]/x?email=a@b.test&token=${m}`,
    ],
    [
      "http://[2001:db8::1]:8080/x?email=a@b.test&token=T1",
      `http://[2001:db8::1]:${m}`,
    ],
    ["http://u:p@[2001:db8::1]:8080/x", `http://u:${m}@[2001:db8::1]:8080/x`],
    [
      "mongodb://u:p@h1.test:27017,h2.test:27017/db?replicaSet=rs0",
      `mongodb://u:${m}@h1.test:27017,h2.test:27017/db?replicaSet=rs0`,
    ],
    [
      "jdbc:sqlserver://db.test;user=sa;password=Secret1",
      `jdbc:sqlserver://db.test;user=sa;password=${m}`,
    ],
    [
      "jdbc:sqlserver://db.test;user=sa;Password=ab#cd?e;encrypt=true",
      `jdbc:sqlserver://db.test;user=sa;Password=${m};encrypt=true`,
    ],
    [
      "jdbc:sqlserver://db.test;pwd={a;b}}c};database=x",
      `jdbc:sqlserver://db.test;pwd=${m};database=x`,
    ],
    [
      "https://h.test/x?PHPSESSID=abc&page=2",
      `https://h.test/x?PHPSESSID=${m}&page=2`,
    ],
    [
      "https://h.test/x;phpsessid=abc?page=2",
      `https://h.test/x;phpsessid=${m}?page=2`,
    ],
    ["https://sso.test/cb?ticket=ST-1-abc", `https://sso.test/cb?ticket=${m}`],
  ])
    assert.equal(maskAttribute("app.target", value), masked, value);
  // No ":" before the last "@": a path or query "@" is still shown.
  assert.equal(
    maskAttribute("url.full", "https://h.test/u/@ana?e=a@b.test"),
    undefined,
  );
  assert.equal(
    maskAttribute("url.full", "redis://cache.test:6379/0"),
    undefined,
  );
  // No secret, no mask: a port, a user name, a query "@".
  for (const value of [
    "https://h.test:8443/p?x=1",
    "https://user@h.test:8443/p?x=1",
    "https://h.test/p?email=a@b.test",
  ])
    assert.equal(maskAttribute("url.full", value), undefined, value);
  for (const header of [
    "x-hub-signature",
    "x-hub-signature-256",
    "x-signature-ed25519",
  ])
    assert.equal(
      maskAttribute(`http.request.header.${header}`, ["sha256=abc"]),
      m,
      header,
    );
  assert.equal(maskAttribute("http.request.cookie.PHPSESSID", "abc"), m);
  // "ticket" alone is a parameter name only; as a key it is too vague.
  assert.equal(maskAttribute("support.ticket", "4711"), undefined);
});

test("entries carry a mask and redacted copies hold no secret", () => {
  const attributes = {
    "http.request.header.authorization": ["Bearer s3cret"],
    "url.full": "https://shop.test/?token=t0k&page=2",
    "http.request.method": "GET",
  };
  assert.deepEqual(attributeEntries(attributes), [
    {
      key: "http.request.header.authorization",
      value: "[Bearer s3cret]",
      masked: secretMask,
    },
    { key: "http.request.method", value: "GET" },
    {
      key: "url.full",
      value: "https://shop.test/?token=t0k&page=2",
      masked: `https://shop.test/?token=${secretMask}&page=2`,
    },
  ]);
  const { attributes: safe, redacted } = redactAttributes(attributes);
  assert.equal(redacted, 2);
  const json = JSON.stringify(safe);
  assert.ok(!json.includes("s3cret") && !json.includes("t0k"), json);
  assert.ok(json.includes("page=2") && json.includes("GET"));
  assert.deepEqual(redactAttributes(), { attributes: {}, redacted: 0 });
  // A port, then an "@" in the query: the copy holds no secret parameter.
  const tail = JSON.stringify(
    redactAttributes({
      "url.full": "https://api.test:8443/cb?email=a@b.test&code=OAUTHCODE123",
      "http.url": "http://[2001:db8::1]/x?email=a@b.test&token=T0KEN9",
    }).attributes,
  );
  assert.ok(!tail.includes("OAUTHCODE123") && !tail.includes("T0KEN9"), tail);
  // v1 span labels (the "Span labels" block) go through the same matcher:
  // a route recorded with its query string keeps only the safe parts.
  assert.deepEqual(
    redactAttributes({ route: "/oauth/cb?code=c0de&state=s", method: "GET" }),
    {
      attributes: {
        route: `/oauth/cb?code=${secretMask}&state=s`,
        method: "GET",
      },
      redacted: 1,
    },
  );
});

test("values collapse by length or by line count", () => {
  assert.equal(isLongValue("x".repeat(120)), false);
  assert.equal(isLongValue("x".repeat(121)), true);
  assert.equal(isLongValue("a\nb\nc\nd\ne\nf"), false);
  assert.equal(isLongValue("a\nb\nc\nd\ne\nf\ng"), true);
});
