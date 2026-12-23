/**
 * The answer of a callback typed as synchronous. A promise (an async callback
 * from JS or cast code) is no answer, and its rejection is swallowed so it
 * never reaches the host process (#173).
 */
export function syncAnswer<T>(value: T): T | undefined {
  if (typeof (value as PromiseLike<unknown> | undefined)?.then !== "function") return value;
  Promise.resolve(value).catch(() => {});
  return undefined;
}
