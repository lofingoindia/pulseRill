import type { IncomingMessage } from "node:http";

/** The part of a fetch `Response` the exporter reads. A WHATWG `Response` satisfies it. */
export type TransportResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: {
    getReader(): {
      read(): Promise<
        { done: true; value?: Uint8Array } | { done: false; value: Uint8Array }
      >;
      cancel(): Promise<void>;
    };
    cancel(): Promise<void>;
  } | null;
};
export type TransportInit = {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  /** Set only for the default transport (`compression` option): send the body gzipped. */
  gzip?: true;
};
export type Transport = (
  url: string,
  init: TransportInit,
) => Promise<TransportResponse>;

/**
 * Default exporter transport: node:http/https on their global keep-alive agents, which honour
 * NODE_USE_ENV_PROXY/--use-env-proxy exactly as fetch does. It avoids instantiating undici's fetch
 * client, which costs ~14-25 MiB RSS and several times the CPU per export. Redirects are not followed.
 */
export const nodeTransport: Transport = async (url, init) => {
  const body = init.gzip ? await gzipped(init.body) : init.body;
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const { request } = process.getBuiltinModule(
      target.protocol === "https:" ? "node:https" : "node:http",
    );
    const outgoing = request(
      target,
      {
        method: init.method,
        headers: {
          ...init.headers,
          ...(init.gzip ? { "Content-Encoding": "gzip" } : {}),
          "Content-Length": String(Buffer.byteLength(body)),
        },
        signal: init.signal,
      },
      (response) => {
        // Body failures surface through the reader; never as an uncaught stream error.
        response.on("error", () => {});
        resolve(responseOf(response));
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
};
/** gzip on zlib's thread pool, at the fastest level: span JSON already shrinks about tenfold. */
function gzipped(text: string) {
  const { gzip, constants } = process.getBuiltinModule("node:zlib");
  return new Promise<Buffer>((resolve, reject) =>
    gzip(text, { level: constants.Z_BEST_SPEED }, (error, data) => (error ? reject(error) : resolve(data))),
  );
}

function responseOf(response: IncomingMessage): TransportResponse {
  const status = response.statusCode ?? 0;
  // Destroying an unfinished body closes its socket, so an oversized or unread reply stays bounded.
  const discard = async () => {
    response.destroy();
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const value = response.headers[name.toLowerCase()];
        return value === undefined
          ? null
          : Array.isArray(value)
            ? value.join(", ")
            : value;
      },
    },
    body: {
      getReader() {
        const chunks = response[Symbol.asyncIterator]();
        return {
          async read() {
            const next = await chunks.next();
            return next.done
              ? { done: true as const }
              : { done: false as const, value: next.value as Buffer };
          },
          cancel: discard,
        };
      },
      cancel: discard,
    },
  };
}

const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
/**
 * Validate an endpoint option and return its base URL without a trailing
 * slash: the origin plus an optional path prefix (`https://x.example.com/ingest`).
 * Request paths are appended to it. Plain HTTP is accepted on loopback hosts,
 * or anywhere when the owner opts in with `allowInsecureHttp`.
 */
export function endpointBase(
  value: string,
  option: string,
  allowInsecureHttp = false,
) {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    /* Reported below. */
  }
  if (!url || !["http:", "https:"].includes(url.protocol))
    throw new Error(`${option} must be an absolute https:// or http:// URL`);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      `${option} must not contain credentials, a query or a fragment`,
    );
  if (
    url.protocol === "http:" &&
    !allowInsecureHttp &&
    !loopbackHosts.includes(url.hostname)
  )
    throw new Error(
      `${option} must use https://; plain http:// is allowed for 127.0.0.1, localhost and [::1], or with allowInsecureHttp: true`,
    );
  return url.origin + url.pathname.replace(/\/+$/, "");
}
