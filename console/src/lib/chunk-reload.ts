// After an upgrade the previous build's hashed chunks are gone, so a tab left
// open fails to load the next view it opens. Reload once to pick up the new
// build; the sessionStorage stamp stops a reload loop when the chunk is
// missing for another reason.
const KEY = "pulserill:chunk-reload";
const WINDOW_MS = 60000;

type Store = Pick<Storage, "getItem" | "setItem">;

/** Whether an error came from loading a code-split chunk. */
export function isChunkLoadError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /dynamically imported module|Importing a module script failed|Unable to preload CSS|Failed to fetch dynamically|error loading dynamically/i.test(
    message,
  );
}

/** Records a reload and returns true, unless one happened within a minute. */
export function claimReload(store: Store | undefined, now = Date.now()) {
  // Without storage there is no loop guard, so don't reload automatically.
  if (!store) return false;
  try {
    const last = Number(store.getItem(KEY) ?? 0);
    if (now - last < WINDOW_MS) return false;
    store.setItem(KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

export function reloadOnChunkError() {
  window.addEventListener("vite:preloadError", () => {
    let store: Storage | undefined;
    try {
      store = window.sessionStorage;
    } catch {
      store = undefined;
    }
    if (claimReload(store)) window.location.reload();
    // Otherwise the error reaches the page boundary, which offers a reload.
  });
}
