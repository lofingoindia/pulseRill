/**
 * fetch() with `redirect: "follow"`, one hop at a time, so the trace headers
 * the SDK added reach only the hops `keep` allows. Everything else follows the
 * Fetch standard's HTTP-redirect fetch the way Node's fetch does: redirect
 * statuses, the 20-redirect limit, the POST/303 rewrite to GET, dropping
 * credentials headers on a cross-origin hop, and refusing such a hop in
 * "same-origin" mode.
 */
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const requestBodyHeaders = [
  "content-encoding",
  "content-language",
  "content-location",
  "content-type",
];
/** What Node's fetch removes on a cross-origin redirect. */
const crossOriginHeaders = ["authorization", "proxy-authorization", "cookie", "host"];
const methods = ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"];

/**
 * What Node's fetch reports after following redirects: `redirected`, and type
 * "cors" once a hop crossed origins. Kept on clones too. A frozen Response is
 * returned as it is.
 */
function asFollowed(response: Response, crossed: boolean): Response {
  const clone = response.clone;
  // Configurable, so a Proxy around the response can still read them.
  Reflect.defineProperty(response, "redirected", { value: true, configurable: true });
  if (crossed) Reflect.defineProperty(response, "type", { value: "cors", configurable: true });
  Reflect.defineProperty(response, "clone", {
    value: () => asFollowed(clone.call(response), crossed),
    configurable: true,
    writable: true,
  });
  return response;
}

function networkError(reason: string) {
  return new TypeError("fetch failed", { cause: new Error(reason) });
}

/** A body fetch can send again (the standard's "body with a source"). */
function replayable(body: unknown) {
  return (
    body == null ||
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob ||
    body instanceof URLSearchParams ||
    body instanceof FormData
  );
}

export async function followRedirects(
  send: (input: string | URL | Request, init: RequestInit) => Promise<Response>,
  input: string | URL | Request,
  init: RequestInit & { headers: Headers },
  /** Trace headers the SDK added (the caller's own are never touched). */
  added: readonly string[],
  keep: (url: URL, header: string) => boolean,
): Promise<Response> {
  const request = input instanceof Request ? input : undefined;
  const rawMethod = String(init.method ?? request?.method ?? "GET");
  const sameOrigin = (init.mode ?? request?.mode) === "same-origin";
  let method = methods.includes(rawMethod.toUpperCase()) ? rawMethod.toUpperCase() : rawMethod;
  let body: unknown = init.body ?? null;
  let headers = init.headers;
  let target: string | URL | Request = input;
  const stripped = new Set<string>();
  let crossed = false;
  for (let redirects = 0; ; redirects++) {
    const hopInit: RequestInit =
      target === input
        ? { ...init, redirect: "manual" }
        : {
            ...init,
            signal: init.signal ?? request?.signal,
            method,
            headers,
            redirect: "manual",
            body: body as RequestInit["body"],
          };
    const response = await send(target, hopInit);
    const location = redirectStatuses.has(response.status)
      ? response.headers.get("location")
      : null;
    if (location === null) {
      // Same answer to `response.redirected` as Node's own redirect following.
      return redirects ? asFollowed(response, crossed) : response;
    }
    const current = new URL(
      response.url ||
        (target instanceof Request ? target.url : target.toString()),
    );
    let next: URL;
    try {
      // Like Node's fetch, read the header's bytes as UTF-8.
      next = new URL(
        /[^\x00-\x7f]/.test(location)
          ? Buffer.from(location, "latin1").toString("utf8")
          : location,
        current,
      );
    } catch {
      throw networkError("invalid redirect location");
    }
    if (next.protocol !== "http:" && next.protocol !== "https:")
      throw networkError("redirect location is not http(s)");
    if (next.username || next.password)
      throw networkError("redirect location includes credentials");
    if (sameOrigin && next.origin !== current.origin)
      throw networkError('request mode cannot be "same-origin"');
    if (redirects >= 20) throw networkError("redirect count exceeded");
    const status = response.status;
    if (status !== 303 && body !== null && !replayable(body))
      throw networkError("cannot resend a streamed body after a redirect");
    response.body?.cancel().catch(() => {});
    headers = new Headers(headers);
    if (
      ((status === 301 || status === 302) && method === "POST") ||
      (status === 303 && method !== "GET" && method !== "HEAD")
    ) {
      method = "GET";
      body = null;
      for (const name of requestBodyHeaders) headers.delete(name);
    }
    if (next.origin !== current.origin) {
      crossed = true;
      for (const name of crossOriginHeaders) headers.delete(name);
    }
    // Once a hop is not allowed a trace header, no later hop gets it back.
    for (const name of added)
      if (stripped.has(name) || !keep(next, name)) {
        headers.delete(name);
        stripped.add(name);
      }
    target = next;
  }
}
