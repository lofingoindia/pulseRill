import { isIPv4, isIPv6 } from "node:net";

/**
 * Fixed one-minute request counters with a bounded key set.
 *
 * Counts only ever describe the current minute, so a new minute starts from an
 * empty map. Within a minute the map never grows past `maxKeys`: inserting a
 * new key evicts the least recently used one instead of refusing the request.
 * An evicted key only loses its own count, which its holder could equally
 * reset by sending from an address it has not used yet, so eviction never
 * turns into a denial for everyone.
 */
export class MinuteLimiter {
  private window = -1;
  private readonly counts = new Map<string, number>();
  constructor(
    readonly maxKeys: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!(maxKeys >= 1)) throw new Error("maxKeys must be at least 1");
  }
  get size() {
    this.roll();
    return this.counts.size;
  }
  private roll() {
    const window = Math.floor(this.now() / 60000);
    if (window !== this.window) {
      this.window = window;
      this.counts.clear();
    }
  }
  /** Count so far this minute, without recording a request. */
  count(key: string) {
    this.roll();
    return this.counts.get(key) ?? 0;
  }
  /** Records one request and returns the key's count for this minute. */
  hit(key: string) {
    this.roll();
    const count = (this.counts.get(key) ?? 0) + 1;
    // Delete first so re-insertion moves the key to the most recent end.
    if (!this.counts.delete(key) && this.counts.size >= this.maxKeys)
      this.counts.delete(this.counts.keys().next().value!);
    this.counts.set(key, count);
    return count;
  }
}

/**
 * The rate-limit identity of a resolved client address: IPv4 by full address,
 * IPv4-mapped IPv6 as that IPv4 address, and any other IPv6 address by its /64,
 * the smallest prefix one subscriber or host normally holds.
 */
export function clientKey(address: string | undefined) {
  // The socket may already be gone; such requests share one key.
  if (!address) return "";
  const ip = address.replace(/%.*$/, "");
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return address;
  let text = ip.toLowerCase();
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text =
      text.slice(0, dotted.index) +
      ((a << 8) | b).toString(16) +
      ":" +
      ((c << 8) | d).toString(16);
  }
  const [head, tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = [
    ...left,
    ...Array<string>(8 - left.length - right.length).fill("0"),
    ...right,
  ].map((group) => parseInt(group, 16));
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff)
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(
      ".",
    );
  return groups.slice(0, 4).map((group) => group.toString(16)).join(":") + "::/64";
}
