import { createHmac, timingSafeEqual } from "node:crypto";
import { hash, type Credential } from "./store.js";
import { MonitorError } from "./protocol.js";
import { canonicalJson } from "../sdk/canonical.js";

type ActorAssertion = {
  actor: string;
  timestamp: number;
  nonce: string;
  signature: string;
};
export function actorSignature(
  key: string,
  credentialId: string,
  method: string,
  path: string,
  body: unknown,
  assertion: Omit<ActorAssertion, "signature">,
) {
  return createHmac("sha256", key)
    .update(
      [
        credentialId,
        method,
        path,
        hash(canonicalJson(body)),
        assertion.actor,
        assertion.timestamp,
        assertion.nonce,
      ].join("\n"),
    )
    .digest("hex");
}
export function verifyActor(
  key: string | undefined,
  credential: Credential,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
) {
  if (!key) throw new MonitorError(503, "actor_key_not_configured");
  const actor = headers["x-monitor-actor"],
    nonce = headers["x-monitor-nonce"],
    signature = headers["x-monitor-signature"],
    timestamp = Number(headers["x-monitor-time"]);
  if (
    typeof actor !== "string" ||
    !/^[a-zA-Z0-9._:-]{1,96}$/.test(actor) ||
    typeof nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(nonce) ||
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !Number.isSafeInteger(timestamp) ||
    Math.abs(now - timestamp) > 30000
  )
    throw new MonitorError(403, "actor_assertion_invalid");
  const expected = actorSignature(key, credential.id, method, path, body, {
    actor,
    timestamp,
    nonce,
  });
  if (
    !timingSafeEqual(
      Buffer.from(signature, "hex"),
      Buffer.from(expected, "hex"),
    )
  )
    throw new MonitorError(403, "actor_assertion_invalid");
  return { actor, timestamp, nonce };
}
