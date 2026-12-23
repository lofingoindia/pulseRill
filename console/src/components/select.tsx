import {
  Children,
  Fragment,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";
import { Check, ChevronDown } from "lucide-react";

type Props = Omit<
  SelectHTMLAttributes<HTMLSelectElement>,
  "multiple" | "size"
> & {
  /** Inline label shown inside the trigger, before the selected value. */
  adornment?: ReactNode;
};
type Option = { value: string; label: string; disabled: boolean };
function textContent(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) =>
      isValidElement<{ children?: ReactNode }>(child)
        ? textContent(child.props.children)
        : String(child),
    )
    .join("");
}
function readOptions(children: ReactNode): Option[] {
  return Children.toArray(children).flatMap((child) => {
    if (
      !isValidElement<{
        children?: ReactNode;
        value?: string | number;
        disabled?: boolean;
      }>(child)
    )
      return [];
    if (child.type === Fragment) return readOptions(child.props.children);
    if (child.type !== "option") return [];
    const label = textContent(child.props.children);
    return [
      {
        value: String(child.props.value ?? label),
        label,
        disabled: Boolean(child.props.disabled),
      },
    ];
  });
}

/** Shared visual combobox; the native control retains FormData and validation. */
export function Select({
  children,
  value,
  defaultValue,
  onChange,
  onInvalid,
  className,
  id,
  disabled,
  required,
  adornment,
  ...props
}: Props) {
  const uid = useId(),
    listId = `${uid}-options`;
  const trigger = useRef<HTMLButtonElement>(null);
  const native = useRef<HTMLSelectElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const optionsList = useRef<HTMLDivElement>(null);
  const options = useMemo(() => readOptions(children), [children]);
  const [uncontrolled, setUncontrolled] = useState(
    defaultValue === undefined ? undefined : String(defaultValue),
  );
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [invalid, setInvalid] = useState(false);
  const [implicitLabel, setImplicitLabel] = useState<string>();
  const [position, setPosition] = useState<CSSProperties>({});
  const typed = useRef({ text: "", at: 0 });
  const selectedValue =
    value !== undefined
      ? String(value)
      : (uncontrolled ??
        options.find((option) => !option.disabled)?.value ??
        "");
  const selected = options.find((option) => option.value === selectedValue);
  const enabled = options
    .map((option, index) => (option.disabled ? -1 : index))
    .filter((index) => index >= 0);
  const explicitLabel = props["aria-label"];
  const labelledBy = props["aria-labelledby"];

  useLayoutEffect(() => {
    if (explicitLabel || labelledBy) return;
    const labels = Array.from(trigger.current?.labels ?? []).map((label) => {
      const copy = label.cloneNode(true) as HTMLElement;
      copy
        .querySelectorAll(".custom-select")
        .forEach((control) => control.remove());
      return copy.textContent?.replace(/\s+/g, " ").trim() ?? "";
    });
    setImplicitLabel(labels.join(" ") || undefined);
  }, [explicitLabel, labelledBy]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!trigger.current || !menu.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const width = Math.min(Math.max(rect.width, 200), innerWidth - 16);
      const below = innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      const down = below >= 160 || below >= above;
      const height = Math.min(280, Math.max(48, down ? below : above));
      setPosition({
        width,
        left: Math.max(8, Math.min(rect.left, innerWidth - width - 8)),
        top: down
          ? rect.bottom + 6
          : Math.max(
              8,
              rect.top -
                Math.min(optionsList.current?.scrollHeight ?? 0, height) -
                6,
            ),
        maxHeight: height,
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  useEffect(() => {
    if (open && active >= 0)
      optionsList.current?.children[active]?.scrollIntoView({
        block: "nearest",
      });
  }, [open, active]);
  useEffect(() => {
    const form = native.current?.form;
    const reset = () => {
      setUncontrolled(
        defaultValue === undefined ? undefined : String(defaultValue),
      );
      setInvalid(false);
      menu.current?.hidePopover();
    };
    form?.addEventListener("reset", reset);
    return () => form?.removeEventListener("reset", reset);
  }, [defaultValue]);

  function choose(index: number) {
    const option = options[index];
    if (!option || option.disabled || !native.current) return;
    native.current.value = option.value;
    native.current.dispatchEvent(new Event("change", { bubbles: true }));
    setInvalid(false);
    setOpen(false);
    menu.current?.hidePopover();
    trigger.current?.focus();
  }
  function show() {
    if (disabled) return;
    menu.current?.showPopover();
    setOpen(true);
    setActive(
      selected && !selected.disabled
        ? options.indexOf(selected)
        : (enabled[0] ?? -1),
    );
  }
  return (
    <span className={`custom-select ${className ?? ""}`}>
      <button
        ref={trigger}
        id={id ?? uid}
        type="button"
        role="combobox"
        className="select-trigger"
        disabled={disabled}
        aria-label={props["aria-label"] ?? implicitLabel}
        aria-labelledby={props["aria-labelledby"]}
        aria-describedby={invalid ? `${uid}-error` : props["aria-describedby"]}
        aria-required={required}
        aria-invalid={invalid || props["aria-invalid"]}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={
          open && active >= 0 ? `${listId}-${active}` : undefined
        }
        popoverTarget={listId}
        onClick={() => {
          setActive(
            selected && !selected.disabled
              ? options.indexOf(selected)
              : (enabled[0] ?? -1),
          );
        }}
        onKeyDown={(event) => {
          const menuOpen = menu.current?.matches(":popover-open") ?? false;
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            if (!menuOpen) {
              show();
              return;
            }
            const offset = enabled.indexOf(active);
            setActive(
              event.key === "Home"
                ? (enabled[0] ?? -1)
                : event.key === "End"
                  ? (enabled.at(-1) ?? -1)
                  : (enabled[
                      Math.max(
                        0,
                        Math.min(
                          enabled.length - 1,
                          offset + (event.key === "ArrowDown" ? 1 : -1),
                        ),
                      )
                    ] ?? -1),
            );
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (menuOpen) choose(active);
            else show();
          } else if (event.key === "Tab") {
            menu.current?.hidePopover();
          } else if (event.key === "Escape" && menuOpen) {
            event.preventDefault();
            event.stopPropagation();
            menu.current?.hidePopover();
          } else if (
            event.key.length === 1 &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey
          ) {
            event.preventDefault();
            const now = Date.now();
            typed.current = {
              text:
                (now - typed.current.at < 700 ? typed.current.text : "") +
                event.key.toLowerCase(),
              at: now,
            };
            const found = enabled.find((index) =>
              options[index].label.toLowerCase().startsWith(typed.current.text),
            );
            if (found !== undefined) {
              if (!menuOpen) show();
              setActive(found);
            }
          }
        }}
      >
        {adornment && (
          <span className="select-prefix" aria-hidden="true">
            {adornment}
          </span>
        )}
        <span className="select-value">
          {selected?.label ?? "Select an option"}
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      <select
        {...props}
        ref={native}
        value={selectedValue}
        disabled={disabled}
        required={required}
        className="select-native"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          setUncontrolled(event.target.value);
          onChange?.(event);
        }}
        onInvalid={(event) => {
          event.preventDefault();
          setInvalid(true);
          trigger.current?.focus();
          onInvalid?.(event);
        }}
      >
        {children}
      </select>
      <div
        ref={menu}
        id={listId}
        className="select-menu"
        role="listbox"
        popover="auto"
        // While it fades out after closing it is still painted; inert keeps
        // it out of hit testing and of the accessibility tree.
        inert={!open}
        aria-label={
          props["aria-label"] ?? implicitLabel ?? selected?.label ?? "Options"
        }
        style={position}
        onToggle={(event) =>
          setOpen(event.currentTarget.matches(":popover-open"))
        }
      >
        <div
          ref={optionsList}
          className="select-options"
          style={{
            maxHeight:
              typeof position.maxHeight === "number"
                ? position.maxHeight - 2
                : undefined,
          }}
        >
          {options.map((option, index) => (
            <div
              key={`${option.value}/${index}`}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={option.value === selectedValue}
              aria-disabled={option.disabled}
              className={`select-option ${index === active ? "active" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onPointerMove={() => {
                if (!option.disabled) setActive(index);
              }}
              onClick={(event) => {
                event.preventDefault();
                choose(index);
              }}
            >
              <span>{option.label}</span>
              {option.value === selectedValue && (
                <Check size={16} aria-hidden="true" />
              )}
            </div>
          ))}
          {!options.length && (
            <div className="select-no-options">No options available</div>
          )}
        </div>
      </div>
      {invalid && (
        <span id={`${uid}-error`} className="select-error" role="alert">
          Choose an option.
        </span>
      )}
    </span>
  );
}
