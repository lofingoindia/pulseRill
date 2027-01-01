import { Select } from "../components/select";
import {
  Component,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  NavLink,
  Outlet,
  Link,
  useLocation,
  useNavigate,
} from "react-router-dom";
import {
  Activity,
  LayoutDashboard,
  Boxes,
  Server,
  Database,
  Workflow,
  ChartNoAxesCombined,
  Route,
  TriangleAlert,
  Plug,
  Settings,
  Menu,
  RefreshCw,
  LogOut,
  Sun,
  Moon,
  SlidersHorizontal,
  Clock3,
  WifiOff,
} from "lucide-react";
import { useAuth } from "../features/auth/context";
import {
  useLive,
  useScope,
  useResource,
  ranges,
  DISCONNECTED,
  ServicesContext,
} from "../hooks/data";
import type { Incident, Service } from "../api/types";
import { Dialog, ErrorText, Notice, Submit } from "../components/ui";
import { Tooltip } from "../components/tooltip";
import { sessionEnded, useToast } from "../components/toast";
import { isChunkLoadError } from "../lib/chunk-reload";
import { date, dayAndTime } from "../lib/metrics";
import { queryWith } from "../lib/navigation";
import { useTheme } from "./theme";
import { Form } from "../components/form";
import { DateTimeRange } from "../components/date-range";

/** The live stream's state, in the top bar. */
function StreamStatus() {
  const { live, lastSignal } = useLive(),
    disconnected = live === DISCONNECTED;
  return (
    <Tooltip
      focusable
      content={
        lastSignal ? `Last signal ${date(lastSignal)}` : "Awaiting stream"
      }
    >
      <span
        className={`stream-state ${live === "Live" ? "connected" : disconnected ? "disconnected" : ""}`}
        role="status"
      >
        <span aria-hidden="true" />
        {/* While disconnected the banner below (role="alert") says
                      it once; the pill only shows it. */}
        <span aria-hidden={disconnected || undefined}>{live}</span>
      </span>
    </Tooltip>
  );
}
function DisconnectedNotice() {
  return useLive().live === DISCONNECTED ? (
    <div className="connection-banner" role="alert">
      <WifiOff size={14} aria-hidden="true" />
      <span aria-hidden="true">Reconnecting · data may be stale</span>
      <span className="sr-only">
        Live updates are disconnected. Data shown may be stale; reconnecting
        automatically.
      </span>
    </div>
  ) : null;
}

// Pages go on showing what they loaded before, and a service that sends only
// traces has no state of its own then, so it is said once for all of them.
function StorageNotice() {
  const { clickhouse } = useLive();
  return clickhouse === "unavailable" ? (
    <Notice tone="error">
      <strong>ClickHouse is not answering.</strong> Charts and traces are old or
      missing, and the health of services can be unknown. New metrics and events
      are kept, up to a limit, until it is back.
    </Notice>
  ) : clickhouse === "disk_full" ? (
    <Notice tone="error">
      <strong>The ClickHouse disk is almost full.</strong> New traces are
      refused until more than 15% of it is free, and the health of services can
      be unknown.
    </Notice>
  ) : null;
}

/**
 * A dialog that is opened again while its last copy is still playing its
 * exit must not be closed by that exit. Each opening gets its own key (a new
 * Dialog) and only the latest opening's onClose counts.
 */
function useOpening() {
  const latest = useRef(0);
  const [key, setKey] = useState(0);
  return {
    key,
    next: () => setKey(++latest.current),
    current: () => key === latest.current,
  };
}

type NavItem = {
  path: string;
  name: string;
  icon: typeof LayoutDashboard;
  badge?: boolean;
};
const navigation: { group: string; items: NavItem[] }[] = [
  {
    group: "Monitor",
    items: [
      { path: "overview", name: "Overview", icon: LayoutDashboard },
      {
        path: "incidents",
        name: "Incidents",
        icon: TriangleAlert,
        badge: true,
      },
      { path: "services", name: "Services", icon: Server },
      { path: "databases", name: "Databases", icon: Database },
      { path: "queues", name: "Queues & Workers", icon: Workflow },
      { path: "performance", name: "Performance", icon: ChartNoAxesCombined },
      { path: "traces", name: "Traces", icon: Route },
    ],
  },
  {
    group: "Configure",
    items: [
      { path: "applications", name: "Applications", icon: Boxes },
      { path: "integrations", name: "Integrations", icon: Plug },
      { path: "settings", name: "Settings", icon: Settings },
    ],
  },
];
const rangeLabels: Record<string, string> = {
  "15m": "Last 15 minutes",
  "1h": "Last hour",
  "6h": "Last 6 hours",
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
};

// A failed page (for example a rejected lazy chunk) must not take the
// navigation and scope controls down with it. Navigating away resets it;
// reloading keeps the scope because it lives in the URL.
class PageBoundary extends Component<
  { children: ReactNode },
  { failed: boolean; outdated: boolean }
> {
  state = { failed: false, outdated: false };
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, outdated: isChunkLoadError(error) };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    // A missing code chunk almost always means the Console was upgraded
    // while this tab was open, not a network problem.
    return this.state.outdated ? (
      <div className="page-failure">
        <Notice tone="info">A new version is available.</Notice>
        <button
          className="button primary"
          onClick={() => window.location.reload()}
        >
          <RefreshCw size={15} aria-hidden="true" /> Reload
        </button>
      </div>
    ) : (
      <div className="page-failure">
        <Notice tone="error">
          This page could not be loaded. Check your connection and try again.
        </Notice>
        <button
          className="button secondary"
          onClick={() => window.location.reload()}
        >
          Reload page
        </button>
      </div>
    );
  }
}

function LogoutDialog({
  pending,
  setPending,
  cancelRef,
  logout,
  onClose,
}: {
  pending: boolean;
  setPending: (value: boolean) => void;
  cancelRef: RefObject<HTMLButtonElement | null>;
  logout: () => Promise<void>;
  onClose: () => void;
}) {
  const toast = useToast();
  return (
    <Dialog
      title="Sign out of PulseRill?"
      className="logout-dialog"
      closeLabel="Cancel sign out"
      closeDisabled={pending}
      containFocus
      onClose={onClose}
    >
      <p>You'll need your password and authenticator to sign back in.</p>
      <Form
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending) return;
          setPending(true);
          try {
            await logout();
            toast.show(sessionEnded("Signed out"));
          } catch (error) {
            toast.error("Couldn't sign out", (error as Error).message);
          } finally {
            setPending(false);
          }
        }}
      >
        <div className="logout-dialog-actions">
          <button
            type="button"
            className="button secondary"
            disabled={pending}
            ref={cancelRef}
            onClick={onClose}
          >
            Cancel
          </button>
          <Submit pending={pending}>
            {pending ? "Signing out…" : "Sign out"}
          </Submit>
        </div>
      </Form>
    </Dialog>
  );
}

export default function Shell() {
  const { theme, setPreference } = useTheme();
  const filtersRef = useRef<HTMLDivElement>(null);
  const filtersTriggerRef = useRef<HTMLButtonElement>(null);
  const logoutCancelRef = useRef<HTMLButtonElement>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const { session, logout } = useAuth(),
    { catalog, catalogError, scope, service, params, update, refresh } =
      useScope();
  const services = useResource<Service[]>("services"),
    openIncidents = useResource<Incident[]>("incidents", {
      status: "open",
      limit: 50,
    }),
    [drawer, setDrawer] = useState(false),
    drawerOpening = useOpening(),
    rangeOpening = useOpening(),
    [logoutConfirm, setLogoutConfirm] = useState(false),
    [logoutPending, setLogoutPending] = useState(false),
    [custom, setCustom] = useState(false),
    [rangeError, setRangeError] = useState<Error | null>(null),
    [rangeDefaults, setRangeDefaults] = useState({ from: 0, to: 0 }),
    [spinning, setSpinning] = useState(false);
  const [compact, setCompact] = useState(
    () => window.matchMedia("(max-width: 1000px)").matches,
  );
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (logoutConfirm) logoutCancelRef.current?.focus();
  }, [logoutConfirm]);
  useEffect(() => {
    filtersRef.current?.hidePopover();
  }, [location.pathname]);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1000px)");
    const change = () => {
      setCompact(media.matches);
      setDrawer(false);
    };
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    if (!compact || !drawer) return;
    const prior = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prior;
    };
  }, [compact, drawer]);
  useEffect(() => {
    if (!spinning) return;
    const timer = setTimeout(() => setSpinning(false), 700);
    return () => clearTimeout(timer);
  }, [spinning]);
  const scopeSearch = `?${queryWith(params)}`;
  const openCount = openIncidents.value?.data.length ?? 0;
  const customRange = params.has("from");
  const rangeValue = customRange ? "custom" : (params.get("range") ?? "1h");
  const initials = (session?.user.username ?? "?").slice(0, 2).toUpperCase();
  const sidebar = (
    <aside className="sidebar">
      <Link
        className="brand"
        to={`/overview${scopeSearch}`}
        onClick={() => setDrawer(false)}
      >
        <span className="brand-mark">
          <Activity size={19} strokeWidth={2} />
        </span>
        <span className="brand-name">PulseRill</span>
      </Link>
      <nav aria-label="Primary navigation">
        {navigation.map((section) => (
          <div className="nav-group" key={section.group}>
            <span className="nav-group-label" aria-hidden="true">
              {section.group}
            </span>
            {section.items.map((item) => (
              <NavLink
                key={item.path}
                to={`/${item.path}${scopeSearch}`}
                onClick={() => setDrawer(false)}
              >
                <item.icon size={17} strokeWidth={1.8} aria-hidden="true" />
                <span className="nav-label">{item.name}</span>
                {item.badge && openCount > 0 && (
                  <span className="nav-badge" aria-label={`${openCount} open`}>
                    {openCount}
                  </span>
                )}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
      <div className="sidebar-bottom">
        <Link
          to={`/account${scopeSearch}`}
          className="account-link"
          onClick={() => setDrawer(false)}
        >
          <span className="avatar" aria-hidden="true">
            {initials}
          </span>
          <span className="account-text">
            <strong>{session?.user.username}</strong>
            <small>{session?.user.role} · MFA protected</small>
          </span>
        </Link>
        <Tooltip content="Sign out">
          <button
            className="logout"
            aria-label="Sign out"
            aria-haspopup="dialog"
            aria-expanded={logoutConfirm}
            onClick={() => setLogoutConfirm(true)}
          >
            <LogOut size={17} strokeWidth={1.8} />
          </button>
        </Tooltip>
      </div>
    </aside>
  );
  const scopeFields: ReactNode = (
    <>
      <label className="scope-control">
        <span className="scope-label">Application</span>
        <Select
          aria-label="Application"
          adornment={compact ? undefined : "Application"}
          value={scope.app}
          onChange={(event) => {
            const environment =
              catalog?.scopes.find((item) => item.app === event.target.value)
                ?.environment ?? "production";
            const app = event.target.value;
            if (location.pathname.startsWith("/applications/"))
              void navigate(
                `/applications/${encodeURIComponent(app)}?${queryWith(params, { app, environment, service: undefined })}`,
              );
            else update({ app, environment, service: "" });
          }}
        >
          <option value="" disabled>
            Select application
          </option>
          {catalog?.applications.map((item) => (
            <option key={item.id} value={item.id}>
              {item.display_name}
            </option>
          ))}
        </Select>
      </label>
      <label className="scope-control">
        <span className="scope-label">Environment</span>
        <Select
          aria-label="Environment"
          adornment={compact ? undefined : "Environment"}
          value={scope.environment}
          onChange={(event) =>
            update({ environment: event.target.value, service: "" })
          }
        >
          <option value="" disabled>
            Select environment
          </option>
          {catalog?.scopes
            .filter((item) => item.app === scope.app)
            .map((item) => (
              <option key={item.environment} value={item.environment}>
                {item.environment}
              </option>
            ))}
        </Select>
      </label>
      <label className="scope-control">
        <span className="scope-label">Service</span>
        <Select
          aria-label="Service filter"
          adornment={compact ? undefined : "Service"}
          value={service}
          onChange={(event) => update({ service: event.target.value })}
        >
          <option value="">All services</option>
          {services.value?.data.map((item) => (
            <option key={item.service} value={item.service}>
              {item.displayName}
            </option>
          ))}
        </Select>
      </label>
      <label className="scope-control range-filter">
        <span className="scope-label">Time range</span>
        <Select
          aria-label="Time range"
          adornment={compact ? undefined : <Clock3 size={15} />}
          value={rangeValue}
          onChange={(event) => {
            if (event.target.value === "custom") {
              filtersRef.current?.hidePopover();
              setRangeError(null);
              const now = Date.now(),
                from = Number(params.get("from")),
                to = Number(params.get("to"));
              setRangeDefaults(
                from > 0 && to > from
                  ? // The range of an open incident reaches past now.
                    { from, to: Math.min(to, now) }
                  : { from: now - 86400000, to: now },
              );
              rangeOpening.next();
              setCustom(true);
            } else update({ range: event.target.value, from: "", to: "" });
          }}
        >
          {Object.keys(ranges).map((range) => (
            <option key={range} value={range}>
              {rangeLabels[range] ?? `Last ${range}`}
            </option>
          ))}
          <option value="custom">
            {customRange
              ? `${dayAndTime(Number(params.get("from")))} – ${dayAndTime(Number(params.get("to")))}`
              : "Custom range…"}
          </option>
        </Select>
      </label>
    </>
  );
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      {!compact && sidebar}
      {compact && drawer && (
        <Dialog
          key={drawerOpening.key}
          title="Primary navigation"
          className="navigation-drawer"
          closeLabel="Close navigation"
          containFocus
          onClose={() => {
            if (drawerOpening.current()) setDrawer(false);
          }}
        >
          {sidebar}
        </Dialog>
      )}
      <div className="workspace">
        <header className="topbar">
          {compact && (
            <>
              <button
                className="icon-button"
                aria-label="Open navigation"
                aria-haspopup="dialog"
                aria-expanded={drawer}
                onClick={() => {
                  drawerOpening.next();
                  setDrawer(true);
                }}
              >
                <Menu size={20} />
              </button>
              <Link className="topbar-brand" to={`/overview${scopeSearch}`}>
                <span className="brand-mark">
                  <Activity size={15} strokeWidth={2} />
                </span>
                PulseRill
              </Link>
            </>
          )}
          {!compact && (
            <div
              className="scope-bar"
              role="group"
              aria-label="Monitoring scope"
            >
              {scopeFields}
            </div>
          )}
          <div className="topbar-actions">
            <StreamStatus />
            {compact && (
              <button
                ref={filtersTriggerRef}
                className="filters-trigger"
                aria-label="Monitoring filters"
                aria-haspopup="dialog"
                aria-expanded={filtersOpen}
                popoverTarget="monitoring-filters"
              >
                <SlidersHorizontal size={16} aria-hidden="true" />
                <span className="filters-summary" aria-hidden="true">
                  {catalog?.applications.find((item) => item.id === scope.app)
                    ?.display_name ?? scope.app}
                  <span>
                    {customRange ? "Custom" : (params.get("range") ?? "1h")}
                  </span>
                </span>
              </button>
            )}
            <Tooltip content="Refresh data">
              <button
                className={`icon-button refresh-button ${spinning ? "spinning" : ""}`}
                aria-label="Refresh monitoring data"
                onClick={() => {
                  setSpinning(true);
                  refresh();
                }}
              >
                <RefreshCw size={17} />
              </button>
            </Tooltip>
            <Tooltip content={theme === "dark" ? "Light mode" : "Dark mode"}>
              <button
                className="icon-button theme-toggle"
                aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
                onClick={() =>
                  setPreference(theme === "dark" ? "light" : "dark")
                }
              >
                {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
              </button>
            </Tooltip>
          </div>
        </header>
        {compact && (
          <div
            ref={filtersRef}
            id="monitoring-filters"
            className="scope-popover"
            popover="auto"
            role="dialog"
            inert={!filtersOpen}
            aria-labelledby="monitoring-filters-title"
            onToggle={(event) =>
              setFiltersOpen(event.currentTarget.matches(":popover-open"))
            }
          >
            <h2 id="monitoring-filters-title">Monitoring filters</h2>
            <div className="scope-popover-fields">{scopeFields}</div>
          </div>
        )}
        <main id="main-content" tabIndex={-1}>
          {!location.pathname.startsWith("/applications") && (
            <ErrorText error={catalogError} />
          )}
          <StorageNotice />
          <PageBoundary key={location.pathname}>
            <ServicesContext value={services}>
              <Outlet />
            </ServicesContext>
          </PageBoundary>
        </main>
      </div>
      <DisconnectedNotice />
      {logoutConfirm && (
        <LogoutDialog
          pending={logoutPending}
          setPending={setLogoutPending}
          cancelRef={logoutCancelRef}
          logout={logout}
          onClose={() => setLogoutConfirm(false)}
        />
      )}
      {custom && (
        <Dialog
          key={rangeOpening.key}
          title="Custom time range"
          className="range-dialog"
          onClose={() => {
            if (!rangeOpening.current()) return;
            setCustom(false);
            (
              filtersTriggerRef.current ??
              document.querySelector<HTMLElement>(
                '[role="combobox"][aria-label="Time range"]',
              )
            )?.focus();
          }}
        >
          <p>
            Times are in your local time zone. Ranges can span up to 180 days.
          </p>
          <Form
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget),
                from = new Date(String(data.get("from"))).getTime(),
                to = new Date(String(data.get("to"))).getTime();
              if (
                !Number.isSafeInteger(from) ||
                !Number.isSafeInteger(to) ||
                to <= from ||
                to > Date.now() + 5000 ||
                to - from > 180 * 86400000
              ) {
                setRangeError(
                  new Error(
                    "Choose a valid past interval of at most 180 days.",
                  ),
                );
                return;
              }
              update({ from: String(from), to: String(to), range: "custom" });
              setCustom(false);
              filtersTriggerRef.current?.focus();
            }}
          >
            <DateTimeRange
              initialFrom={new Date(rangeDefaults.from)}
              initialTo={new Date(rangeDefaults.to)}
            />
            <ErrorText error={rangeError} />
            <div className="form-actions">
              <button className="button primary">Apply range</button>
            </div>
          </Form>
        </Dialog>
      )}
    </div>
  );
}
