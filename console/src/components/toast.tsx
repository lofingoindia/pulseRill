import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from "lucide-react";

type Tone = "success" | "error" | "warning" | "info";
type ToastInput = {
  title: string;
  description?: string;
  tone?: Tone;
  /** Confirms the end of the session itself, so it outlives it. */
  endsSession?: boolean;
};
type ToastItem = ToastInput & { id: number; tone: Tone; leaving?: boolean };
type ToastApi = {
  /** Each call returns the toast's id, for `dismiss`. */
  show: (toast: ToastInput) => number;
  success: (title: string, description?: string) => number;
  error: (title: string, description?: string) => number;
  info: (title: string, description?: string) => number;
  /** Removes a toast, for example an error the next attempt supersedes. */
  dismiss: (id: number) => void;
  /** Re-homes the region into the topmost open modal dialog, or back out of
   * it. `Dialog` calls this when it opens and closes. */
  relocate: () => void;
  /** Someone's session ended: removes what it reported and ignores what its
   * requests still report later, so the next person does not read it. */
  endSession: () => void;
};
const ToastContext = createContext<ToastApi | null>(null);
const icons = {
  success: CircleCheck,
  error: CircleAlert,
  warning: TriangleAlert,
  info: Info,
};
// Success and info leave on their own; an error stays until it is dismissed,
// so it can't vanish before it is read. Failures that block a section or a
// form field belong inline, not in toasts (docs/ui-rules.md).
export const TOAST_DURATION: Record<Tone, number | null> = {
  success: 4500,
  info: 5000,
  warning: 8000,
  error: null,
};
/** Confirms, on the sign-in page, that the operator ended the session. */
export const sessionEnded = (
  title: string,
  description?: string,
): ToastInput => ({ title, description, tone: "success", endsSession: true });
// The newest few stay visible; older ones give way.
const MAX_TOASTS = 4;

// One transient feedback channel for the dashboard and Login. It sits above
// the router, so a message survives the change of page it announces. Form validation and
// page-level failures remain inline where they can be read and fixed.
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const next = useRef(0);
  // Each session gets its own `api`; the ones handed out before are ignored.
  const [session, setSession] = useState(0),
    current = useRef(0);
  const dismiss = useCallback((id: number) => {
    setToasts((items) =>
      items.map((item) => (item.id === id ? { ...item, leaving: true } : item)),
    );
    // Matches the leave transition; instant when motion is reduced.
    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    setTimeout(
      () => setToasts((items) => items.filter((item) => item.id !== id)),
      reduced ? 0 : 180,
    );
  }, []);
  const add = useCallback((input: ToastInput) => {
    const tone = input.tone ?? "info",
      id = ++next.current;
    setToasts((items) => {
      // A repeated action replaces its previous identical message.
      const rest = items.filter(
        (item) =>
          item.title !== input.title || item.description !== input.description,
      );
      return [...rest, { ...input, tone, id }].slice(-MAX_TOASTS);
    });
    return id;
  }, []);
  const endSession = useCallback(() => {
    setSession(++current.current);
    setToasts((items) => items.filter((item) => item.endsSession));
  }, []);
  // A modal dialog makes everything outside it inert, so toasts move inside
  // the topmost open modal: still visible, and their buttons still work.
  // The portal goes into a container of our own inside the dialog, never
  // into the React-managed dialog node itself. Dialog calls `relocate` when
  // it opens and closes, so nothing has to watch the whole document.
  const [host, setHost] = useState<HTMLElement | null>(null);
  const container = useRef<HTMLDivElement | null>(null);
  const relocate = useCallback(() => {
    const modal =
      Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]"))
        .filter((dialog) => dialog.matches(":modal"))
        .at(-1) ?? null;
    if (container.current && container.current.parentElement === modal) return;
    if (!modal && !container.current) return;
    container.current?.remove();
    container.current = null;
    if (modal) {
      const element = document.createElement("div");
      element.className = "toast-host";
      modal.append(element);
      container.current = element;
    }
    setHost(container.current);
  }, []);
  useEffect(
    () => () => {
      container.current?.remove();
    },
    [],
  );
  const api = useMemo<ToastApi>(() => {
    const show = (input: ToastInput) =>
      session === current.current || input.endsSession ? add(input) : 0;
    return {
      show,
      success: (title, description) =>
        show({ title, description, tone: "success" }),
      error: (title, description) =>
        show({ title, description, tone: "error" }),
      info: (title, description) => show({ title, description, tone: "info" }),
      dismiss,
      endSession,
      relocate,
    };
  }, [session, add, dismiss, endSession, relocate]);
  // Modal dialogs live in the browser's top layer. Showing the region as a
  // manual popover (and re-showing it per toast) keeps toasts above them.
  const region = useRef<HTMLElement>(null);
  const count = toasts.length,
    latest = toasts.at(-1)?.id;
  useLayoutEffect(() => {
    const element = region.current;
    // The dialog holding it may already be gone; its cleanup moves it back.
    if (!element?.showPopover || !element.isConnected) return;
    if (element.matches(":popover-open")) element.hidePopover();
    if (count) element.showPopover();
  }, [count, latest, host]);
  const list = (
    <section
      ref={region}
      popover="manual"
      className="toast-region"
      aria-label="Notifications"
      aria-live="polite"
      aria-relevant="additions"
    >
      {toasts.map((toast) => (
        <Toast key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </section>
  );
  return (
    <ToastContext.Provider value={api}>
      {children}
      {host ? (
        createPortal(list, host)
      ) : (
        <div className="theme-surface">{list}</div>
      )}
    </ToastContext.Provider>
  );
}
function Toast({
  toast,
  onDismiss,
}: {
  toast: ToastItem;
  onDismiss: (id: number) => void;
}) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    const ms = TOAST_DURATION[toast.tone];
    if (paused || toast.leaving || ms == null) return;
    const timer = setTimeout(() => onDismiss(toast.id), ms);
    return () => clearTimeout(timer);
  }, [paused, toast, onDismiss]);
  const Icon = icons[toast.tone];
  return (
    <div
      className={`toast ${toast.tone}`}
      role={toast.tone === "error" ? "alert" : "status"}
      data-leaving={toast.leaving || undefined}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Icon size={18} aria-hidden="true" />
      <div>
        <strong>{toast.title}</strong>
        {toast.description && <p>{toast.description}</p>}
      </div>
      <button
        className="icon-button"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(toast.id)}
      >
        <X size={15} />
      </button>
    </div>
  );
}
export function useToast() {
  const value = useContext(ToastContext);
  if (!value) throw new Error("ToastProvider missing");
  return value;
}
