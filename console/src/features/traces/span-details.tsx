import { Link } from "react-router-dom";
import { Bug, CircleAlert, Link2, Send } from "lucide-react";
import type { Span, SpanLink, SpanResource } from "../../api/types";
import { useScope } from "../../hooks/data";
import { date } from "../../lib/metrics";
import { queryWith } from "../../lib/navigation";
import { attributeEntries } from "../../lib/attributes";
import {
  filterLabel,
  filterValueLabel,
  linkStateLabel,
} from "../../lib/labels";
import { failed, spanTime } from "../../lib/traces";
import { CodeBlock, Notice, Status } from "../../components/ui";
import SpanAttributes, { AttributeRows, SpanLabels } from "./span-attributes";

// Shown as the exception's heading, message and stack; the rest are rows.
const exceptionKeys = new Set([
  "exception.type",
  "exception.message",
  "exception.stacktrace",
]);

/** Everything about one span, in the order a failure is read: what broke,
 *  when, where it came from, then the raw attributes. */
export default function SpanDetails({
  span,
  traceId,
  traceStart,
  lane,
  resource,
  locate,
}: {
  span: Span;
  traceId: string;
  traceStart: number;
  lane: number;
  resource?: SpanResource;
  /** Shows a span of this trace by id; null when it isn't stored. */
  locate: (spanId: string) => (() => void) | null;
}) {
  const { params } = useScope(),
    status = span.otel?.status,
    events = span.otel?.events ?? [],
    exceptions = events.filter((event) => event.name === "exception"),
    others = events.filter((event) => event.name !== "exception"),
    producer = span.producerLink,
    // v1 spans list their producer and legacy link as OTel links too.
    // A bare link to the span's own parent (how the SDK marks a message or
    // a call it received) repeats "Span and parent", so it is left out.
    links = (span.otel?.links ?? []).filter(
      (link) =>
        (!producer ||
          link.traceId !== producer.traceId ||
          link.spanId !== producer.spanId) &&
        !(
          link.traceId === traceId &&
          link.spanId === span.parent &&
          Object.keys(link.attributes).length === 0
        ),
    ),
    legacy: SpanLink[] =
      !span.otel && span.link
        ? [{ traceId: span.link, attributes: {}, droppedAttributesCount: 0 }]
        : [],
    allLinks = [...links, ...legacy];
  const open = (trace: string) => `/traces/${trace}?${queryWith(params)}`;
  return (
    <div className="span-details">
      <div className="span-chips">
        <span className={`service-chip lane-${lane}`}>
          <i aria-hidden="true" />
          {span.service}
          <span className="muted"> / {span.instance}</span>
        </span>
        <span className="tag">{filterValueLabel("kind", span.kind)}</span>
        {failed(span) ? (
          <Status tone="failed" value="Error" />
        ) : status?.code === "ok" ? (
          <Status tone="healthy" value="OK" />
        ) : null}
        <span className="tag">{spanTime(span.duration)}</span>
      </div>
      {failed(span) && (
        <Notice tone="error">
          <strong>
            {span.error ? filterValueLabel("error", span.error) : "Error"}
          </strong>
          {status?.message ? `: ${status.message}` : ""}
        </Notice>
      )}
      {exceptions.map((event, index) => {
        const value = (key: string) => {
          const found = event.attributes[key];
          return found === undefined ? undefined : String(found);
        };
        const stack = value("exception.stacktrace"),
          entries = attributeEntries(event.attributes).filter(
            (entry) => !exceptionKeys.has(entry.key),
          );
        return (
          <section className="span-exception" key={index}>
            <h3>
              <Bug size={15} aria-hidden="true" />
              {value("exception.type") ?? "Exception"}
              <span className="muted">
                +{spanTime(Math.max(0, event.time - traceStart))}
              </span>
            </h3>
            {value("exception.message") && <p>{value("exception.message")}</p>}
            {stack && <CodeBlock label="Stack trace" value={stack} />}
            {entries.length > 0 && <AttributeRows entries={entries} />}
          </section>
        );
      })}
      <dl className="evidence-list span-facts">
        <div>
          <dt>Timing</dt>
          <dd>
            starts +{spanTime(span.start - traceStart)}, lasts{" "}
            {spanTime(span.duration)}
          </dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{date(span.start)}</dd>
        </div>
        {span.otel && (
          <div>
            <dt>Status</dt>
            <dd>
              {status?.code === "error"
                ? "Error"
                : status?.code === "ok"
                  ? "OK"
                  : "Not set"}
              {status?.message ? ` · ${status.message}` : ""}
            </dd>
          </div>
        )}
        <div>
          <dt>{filterLabel("kind")}</dt>
          <dd>
            {filterValueLabel("kind", span.kind)}
            {span.otel ? (
              <span className="muted"> · OpenTelemetry {span.otel.kind}</span>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Span and parent</dt>
          <dd className="mono">
            {span.id} / {span.parent ?? "root"}
            {span.missingParent ? " (parent span missing)" : ""}
          </dd>
        </div>
        <div>
          <dt>{filterLabel("boundary")}</dt>
          <dd>{filterValueLabel("boundary", span.boundary)}</dd>
        </div>
        <div>
          <dt>{filterLabel("captureReason")}</dt>
          <dd>{filterValueLabel("captureReason", span.captureReason)}</dd>
        </div>
        {span.job && (
          <div>
            <dt>Job</dt>
            <dd>
              {[
                span.job.attempt !== undefined && `attempt ${span.job.attempt}`,
                span.job.queueWaitMs !== undefined &&
                  `waited ${spanTime(span.job.queueWaitMs)} in the queue`,
                span.job.retryDelayMs !== undefined &&
                  `retry delay ${spanTime(span.job.retryDelayMs)}`,
              ]
                .filter(Boolean)
                .join(", ") || "Reported without timing"}
            </dd>
          </div>
        )}
      </dl>
      {(producer || span.linkState !== "none" || allLinks.length > 0) && (
        <section className="span-links" aria-label="Links">
          <h3>Links</h3>
          <ul>
            {producer ? (
              <li>
                <Send size={15} aria-hidden="true" />
                <p>
                  Started by <strong>{producer.service}</strong>
                  {producer.traceId === traceId ? (
                    locate(producer.spanId) ? (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className="text-button"
                          onClick={locate(producer.spanId)!}
                        >
                          Show producer span
                        </button>
                      </>
                    ) : (
                      <span className="muted"> · its span isn't stored</span>
                    )
                  ) : producer.retained ? (
                    <>
                      {" · "}
                      <Link to={open(producer.traceId)}>
                        Open producer trace
                      </Link>
                    </>
                  ) : (
                    <span className="muted"> · its trace isn't stored</span>
                  )}
                </p>
              </li>
            ) : (
              span.linkState !== "none" && (
                <li>
                  <Send size={15} aria-hidden="true" />
                  <p>Started by: {linkStateLabel(span.linkState)}</p>
                </li>
              )
            )}
            {allLinks.map((link, index) => {
              const entries = attributeEntries(link.attributes);
              return (
                <li key={`${link.traceId}/${link.spanId ?? ""}/${index}`}>
                  <Link2 size={15} aria-hidden="true" />
                  <div className="span-link-body">
                    <p>
                      {link.traceId === traceId ? (
                        <>
                          Linked to span{" "}
                          <span className="mono">
                            {link.spanId ?? "unknown"}
                          </span>{" "}
                          in this trace
                          {link.spanId && locate(link.spanId) && (
                            <>
                              {" · "}
                              <button
                                type="button"
                                className="text-button"
                                onClick={locate(link.spanId)!}
                              >
                                Show span
                              </button>
                            </>
                          )}
                        </>
                      ) : (
                        <>
                          Linked from trace{" "}
                          <span className="mono">
                            {link.traceId.slice(0, 12)}…
                          </span>
                          {" · "}
                          <Link
                            to={open(link.traceId)}
                            aria-label={`Open linked trace ${link.traceId}`}
                          >
                            Open linked trace
                          </Link>
                          <span className="muted"> (may not be stored)</span>
                        </>
                      )}
                    </p>
                    {entries.length > 0 && <AttributeRows entries={entries} />}
                  </div>
                </li>
              );
            })}
          </ul>
          {(span.otel?.droppedLinksCount ?? 0) > 0 && (
            <span className="reason-chip tone-warn">
              {span.otel!.droppedLinksCount} links dropped
            </span>
          )}
        </section>
      )}
      {(others.length > 0 || (span.otel?.droppedEventsCount ?? 0) > 0) && (
        <section className="span-events" aria-label="Events">
          <h3>Events</h3>
          <ol>
            {others.map((event, index) => {
              const entries = attributeEntries(event.attributes);
              return (
                <li key={index}>
                  <span className="span-event-name">
                    <CircleAlert size={14} aria-hidden="true" />
                    <strong>{event.name}</strong>
                    <span className="muted">
                      +{spanTime(Math.max(0, event.time - traceStart))}
                    </span>
                  </span>
                  {entries.length > 0 && <AttributeRows entries={entries} />}
                </li>
              );
            })}
          </ol>
          {(span.otel?.droppedEventsCount ?? 0) > 0 && (
            <span className="reason-chip tone-warn">
              {span.otel!.droppedEventsCount} events dropped
            </span>
          )}
        </section>
      )}
      {/* v2 spans carry a resource; v1 spans only have short labels. */}
      {span.otel && span.otel.resource !== null ? (
        <SpanAttributes
          attributes={span.otel.attributes}
          dropped={span.otel.droppedAttributesCount}
          resource={resource}
        />
      ) : (
        <SpanLabels labels={span.attributes} />
      )}
    </div>
  );
}
