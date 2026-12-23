import { useState } from "react";
import { Plus, KeyRound, LoaderCircle } from "lucide-react";
import { useAuth } from "../auth/context";
import { useScope, useResource } from "../../hooks/data";
import { useAction } from "../../hooks/action";
import type {
  Credential,
  Credentials,
  Source,
  Envelope,
  KeyChange,
} from "../../api/types";
import {
  Panel,
  Table,
  Dialog,
  Notice,
  Reason,
  Submit,
  CodeBlock,
  DataState,
  Empty,
} from "../../components/ui";
import { ago, date } from "../../lib/metrics";

const feedback = {
  issue: "Ingest key issued",
  rotate: "Key rotated",
  revoke: "Key revoked",
  disable: "Key disabled",
  enable: "Key re-enabled",
  hide: "Key hidden",
} as const;
function keyState(value: Credential) {
  if (value.revokedAt) return { label: "Permanently revoked", tone: "down" };
  if (!value.eligible) return { label: "Expired", tone: "unknown" };
  if (value.disabledAt !== null) return { label: "Disabled", tone: "degraded" };
  if (value.active)
    return value.expiresAt
      ? { label: "Active · expiring", tone: "degraded" }
      : { label: "Active", tone: "healthy" };
  return { label: "Expired", tone: "unknown" };
}
import { envSnippet } from "../integrations/snippets";
import { Tooltip } from "../../components/tooltip";
import { Field, Form } from "../../components/form";
export default function CredentialPanel({ source }: { source: Source }) {
  const { scope } = useScope(),
    { session } = useAuth(),
    action = useAction(),
    credentials = useResource<Credentials>("credentials", {
      service: source.service,
    });
  const [operation, setOperation] = useState<{
      action: "issue" | "rotate" | "revoke" | "disable" | "enable" | "hide";
      credential?: Credential;
    } | null>(null),
    [reveal, setReveal] = useState<KeyChange | null>(null);
  const allowed = session?.user.role !== "Viewer";
  return (
    <>
      <Panel
        title="Service ingest keys"
        aside={
          allowed && (
            <button
              className="button secondary"
              onClick={() => setOperation({ action: "issue" })}
              disabled={!source.policy.enabled}
            >
              <Plus size={15} />
              Issue key
            </button>
          )
        }
      >
        <p className="panel-note">
          Keys let <span className="mono">{source.service}</span> send telemetry
          to {scope.app} / {scope.environment}. A key's secret is shown once,
          when it is issued.
        </p>
        {!source.policy.enabled && (
          <Notice tone="warning">
            Ingestion is suspended for this service, so every key is refused.
            Resume it under Settings before issuing or rotating keys.
          </Notice>
        )}
        <DataState state={credentials}>
          {credentials.value?.data.credentials.length ? (
            <Table
              rows={credentials.value.data.credentials}
              rowKey={(value) => value.id}
              columns={[
                {
                  title: "Key",
                  render: (value) => (
                    <span className="mono key-id">
                      <KeyRound size={14} aria-hidden="true" />
                      {value.id}
                    </span>
                  ),
                },
                {
                  title: "Status",
                  render: (value) => {
                    const state = keyState(value);
                    return (
                      <span className={`status ${state.tone}`}>
                        <span className="status-dot" />
                        {state.label}
                      </span>
                    );
                  },
                },
                {
                  title: "Issued",
                  render: (value) => (
                    <span>
                      {date(value.created)}
                      <small>by {value.owner}</small>
                    </span>
                  ),
                },
                {
                  title: "Last used",
                  render: (value) =>
                    value.lastUsed == null ? (
                      <span className="muted">Never</span>
                    ) : (
                      <Tooltip focusable content={date(value.lastUsed)}>
                        <span>{ago(value.lastUsed)}</span>
                      </Tooltip>
                    ),
                },
                {
                  title: "Expiry",
                  render: (value) =>
                    value.expiresAt ? date(value.expiresAt) : "No deadline",
                },
                {
                  title: "Actions",
                  render: (value) =>
                    allowed && (
                      <div className="row-actions">
                        {value.eligible ? (
                          <button
                            className="text-button"
                            onClick={() =>
                              setOperation({
                                action:
                                  value.disabledAt !== null
                                    ? "enable"
                                    : "disable",
                                credential: { ...value },
                              })
                            }
                          >
                            {value.disabledAt !== null
                              ? "Re-enable"
                              : "Disable"}
                          </button>
                        ) : (
                          <button
                            className="text-button"
                            onClick={() =>
                              setOperation({
                                action: "hide",
                                credential: { ...value },
                              })
                            }
                          >
                            Hide obsolete key
                          </button>
                        )}
                        <button
                          className="text-button"
                          disabled={!value.active || !source.policy.enabled}
                          onClick={() =>
                            setOperation({
                              action: "rotate",
                              credential: { ...value },
                            })
                          }
                        >
                          Rotate
                        </button>
                        <button
                          className="text-button danger"
                          disabled={Boolean(value.revokedAt)}
                          onClick={() =>
                            setOperation({
                              action: "revoke",
                              credential: { ...value },
                            })
                          }
                        >
                          Revoke
                        </button>
                      </div>
                    ),
                },
              ]}
            />
          ) : (
            <Empty
              title="No ingest keys yet"
              icon={<KeyRound size={20} />}
              action={
                allowed &&
                source.policy.enabled && (
                  <button
                    className="button primary"
                    onClick={() => setOperation({ action: "issue" })}
                  >
                    <Plus size={15} /> Issue the first key
                  </button>
                )
              }
            >
              Issue a key, store it in the service's secret manager and connect
              the SDK.
            </Empty>
          )}
        </DataState>
        {credentials.value?.data.truncated && (
          <Notice>
            The latest 100 records are shown. Active-key admission counts every
            retained record.
          </Notice>
        )}
        <details className="evidence-details key-lifecycle">
          <summary>Disable, revoke and hide explained</summary>
          <Notice>
            Disable affects only this key and can be reversed while it remains
            unrevoked and unexpired. Hide removes only obsolete metadata from
            this list; its identifier, telemetry, receipts and audit remain.
            Disabled eligible keys still count toward the four-key limit. Source
            ingestion suspension is separate and affects every key.
          </Notice>
        </details>
      </Panel>
      {operation && (
        <Dialog
          title={
            operation.action === "issue"
              ? "Issue a scoped ingest key"
              : operation.action === "rotate"
                ? "Rotate ingest key"
                : operation.action === "revoke"
                  ? "Permanently revoke key"
                  : operation.action === "disable"
                    ? "Disable ingest key"
                    : operation.action === "enable"
                      ? "Re-enable ingest key"
                      : "Hide obsolete key"
          }
          onClose={() => setOperation(null)}
        >
          <p>
            {operation.action === "revoke"
              ? "This credential will stop authorizing ingestion. It cannot be restored. Historical observations and audit records remain."
              : operation.action === "disable"
                ? "This specific key will stop authorizing ingestion. Other valid keys remain usable."
                : operation.action === "enable"
                  ? "Restore this same eligible key. Source suspension, revocation and expiry remain enforced. No secret will be revealed."
                  : operation.action === "hide"
                    ? "Hide this revoked or expired credential from the list. Its identifier and all history remain intact. This action is audited."
                    : "The new secret will be shown once. Keep the current source credential until the replacement is installed and verified."}
          </p>
          <p className="operation-target">
            <KeyRound size={14} aria-hidden="true" />
            <span className="mono">
              {operation.credential?.id ?? source.service}
            </span>
          </p>
          {action.failure && (
            <Notice>
              Do not blindly retry if the outcome is uncertain. Close this
              dialog, refresh metadata and inspect newly issued records.
              Deliberately rotate or revoke a key whose secret was lost.
            </Notice>
          )}
          <Form
            onSubmit={async (event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const body =
                operation.action === "issue"
                  ? {
                      action: "issue",
                      ...scope,
                      service: source.service,
                      owner: session!.user.username,
                      revision: source.revision,
                      reason: data.get("reason"),
                    }
                  : {
                      action: operation.action,
                      ...scope,
                      id: operation.credential!.id,
                      revision: operation.credential!.revision,
                      reason: data.get("reason"),
                      ...(operation.action === "rotate"
                        ? { overlapSeconds: Number(data.get("overlap")) }
                        : {}),
                    };
              const result = await action.run<Envelope<KeyChange>>(
                "/console/api/credentials",
                body,
                undefined,
                feedback[operation.action],
              );
              if (result) {
                setOperation(null);
                if (result.data.token) setReveal(result.data);
              }
            }}
          >
            {operation.action === "rotate" && (
              <Field
                label="Overlap in seconds"
                hint="0 revokes the previous key immediately. Maximum 15 minutes; an existing earlier expiry remains enforced."
              >
                <input
                  name="overlap"
                  type="number"
                  min={0}
                  max={900}
                  defaultValue={60}
                  required
                />
              </Field>
            )}
            <Reason />
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => setOperation(null)}
              >
                Cancel
              </button>
              {operation.action === "revoke" ? (
                <button
                  className="button primary danger"
                  type="submit"
                  disabled={action.pending}
                >
                  {action.pending && (
                    <LoaderCircle size={15} className="spin" />
                  )}
                  Revoke permanently
                </button>
              ) : (
                <Submit pending={action.pending}>
                  {operation.action === "rotate"
                    ? "Rotate and reveal key"
                    : operation.action === "issue"
                      ? "Issue and reveal key"
                      : operation.action === "disable"
                        ? "Disable key"
                        : operation.action === "enable"
                          ? "Re-enable key"
                          : "Hide obsolete key"}
                </Submit>
              )}
            </div>
          </Form>
        </Dialog>
      )}
      {reveal?.token && (
        <Dialog
          title="Copy your one-time ingest key"
          onClose={() => setReveal(null)}
          wide
        >
          <Notice tone="warning">
            Copy this key into the service's secret manager now. It can't be
            shown again after you close this dialog.
          </Notice>
          <CodeBlock label="One-time ingest key" value={reveal.token} />
          <CodeBlock
            label="Source environment"
            value={envSnippet(source, reveal.token)}
          />
          {reveal.previous && (
            <p>
              The previous key expires at {date(reveal.previous.expiresAt)}.
              Verify ingestion with the replacement before retiring it.
            </p>
          )}
          <div className="form-actions">
            <button className="button primary" onClick={() => setReveal(null)}>
              I stored the key securely
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
