import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  type ReactNode,
} from "react";
import { useSearchParams, useLocation } from "react-router-dom";
import { apiUrl, request } from "../api/client";
import type { Capacity, Catalog, Envelope, Service } from "../api/types";
import { useAuth } from "../features/auth/context";
// The server rotates streams on purpose; a reconnect that has not produced a
// signal within this period is reported as a disconnect.
const STREAM_GRACE_MS = 8000;
// Minimum spacing of stream-driven refreshes. The collector publishes a change
// up to once a second under steady telemetry; every refresh re-reads every
// mounted resource.
export const STREAM_REFRESH_MS = 10000;
/** Slow refresh of a quiet view while the stream is live (clock, "ago" text). */
export const LIVE_REFRESH_MS = 90000;
export const DISCONNECTED = "Disconnected";
export const ranges = {
  "15m": 900000,
  "1h": 3600000,
  "6h": 21600000,
  "24h": 86400000,
  "7d": 604800000,
  "30d": 2592000000,
};
type ScopeState = {
  catalog: Catalog | null;
  catalogError: Error | null;
  query: Record<string, string | number>;
  scope: { app: string; environment: string };
  service: string;
  params: URLSearchParams;
  update: (patch: Record<string, string>) => void;
  tick: number;
  refresh: () => void;
  catalogRefresh: () => Promise<void>;
};
const ScopeContext = createContext<ScopeState | null>(null);
/**
 * The state of the live stream. It changes with every signal, about once a
 * second, so it is kept out of `ScopeState`: only what shows it re-renders.
 */
const LiveContext = createContext<{
  live: string;
  lastSignal: number | null;
  clickhouse?: Capacity["traces"]["disk"];
}>({ live: "Connecting", lastSignal: null });
export const useLive = () => useContext(LiveContext);
export function ScopeProvider({ children }: { children: ReactNode }) {
  const [params, setParams] = useSearchParams(),
    location = useLocation(),
    { session } = useAuth();
  const [catalog, setCatalog] = useState<Catalog | null>(null),
    [catalogError, setCatalogError] = useState<Error | null>(null);
  const [tick, setTick] = useState(0),
    [clock, setClock] = useState(() => Math.floor(Date.now() / 1000) * 1000),
    [live, setLive] = useState("Connecting"),
    [lastSignal, setLastSignal] = useState<number | null>(null),
    [clickhouse, setClickhouse] = useState<Capacity["traces"]["disk"]>();
  // `invalidate` re-reads the scoped resources (stream changes, fallback
  // polling); `refresh` also re-reads the catalog (Refresh control, retry,
  // tab return, back online).
  const lastWave = useRef(0);
  const invalidate = useCallback(() => {
    lastWave.current = Date.now();
    setTick((value) => value + 1);
    setClock(Math.floor(Date.now() / 1000) * 1000);
  }, []);
  const [catalogTick, setCatalogTick] = useState(0);
  const refresh = useCallback(() => {
    setCatalogTick((value) => value + 1);
    invalidate();
  }, [invalidate]);
  const catalogRefresh = useCallback(
    () =>
      request<Envelope<Catalog>>(apiUrl("catalog")).then(
        (result) => {
          setCatalog(result.data);
          setCatalogError(null);
        },
        (error: Error) => setCatalogError(error),
      ),
    [],
  );
  useEffect(() => {
    void catalogRefresh();
  }, [catalogRefresh, session?.user.id, catalogTick]);
  const routeApplication = location.pathname.startsWith("/applications/")
    ? decodeURIComponent(location.pathname.slice("/applications/".length))
    : undefined;
  const first = routeApplication
    ? catalog?.scopes.find((value) => value.app === routeApplication)
    : catalog?.scopes[0];
  const scope = useMemo(
    () => ({
      app: params.get("app") ?? routeApplication ?? first?.app ?? "",
      environment: params.get("environment") ?? first?.environment ?? "",
    }),
    [params, routeApplication, first?.app, first?.environment],
  );
  const service = params.get("service") ?? "";
  const range = params.get("range") ?? "1h";
  const to = Number(params.get("to") ?? clock),
    from = Number(
      params.get("from") ??
        to - (ranges[range as keyof typeof ranges] ?? ranges["1h"]),
    );
  const query = useMemo(
    () => ({ ...scope, from, to, ...(service ? { service } : {}) }),
    [scope, from, to, service],
  );
  const update = useCallback(
    (patch: Record<string, string>) => {
      setParams((previous) => {
        const next = new URLSearchParams(previous);
        for (const [key, value] of Object.entries(patch)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        if (
          !Object.hasOwn(patch, "cursor") ||
          Object.keys(patch).some((key) => key !== "cursor")
        )
          next.delete("cursor");
        return next;
      });
    },
    [setParams],
  );
  useEffect(() => {
    // The application directory is unscoped. Selecting a newly created scope
    // here can race the creation flow's navigation to its workspace.
    if (location.pathname !== "/applications" && !params.has("app") && first)
      update({ app: first.app, environment: first.environment });
  }, [location.pathname, params, first, update]);
  useEffect(() => {
    if (!scope.app || !scope.environment || !session?.verified) return;
    let disposed = false,
      stream: EventSource | undefined,
      reconnect: ReturnType<typeof setTimeout> | undefined,
      invalidation: ReturnType<typeof setTimeout> | undefined,
      grace: ReturnType<typeof setTimeout> | undefined,
      failures = 0,
      // True from the first signal until an error: a planned rotation (the
      // server closes every stream after <=295 s) then reconnects quietly.
      healthy = false,
      sequence: number | undefined,
      // When the stream last reported a change.
      changedAt = 0;
    const disconnected = () => {
      clearTimeout(grace);
      grace = undefined;
      setLive(DISCONNECTED);
    };
    const connect = () => {
      if (disposed || document.hidden || !navigator.onLine) return;
      if (!failures && !grace) setLive("Connecting");
      stream = new EventSource(`/console/stream?${new URLSearchParams(scope)}`);
      const signal = (event: MessageEvent) => {
        const data = JSON.parse(event.data) as {
          at: number;
          sequence?: number;
          clickhouse?: Capacity["traces"]["disk"];
        };
        clearTimeout(grace);
        grace = undefined;
        setLastSignal(data.at);
        setClickhouse(data.clickhouse);
        setLive("Live");
        failures = 0;
        healthy = true;
        if (event.type === "heartbeat") return;
        // A reconnect snapshot with an unchanged sequence carries nothing new.
        // The first snapshot does: data may have changed between the page's
        // first reads and the stream connecting.
        const changed =
          data.sequence === undefined || data.sequence !== sequence;
        sequence = data.sequence;
        if (!changed) return;
        changedAt = Date.now();
        if (invalidation) return;
        // Coalesce bursts of changes into at most one refresh per interval. The
        // page's own first reads count as one, so they are not repeated at once;
        // the first change after a quiet period refreshes promptly.
        invalidation = setTimeout(
          () => {
            invalidation = undefined;
            // The Refresh control may have read everything since.
            if (changedAt >= lastWave.current) invalidate();
          },
          Math.max(750, STREAM_REFRESH_MS - (Date.now() - lastWave.current)),
        );
      };
      for (const event of ["snapshot", "change", "heartbeat"])
        stream.addEventListener(event, signal as EventListener);
      stream.onerror = () => {
        stream?.close();
        if (disposed) return;
        if (healthy) {
          // First error after a live stream: most likely a planned rotation.
          // Keep the current state and only report a failure if the quiet
          // reconnect does not produce a signal within the grace period.
          healthy = false;
          clearTimeout(grace);
          grace = setTimeout(disconnected, STREAM_GRACE_MS);
          reconnect = setTimeout(connect, 250 + Math.random() * 250);
          return;
        }
        // The quiet reconnect (or a first connection) failed. EventSource
        // hides the status, so probe with a cheap read: a 401 there ends the
        // session instead of retrying a revoked stream forever.
        disconnected();
        void catalogRefresh();
        reconnect = setTimeout(
          connect,
          Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)) +
            Math.random() * 250,
        );
      };
    };
    const stop = () => {
      clearTimeout(reconnect);
      clearTimeout(grace);
      grace = undefined;
      healthy = false;
      stream?.close();
    };
    const visibility = () => {
      stop();
      if (document.hidden) setLive("Paused");
      else {
        refresh();
        connect();
      }
    };
    const offline = () => {
      stop();
      setLive(DISCONNECTED);
    };
    const online = () => {
      stop();
      refresh();
      connect();
    };
    connect();
    lastWave.current = Date.now();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    // Capacity, "ago" text and the range clock change without an SSE
    // sequence. Without a live stream poll every 30 s; while it is live its
    // changes drive refreshes, so only refresh a quiet view every 90 s.
    const timer = setInterval(() => {
      if (document.hidden) return;
      if (!healthy || Date.now() - lastWave.current >= LIVE_REFRESH_MS)
        invalidate();
    }, 30000);
    return () => {
      disposed = true;
      stream?.close();
      clearTimeout(reconnect);
      clearTimeout(invalidation);
      clearTimeout(grace);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
    };
  }, [scope, session?.verified, refresh, invalidate, catalogRefresh]);
  useEffect(() => {
    document.title = `${location.pathname.split("/")[1] || "Overview"} · PulseRill Console`;
  }, [location.pathname]);
  const state = useMemo(
    () => ({
      catalog,
      catalogError,
      scope,
      service,
      params,
      query,
      update,
      tick,
      refresh,
      catalogRefresh,
    }),
    [
      catalog,
      catalogError,
      scope,
      service,
      params,
      query,
      update,
      tick,
      refresh,
      catalogRefresh,
    ],
  );
  const status = useMemo(
    () => ({ live, lastSignal, clickhouse }),
    [live, lastSignal, clickhouse],
  );
  return (
    <ScopeContext.Provider value={state}>
      <LiveContext.Provider value={status}>{children}</LiveContext.Provider>
    </ScopeContext.Provider>
  );
}
export function useScope() {
  const context = useContext(ScopeContext);
  if (!context) throw new Error("ScopeProvider missing");
  return context;
}
export function useResource<T>(
  resource: string,
  extra: Record<string, string | number | undefined> = {},
  enabled = true,
) {
  const { query, tick, params, refresh } = useScope();
  const selection =
    resource === "capacity"
      ? { app: query.app, environment: query.environment }
      : resource === "queues" || resource.startsWith("queues/")
        ? {
            app: query.app,
            environment: query.environment,
            ...(query.service ? { service: query.service } : {}),
          }
        : query;
  const url = apiUrl(resource, {
    ...selection,
    ...extra,
    ...(["metrics", "availability"].includes(resource)
      ? { downsample: "1" }
      : {}),
  });
  // Keep a mounted view during moving-window refreshes. Clear synchronously on
  // scope, filter, resource or explicitly selected interval changes.
  const identity = apiUrl(resource, {
    ...selection,
    ...extra,
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
    range: params.get("range") ?? "1h",
  });
  // The last request that finished; anything newer is still loading.
  const [settled, setSettled] = useState<{
    url: string;
    identity: string;
    tick: number;
    value?: Envelope<T>;
    error?: Error;
    at?: number;
  }>();
  const active = enabled && Boolean(query.app && query.environment);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    request<Envelope<T>>(url, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted)
          setSettled({ url, identity, tick, value, at: Date.now() });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setSettled((prior) => ({
            // A failed refresh keeps the figures already on screen.
            ...(prior?.identity === identity ? prior : {}),
            url,
            identity,
            tick,
            error: error as Error,
          }));
      });
    return () => controller.abort();
  }, [url, identity, tick, active]);
  // Never show a preceding scope's data while a new scope is loading.
  const current =
    active && settled?.identity === identity ? settled : undefined;
  const loading = active && (current?.url !== url || current.tick !== tick);
  return useMemo(
    () => ({
      url: current?.url,
      value: current?.value,
      at: current?.at,
      error: loading ? undefined : current?.error,
      loading,
      // Re-requests every resource in scope, like the Refresh control.
      retry: refresh,
    }),
    [current, loading, refresh],
  );
}
/** The scope's services, which the shell reads for its filter: every page
 *  shares that one request instead of making its own. */
export const ServicesContext = createContext<ReturnType<
  typeof useResource<Service[]>
> | null>(null);
export function useServices() {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("ServicesContext missing");
  return services;
}
