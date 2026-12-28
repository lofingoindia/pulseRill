import type { Store } from "./store.js";

// A retry can gain a span when a future timestamp enters the allowed window
// or a service is enabled. Freeze just those exclusions before the insert.
// A group is identified by its ordinal in the original, token-bound export.
export type Exclusions = { cutoff: number; oldest: number; denied: string; ratio?: number | null };
export type Admission = { token: string; proposed?: Exclusions; sampling?: {app:string; bucket:number} };
export type CheckAdmission = (input: Admission) => Promise<Exclusions | null>;

// Two bits per resource group, with three groups per URL-safe character.
// Trailing groups without a refusal need no storage.
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export const maxAdmissionGroups = 64000 * 3;
// Every gateway polls all tokens each 5 seconds: about 700 KB at the limit.
export const maxDecisions = 10000;
export function encodeDenials(reasons: number[]) {
  let encoded = "";
  for (let i = 0; i < reasons.length; i += 3) {
    encoded += alphabet[(reasons[i] || 0) | (reasons[i+1] << 2) | (reasons[i+2] << 4)];
  }
  return encoded;
}

export function deniedReason(encoded: string | undefined, index: number) {
  const group = encoded?.[Math.floor(index / 3)];
  if (!group) return;
  const reason = (alphabet.indexOf(group) >> (index % 3 * 2)) & 3;
  return reason === 1 ? "source_disabled" : reason === 2 ? "unknown_source" : undefined;
}

export function partialTokens(store: Store, now: number) {
  store.run("DELETE FROM gateway_exclusions WHERE expires<=?", now);
  return store.all<{token:string}>("SELECT token FROM gateway_exclusions").map(r => r.token);
}

export function checkAdmission(store: Store, input: Admission, now = Date.now()): Exclusions | null {
  const {token, proposed} = input;
  const prior = store.one<Exclusions>(
    "SELECT cutoff,oldest,denied,ratio FROM gateway_exclusions WHERE token=? AND expires>?", token, now);
  if (prior) return prior;
  let decision = proposed;
  if (input.sampling) {
    const {app,bucket} = input.sampling;
    const current = store.one<{ratios:string}>("SELECT ratios FROM gateway_sampling WHERE bucket=?", bucket);
    const ratios = current ? JSON.parse(current.ratios) : {};
    const ratio = Object.hasOwn(ratios,app) ? ratios[app] : 1;
    decision = {...(proposed ?? {cutoff:Number.MAX_SAFE_INTEGER,oldest:0,denied:""}),ratio};
    // A published interval is already durable. Freeze an early sender's
    // choice if the interval could still be scheduled after the first write.
    if (!proposed && bucket <= Math.floor(now/10000)+1) return decision;
  }
  if (!decision) return null;
  // The control plane has one synchronous owner. At capacity a decision is
  // not shared; tokens still prevent a false acknowledgement.
  if (store.one<{n:number}>("SELECT count(*) AS n FROM gateway_exclusions")!.n >= maxDecisions) return decision;
  store.run("INSERT OR REPLACE INTO gateway_exclusions VALUES(?,?,?,?,?,?)",
    token, decision.cutoff, decision.oldest, decision.denied, decision.ratio ?? null, now + 600000);
  return decision;
}
