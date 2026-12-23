import { useId, useState, type ReactNode } from "react";
import {
  Activity,
  Copy,
  Database,
  Eye,
  EyeOff,
  Globe,
  MessagesSquare,
  Network,
  Server,
  Tags,
  type LucideIcon,
} from "lucide-react";
import type { Attributes, SpanResource } from "../../api/types";
import {
  attributeEntries,
  groupAttributes,
  isLongValue,
  redactAttributes,
  secretMask,
  type AttributeEntry,
  type AttributeGroup,
} from "../../lib/attributes";
import { useToast } from "../../components/toast";

const icons: Record<AttributeGroup, LucideIcon> = {
  http: Globe,
  connection: Network,
  database: Database,
  messaging: MessagesSquare,
  pulserill: Activity,
  other: Tags,
};

/** OpenTelemetry attributes of a v2 span, grouped, plus its resource. */
export default function SpanAttributes({
  attributes,
  dropped,
  resource,
}: {
  attributes: Attributes;
  dropped: number;
  resource?: SpanResource;
}) {
  const groups = groupAttributes(attributes);
  return (
    <>
      <Section title="Attributes" attributes={attributes} dropped={dropped}>
        {groups.map(({ group, label, entries }) => (
          <Group
            key={group}
            icon={icons[group]}
            label={label}
            entries={entries}
          />
        ))}
      </Section>
      {resource && (
        <Section
          title="Service and runtime"
          attributes={resource.attributes}
          dropped={resource.droppedAttributesCount}
        >
          <Group
            icon={Server}
            label="Resource"
            entries={attributeEntries(resource.attributes)}
          />
        </Section>
      )}
    </>
  );
}

/** The short labels of a v1 span. */
export function SpanLabels({ labels }: { labels: Attributes }) {
  return (
    <Section title="Span labels" attributes={labels} dropped={0}>
      <AttributeRows entries={attributeEntries(labels)} />
    </Section>
  );
}

function Section({
  title,
  attributes,
  dropped,
  children,
}: {
  title: string;
  attributes: Attributes;
  dropped: number;
  children: ReactNode;
}) {
  const id = useId(),
    toast = useToast(),
    empty = !Object.keys(attributes).length;
  return (
    <section className="span-attributes" aria-labelledby={id}>
      <div className="span-attributes-heading">
        <h3 id={id}>{title}</h3>
        {dropped > 0 && (
          <span className="reason-chip tone-warn">{dropped} dropped</span>
        )}
        {!empty && (
          <button
            type="button"
            className="text-button"
            onClick={async () => {
              // Secrets go out masked, even when revealed on screen.
              const { attributes: safe, redacted } =
                redactAttributes(attributes);
              try {
                await navigator.clipboard.writeText(
                  JSON.stringify(safe, null, 2),
                );
                toast.success(
                  `${title} copied`,
                  redacted ? "Secret values left out." : undefined,
                );
              } catch {
                toast.error(
                  "Couldn't copy",
                  "Clipboard access was blocked. Select the text and copy it manually.",
                );
              }
            }}
          >
            <Copy size={14} aria-hidden />
            Copy<span className="sr-only"> {title.toLowerCase()} as JSON</span>
          </button>
        )}
      </div>
      {empty ? <p className="muted">None reported</p> : children}
    </section>
  );
}

function Group({
  icon: Icon,
  label,
  entries,
}: {
  icon: LucideIcon;
  label: string;
  entries: AttributeEntry[];
}) {
  return (
    <div className="attribute-group">
      <h4>
        <Icon size={15} aria-hidden />
        {label}
        <span className="tag" aria-hidden>
          {entries.length}
        </span>
      </h4>
      <AttributeRows entries={entries} />
    </div>
  );
}

/** Attribute rows with secrets masked behind a per-row Reveal. */
export function AttributeRows({ entries }: { entries: AttributeEntry[] }) {
  return (
    <dl className="attribute-list">
      {entries.map((entry) => (
        <Row key={entry.key} entry={entry} />
      ))}
    </dl>
  );
}

function Row({ entry }: { entry: AttributeEntry }) {
  const id = useId(),
    [open, setOpen] = useState(false),
    // Local to this row and this render of the dialog; never stored.
    [revealed, setRevealed] = useState(false),
    secret = entry.masked !== undefined,
    shown = secret && !revealed ? entry.masked! : entry.value,
    long = isLongValue(shown),
    blank = !shown.trim();
  return (
    <div>
      <dt className="mono">{entry.key}</dt>
      <dd>
        <span
          id={id}
          dir="auto"
          className={`mono attribute-value${shown === secretMask ? " masked" : ""}${long ? (open ? " expanded" : " clamped") : ""}`}
        >
          {blank ? (
            <span className="attribute-blank">
              {shown.length ? `whitespace ×${shown.length}` : "empty string"}
            </span>
          ) : (
            shown
          )}
        </span>
        {(secret || long) && (
          <span className="attribute-actions">
            {secret && (
              <button
                type="button"
                className="text-button"
                aria-pressed={revealed}
                onClick={() => setRevealed(!revealed)}
                onKeyDown={(event) => {
                  // Esc hides a revealed value before it closes the dialog.
                  if (event.key === "Escape" && revealed) {
                    event.preventDefault();
                    event.stopPropagation();
                    setRevealed(false);
                  }
                }}
              >
                {revealed ? (
                  <EyeOff size={14} aria-hidden />
                ) : (
                  <Eye size={14} aria-hidden />
                )}
                Reveal<span className="sr-only"> value of {entry.key}</span>
              </button>
            )}
            {long && (
              <button
                type="button"
                className="text-button"
                aria-expanded={open}
                aria-controls={id}
                onClick={() => setOpen(!open)}
              >
                {open ? "Show less" : "Show all"}
                <span className="sr-only"> of {entry.key}</span>
              </button>
            )}
          </span>
        )}
      </dd>
    </div>
  );
}
