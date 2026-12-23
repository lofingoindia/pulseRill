// Groups and formats OpenTelemetry attributes for reading, and masks values
// whose key looks like a secret. Groups follow the semantic-convention key
// prefixes; anything unmatched is "other".
import type { Attributes, AttributeValue } from "../api/types.js";
import { attributeGroupLabels } from "./labels.js";

export type AttributeGroup = keyof typeof attributeGroupLabels;
/** `masked` is what to show by default when the value holds a secret. */
export type AttributeEntry = { key: string; value: string; masked?: string };

const prefixes: [AttributeGroup, string[]][] = [
  ["http", ["http.", "url.", "user_agent."]],
  ["connection", ["server.", "client.", "network."]],
  ["database", ["db."]],
  ["messaging", ["messaging."]],
  ["pulserill", ["pulserill."]],
];

/** Values longer than this, or with more lines, start collapsed. */
export const longValue = 120;
export const longLines = 6;

/** Shown in place of a secret. Fixed, so it doesn't reveal the length. */
export const secretMask = "••••••••";

export function groupOf(key: string): AttributeGroup {
  return (
    prefixes.find(([, starts]) => starts.some((p) => key.startsWith(p)))?.[0] ??
    "other"
  );
}

/** True when a value should start collapsed: too long or too many lines. */
export function isLongValue(value: string): boolean {
  return value.length > longValue || value.split("\n").length > longLines;
}

/** Copyable text: strings as sent, numbers and booleans as written, arrays comma separated. */
export function formatAttribute(value: AttributeValue): string {
  return Array.isArray(value)
    ? `[${value.map(String).join(", ")}]`
    : String(value);
}

// Secret names, written as their segments joined with nothing between them,
// so "api_key", "api-key", "apiKey" and "x.api.key" all compare as "apikey".
// A key matches when its last one, two or three segments joined give one of
// these. Matching only the end keeps "token_count", "password_length" or
// "secret.name" readable: their last segment names something else.
const secretNames = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "cookies",
  "setcookie",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "clientsecret",
  "secretkey",
  "secretaccesskey",
  "apikey",
  "xapikey",
  "privatekey",
  "credential",
  "credentials",
  "sessionid",
  "signature",
  "sig",
  "pass",
  "jwt",
  "dsn",
  "connectionstring",
  "accountkey",
  "signingkey",
  "encryptionkey",
  "hmackey",
  "masterkey",
  "githubpat",
  "jsessionid",
  "phpsessid",
]);
// Bare query parameter names that carry a secret inside a query string
// (`?key=…`, `?auth=…`, an OAuth `?code=…`, a CAS `?ticket=…`), though as
// attribute keys they are too vague to mask.
const secretParameters = new Set(["key", "auth", "code", "ticket"]);

function segments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s._\-[\]]+/)
    .filter(Boolean);
}

/** The key's last segment is "token" (access, refresh, id, bearer, x-amz-security token…). */
function isTokenKey(parts: string[]): boolean {
  return parts[parts.length - 1] === "token";
}

// A request or response header (`http.request.header.x-api-key`) or RPC
// metadata entry (`rpc.grpc.request.metadata.authorization`), and its name.
const headerKey = /^(?:http\.[^.]+\.header|rpc\.(?:[^.]+\.)+?metadata)\.(.+)$/i;
// Header names ending in "key" that name no secret.
const plainKeyHeaders = new Set([
  "idempotency-key",
  "x-idempotency-key",
  "sec-websocket-key",
]);
// An environment variable (`env.STRIPE_KEY`, `process.env.GH_TOKEN`).
const envKey = /(?:^|\.)env\.([^.]+)$/i;

/**
 * True when an attribute key names a credential: authorization and cookie
 * headers, passwords, secrets, tokens, API and private keys, credentials,
 * session ids and signatures. Case-insensitive; `-`, `_`, `.` and camelCase
 * all split segments. Plural "tokens" (`gen_ai.usage.input_tokens`) is a
 * counter, not a secret. Headers and RPC metadata whose name ends in "key"
 * (`x-auth-key`, `ocp-apim-subscription-key`) or holds a "signature"
 * segment (`x-hub-signature-256`), `x-honeycomb-team`, and
 * environment variables whose name ends in key, secret, token or password
 * (`env.STRIPE_KEY`) are secrets too.
 */
export function isSecretKey(key: string): boolean {
  const parts = segments(key);
  if (!parts.length) return false;
  // OpenTelemetry's `session.id` (also under a prefix, `app.session.id`)
  // correlates a user's spans; it is no credential. An environment's PWD is
  // a working directory, not a password.
  if (
    key === "session.id" ||
    key.endsWith(".session.id") ||
    parts.slice(-2).join(".") === "env.pwd"
  )
    return false;
  // A header is judged by its whole name, not only its last segment, so a
  // signature with an algorithm suffix (`x-hub-signature-256`) is one too.
  const header = headerKey.exec(key)?.[1].toLowerCase();
  if (
    header &&
    (header === "x-honeycomb-team" ||
      header.split(/[-_.]/).includes("signature") ||
      (header.endsWith("key") && !plainKeyHeaders.has(header)))
  )
    return true;
  if (/(?:key|secret|token|password)$/i.test(envKey.exec(key)?.[1] ?? ""))
    return true;
  if (isTokenKey(parts)) return true;
  for (let n = 1; n <= Math.min(3, parts.length); n++)
    if (secretNames.has(parts.slice(-n).join(""))) return true;
  return false;
}

const urlKeys = new Set([
  "url.full",
  "url.original",
  "url.query",
  "url.fragment",
  "http.url",
  "http.target",
]);

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name.replace(/\+/g, " "));
  } catch {
    return name;
  }
}

/** Masks the values of secret-named parameters in `a=1&b=2`. */
function maskParameters(query: string): string {
  return query
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      if (equals < 0) return pair;
      const name = pair.slice(0, equals),
        decoded = decodeName(name);
      return (isSecretKey(decoded) ||
        secretParameters.has(decoded.trim().toLowerCase())) &&
        equals < pair.length - 1
        ? `${name}=${secretMask}`
        : pair;
    })
    .join("&");
}

// A scheme, or nested schemes (`jdbc:postgresql://`), and the `//`.
const scheme = "(?:[a-z][a-z0-9+.-]*:)+//";
const schemeStart = new RegExp(`^${scheme}`, "i");
const userinfo = new RegExp(`^(${scheme})([^/?#]*)@`, "i");
// A `;password=` or `;pwd=` connection parameter (`jdbc:sqlserver://db;…`),
// its value up to the next `;`, or in braces, where `}}` is a literal `}`.
const passwordParameter = /;(password|pwd)=(?:\{(?:\}\}|[^}])*\}?|[^;]*)/gi;
// A userinfo with no password is shown when it reads as a user name: under
// twenty plain characters and no well-known token prefix. Anything else
// (`https://TOKEN@host`, a raw "@") is taken for a token.
const userName = /^[\w.~%-]{1,19}$/;
const tokenPrefix =
  /^(?:gh[opusr]_|github_pat_|glpat-|xox[abprs]-|sk[-_]|npm_)/i;
// What follows a userinfo: one or more hosts (a name or an IP literal), each
// with an optional port, then the end, a path, a query or a fragment. `&`,
// `=` and `;` are left out, so a query's `a@b.test&code=…` is not taken for
// a host.
const hostList =
  /^(?:[\w.~%-]+|\[[\w.:%]+\])(?::\d*)?(?:,(?:[\w.~%-]+|\[[\w.:%]+\])(?::\d*)?)*(?:[/?#]|$)/;

/**
 * A URL (absolute, with nested schemes such as `jdbc:mysql://`, path and
 * query, or a bare query string) with the userinfo password, `;password=`
 * and `;pwd=` connection parameters, secret-named query and fragment
 * parameters and a `;jsessionid=` or `;phpsessid=` path parameter masked.
 *
 * A password is taken to run from the first `:` after the `//` (after the
 * `]` of a leading IP literal) to the last `@` in the value, so a raw `/`,
 * `?`, `#` or `@` in it stays masked. When that span holds a `?` or `#`,
 * the `@` that ends it is in the query or fragment (a port, then an address:
 * `:8443/cb?email=a@b.test&code=…`): if what follows the `@` is not a host,
 * everything from the `:` on is masked; if it is, it is kept with its
 * secret-named parameters masked, as it is still part of a query or
 * fragment. More than the password may be masked; no secret parameter is
 * shown. When the first `@` comes before any `:`, `/`, `?` or `#`, the
 * userinfo has no password and is masked whole unless it reads as a user
 * name (`postgres://user@db`): twenty or more characters, a raw `@` or a
 * well-known token prefix (`ghp_`, `glpat-`, `xoxb-`, `sk-`…) mask it.
 * Everything else stays as sent.
 */
export function maskUrl(value: string, bareQuery = false): string {
  if (bareQuery) return maskParameters(value);
  let text = value.replace(
    passwordParameter,
    (_, name: string) => `;${name}=${secretMask}`,
  );
  const head = schemeStart.exec(text)?.[0];
  if (head) {
    const rest = text.slice(head.length),
      colon = rest.indexOf(":", rest.startsWith("[") ? rest.indexOf("]") : 0),
      at = rest.lastIndexOf("@"),
      after = rest.slice(at + 1),
      first = rest.search(/[:/?#@]/);
    text =
      colon >= 0 &&
      colon < at &&
      (rest[first] !== "@" || !hostList.test(rest.slice(first + 1)))
        ? /[?#]/.test(rest.slice(colon, at))
          ? hostList.test(after)
            ? // The "@" was in a query or fragment, so the rest is too.
              `${head}${rest.slice(0, colon)}:${secretMask}@${after.replace(/[^?#]+/g, maskParameters)}`
            : `${head}${rest.slice(0, colon)}:${secretMask}`
          : `${head}${rest.slice(0, colon)}:${secretMask}@${after}`
        : text.replace(userinfo, (_, scheme: string, info: string) =>
            userName.test(info) && !tokenPrefix.test(info)
              ? `${scheme}${info}@`
              : `${scheme}${secretMask}@`,
          );
  }
  const hash = text.indexOf("#");
  let fragment = "";
  if (hash >= 0) {
    fragment = "#" + maskParameters(text.slice(hash + 1));
    text = text.slice(0, hash);
  }
  const question = text.indexOf("?");
  let query = "";
  if (question >= 0) {
    query = "?" + maskParameters(text.slice(question + 1));
    text = text.slice(0, question);
  }
  text = text.replace(
    /;(jsessionid|phpsessid)=[^;/]+/gi,
    (_, name: string) => `;${name}=${secretMask}`,
  );
  return text + query + fragment;
}

/** An absolute URL, or a path, written without spaces. */
const urlShape = new RegExp(`^(?:${scheme}|/)\\S*$`, "i");

/**
 * What to show by default in place of a secret value, or undefined when the
 * value can be shown. Secret keys mask the whole value, except a boolean
 * (never a secret), a number under a "token" key (counters such as
 * `llm.prompt.token`) and "true" or "false" under a "pass" key (a test
 * result such as `test.case.result.pass`). URL keys, and any other value
 * shaped like a URL (a connection string, a callback), mask only the secret
 * parts.
 *
 * Secrets inside free text (command arguments, `db.statement`,
 * `exception.message`) are not looked for here; ingest-side redaction (#29)
 * covers those.
 */
export function maskAttribute(
  key: string,
  value: AttributeValue,
): string | undefined {
  // Nothing to hide in an empty value, and a mask would claim there is.
  if (typeof value === "string" && !value.trim()) return undefined;
  if (isSecretKey(key)) {
    const last = segments(key).at(-1);
    if (
      typeof value === "boolean" ||
      (last === "token" && typeof value === "number") ||
      (last === "pass" && /^(?:true|false)$/i.test(String(value)))
    )
      return undefined;
    return secretMask;
  }
  if (urlKeys.has(key) && typeof value === "string") {
    const masked = maskUrl(
      value,
      key === "url.query" || key === "url.fragment",
    );
    return masked === value ? undefined : masked;
  }
  const items: unknown[] = Array.isArray(value) ? value : [value];
  const masked = items.map((item) =>
    typeof item === "string" && urlShape.test(item) ? maskUrl(item) : item,
  );
  if (masked.some((item, index) => item !== items[index]))
    return Array.isArray(value)
      ? `[${masked.map(String).join(", ")}]`
      : String(masked[0]);
  return undefined;
}

/** A copy of the attributes with every secret replaced by its mask, and how many were. */
export function redactAttributes(attributes: Attributes = {}): {
  attributes: Record<string, AttributeValue>;
  redacted: number;
} {
  let redacted = 0;
  const copy: Record<string, AttributeValue> = {};
  for (const key of Object.keys(attributes)) {
    const masked = maskAttribute(key, attributes[key]);
    if (masked !== undefined) redacted++;
    copy[key] = masked ?? attributes[key];
  }
  return { attributes: copy, redacted };
}

/** Entries sorted by key, values formatted, secrets given a mask. */
export function attributeEntries(
  attributes: Attributes = {},
): AttributeEntry[] {
  return Object.keys(attributes)
    .sort()
    .map((key) => {
      const value = attributes[key],
        masked = maskAttribute(key, value);
      return masked === undefined
        ? { key, value: formatAttribute(value) }
        : { key, value: formatAttribute(value), masked };
    });
}

/** Non-empty groups in a fixed order (HTTP, connection, database, messaging, PulseRill, other). */
export function groupAttributes(attributes: Attributes = {}) {
  const entries = attributeEntries(attributes);
  return (Object.keys(attributeGroupLabels) as AttributeGroup[])
    .map((group) => ({
      group,
      label: attributeGroupLabels[group],
      entries: entries.filter((entry) => groupOf(entry.key) === group),
    }))
    .filter((group) => group.entries.length);
}
