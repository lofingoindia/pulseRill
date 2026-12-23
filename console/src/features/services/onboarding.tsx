import { Select } from "../../components/select";
import { useState } from "react";
import { request, apiUrl } from "../../api/client";
import { Link } from "react-router-dom";
import { Check, CheckCircle2, ArrowRight, Radio, KeyRound } from "lucide-react";
import { useScope, useResource } from "../../hooks/data";
import { useAction } from "../../hooks/action";
import { useToast } from "../../components/toast";
import { useAuth } from "../auth/context";
import type {
  Registry,
  Source,
  Envelope,
  KeyChange,
  Service,
  Metrics,
} from "../../api/types";
import { profiles, serviceId, type Profile } from "../../lib/profiles";
import { kindFor } from "../../lib/metrics";
import { profileRegistration, readAdvanced } from "../../lib/registration";
import { AdvancedRegistrationFields } from "./advanced-registration";
import "../../styles/pages/services.css";
import {
  Dialog,
  ErrorText,
  Notice,
  CodeBlock,
  Submit,
  Status,
} from "../../components/ui";
import { envSnippet, sdkSnippet, installation } from "../integrations/snippets";
import { Field, Form } from "../../components/form";
const profileSummary: Record<Profile, string> = {
  api: "HTTP requests, errors, latency and process health.",
  worker: "Job runs, failures, duration and backlog.",
  mysql: "Query volume, failures, latency and connection pool.",
  postgresql: "Query volume, failures, latency and connection pool.",
  clickhouse: "Query volume, failures and latency.",
  redis: "Commands, latency, clients, memory and cache hits.",
  rabbitmq: "Publishing, delivery, acknowledgements and broker state.",
  bullmq: "Jobs started, completed, stalled and failed.",
  jobs: "Existing SQL or scheduled jobs reported as queue work.",
};
const steps = ["Name", "Integration", "Connect"];
export function Onboarding({ onClose }: { onClose: () => void }) {
  const { scope, params } = useScope(),
    { session } = useAuth(),
    action = useAction();
  const [step, setStep] = useState(1),
    [name, setName] = useState(""),
    [description, setDescription] = useState(""),
    [profile, setProfile] = useState<Profile>("api"),
    [routes, setRoutes] = useState("/health"),
    [queue, setQueue] = useState("orders"),
    [vhost, setVhost] = useState(""),
    [queueRole, setQueueRole] = useState("observer"),
    [source, setSource] = useState<Source | null>(null),
    [token, setToken] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [issuing, setIssuing] = useState(false);
  const toast = useToast();
  const service = useResource<Service>(
    `services/${source?.service ?? "pending"}`,
    { service: source?.service },
    Boolean(source),
  );
  const verificationMetric =
    source?.metricNames.find((value) => value.endsWith("duration")) ??
    source?.metricNames[0];
  const metrics = useResource<Metrics>(
    "metrics",
    {
      service: source?.service,
      metric: verificationMetric,
      aggregate: ["counter", "histogram"].includes(
        kindFor(verificationMetric ?? ""),
      )
        ? "1"
        : undefined,
      limit: 120,
    },
    Boolean(source && verificationMetric),
  );
  const heartbeat = service.value?.data.freshness != null,
    measurement = Boolean(metrics.value?.data.points.length);
  // Re-read the registration for its current revision, then issue the key.
  const issueKey = async () => {
    if (!source || !session) return;
    let registry: Envelope<Registry>;
    try {
      registry = await request<Envelope<Registry>>(
        apiUrl("registrations", scope),
      );
    } catch (error) {
      toast.error("Couldn't load the service", (error as Error).message);
      return;
    }
    const current = registry.data.services.find(
      (value) => value.service === source.service,
    );
    if (!current) {
      toast.error(
        "Service not found",
        "It may have been removed. Check the Services list.",
      );
      return;
    }
    setSource(current);
    const result = await action.run<Envelope<KeyChange>>(
      "/console/api/credentials",
      {
        action: "issue",
        ...scope,
        service: source.service,
        owner: session.user.username,
        revision: current.revision,
        reason: "Console onboarding issued scoped ingest credential",
      },
      undefined,
      "Ingest key issued",
    );
    if (result?.data.token) setToken(result.data.token);
  };
  return (
    <Dialog
      title="Add a service"
      onClose={() => {
        setToken(null);
        onClose();
      }}
      wide
    >
      <div className="wizard-header">
        <ol className="wizard-steps" aria-label="Progress">
          {steps.map((title, index) => (
            <li
              key={title}
              className={
                step === index + 1 ? "active" : step > index + 1 ? "done" : ""
              }
              aria-current={step === index + 1 ? "step" : undefined}
            >
              <b aria-hidden="true">
                {step > index + 1 ? <Check size={13} /> : index + 1}
              </b>
              {title}
            </li>
          ))}
        </ol>
        <span className="wizard-scope">
          {scope.app} / {scope.environment}
        </span>
      </div>
      <ErrorText error={action.error} />
      {step === 1 ? (
        <Form
          onSubmit={(event) => {
            event.preventDefault();
            setStep(2);
          }}
        >
          <Field
            label="Service name"
            hint={
              serviceId(name) ? (
                <>
                  Identity <span className="mono">{serviceId(name)}</span> —
                  used by the SDK and in URLs. It can't be changed later.
                </>
              ) : (
                "A readable name. The identity is derived from it."
              )
            }
          >
            <input
              required
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
              placeholder="e.g. Orders API"
            />
          </Field>
          <Field
            label={
              <>
                Description <span className="optional">optional</span>
              </>
            }
          >
            <textarea
              maxLength={1000}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="What does this service do?"
            />
          </Field>
          <div className="form-actions">
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                setToken(null);
                onClose();
              }}
            >
              Cancel
            </button>
            <button className="button primary">
              Continue <ArrowRight size={16} />
            </button>
          </div>
        </Form>
      ) : step === 2 ? (
        <Form
          onChange={() => setPreview(null)}
          onSubmit={async (event) => {
            event.preventDefault();
            let advanced;
            try {
              advanced = readAdvanced(new FormData(event.currentTarget));
            } catch (error) {
              action.setError(error as Error);
              return;
            }
            const result = await action.run<Envelope<Registry>>(
              "/console/onboarding",
              {
                ...scope,
                name,
                description,
                profile,
                ...(advanced ? { advanced } : {}),
                ...(["rabbitmq", "bullmq", "jobs"].includes(profile)
                  ? {
                      queue,
                      queueRole,
                      ...(profile === "rabbitmq" && vhost ? { vhost } : {}),
                    }
                  : {}),
                routes:
                  profile === "api"
                    ? routes
                        .split("\n")
                        .map((route) => route.trim())
                        .filter(Boolean)
                    : [],
              },
              undefined,
              `${name} registered`,
            );
            if (result) {
              const created = result.data.services.find(
                (value) => value.service === result.service,
              );
              if (created) {
                setSource(created);
                setStep(3);
              }
            }
          }}
        >
          <Field
            label="Integration profile"
            hint={
              <>
                {profileSummary[profile]} The type can't be changed after
                registration.
              </>
            }
          >
            <Select
              value={profile}
              onChange={(event) => setProfile(event.target.value as Profile)}
            >
              {Object.entries(profiles).map(([id, value]) => (
                <option value={id} key={id}>
                  {value.name}
                </option>
              ))}
            </Select>
          </Field>
          {profile === "api" && (
            <Field
              label="Approved HTTP route templates"
              hint="One template per line, up to 100. Use patterns like /orders/:id — never customer IDs or query strings."
            >
              <textarea
                value={routes}
                onChange={(event) => setRoutes(event.target.value)}
                rows={3}
              />
            </Field>
          )}
          {["rabbitmq", "bullmq", "jobs"].includes(profile) && (
            <div className="form-grid">
              <Field
                label="Reviewed queue alias"
                hint="Safe bounded alias used by the owner’s existing queue. Never a broker URL or customer identifier."
              >
                <input
                  value={queue}
                  onChange={(event) => setQueue(event.target.value)}
                  required
                  pattern="[a-zA-Z0-9][a-zA-Z0-9._:\-]{0,95}"
                  data-format="Start with a letter or digit; then letters, digits, . _ : or -."
                  maxLength={96}
                />
              </Field>
              {profile === "rabbitmq" && (
                <Field
                  label={
                    <>
                      Reviewed vhost alias{" "}
                      <span className="optional">optional</span>
                    </>
                  }
                >
                  <input
                    value={vhost}
                    onChange={(event) => setVhost(event.target.value)}
                    pattern="[a-zA-Z0-9][a-zA-Z0-9._:\-]{0,95}"
                    data-format="Start with a letter or digit; then letters, digits, . _ : or -."
                    maxLength={96}
                  />
                </Field>
              )}
              <Field
                label="Integration role"
                hint="Descriptive only; this grants no broker permissions."
              >
                <Select
                  value={queueRole}
                  onChange={(event) => setQueueRole(event.target.value)}
                >
                  <option value="observer">Observer</option>
                  <option value="producer">Producer</option>
                  <option value="consumer">Consumer / worker</option>
                </Select>
              </Field>
            </div>
          )}
          <AdvancedRegistrationFields profile={profile} />
          <button
            type="button"
            className="button secondary review-button"
            onClick={(event) => {
              try {
                const form = new FormData(event.currentTarget.form!);
                const contract = profileRegistration({
                  ...scope,
                  name,
                  profile,
                  routes:
                    profile === "api"
                      ? routes
                          .split("\n")
                          .map((value) => value.trim())
                          .filter(Boolean)
                      : [],
                  queue,
                  vhost: vhost || undefined,
                  queueRole: queueRole as "observer" | "producer" | "consumer",
                  advanced: readAdvanced(form),
                });
                setPreview(JSON.stringify(contract, null, 2));
                action.setError(null);
              } catch (error) {
                action.setError(error as Error);
                setPreview(null);
              }
            }}
          >
            Review complete registration
          </button>
          {preview && (
            <CodeBlock
              label="Registration review · re-review after changing fields"
              value={preview}
            />
          )}
          <p className="panel-note">
            Creating the service registers it. You'll issue its ingest key in
            the next step. If the connection drops, check the Services list
            before retrying.
          </p>
          <div className="form-actions">
            <button
              type="button"
              className="button secondary"
              onClick={() => setStep(1)}
            >
              Back
            </button>
            <Submit pending={action.pending}>Create service</Submit>
          </div>
        </Form>
      ) : (
        source && (
          <>
            <div className="registered-banner">
              <CheckCircle2 size={22} aria-hidden="true" />
              <div>
                <h3>{source.displayName} is registered</h3>
                <p>
                  {heartbeat && measurement
                    ? "Receiving authenticated telemetry"
                    : "Registered — awaiting SDK"}
                </p>
              </div>
              <Status value={service.value?.data.status ?? "Unknown"} />
            </div>
            {!token ? (
              <>
                <p className="key-prompt">
                  <KeyRound size={16} aria-hidden="true" />
                  Generate an ingest key scoped only to this service. It's shown
                  once, so have the service's secret manager ready.
                </p>
                <button
                  className="button primary key-generate"
                  disabled={action.pending || issuing}
                  onClick={async () => {
                    if (issuing) return;
                    setIssuing(true);
                    try {
                      await issueKey();
                    } finally {
                      setIssuing(false);
                    }
                  }}
                >
                  Generate ingest key
                </button>
              </>
            ) : (
              <>
                <Notice tone="warning">
                  Copy this key into the service's secret manager now. Closing
                  this dialog clears it, and it can't be retrieved again.
                </Notice>
                <CodeBlock
                  label="Source environment · contains one-time ingest secret"
                  value={envSnippet(source, token)}
                />
                <CodeBlock
                  label="Private SDK installation"
                  value={installation}
                />
                <CodeBlock
                  label="Node.js integration"
                  value={sdkSnippet(source)}
                />
              </>
            )}
            <div className="verification">
              <h3>
                <Radio size={17} />
                First-data verification
              </h3>
              <ErrorText error={service.error ?? metrics.error} />
              <div>
                {heartbeat ? (
                  <CheckCircle2 size={16} />
                ) : (
                  <span className="pending-dot" />
                )}
                Authenticated heartbeat{" "}
                {heartbeat ? "received" : "awaiting source"}
              </div>
              <div>
                {measurement ? (
                  <CheckCircle2 size={16} />
                ) : (
                  <span className="pending-dot" />
                )}
                Registered measurements{" "}
                {measurement ? "received" : "awaiting source"}
              </div>
              <small>
                Checks update automatically. Keep sending heartbeats — a single
                startup signal goes stale.
              </small>
            </div>
            <div className="form-actions">
              <Link
                className="button secondary"
                to={`/services/${source.service}?${params.toString()}`}
                onClick={() => {
                  setToken(null);
                  onClose();
                }}
              >
                Open service dashboard <ArrowRight size={16} />
              </Link>
            </div>
          </>
        )
      )}
    </Dialog>
  );
}
