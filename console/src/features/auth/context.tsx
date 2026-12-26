import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  type ReactNode,
} from "react";
import type { AuthSession } from "../../api/types";
import { request } from "../../api/client";
import { useToast } from "../../components/toast";
type AuthState = {
  session: AuthSession | null;
  loading: boolean;
  /** The session ended with the Sign out button, not by expiring. */
  signedOut: boolean;
  setSession: (session: AuthSession | null) => void;
  refresh: () => Promise<void>;
  mutate: <T>(path: string, body: unknown, method?: string) => Promise<T>;
  logout: () => Promise<void>;
};
const AuthContext = createContext<AuthState | null>(null);
export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<AuthSession | null>(null),
    [loading, setLoading] = useState(true),
    [signedOut, setSignedOut] = useState(false);
  const { endSession } = useToast(),
    user = session?.user.id;
  useEffect(() => (user ? endSession : undefined), [user, endSession]);
  const refresh = useCallback(
    () =>
      request<AuthSession>("/console/auth/session")
        .then(setSession, () => setSession(null))
        .then(() => setLoading(false)),
    [],
  );
  useEffect(() => {
    void refresh();
    const expire = () => {
      setSignedOut(false);
      setSession(null);
    };
    window.addEventListener("pulserill:session-expired", expire);
    return () =>
      window.removeEventListener("pulserill:session-expired", expire);
  }, [refresh]);
  const mutate = useCallback(
    async <T,>(path: string, body: unknown, method?: string) => {
      return request<T>(path, { body, csrf: session?.csrf, method });
    },
    [session?.csrf],
  );
  useEffect(() => {
    if (!session?.verified) return;
    let lastSent = -Infinity;
    const activity = (event: Event) => {
      if (
        !event.isTrusted ||
        document.hidden ||
        performance.now() - lastSent < 60000
      )
        return;
      lastSent = performance.now();
      void request("/console/auth/activity", {
        body: {},
        csrf: session.csrf,
      }).catch(() => {});
    };
    window.addEventListener("pointerdown", activity, { passive: true });
    window.addEventListener("keydown", activity);
    return () => {
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
    };
  }, [session?.verified, session?.csrf]);
  const logout = async () => {
    await mutate("/console/auth/logout", {});
    setSignedOut(true);
    setSession(null);
  };
  return (
    <AuthContext.Provider
      value={{
        session,
        loading,
        signedOut,
        setSession,
        refresh,
        mutate,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("AuthProvider missing");
  return value;
}
