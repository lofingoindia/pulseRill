import { profiles, serviceId, type Profile } from "./profiles.js";
import type { Registration, Scope } from "../api/types.js";

type AdvancedRegistration = Partial<
  Pick<
    Registration,
    | "metricNames"
    | "labels"
    | "dependencies"
    | "expectedCadenceSeconds"
    | "queues"
    | "diagnostics"
  >
>;
export const labelKeys = [
  "route",
  "method",
  "outcome",
  "operation",
  "stage",
  "dependency",
  "queue",
  "vhost",
  "engine",
] as const;
export function profileRegistration(
  input: Scope & {
    name: string;
    profile: Profile;
    routes: string[];
    queue?: string;
    vhost?: string;
    queueRole?: "producer" | "consumer" | "observer";
    advanced?: AdvancedRegistration;
  },
): Registration {
  const profile = profiles[input.profile];
  const messaging = ["rabbitmq", "bullmq", "jobs"].includes(input.profile);
  const engine = input.profile === "jobs" ? "sql-jobs" : input.profile;
  const labels: Registration["labels"] =
    input.profile === "api"
      ? {
          route: input.routes,
          method: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
          outcome: ["success", "client_error", "server_error", "timeout"],
        }
      : messaging
        ? {
            engine: [engine],
            queue: [input.queue!],
            ...(input.vhost ? { vhost: [input.vhost] } : {}),
          }
        : {
            operation: ["query", "run"],
            engine: [input.profile === "worker" ? "sql-jobs" : input.profile],
          };
  return {
    app: input.app,
    environment: input.environment,
    service: serviceId(input.name),
    type: profile.type,
    displayName: input.name,
    metricNames: [...profile.metrics],
    dependencies: [],
    expectedCadenceSeconds: 60,
    ...(messaging
      ? {
          queues: [
            {
              engine: engine as "rabbitmq" | "bullmq" | "sql-jobs",
              queue: input.queue!,
              ...(input.vhost ? { vhost: input.vhost } : {}),
              role: input.queueRole ?? "observer",
              displayName: input.name,
              metrics: profile.metrics
                .filter((value) => value.startsWith("queue."))
                .slice(0, 32),
              capabilities:
                engine === "rabbitmq"
                  ? [
                      "ready",
                      "unacknowledged",
                      "consumers",
                      "terminal_ready",
                      "oldest_message_age",
                    ]
                  : engine === "bullmq"
                    ? [
                        "waiting",
                        "active",
                        "delayed",
                        "prioritized",
                        "waiting_children",
                        "paused",
                        "paused_waiting",
                        "completed_retained",
                        "failed_retained",
                        "metrics_completed_total",
                        "metrics_failed_total",
                        "workers",
                        "oldest_eligible_age",
                      ]
                    : ["waiting", "active", "oldest_eligible_age"],
            },
          ],
        }
      : {}),
    ...input.advanced,
    labels: {
      ...(input.advanced?.labels ?? labels),
      ...(input.profile === "api" ? { route: input.routes } : {}),
    },
  };
}

export function readAdvanced(form: FormData): AdvancedRegistration | undefined {
  if (form.get("advanced") !== "on") return undefined;
  const json = (name: string) => {
    const text = String(form.get(name) ?? "").trim();
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${name} must contain valid JSON.`);
    }
  };
  return {
    metricNames: form
      .getAll("metric")
      .map(String) as Registration["metricNames"],
    labels: json("Approved labels") ?? {},
    dependencies: String(form.get("dependencies") ?? "")
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean),
    expectedCadenceSeconds: Number(form.get("cadence")),
    ...(form.get("Reviewed queue tuples")
      ? { queues: json("Reviewed queue tuples") }
      : {}),
    ...(form.get("Diagnostic allowlists")
      ? { diagnostics: json("Diagnostic allowlists") }
      : {}),
  };
}
