import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Store } from "./store.js";
import { code } from "./protocol.js";
import { pinnedRequest, validateTarget } from "./network.js";
import { ExpectedError, issuesMessage, readJsonFile } from "./expected-error.js";

const probeSchema = z
  .object({
    app: code,
    environment: code,
    service: code,
    instance: code,
    url: z.string().max(2048),
    addresses: z.array(z.string()).min(1).max(8),
    credentialEnv: z.string().regex(/^[A-Z][A-Z0-9_]{1,80}$/),
    targetTokenEnv: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{1,80}$/)
      .optional(),
    allowLoopback: z.boolean().default(false),
    intervalSeconds: z.number().int().min(15).max(3600).default(60),
  })
  .strict();

export function startProbes(
  store: Store,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!env.HM_PROBES_FILE) return () => {};
  let input: unknown;
  try {
    input = readJsonFile(env.HM_PROBES_FILE);
  } catch (error) {
    throw new ExpectedError(`HM_PROBES_FILE: ${(error as Error).message}`, { cause: error });
  }
  const parsed = z.array(probeSchema).max(20).safeParse(input);
  if (!parsed.success)
    throw new ExpectedError(`HM_PROBES_FILE: ${issuesMessage(parsed.error.issues)}`);
  const specs = parsed.data;
  let active = 0,
    stopped = false;
  const controllers = new Set<AbortController>();
  const timers: ReturnType<typeof setInterval>[] = [];
  // Two probes run at a time; the other due ones wait here, first in first out.
  const waiting: (() => Promise<void>)[] = [];
  const startWaiting = () => {
    while (active < 2) {
      const probe = waiting.shift();
      if (!probe) return;
      active++;
      void probe().finally(() => {
        active--;
        startWaiting();
      });
    }
  };
  for (const spec of specs) {
    if (spec.intervalSeconds < store.config.minProbeSeconds)
      throw new ExpectedError("Probe interval exceeds deployment safety bound");
    const credential = store.authenticate(
      `Bearer ${env[spec.credentialEnv] ?? ""}`,
    );
    if (
      credential.spec.role !== "ingest" ||
      credential.spec.service !== spec.service
    )
      throw new ExpectedError("Probe credential must own its registered source");
    store.authorized(credential, spec);
    const target = {
      url: spec.url,
      addresses: spec.addresses,
      allowLoopback: spec.allowLoopback,
      token: spec.targetTokenEnv ? env[spec.targetTokenEnv] : undefined,
    };
    if (spec.targetTokenEnv && !target.token)
      throw new ExpectedError("Probe target credential is missing");
    validateTarget(target);
    const boot = randomUUID();
    let sequence = 0,
      running = false;
    let lastDue = 0;
    const due = () => {
      if (running || stopped) return;
      const elapsed = Date.now() - lastDue;
      // Negative: the clock was turned back since, and the next probe would
      // not come until the old time returned.
      if (
        elapsed >= 0 &&
        elapsed <
          Math.max(spec.intervalSeconds, store.policy(spec).policy.probeSeconds) *
            1000
      )
        return;
      // The interval counts from the due time, not from the end of the wait: a
      // probe that starts just after a tick would miss its next tick.
      lastDue = Date.now();
      running = true;
      waiting.push(probe);
      startWaiting();
    };
    const probe = async () => {
      const controller = new AbortController();
      controllers.add(controller);
      const start = performance.now();
      let status: "Healthy" | "Down" = "Down",
        reason = "probe_failed";
      try {
        const response = await pinnedRequest(target, {
          signal: controller.signal,
        });
        if (response.status >= 200 && response.status < 300) {
          status = "Healthy";
          reason = "http_probe_succeeded";
        } else reason = "http_probe_failed";
      } catch {
      } finally {
        running = false;
        controllers.delete(controller);
      }
      if (stopped) return;
      const now = Date.now();
      try {
        // Revalidate the actual credential every observation, including after operator rotation.
        const current = store.authenticate(
          `Bearer ${env[spec.credentialEnv] ?? ""}`,
        );
        store.ingestHeartbeat(
          {
            version: 1,
            app: spec.app,
            environment: spec.environment,
            service: spec.service,
            instance: spec.instance,
            boot,
            sequence: ++sequence,
            start: now,
            end: now,
            status,
            reason,
            dependencies: [],
            capabilities: [
              {
                name: "probe_latency",
                state: "available",
                source: "probe",
                value: performance.now() - start,
                unit: "ms",
              },
            ],
          },
          current,
        );
      } catch {
        /* Storage/source failure is surfaced by readiness/freshness, never by a fabricated persisted success. */
      }
    };
    const timer = setInterval(() => {
      due();
    }, 15000);
    timer.unref();
    timers.push(timer);
    due();
  }
  return () => {
    stopped = true;
    waiting.length = 0;
    for (const timer of timers) clearInterval(timer);
    for (const controller of controllers) controller.abort();
  };
}
