import { useRef, useState } from "react";
import { useAuth } from "../features/auth/context";
import { useToast } from "../components/toast";
import { useScope } from "./data";
// Authenticated mutations. Success is confirmed with a toast only after the
// collector accepts the change, and a rejected or failed change raises an
// error toast that stays until dismissed (docs/ui-rules.md). `error` is only
// for field validation a form sets itself with `setError`; `failure` is the
// last rejected change, for forms that add guidance beside it.
export function useAction() {
  const { mutate } = useAuth(),
    { refresh, catalogRefresh } = useScope(),
    toast = useToast();
  const [pending, setPending] = useState(false),
    [error, setError] = useState<Error | null>(null),
    [failure, setFailure] = useState<Error | null>(null),
    // A synchronous guard: a double click must not send the change twice
    // before `pending` has re-rendered the button disabled.
    running = useRef(false),
    // The error toast of the last failed attempt; a new attempt supersedes it.
    failureToast = useRef<number | null>(null);
  const run = async <T>(
    path: string,
    body: unknown,
    method?: string,
    feedback: string | false = "Changes saved",
    failureTitle = "Change not saved",
  ): Promise<T | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    setPending(true);
    setError(null);
    setFailure(null);
    if (failureToast.current != null) toast.dismiss(failureToast.current);
    failureToast.current = null;
    try {
      const result = await mutate<T>(path, body, method);
      if (feedback) toast.success(feedback);
      refresh();
      if (path.includes("registrations") || path.includes("onboarding"))
        await catalogRefresh();
      return result;
    } catch (error) {
      setFailure(error as Error);
      failureToast.current = toast.error(
        failureTitle,
        (error as Error).message,
      );
      return undefined;
    } finally {
      running.current = false;
      setPending(false);
    }
  };
  return { run, pending, error, setError, failure };
}
