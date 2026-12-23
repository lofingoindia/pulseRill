// Viewport placement for floating UI. Pure, so it is unit-tested.
const GAP = 8;
const MARGIN = 8;

/** Where the bubble goes: above the trigger when it fits, else below,
 * clamped inside the viewport. Pure, so it is unit-tested. */
export function placeTooltip(
  trigger: { top: number; bottom: number; left: number; width: number },
  bubble: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number; side: "top" | "bottom" } {
  const fitsAbove = trigger.top - bubble.height - GAP >= MARGIN;
  const fitsBelow =
    trigger.bottom + bubble.height + GAP <= viewport.height - MARGIN;
  const side = fitsAbove || !fitsBelow ? "top" : "bottom";
  const top =
    side === "top"
      ? Math.max(MARGIN, trigger.top - bubble.height - GAP)
      : trigger.bottom + GAP;
  const centred = trigger.left + trigger.width / 2 - bubble.width / 2;
  const left = Math.max(
    MARGIN,
    Math.min(centred, viewport.width - bubble.width - MARGIN),
  );
  return { top, left, side };
}
