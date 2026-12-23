import type { Capability, Queue } from "../api/types.js";

// The first capability a queue reports under one of these names.
function find(queue: Queue, names: string[]): Capability | undefined {
  return names
    .map((name) =>
      queue.current?.capabilities.find((value) => value.name === name),
    )
    .find(Boolean);
}

/** The headline backlog figure for an engine; other states stay in the detail. */
export const backlog = (queue: Queue) =>
  find(queue, ["ready", "waiting", "backlog"]);

/** Seconds the oldest waiting message or job has waited; null when not measured. */
export function oldestAge(queue: Queue): number | null {
  const age = find(queue, ["oldest_message_age", "oldest_eligible_age"]);
  return age?.state === "available" ? (age.value ?? null) : null;
}
