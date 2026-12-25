import { Component, lazy, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  Outlet,
  Link,
  useLocation,
} from "react-router-dom";
import { Activity } from "lucide-react";
import { AuthProvider, useAuth } from "../features/auth/context";
import { ScopeProvider } from "../hooks/data";
import { initializeTheme, ThemeProvider } from "./theme";
import { trackInputModality } from "../lib/modality";
import { reloadOnChunkError } from "../lib/chunk-reload";
import { ToastProvider } from "../components/toast";
import { Skeleton, Empty, Notice } from "../components/ui";
import "../styles/login-base.css";
import "../styles/login.css";
import "../styles/tokens.css";
import "../styles/base.css";
import "../styles/components.css";
import "../styles/shell.css";
import "../styles/pages.css";
const loadShell = () => import("./shell"),
  loadDetail = () => import("../features/services/detail"),
  // By the first segment of the path.
  pages = {
    login: () => import("../features/auth/login"),
    overview: () => import("../features/overview/page"),
    applications: () => import("../features/applications/page"),
    services: () => import("../features/services/page"),
    databases: () => import("../features/databases/page"),
    queues: () => import("../features/queues/page"),
    performance: () => import("../features/performance/page"),
    traces: () => import("../features/traces/page"),
    incidents: () => import("../features/incidents/page"),
    integrations: () => import("../features/integrations/page"),
    settings: () => import("../features/settings/page"),
    account: () => import("../features/auth/account"),
  };
const Shell = lazy(loadShell),
  Login = lazy(pages.login),
  Overview = lazy(pages.overview),
  Applications = lazy(pages.applications),
  Services = lazy(pages.services),
  Detail = lazy(loadDetail),
  Databases = lazy(pages.databases),
  Queues = lazy(pages.queues),
  Performance = lazy(pages.performance),
  Traces = lazy(pages.traces),
  Incidents = lazy(pages.incidents),
  Integrations = lazy(pages.integrations),
  Settings = lazy(pages.settings),
  Account = lazy(pages.account);
/** Fetches the shell and the opened page while the session is being checked,
 * instead of one after the other. A failure shows when the page renders. */
function preloadRoute(pathname: string) {
  const [page = "overview", id] = pathname.split("/").filter(Boolean);
  if (page === "login" || page === "setup") return;
  const load =
    page === "services" && id
      ? loadDetail
      : Object.hasOwn(pages, page)
        ? pages[page as keyof typeof pages]
        : undefined;
  for (const start of [loadShell, load]) start?.().catch(() => {});
}
class ErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <main className="fatal theme-surface">
        <Notice tone="error">
          The Console could not render this view. Reload to reconcile fresh
          authenticated data.
        </Notice>
        <button
          className="button primary"
          onClick={() => window.location.reload()}
        >
          Reload Console
        </button>
      </main>
    ) : (
      this.props.children
    );
  }
}
function Protected() {
  const { session, loading, signedOut } = useAuth(),
    { pathname, search, hash } = useLocation();
  if (loading)
    return (
      <div className="startup theme-surface">
        <Activity size={32} />
        <p>Connecting to PulseRill…</p>
        <Skeleton />
      </div>
    );
  // The sign-in returns to this page, unless someone chose to sign out of it:
  // the next person may have other work and other access.
  if (!session?.verified)
    return (
      <Navigate
        to="/login"
        replace
        state={signedOut ? null : { from: pathname + search + hash }}
      />
    );
  return (
    <ScopeProvider>
      <Outlet />
    </ScopeProvider>
  );
}
function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <ToastProvider>
          <AuthProvider>
            <Suspense
              fallback={
                <div className="route-loading theme-surface">
                  <Skeleton />
                </div>
              }
            >
              <Routes>
                <Route path="/login" element={<Login />} />
                <Route path="/setup" element={<Login />} />
                <Route element={<Protected />}>
                  <Route element={<Shell />}>
                    <Route
                      index
                      element={<Navigate to="/overview" replace />}
                    />
                    <Route path="overview" element={<Overview />} />
                    <Route path="applications" element={<Applications />} />
                    <Route path="applications/:id" element={<Applications />} />
                    <Route path="services" element={<Services />} />
                    <Route path="services/:id" element={<Detail />} />
                    <Route path="databases" element={<Databases />} />
                    <Route path="queues" element={<Queues />} />
                    <Route path="performance" element={<Performance />} />
                    <Route path="traces" element={<Traces />} />
                    <Route path="traces/:id" element={<Traces />} />
                    <Route path="incidents" element={<Incidents />} />
                    <Route path="incidents/:id" element={<Incidents />} />
                    <Route path="integrations" element={<Integrations />} />
                    <Route path="settings" element={<Settings />} />
                    <Route path="account" element={<Account />} />
                    <Route
                      path="*"
                      element={
                        <Empty
                          title="This view does not exist"
                          action={
                            <Link className="button primary" to="/overview">
                              Open overview
                            </Link>
                          }
                        >
                          Choose a view from the workspace navigation.
                        </Empty>
                      }
                    />
                  </Route>
                </Route>
              </Routes>
            </Suspense>
          </AuthProvider>
        </ToastProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
initializeTheme();
trackInputModality();
reloadOnChunkError();
preloadRoute(window.location.pathname);
try {
  document.documentElement.dataset.density =
    localStorage.getItem("pulserill-density") ?? "comfortable";
} catch {
  document.documentElement.dataset.density = "comfortable";
}
createRoot(document.getElementById("root")!).render(
  <ThemeProvider>
    <App />
  </ThemeProvider>,
);
