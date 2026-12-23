// Tracks whether the person is moving focus with the keyboard or a pointer,
// so text fields can keep a quiet style when clicked and a clear focus ring
// when tabbed to (WCAG 2.4.7). Text inputs match :focus-visible on every
// focus, so CSS alone can't tell the two apart. See docs/ui-rules.md.
export type Modality = "keyboard" | "pointer";

/** Keys that move focus rather than type; only these switch to keyboard. */
export function modalityFor(event: {
  type: string;
  key?: string;
}): Modality | null {
  if (event.type === "pointerdown") return "pointer";
  if (event.type !== "keydown") return null;
  return event.key === "Tab" || event.key === "F6" ? "keyboard" : null;
}

export function trackInputModality(root = document.documentElement) {
  // Until the first pointer press, assume keyboard so focus is never hidden.
  root.dataset.modality = "keyboard";
  const update = (event: KeyboardEvent | PointerEvent) => {
    const next = modalityFor(event as { type: string; key?: string });
    if (next && root.dataset.modality !== next) root.dataset.modality = next;
  };
  document.addEventListener("keydown", update, true);
  document.addEventListener("pointerdown", update, true);
}
