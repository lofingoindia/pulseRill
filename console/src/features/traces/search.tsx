import { useState } from "react";
import { ArrowRight, Network, Search, X } from "lucide-react";
import type { ServiceMap } from "../../api/types";
import { Field, Form } from "../../components/form";
import { DataState, Empty, Notice, Panel, Table } from "../../components/ui";
import { useResource } from "../../hooks/data";
import { num } from "../../lib/metrics";
import {
  attributeSelection,
  serviceConnections,
  serviceSlots,
  spanTime,
} from "../../lib/traces";

export function AttributeSearch({
  attributeKey,
  attributeValue,
  onChange,
}: {
  attributeKey: string;
  attributeValue: string;
  onChange: (patch: Record<string, string>) => void;
}) {
  const [error, setError] = useState<string>();
  return (
    <Form
      aria-label="Filter by span attribute"
      className="attribute-search"
      onInput={() => setError(undefined)}
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const result = attributeSelection(
          String(data.get("attributeKey")),
          String(data.get("attributeValue")),
        );
        if (result.selection) onChange(result.selection);
        else setError(result.error);
      }}
    >
      <Field label="Attribute key">
        <input
          name="attributeKey"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={128}
          defaultValue={attributeKey}
          placeholder="user.id"
        />
      </Field>
      <Field label="Exact value">
        <input
          name="attributeValue"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={2048}
          defaultValue={attributeValue}
          placeholder="42"
          aria-describedby="attribute-hint"
        />
      </Field>
      <button className="button secondary" type="submit">
        <Search size={15} aria-hidden="true" /> Apply
      </button>
      {(attributeKey || attributeValue) && (
        <button
          className="text-button"
          type="button"
          onClick={() => onChange({ attributeKey: "", attributeValue: "" })}
        >
          <X size={14} aria-hidden="true" /> Clear attribute
        </button>
      )}
      <small id="attribute-hint">
        Filters appear in the URL. Keep secrets out of searches.
      </small>
      {error && <small className="field-error" role="alert">{error}</small>}
    </Form>
  );
}

export function TraceServiceMap({ selection }: { selection: Record<string, string> }) {
  const map = useResource<ServiceMap>("service-map", { ...selection, limit: 100 });
  const data = map.value?.data;
  const rows = serviceConnections(data?.edges ?? []);
  const slots = serviceSlots(rows.flatMap(({ source, target }) => [source, target]));
  const [limit, setLimit] = useState(12);
  const service = (name: string) => (
    <span className={`service-chip lane-${slots.get(name)}`}>
      <i aria-hidden="true" />{name}
    </span>
  );
  return (
    <div id="trace-service-map">
      <Panel
        title="Service map"
        aside={data && (
          <span className="map-note">
            {num(data.traces)} {data.traces === 1 ? "trace" : "traces"} ·{" "}
            {num(rows.length)} {rows.length === 1 ? "connection" : "connections"}
          </span>
        )}
      >
        <DataState state={map}>
          {data && (
            <>
              <p className="map-note">
                Direct calls between services in up to 100 matching traces,
                starting at this page. Latency measures the child span.
              </p>
              {data.partial && (
                <Notice tone="warning">
                  Partial sample. Some calls may be missing from this map.
                </Notice>
              )}
              {rows.length ? (
                <Table
                  caption="Observed calls between services"
                  rows={rows.slice(0, limit)}
                  rowKey={(row) => JSON.stringify([row.source, row.target])}
                  columns={[
                    {
                      title: "Connection",
                      render: (row) => (
                        <span className="service-edge">
                          {service(row.source)}
                          <ArrowRight size={16} aria-hidden="true" />
                          <span className="sr-only">calls</span>
                          {service(row.target)}
                        </span>
                      ),
                    },
                    {
                      title: "Calls",
                      render: (row) => (
                        <span className="duration-cell">
                          {num(row.calls)}
                          <span className="duration-bar" aria-hidden="true">
                            <i style={{ width: `${row.weight * 100}%` }} />
                          </span>
                        </span>
                      ),
                    },
                    {
                      title: "Errors",
                      render: (row) => row.errors ? (
                        <span className="edge-errors">
                          {num(row.errors)} ({num(100 * row.errors / row.calls, "%")})
                        </span>
                      ) : "0",
                    },
                    { title: "Mean latency", render: (row) => spanTime(row.meanMs) },
                  ]}
                />
              ) : (
                <Empty title="No cross-service calls" icon={<Network size={24} />}>
                  Try a wider range or clear a filter to find linked spans.
                </Empty>
              )}
              {rows.length > limit && (
                <button
                  className="text-button"
                  type="button"
                  onClick={() => setLimit(limit + 12)}
                >
                  Show {Math.min(rows.length - limit, 12)} more
                </button>
              )}
            </>
          )}
        </DataState>
      </Panel>
    </div>
  );
}
