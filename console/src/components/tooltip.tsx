import {
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ElementType,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { placeTooltip } from "../lib/placement";

type TriggerProps = {
  tabIndex?: number;
  "aria-describedby"?: string;
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
};

const OPEN_DELAY = 350;
/** A button or link with an accessible name: a tap runs it, nothing to explain. */
function actionable(element: HTMLElement) {
  if (!element.matches("button, a[href], [role='button'], [role='link']"))
    return false;
  if ((element as HTMLButtonElement).disabled) return false;
  return Boolean(
    element.getAttribute("aria-label")?.trim() ||
    element.getAttribute("aria-labelledby") ||
    element.textContent?.trim(),
  );
}
const CLOSE_DELAY = 120;
/**
 * Accessible replacement for the native `title` tooltip. Wraps one element:
 * shows after a short hover, at once on keyboard focus, and on tap for touch;
 * Esc, blur, leaving or tapping elsewhere hides it. The bubble is always in
 * the DOM so `aria-describedby` reads it even while hidden. It renders in the
 * top layer, so it sits above dialogs.
 *
 * Set `focusable` on a non-interactive trigger (a timestamp, a badge) so
 * keyboard users can reach it. Set `describe={false}` when the trigger is
 * already named by the same text, so it isn't read twice.
 *
 * On touch, a tap on a named button or link runs its action and doesn't pop
 * the tooltip: the hint only repeats what the control already says.
 */
export function Tooltip({
  content,
  children,
  focusable = false,
  describe = true,
}: {
  content: ReactNode;
  children: ReactElement<TriggerProps>;
  focusable?: boolean;
  describe?: boolean;
}) {
  const id = useId();
  const trigger = useRef<HTMLElement | null>(null);
  const bubble = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const touch = useRef(false);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  const [side, setSide] = useState<"top" | "bottom">("top");

  const schedule = useCallback((next: boolean, delay: number) => {
    clearTimeout(timer.current);
    if (delay === 0) setOpen(next);
    else timer.current = setTimeout(() => setOpen(next), delay);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    const element = bubble.current;
    if (!element?.showPopover || !element.isConnected) return;
    if (!open) {
      if (element.matches(":popover-open")) element.hidePopover();
      return;
    }
    if (!element.matches(":popover-open")) element.showPopover();
    const place = () => {
      if (!trigger.current || !bubble.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const size = bubble.current.getBoundingClientRect();
      const result = placeTooltip(
        rect,
        { width: size.width, height: size.height },
        { width: innerWidth, height: innerHeight },
      );
      setPosition({ top: result.top, left: result.left });
      setSide(result.side);
    };
    place();
    const close = () => setOpen(false);
    const outside = (event: globalThis.PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Esc closes the tooltip first, not the dialog or menu around it.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  // Nothing to say: render the trigger untouched.
  if (!isValidElement(children) || content == null || content === "")
    return children;
  const props = children.props;
  // The child itself, with the tooltip's handlers added to its own.
  const Trigger = children.type as ElementType<TriggerProps>;
  const describedBy =
    [props["aria-describedby"], describe ? id : null]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <>
      <Trigger
        {...props}
        tabIndex={props.tabIndex ?? (focusable ? 0 : undefined)}
        aria-describedby={describedBy}
        onPointerEnter={(event) => {
          props.onPointerEnter?.(event);
          trigger.current = event.currentTarget;
          touch.current = event.pointerType === "touch";
          if (!touch.current) schedule(true, OPEN_DELAY);
        }}
        onPointerLeave={(event) => {
          props.onPointerLeave?.(event);
          if (event.pointerType !== "touch") schedule(false, CLOSE_DELAY);
        }}
        onPointerUp={(event) => {
          props.onPointerUp?.(event);
          // A tap toggles it; touch has no hover. A named button or link
          // acts on the tap instead.
          if (event.pointerType === "touch" && !actionable(event.currentTarget))
            schedule(!open, 0);
        }}
        onFocus={(event) => {
          props.onFocus?.(event);
          trigger.current = event.currentTarget;
          if (event.currentTarget.matches(":focus-visible")) schedule(true, 0);
        }}
        onBlur={(event) => {
          props.onBlur?.(event);
          schedule(false, 0);
        }}
        onKeyDown={(event) => {
          props.onKeyDown?.(event);
          if (event.key === "Escape" && open) {
            event.stopPropagation();
            schedule(false, 0);
          }
        }}
      />
      <span
        ref={bubble}
        id={id}
        role="tooltip"
        popover="manual"
        className="tooltip"
        data-side={side}
        style={position}
        onPointerEnter={() => clearTimeout(timer.current)}
        onPointerLeave={() => schedule(false, CLOSE_DELAY)}
      >
        {content}
      </span>
    </>
  );
}
