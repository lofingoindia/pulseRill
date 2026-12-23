import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Info } from "lucide-react";
import { Select } from "./select";

const tabId = (id: string, value: string) =>
  `${id}-tab-${value.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

// One section control for desktop scanning and compact mobile navigation.
// Desktop follows the WAI-ARIA tabs pattern (tablist, tab, tabpanel; arrow
// keys, Home and End move between tabs with a roving tabindex and select
// them). Pair it with <SectionPanel id> around the content it switches.
export function SectionNavigation({
  id,
  label,
  items,
  value,
  onChange,
}: {
  /** Shared with the matching SectionPanel. */
  id: string;
  label: string;
  items: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  const nav = useRef<HTMLDivElement>(null);
  const [indicator, setIndicator] = useState<CSSProperties | null>(null);
  const [moved, setMoved] = useState(false);
  // One indicator slides under the active tab (transform only), instead of
  // each tab drawing its own underline.
  useLayoutEffect(() => {
    const element = nav.current;
    if (!element) return;
    const place = () => {
      const active = element.querySelector<HTMLElement>(
        '[role="tab"][aria-selected="true"]',
      );
      if (!active || !active.offsetWidth) return setIndicator(null);
      const inset = 8;
      setIndicator({
        transform: `translateX(${active.offsetLeft + inset}px) scaleX(${Math.max(0, active.offsetWidth - inset * 2)})`,
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [value, items]);
  const select = (next: string, focus = false) => {
    setMoved(true);
    if (next !== value) onChange(next);
    if (focus)
      nav.current
        ?.querySelector<HTMLElement>(`#${CSS.escape(tabId(id, next))}`)
        ?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = items.findIndex((item) => item.value === value);
    const target = {
      ArrowRight: (index + 1) % items.length,
      ArrowLeft: (index - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(items[target].value, true);
  };
  return (
    <div className="section-navigation">
      <div
        ref={nav}
        role="tablist"
        className="section-navigation-desktop"
        aria-label={label}
        data-indicator={indicator ? "" : undefined}
        onKeyDown={onKeyDown}
      >
        {items.map((item) => {
          const selected = item.value === value;
          return (
            <button
              key={item.value}
              type="button"
              role="tab"
              id={tabId(id, item.value)}
              aria-selected={selected}
              aria-controls={`${id}-panel`}
              tabIndex={selected ? 0 : -1}
              className={selected ? "active" : ""}
              onClick={() => select(item.value)}
            >
              {item.label}
            </button>
          );
        })}
        {indicator && (
          <span
            className={`tab-indicator ${moved ? "animated" : ""}`}
            style={indicator}
            aria-hidden="true"
          />
        )}
      </div>
      <div className="section-navigation-mobile">
        <Select
          aria-label={label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {items.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </Select>
      </div>
    </div>
  );
}

/** The content a SectionNavigation switches; fades in on each change. */
export function SectionPanel({
  id,
  value,
  className = "",
  children,
}: {
  id: string;
  value: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      key={value}
      role="tabpanel"
      id={`${id}-panel`}
      aria-labelledby={tabId(id, value)}
      className={`section-panel ${className}`.trim()}
    >
      {children}
    </div>
  );
}

export function EvidenceNote({
  children,
  title = "About this evidence",
}: {
  children: ReactNode;
  title?: string;
}) {
  return (
    <details className="workspace-note">
      <summary>
        <Info size={14} aria-hidden="true" />
        {title}
      </summary>
      <div>{children}</div>
    </details>
  );
}
