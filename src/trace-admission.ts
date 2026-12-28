import type { Store } from "./store.js";

// A retry can gain a span when a future timestamp enters the allowed window
// or a service is enabled. Freeze just those exclusions before the insert.
// A group is identified by its ordinal in the original, token-bound export.
export type Exclusions = { cutoff: number; denied: string };
export type Admission = { token: string; proposed?: Exclusions };
export type CheckAdmission = (input: Admission) => Promise<Exclusions | null>;

export function partialTokens(store: Store, now: number) {
  store.run("DELETE FROM gateway_exclusions WHERE expires<=?", now);
  return store.all<{token:string}>("SELECT token FROM gateway_exclusions").map(r => r.token);
}

export function checkAdmission(store: Store, input: Admission, now = Date.now()): Exclusions | null {
  const {token, proposed} = input;
  const prior = store.one<Exclusions>(
    "SELECT cutoff,denied FROM gateway_exclusions WHERE token=? AND expires>?", token, now);
  if (prior) return prior;
  if (!proposed) return null;
  // The control plane has one synchronous owner. Refuse new exceptions at
  // capacity rather than evicting a decision still needed by another gateway.
  if (store.one<{n:number}>("SELECT count(*) AS n FROM gateway_exclusions")!.n >= 100000)
    throw Error("admission_capacity");
  store.run("INSERT OR REPLACE INTO gateway_exclusions VALUES(?,?,?,?)",
    token, proposed.cutoff, proposed.denied, now + 600000);
  return proposed;
}
