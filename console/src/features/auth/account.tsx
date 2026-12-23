import {
  SectionNavigation,
  SectionPanel,
  EvidenceNote,
} from "../../components/workspace";
import { Select } from "../../components/select";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "./context";
import { useScope } from "../../hooks/data";
import { request } from "../../api/client";
import type { User } from "../../api/types";
import {
  PageHeading,
  Panel,
  Table,
  Dialog,
  Notice,
  CodeBlock,
  ErrorText,
  Submit,
  Reason,
  Skeleton,
  Empty,
  Status,
} from "../../components/ui";
import { ago, date } from "../../lib/metrics";
import { sessionEnded, useToast } from "../../components/toast";
import {
  History,
  KeyRound,
  Layers,
  LogOut,
  MonitorSmartphone,
  Search,
  ShieldCheck,
  UserPlus,
} from "lucide-react";
import "../../styles/pages/account.css";
import { Field, Form } from "../../components/form";
type Security = {
  sessions: {
    created: number;
    touched: number;
    expires: number;
  }[];
  audit: { at: number; action: string; target: string }[];
  recoveryCodesRemaining: number;
};
export default function AccountPage() {
  const { session, mutate, refresh } = useAuth(),
    { catalog, tick, params, update, refresh: refreshSecurity } = useScope(),
    navigate = useNavigate(),
    toast = useToast(),
    [security, setSecurity] = useState<Security | null>(null),
    [users, setUsers] = useState<User[]>([]),
    // Page loads and dialog validation keep separate errors, so a failed
    // page read never shows up inside a dialog and vice versa.
    [loadError, setLoadError] = useState<Error | null>(null),
    [dialogError, setDialogError] = useState<Error | null>(null),
    [pending, setPending] = useState(false),
    [loading, setLoading] = useState(true),
    [dialog, setDialog] = useState<
      "password" | "create" | "logout-all" | User | null
    >(null),
    [temporary, setTemporary] = useState<{
      username: string;
      password: string;
    } | null>(null),
    [securityAudit, setSecurityAudit] = useState<
      {
        id: number;
        at: number;
        actor: string;
        action: string;
        target: string;
      }[]
    >([]);
  const owner = session?.user.role === "Owner";
  const section =
    params.get("section") === "activity"
      ? "activity"
      : params.get("section") === "operators" && owner
        ? "operators"
        : "security";
  const [search, setSearch] = useState("");
  const filteredUsers = users.filter((value) =>
    `${value.username} ${value.role}`
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  useEffect(() => {
    const controller = new AbortController();
    // A re-read clears the previous error only once it has succeeded.
    let failure: Error | null = null;
    const failed = (error: Error) => {
      failure = error;
      if (!controller.signal.aborted) setLoadError(error);
    };
    const requests = [
      request<Security>("/console/auth/security", { signal: controller.signal })
        .then(setSecurity)
        .catch(failed),
    ];
    if (owner) {
      requests.push(
        request<User[]>("/console/auth/users", { signal: controller.signal })
          .then(setUsers)
          .catch(failed),
      );
      requests.push(
        request<{ data: typeof securityAudit }>("/console/auth/audit", {
          signal: controller.signal,
        })
          .then((value) => setSecurityAudit(value.data))
          .catch(failed),
      );
    }
    void Promise.all(requests).then(() => {
      if (controller.signal.aborted) return;
      setLoadError(failure);
      setLoading(false);
    });
    return () => controller.abort();
  }, [tick, owner]);
  // A new attempt supersedes the previous attempt's error toast.
  const failureToast = useRef<number | null>(null);
  const openDialog = (value: NonNullable<typeof dialog>) => {
    setDialogError(null);
    setDialog(value);
  };
  const recoveryLow = security != null && security.recoveryCodesRemaining <= 3;
  const initials = (session?.user.username ?? "?").slice(0, 2).toUpperCase();
  return (
    <div className="account-page">
      <PageHeading
        title="Account & security"
        description={
          session
            ? `Signed in as ${session.user.username} · ${session.user.role}`
            : undefined
        }
      />
      {loadError && (
        <Notice tone="error">
          <span>{loadError.message}</span>{" "}
          <button
            className="text-button"
            onClick={() => {
              setLoadError(null);
              refreshSecurity();
            }}
          >
            Retry account details
          </button>
        </Notice>
      )}
      <SectionNavigation
        id="account-sections"
        label="Account sections"
        value={section}
        items={[
          { value: "security", label: "Security & sessions" },
          ...(owner ? [{ value: "operators", label: "Operators" }] : []),
          { value: "activity", label: "Security activity" },
        ]}
        onChange={(value) => update({ section: value })}
      />
      <SectionPanel id="account-sections" value={section}>
        {section === "security" && (
          <>
            <div className="account-grid">
              <Panel title="Your account" className="account-identity">
                <div className="account-profile">
                  <span className="account-avatar" aria-hidden="true">
                    {initials}
                  </span>
                  <div>
                    <strong>{session?.user.username}</strong>
                    <span className="role-badge">{session?.user.role}</span>
                  </div>
                </div>
                <dl className="evidence-list">
                  <div>
                    <dt>MFA</dt>
                    <dd>
                      <span className="status healthy">
                        <ShieldCheck size={13} aria-hidden="true" />
                        TOTP enrolled
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt>Recovery codes remaining</dt>
                    <dd className={recoveryLow ? "warning-text" : undefined}>
                      {security?.recoveryCodesRemaining ?? "—"}
                      {recoveryLow && " · running low"}
                    </dd>
                  </div>
                </dl>
                <div className="account-actions">
                  <button
                    className="button secondary"
                    onClick={() => openDialog("password")}
                  >
                    <KeyRound size={15} /> Change password
                  </button>
                </div>
              </Panel>
              <Panel title="Access" className="account-access">
                <p className="panel-note">
                  {owner
                    ? "Owners administer the whole installation, within the collector's installed authority."
                    : "You can see and change only these application environments."}
                </p>
                <ul className="scope-chips" aria-label="Authorized scopes">
                  {session?.user.scopes.map((scope) => (
                    <li
                      className="scope-row"
                      key={scope.app + scope.environment}
                    >
                      <Layers size={13} aria-hidden="true" />
                      <span className="mono">
                        {scope.app} / {scope.environment}
                      </span>
                    </li>
                  ))}
                </ul>
                <EvidenceNote title="Console access">
                  <p>
                    Business-application sessions and tenant accounts grant no
                    Console access. Console roles never expose collector read or
                    admin credentials.
                  </p>
                </EvidenceNote>
              </Panel>
            </div>
            <Panel
              title="Active sessions"
              aside={
                <button
                  className="button secondary danger"
                  onClick={() => openDialog("logout-all")}
                >
                  <LogOut size={15} /> Sign out all sessions
                </button>
              }
            >
              {loading ? (
                <div className="panel-pad">
                  <Skeleton />
                </div>
              ) : security?.sessions.length ? (
                <Table
                  caption="Active sessions"
                  rows={security.sessions}
                  rowKey={(value) => value.created}
                  columns={[
                    {
                      title: "Started",
                      render: (value) => date(value.created),
                    },
                    {
                      title: "Last active",
                      render: (value) => ago(value.touched),
                    },
                    {
                      title: "Expires",
                      render: (value) => date(value.expires),
                    },
                  ]}
                />
              ) : (
                <Empty
                  title="No active sessions"
                  icon={<MonitorSmartphone size={20} />}
                >
                  Session details are unavailable right now.
                </Empty>
              )}
              <p className="panel-note account-note">
                Sessions end after 12 hours, or 30 minutes without activity.
                Changing an operator&rsquo;s access signs out their sessions.
              </p>
            </Panel>
          </>
        )}
        {owner && (
          <>
            {section === "operators" && (
              <Panel
                title="Operators"
                aside={
                  <button
                    className="button primary"
                    onClick={() => openDialog("create")}
                  >
                    <UserPlus size={15} /> Add operator
                  </button>
                }
              >
                <div className="operator-toolbar">
                  <label className="search account-search">
                    <Search size={16} aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="Search operators"
                      placeholder="Search by username or role"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                    />
                  </label>
                  {!loading && (
                    <span className="muted">
                      {filteredUsers.length} of {users.length}
                    </span>
                  )}
                </div>
                {loading ? (
                  <div className="panel-pad">
                    <Skeleton />
                  </div>
                ) : filteredUsers.length ? (
                  <Table
                    caption="Operators"
                    rows={filteredUsers}
                    rowKey={(value) => value.id}
                    columns={[
                      {
                        title: "Operator",
                        render: (value) => (
                          <span className="operator-name">
                            <span
                              className="account-avatar small"
                              aria-hidden="true"
                            >
                              {value.username.slice(0, 2).toUpperCase()}
                            </span>
                            <strong>{value.username}</strong>
                          </span>
                        ),
                      },
                      {
                        title: "Role",
                        render: (value) => (
                          <span className="role-badge">{value.role}</span>
                        ),
                      },
                      {
                        title: "Scope",
                        render: (value) =>
                          value.role === "Owner" ? (
                            <span className="muted">Whole installation</span>
                          ) : (
                            <span className="operator-scopes">
                              {value.scopes.map((scope) => (
                                <span
                                  className="tag"
                                  key={scope.app + scope.environment}
                                >
                                  {scope.app}/{scope.environment}
                                </span>
                              ))}
                            </span>
                          ),
                      },
                      {
                        title: "Status",
                        render: (value) => (
                          <span className="operator-status">
                            <Status
                              value={value.enabled ? "Enabled" : "Disabled"}
                            />
                            <small>
                              {value.mfa ? "MFA enrolled" : "MFA setup pending"}
                            </small>
                          </span>
                        ),
                      },
                      {
                        title: "Actions",
                        render: (value) =>
                          value.role !== "Owner" && (
                            <button
                              className="text-button"
                              onClick={() => openDialog(structuredClone(value))}
                            >
                              Manage access
                            </button>
                          ),
                      },
                    ]}
                  />
                ) : (
                  <Empty
                    title="No matching operators"
                    icon={<Search size={20} />}
                    action={
                      <button
                        className="button secondary"
                        onClick={() => setSearch("")}
                      >
                        Clear search
                      </button>
                    }
                  >
                    Try a different username or role.
                  </Empty>
                )}
              </Panel>
            )}
            {section === "activity" && (
              <Panel title="Installation security audit">
                {loading ? (
                  <div className="panel-pad">
                    <Skeleton />
                  </div>
                ) : securityAudit.length ? (
                  <Table
                    caption="Installation security audit"
                    rows={securityAudit}
                    rowKey={(value) => value.id}
                    columns={[
                      { title: "Time", render: (value) => date(value.at) },
                      {
                        title: "Action",
                        render: (value) => (
                          <span className="tag">
                            {value.action.replaceAll("_", " ")}
                          </span>
                        ),
                      },
                      {
                        title: "Actor",
                        render: (value) => (
                          <span className="mono">{value.actor}</span>
                        ),
                      },
                      {
                        title: "Target",
                        render: (value) => (
                          <span className="mono">{value.target}</span>
                        ),
                      },
                    ]}
                  />
                ) : (
                  <Empty
                    title="No security audit records"
                    icon={<History size={20} />}
                  >
                    Account and access changes will appear here.
                  </Empty>
                )}
                <p className="panel-note account-note">
                  Latest 50 records. Passwords, MFA seeds, tokens and recovery
                  codes are never recorded.
                </p>
              </Panel>
            )}
          </>
        )}
        {section === "activity" && (
          <Panel title="Your security activity">
            {loading ? (
              <div className="panel-pad">
                <Skeleton />
              </div>
            ) : security?.audit.length ? (
              <Table
                caption="Your security activity"
                rows={security.audit}
                rowKey={(value) => `${value.at}/${value.action}`}
                columns={[
                  { title: "Time", render: (value) => date(value.at) },
                  {
                    title: "Action",
                    render: (value) => (
                      <span className="tag">
                        {value.action.replaceAll("_", " ")}
                      </span>
                    ),
                  },
                ]}
              />
            ) : (
              <Empty
                title="No security activity recorded"
                icon={<History size={20} />}
              >
                Your sign-in and account activity will appear here.
              </Empty>
            )}
          </Panel>
        )}
      </SectionPanel>
      {dialog && (
        <Dialog
          title={
            typeof dialog === "object"
              ? `Manage ${dialog.username}`
              : dialog === "password"
                ? "Change password"
                : dialog === "create"
                  ? "Add scoped operator"
                  : "Sign out every session"
          }
          className={
            dialog === "logout-all" || dialog === "password"
              ? "confirmation-dialog"
              : undefined
          }
          closeDisabled={pending}
          onClose={() => {
            setDialog(null);
            setDialogError(null);
          }}
        >
          <ErrorText error={dialogError} />
          <Form
            onSubmit={async (event) => {
              event.preventDefault();
              if (pending) return;
              const form = new FormData(event.currentTarget);
              const scopes = form.getAll("scopes").map((value) => {
                const [app, environment] = String(value).split("/");
                return { app, environment };
              });
              // Field validation stays inline beside the form.
              if (
                dialog !== "password" &&
                dialog !== "logout-all" &&
                !scopes.length
              ) {
                setDialogError(
                  new Error("Choose at least one authorized scope."),
                );
                return;
              }
              setPending(true);
              setDialogError(null);
              if (failureToast.current != null)
                toast.dismiss(failureToast.current);
              try {
                if (dialog === "password") {
                  await mutate("/console/auth/password", {
                    currentPassword: form.get("currentPassword"),
                    password: form.get("password"),
                  });
                  await refresh();
                  toast.show(
                    sessionEnded(
                      "Password changed",
                      "You were signed out everywhere. Sign in with the new password.",
                    ),
                  );
                  void navigate("/login");
                } else if (dialog === "logout-all") {
                  await mutate("/console/auth/logout-all", {});
                  await refresh();
                  toast.show(sessionEnded("Signed out everywhere"));
                  void navigate("/login");
                } else {
                  if (dialog === "create") {
                    const result = await mutate<{
                      user: User;
                      temporaryPassword: string;
                    }>("/console/auth/users", {
                      username: form.get("username"),
                      role: form.get("role"),
                      scopes,
                      reason: form.get("reason"),
                      currentPassword: form.get("currentPassword"),
                    });
                    setTemporary({
                      username: result.user.username,
                      password: result.temporaryPassword,
                    });
                    toast.success(`Operator ${result.user.username} added`);
                  } else {
                    await mutate(
                      `/console/auth/users/${dialog.id}`,
                      {
                        role: form.get("role"),
                        enabled: form.get("enabled") === "on",
                        scopes,
                        reason: form.get("reason"),
                        currentPassword: form.get("currentPassword"),
                      },
                      "PATCH",
                    );
                    toast.success(
                      `Access updated for ${dialog.username}`,
                      "Their previous sessions were signed out.",
                    );
                  }
                  // Re-read the operator list through the page load, so a
                  // failed read shows on the page, not in a second modal.
                  refreshSecurity();
                }
                setDialog(null);
              } catch (error) {
                failureToast.current = toast.error(
                  "Couldn't save the change",
                  (error as Error).message,
                );
              } finally {
                setPending(false);
              }
            }}
          >
            {dialog === "password" ? (
              <>
                <Notice tone="warning">
                  You&rsquo;ll be signed out everywhere, including here. Your
                  authenticator stays enrolled.
                </Notice>
                <Field label="Current password">
                  <input
                    name="currentPassword"
                    type="password"
                    required
                    maxLength={256}
                    autoComplete="current-password"
                  />
                </Field>
                <Field label="New permanent password">
                  <input
                    name="password"
                    type="password"
                    required
                    minLength={12}
                    maxLength={256}
                    autoComplete="new-password"
                  />
                </Field>
              </>
            ) : dialog === "logout-all" ? (
              <Notice tone="warning">
                Every session ends immediately, including this one and any open
                live streams. You&rsquo;ll need to sign in again.
              </Notice>
            ) : (
              <>
                {dialog === "create" && (
                  <Field label="Username">
                    <input
                      name="username"
                      required
                      minLength={3}
                      maxLength={64}
                      pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]{2,63}"
                      data-format="Use 3 to 64 letters, digits, dots, underscores or hyphens."
                    />
                  </Field>
                )}
                <Field label="Role">
                  <Select
                    name="role"
                    defaultValue={
                      typeof dialog === "object" ? dialog.role : "Viewer"
                    }
                  >
                    <option>Viewer</option>
                    <option>Admin</option>
                  </Select>
                </Field>
                {typeof dialog === "object" && (
                  <label className="check-field">
                    <input
                      name="enabled"
                      type="checkbox"
                      defaultChecked={dialog.enabled}
                    />
                    Enable operator access
                  </label>
                )}
                <fieldset>
                  <legend>Authorized application/environment pairs</legend>
                  {catalog?.scopes.map((scope) => (
                    <label
                      className="check-field"
                      key={scope.app + scope.environment}
                    >
                      <input
                        type="checkbox"
                        name="scopes"
                        value={`${scope.app}/${scope.environment}`}
                        defaultChecked={
                          typeof dialog === "object" &&
                          dialog.scopes.some(
                            (value) =>
                              value.app === scope.app &&
                              value.environment === scope.environment,
                          )
                        }
                      />
                      {scope.app} / {scope.environment}
                    </label>
                  ))}
                </fieldset>
                <Reason />
                <Field label="Current password">
                  <input
                    name="currentPassword"
                    type="password"
                    required
                    maxLength={256}
                    autoComplete="current-password"
                  />
                </Field>
                <p className="panel-note">
                  {dialog === "create"
                    ? "You'll get a one-time temporary password. The operator replaces it and enrolls an authenticator on first sign-in."
                    : "Saving signs this operator out of all current sessions."}
                </p>
              </>
            )}
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                disabled={pending}
                onClick={() => {
                  setDialog(null);
                  setDialogError(null);
                }}
              >
                Cancel
              </button>
              {dialog === "logout-all" ? (
                <button
                  className="button primary danger"
                  type="submit"
                  disabled={pending}
                >
                  {pending ? "Signing out…" : "Revoke all sessions"}
                </button>
              ) : (
                <Submit pending={pending}>Save secure change</Submit>
              )}
            </div>
          </Form>
        </Dialog>
      )}
      {temporary && (
        <Dialog
          title="One-time operator setup credential"
          onClose={() => setTemporary(null)}
        >
          <Notice tone="warning">
            This is shown once. Give it to {temporary.username} through a
            trusted channel; they must replace it and enroll an authenticator on
            first sign-in.
          </Notice>
          <CodeBlock label={temporary.username} value={temporary.password} />
          <div className="form-actions">
            <button
              className="button primary"
              onClick={() => setTemporary(null)}
            >
              I stored it securely
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
