import { useSyncExternalStore } from "react";

// The width at which styles/components.css switches to the phone layout.
const query = "(max-width: 760px)";
function subscribe(notify: () => void) {
  const media = window.matchMedia(query);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

/** Whether the phone layout is in use, for content that differs by layout. */
export const useNarrow = () =>
  useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
