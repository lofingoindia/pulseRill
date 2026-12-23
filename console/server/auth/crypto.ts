import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { MonitorError } from "../../../src/protocol.js";

export const opaque = () => randomBytes(32).toString("base64url");
export const digest = (value: string) =>
  createHmac("sha256", "pulserill-session-v1").update(value).digest("hex");
/**
 * Where a password check queues in the shared pool (see `derive`). `key`
 * names the lane: a client network (IPv4 /24, IPv6 /48; see `networkKey`),
 * that network's clean lane for addresses with no recent failure, or one
 * user's known devices (see `loginThrottle`). A `shaped` lane runs at most
 * one check at a time. A `known` lane, a user's known devices, gets every
 * other turn (see `dispatch`). `refused` runs when the pool refuses the check
 * (`auth_capacity`) before it ran.
 */
export type Lane = {
  key: string;
  shaped?: boolean;
  known?: boolean;
  refused?: () => void;
};
/**
 * Password derivations share a small pool of `size` slots. Callers past it
 * wait for at most `waitMs` instead of being refused at once, so a burst of
 * wrong guesses delays a correct login rather than refusing it.
 *
 * Waiters queue per lane, and each freed slot goes to the next lane in turn,
 * round-robin, so one lane's flood cannot push another lane's check back by
 * more than one turn per waiting lane. The lanes of known devices take every
 * other turn: however many networks wait, a known device waits for a few
 * checks only, and the others keep at least half of the pool. A lane holds at
 * most `perLane` queue places (its further calls get `auth_capacity` at
 * once); `queue` bounds all waiters together, for memory only. A lane may run
 * in every free slot, except a shaped one (a network lane with many
 * failures), which runs one check at a time even when slots are free: it is
 * slowed, never refused by a throttle. A call without a lane (hashing a new
 * password) queues on its own.
 */
const pool = { size: 4, waitMs: 10000, perLane: 4, queue: 1024 };
let running = 0,
  waiting = 0;
type Line = {
  waiters: (() => void)[];
  running: number;
  max: number;
  known: boolean;
};
// Every lane with a check running or waiting. Insertion order is the
// round-robin order: a lane that was just served goes to the back.
const lanes = new Map<unknown, Line>();
const capacity = () => new MonitorError(429, "auth_capacity");
// Whether the last waiting check to start came from a known device's lane.
let lastKnown = false;
/**
 * Starts waiting checks while slots are free: one from a known device's lane,
 * then one from another, each kind serving its eligible lanes in turn. When
 * only one kind waits it gets every slot.
 */
function dispatch() {
  while (running < pool.size) {
    let found: [unknown, Line] | undefined;
    for (const entry of lanes)
      if (entry[1].waiters.length && entry[1].running < entry[1].max) {
        found ??= entry;
        if (entry[1].known !== lastKnown) {
          found = entry;
          break;
        }
      }
    if (!found) return;
    const [key, line] = found;
    lanes.delete(key);
    lanes.set(key, line);
    lastKnown = line.known;
    waiting--;
    line.waiters.shift()!();
  }
}
function slot(key: unknown, max: number, known: boolean): Promise<Line> {
  const line = lanes.get(key) ?? { waiters: [], running: 0, max, known };
  lanes.set(key, line);
  // A lane that stops being shaped may start its waiters in free slots.
  const raised = max > line.max;
  line.max = max;
  if (raised) dispatch();
  // A free slot means nobody eligible waits (see `dispatch`), so a check that
  // starts at once never jumps ahead of anyone.
  if (running < pool.size && line.running < max && !line.waiters.length) {
    running++;
    line.running++;
    return Promise.resolve(line);
  }
  if (line.waiters.length >= pool.perLane || waiting >= pool.queue) {
    if (!line.running && !line.waiters.length) lanes.delete(key);
    return Promise.reject(capacity());
  }
  return new Promise<Line>((resolve, reject) => {
    const start = () => {
      clearTimeout(timer);
      running++;
      line.running++;
      resolve(line);
    };
    const timer = setTimeout(() => {
      line.waiters.splice(line.waiters.indexOf(start), 1);
      waiting--;
      if (!line.running && !line.waiters.length) lanes.delete(key);
      reject(capacity());
    }, pool.waitMs);
    line.waiters.push(start);
    waiting++;
  });
}
function release(key: unknown, line: Line) {
  running--;
  line.running--;
  if (!line.running && !line.waiters.length && lanes.get(key) === line)
    lanes.delete(key);
  dispatch();
}
// The cost of a check. A higher p costs an attacker the same as a higher N but
// keeps a check at 32 MiB, so four at once fit on a small host.
const cost = { N: 32768, r: 8, maxmem: 67108864 };
const passes = { "scrypt-v1": 1, "scrypt-v2": 3 };
const current = "scrypt-v2";
const scryptKey = (password: string, salt: Buffer, p: number) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password, salt, 64, { ...cost, p }, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
async function derive(
  password: string,
  salt: Buffer,
  p: number,
  lane?: Lane,
): Promise<Buffer> {
  const key = lane?.key ?? Symbol(),
    line = await slot(
      key,
      lane?.shaped ? 1 : pool.size,
      Boolean(lane?.known),
    ).catch((error) => {
      lane?.refused?.();
      throw error;
    });
  try {
    const derived = await scryptKey(password, salt, p);
    // Every check takes equally long, so its time does not tell an account
    // with an old verifier from an unknown one.
    if (p < passes[current])
      await scryptKey(password, salt, passes[current] - p);
    return derived;
  } finally {
    release(key, line);
  }
}
export async function passwordHash(password: string) {
  const salt = randomBytes(32);
  return `${current}:${salt.toString("hex")}:${(await derive(password, salt, passes[current])).toString("hex")}`;
}
/** Whether a verifier is weaker than the ones `passwordHash` makes now. */
export const outdated = (verifier: string) =>
  !verifier.startsWith(current + ":");
/** A well-formed verifier no password matches, at the full cost of a check. */
export const noVerifier = `${current}:${"00".repeat(32)}:${"00".repeat(64)}`;
/** `lane` is where the check queues in the password pool (see `derive`). */
export async function passwordMatches(
  password: string,
  verifier: string,
  lane?: Lane,
) {
  const [version, salt, expected] = verifier.split(":");
  if (
    !Object.hasOwn(passes, version) ||
    !/^[a-f0-9]{64}$/.test(salt ?? "") ||
    !/^[a-f0-9]{128}$/.test(expected ?? "")
  )
    return false;
  const actual = await derive(
    password,
    Buffer.from(salt, "hex"),
    passes[version as keyof typeof passes],
    lane,
  );
  const known = Buffer.from(expected, "hex");
  return known.length === actual.length && timingSafeEqual(known, actual);
}
export function seal(value: string, key: Buffer, user: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`pulserill:totp:v1:${user}`));
  const data = Buffer.concat([cipher.update(value), cipher.final()]);
  return [nonce, cipher.getAuthTag(), data]
    .map((part) => part.toString("base64url"))
    .join(".");
}
export function unseal(value: string, key: Buffer, user: string) {
  const [nonce, tag, data] = value
    .split(".")
    .map((part) => Buffer.from(part, "base64url"));
  const cipher = createDecipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`pulserill:totp:v1:${user}`));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(data), cipher.final()]).toString();
}
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function totpSecret() {
  const bytes = randomBytes(20);
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  return bits
    .match(/.{5}/g)!
    .map((value) => alphabet[parseInt(value, 2)])
    .join("");
}
export function totp(secret: string, step = Math.floor(Date.now() / 30000)) {
  const bits = [...secret]
    .map((character) =>
      alphabet.indexOf(character).toString(2).padStart(5, "0"),
    )
    .join("");
  const key = Buffer.from(
    bits.match(/.{8}/g)!.map((value) => parseInt(value, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac.at(-1)! & 15;
  return ((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000)
    .toString()
    .padStart(6, "0");
}
export function validStep(
  secret: string,
  code: string,
  lastStep: number,
  now = Date.now(),
) {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(now / 30000);
  for (const candidate of [step, step - 1, step + 1]) {
    if (
      candidate > lastStep &&
      timingSafeEqual(Buffer.from(totp(secret, candidate)), Buffer.from(code))
    )
      return candidate;
  }
  return null;
}
export const recoveryHash = (code: string, key: Buffer) =>
  createHmac("sha256", key).update(`recovery:${code}`).digest("hex");
