import { useState, useEffect } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  ArrowRight,
  ChartNoAxesColumnIncreasing,
  Bell,
  Eye,
  EyeOff,
  Info,
  LockKeyhole,
  GitFork,
  ShieldCheck,
  UserRound,
} from "lucide-react";
import QRCode from "qrcode";
import { request } from "../../api/client";
import type { AuthSession } from "../../api/types";
import { returnPath } from "../../lib/navigation";
import { useAuth } from "./context";
import { CodeBlock, ErrorText, Submit } from "../../components/ui";
import { LoginArtwork } from "./login-artwork";
import { useToast } from "../../components/toast";
import { Field, Form } from "../../components/form";

function recoveryFile(codes: string[], username: string) {
  const now = new Date();
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
  return {
    filename: `pulserill-recovery-codes-${username}-${date}.txt`,
    content: [
      "MFA Recovery Codes",
      "Platform: PulseRill Console",
      `Date: ${date}`,
      `Account: ${username}`,
      `Installation: ${window.location.origin}`,
      `Reference: PulseRill / ${username} / ${date}`,
      "",
      ...codes,
      "",
      "Each code can be used once. Store this file in a secure place.",
      "",
    ].join("\r\n"),
  };
}

function PasswordField({ permanent = false }: { permanent?: boolean }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="field">
      <label htmlFor="auth-password">
        {permanent ? "Permanent password" : "Password"}
      </label>
      <div className="auth-input">
        <LockKeyhole size={21} aria-hidden="true" />
        <input
          id="auth-password"
          name="password"
          type={visible ? "text" : "password"}
          required
          minLength={permanent ? 12 : undefined}
          maxLength={256}
          autoComplete={permanent ? "new-password" : "current-password"}
          placeholder={
            permanent ? "Choose a permanent password" : "Enter your password"
          }
        />
        <button
          className="auth-password-toggle"
          type="button"
          aria-label={visible ? "Hide password" : "Show password"}
          aria-pressed={visible}
          onClick={() => setVisible(!visible)}
        >
          {visible ? <Eye size={20} /> : <EyeOff size={20} />}
        </button>
      </div>
    </div>
  );
}

export default function Login() {
  const { session, setSession, mutate } = useAuth(),
    navigate = useNavigate(),
    target = returnPath(
      (useLocation().state as { from?: unknown } | null)?.from,
    ),
    toast = useToast();
  const [error, setError] = useState<Error | null>(null),
    [pending, setPending] = useState(false),
    [enrollment, setEnrollment] = useState<{
      secret: string;
      uri: string;
    } | null>(null),
    [qr, setQr] = useState(""),
    [recovery, setRecovery] = useState<string[] | null>(null);
  useEffect(() => {
    if (
      session &&
      !session.verified &&
      session.needsMfa &&
      !session.needsPassword &&
      !enrollment
    ) {
      mutate<{ secret: string; uri: string }>("/console/auth/enrollment", {})
        .then((value) => {
          setEnrollment(value);
          // Without a QR image the secret is still shown for manual entry.
          QRCode.toDataURL(value.uri, { width: 180, margin: 1 })
            .then(setQr)
            .catch(() => setQr(""));
        })
        .catch(setError);
    }
  }, [session, mutate, enrollment]);
  if (session?.verified && !recovery) return <Navigate to={target} replace />;
  return (
    <div className="auth-layout">
      <section className="auth-brand" aria-label="About PulseRill">
        <LoginArtwork />
        <header className="auth-brand-header">
          <a className="brand" href="/">
            <span className="brand-mark">
              <Activity size={27} strokeWidth={1.8} aria-hidden="true" />
            </span>
            PulseRill
          </a>
          <span className="auth-brand-motto">
            Observe <b>/</b> Understand <b>/</b> Keep moving
          </span>
        </header>
        <div className="auth-brand-copy">
          <span className="eyebrow">YOUR INFRASTRUCTURE, IN FOCUS</span>
          <h1>
            Every service.
            <br />
            <em>One clear view.</em>
          </h1>
          <p>
            Understand what’s happening.
            <br />
            Follow the evidence. Keep your services moving.
          </p>
          <ul className="auth-features" aria-label="Monitoring capabilities">
            {[
              {
                icon: ChartNoAxesColumnIncreasing,
                title: "Metrics",
                detail: "Real-time insights",
              },
              { icon: Bell, title: "Alerts", detail: "Catch it early" },
              {
                icon: GitFork,
                title: "Traces",
                detail: "See the full picture",
              },
            ].map(({ icon: Icon, title, detail }) => (
              <li key={title}>
                <span className="auth-feature-icon">
                  <Icon size={26} strokeWidth={1.7} aria-hidden="true" />
                </span>
                <span>
                  <strong>{title}</strong>
                  <small>{detail}</small>
                </span>
              </li>
            ))}
          </ul>
        </div>
        <small>PulseRill Console · Self-hosted observability</small>
      </section>
      <main className="auth-form">
        <div className="auth-inner">
          {recovery ? (
            <>
              <div className="auth-heading">
                <span className="auth-icon">
                  <ShieldCheck size={32} aria-hidden="true" />
                </span>
                <span className="eyebrow">MFA IS READY</span>
                <h2>Save your recovery codes</h2>
                <p>
                  Each code can be used once. Store them in a secure place
                  before continuing.
                </p>
              </div>
              <CodeBlock
                label="One-time recovery codes"
                value={recovery.join("\n")}
                download={
                  session
                    ? () => recoveryFile(recovery, session.user.username)
                    : undefined
                }
              />
              <button
                className="button primary"
                onClick={() => {
                  setRecovery(null);
                  void navigate(target);
                }}
              >
                I saved my codes <ArrowRight size={16} />
              </button>
            </>
          ) : (
            <>
              <div className="auth-heading">
                <span className="auth-icon">
                  <LockKeyhole size={34} strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className="eyebrow">OPERATOR ACCESS</span>
                <h2>
                  {!session
                    ? "Welcome to PulseRill"
                    : session.needsPassword
                      ? "Choose a permanent password"
                      : session.needsMfa
                        ? "Secure your account"
                        : "Verify it’s you"}
                </h2>
                <p>
                  {!session
                    ? "Sign in to your monitoring installation."
                    : session.needsPassword
                      ? "Replace your temporary credential before continuing."
                      : session.needsMfa
                        ? "Add PulseRill to your authenticator. MFA is required before monitoring access."
                        : "Enter an authenticator code or an unused recovery code."}
                </p>
              </div>
              <ErrorText error={error} />
              <Form
                onSubmit={async (event) => {
                  event.preventDefault();
                  setPending(true);
                  setError(null);
                  const data = new FormData(event.currentTarget);
                  try {
                    if (!session) {
                      setSession(
                        await request<AuthSession>("/console/auth/login", {
                          body: {
                            username: data.get("username"),
                            password: data.get("password"),
                          },
                        }),
                      );
                    } else if (session.needsPassword) {
                      await mutate("/console/auth/permanent-password", {
                        password: data.get("password"),
                      });
                      setSession({ ...session, needsPassword: false });
                      toast.success("Permanent password set");
                    } else {
                      const result = await mutate<AuthSession>(
                        "/console/auth/verify",
                        { code: data.get("code") },
                      );
                      const { recoveryCodes, ...authenticated } = result;
                      setSession(authenticated);
                      setEnrollment(null);
                      setQr("");
                      if (recoveryCodes) setRecovery(recoveryCodes);
                      else void navigate(target);
                    }
                  } catch (error) {
                    setError(error as Error);
                  } finally {
                    setPending(false);
                  }
                }}
              >
                {!session ? (
                  <>
                    <div className="field">
                      <label htmlFor="auth-username">Username</label>
                      <div className="auth-input">
                        <UserRound size={22} aria-hidden="true" />
                        <input
                          id="auth-username"
                          name="username"
                          required
                          autoComplete="username"
                          placeholder="Enter your username"
                          minLength={3}
                          maxLength={64}
                        />
                      </div>
                    </div>
                    <PasswordField key="login" />
                  </>
                ) : session.needsPassword ? (
                  <PasswordField key="permanent" permanent />
                ) : (
                  <>
                    {session.needsMfa && enrollment && (
                      <div className="mfa-enrollment">
                        {qr && (
                          <img
                            src={qr}
                            width={180}
                            height={180}
                            alt="PulseRill authenticator enrollment QR code"
                          />
                        )}
                        <details>
                          <summary>Enter setup key manually</summary>
                          <code className="mono">{enrollment.secret}</code>
                        </details>
                      </div>
                    )}
                    <Field label="Verification code">
                      <input
                        name="code"
                        required
                        autoComplete="one-time-code"
                        autoFocus
                        minLength={6}
                        maxLength={64}
                      />
                    </Field>
                  </>
                )}
                <Submit pending={pending}>
                  {!session
                    ? "Sign in"
                    : session.needsPassword
                      ? "Set password"
                      : "Verify and continue"}
                  <ArrowRight size={16} />
                </Submit>
              </Form>
              {session ? (
                <button
                  className="text-button"
                  onClick={() =>
                    void mutate("/console/auth/logout", {})
                      // Switching accounts locally doesn't depend on the
                      // server confirming; the old session expires anyway.
                      .catch(() => undefined)
                      .finally(() => {
                        setSession(null);
                        setEnrollment(null);
                      })
                  }
                >
                  Use another account
                </button>
              ) : (
                <div className="auth-help">
                  <div className="auth-notice">
                    <Info size={28} strokeWidth={1.8} aria-hidden="true" />
                    <p>
                      First installation? Run the local Owner bootstrap command
                      from the trusted operator terminal.
                      <br />
                      Public signup is disabled.
                    </p>
                  </div>
                  <p>
                    For account recovery, contact your installation operator.
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
