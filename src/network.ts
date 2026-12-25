import { BlockList, isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { MonitorError } from "./protocol.js";

type PinnedTarget = {
  url: string;
  addresses: string[];
  token?: string;
  allowLoopback?: boolean;
};
// Ranges are matched on parsed addresses, so every textual IPv6 spelling
// (expanded, zero-compressed, upper case, embedded dotted quad) is covered.
function blockList(entries: [string, number, "ipv4" | "ipv6"][]) {
  const list = new BlockList();
  for (const [network, prefix, type] of entries)
    list.addSubnet(network, prefix, type);
  return list;
}
// IPv6 forms that carry an IPv4 address: mapped, SIIT-translated, NAT64,
// 6to4 and Teredo. Always denied, so IPv4 policy cannot be bypassed through
// IPv6 notation.
const embeddedIPv4 = blockList([
  ["::ffff:0:0", 96, "ipv6"],
  ["::ffff:0:0:0", 96, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["64:ff9b:1::", 48, "ipv6"],
  ["2002::", 16, "ipv6"], // 6to4: the IPv4 address follows the prefix
  ["2001::", 32, "ipv6"], // Teredo: server and obfuscated client IPv4
]);
const loopback = blockList([
  ["127.0.0.0", 8, "ipv4"],
  ["::1", 128, "ipv6"],
]);
const denied = blockList([
  ["0.0.0.0", 8, "ipv4"], // "this network", including unspecified
  ["169.254.0.0", 16, "ipv4"], // link-local and cloud metadata
  ["224.0.0.0", 3, "ipv4"], // multicast, reserved and broadcast
  ["::", 96, "ipv6"], // unspecified and deprecated IPv4-compatible
  ["fe80::", 10, "ipv6"], // link-local
  ["fec0::", 10, "ipv6"], // deprecated site-local
  ["ff00::", 8, "ipv6"], // multicast
  // Cloud metadata services outside the link-local range. Only these exact
  // hosts: the surrounding private and shared ranges stay allowed by design.
  ["fd00:ec2::254", 128, "ipv6"], // AWS IMDS over IPv6
  ["100.100.100.200", 32, "ipv4"], // Alibaba Cloud metadata
]);
function safeAddress(address: string, allowLoopback: boolean) {
  const family = isIP(address);
  // A zone index ("fe80::1%eth0") names an interface, never a pinned host.
  if (!family || address.includes("%")) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  if (type === "ipv6" && embeddedIPv4.check(address, type)) return false;
  if (loopback.check(address, type)) return allowLoopback;
  return !denied.check(address, type);
}
export function validateTarget(target: PinnedTarget) {
  const url = URL.canParse(target.url) ? new URL(target.url) : null;
  if (
    !url ||
    url.username ||
    url.password ||
    url.hash ||
    !["https:", "http:"].includes(url.protocol) ||
    target.addresses.length < 1 ||
    target.addresses.length > 8 ||
    target.addresses.some(
      (ip) => !safeAddress(ip, target.allowLoopback === true),
    )
  )
    throw new MonitorError(422, "unsafe_network_target");
  if (
    url.protocol === "http:" &&
    !(
      target.allowLoopback &&
      target.addresses.every((ip) => ["127.0.0.1", "::1"].includes(ip))
    )
  )
    throw new MonitorError(422, "https_required");
  return url;
}
export async function pinnedRequest(
  target: PinnedTarget,
  options: {
    method?: "GET" | "POST";
    body?: string;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  } = {},
) {
  const url = validateTarget(target),
    hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) && !target.addresses.includes(hostname))
    throw new MonitorError(422, "dns_address_denied");
  // Operator pins are socket destinations, not hints to a second DNS lookup. DNS changes cannot rebind this connection.
  // validateTarget checked every pin, so Node may try them in turn until one accepts the connection.
  const pins = target.addresses.map((address) => ({
    address,
    family: isIP(address),
  }));
  return new Promise<{
    status: number;
    body: string;
    /** Only when the answer has a Retry-After header. */
    retryAfter?: string;
  }>((resolve, reject) => {
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    // Keep original hostname for certificate verification/SNI; pin the actual socket destination.
    const request = transport(
      url,
      {
        method: options.method ?? "GET",
        agent: false,
        rejectUnauthorized: true,
        lookup: (_hostname, { all }, callback) =>
          all
            ? callback(null, pins)
            : callback(null, pins[0].address, pins[0].family),
        headers: {
          ...options.headers,
          ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
        },
        signal: options.signal,
      },
      (response) => {
        let bytes = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > (options.maxBytes ?? 65536)) {
            request.destroy(new Error("probe_response_limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", reject);
        const retryAfter = response.headers["retry-after"];
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            ...(retryAfter !== undefined && { retryAfter }),
          }),
        );
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error("network_timeout")),
      options.timeoutMs ?? 2000,
    );
    deadline.unref();
    request.once("close", () => clearTimeout(deadline));
    request.once("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}
