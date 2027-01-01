import { Field } from "../../components/form";
import { Select } from "../../components/select";
import {
  SectionNavigation,
  SectionPanel,
  EvidenceNote,
} from "../../components/workspace";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Code2, Globe, Database, Workflow, KeyRound, Plug } from "lucide-react";
import { useScope, useResource, useServices } from "../../hooks/data";
import type { Registry } from "../../api/types";
import {
  PageHeading,
  Panel,
  Empty,
  CodeBlock,
  Notice,
  Table,
  DataState,
  Status,
} from "../../components/ui";
import {
  installation,
  envSnippet,
  sdkSnippet,
  registeredConfig,
  collectorOrigin,
} from "./snippets";
import { duration } from "../../lib/metrics";
import { uncounted } from "../services/connection";
import "../../styles/pages/integrations.css";
import { queryWith } from "../../lib/navigation";
import { reasonLabel } from "../../lib/labels";
export default function IntegrationsPage() {
  const { service, params, update } = useScope(),
    registry = useResource<Registry>("registrations"),
    services = useServices(),
    [guide, setGuide] = useState("node"),
    [framework, setFramework] = useState("Fetch"),
    source =
      registry.value?.data.services.find(
        (value) => value.service === service,
      ) ?? registry.value?.data.services[0];
  const guides = [
    { id: "node", name: "Node.js / TypeScript", icon: Code2 },
    { id: "http", name: "Generic HTTP", icon: Globe },
    { id: "database", name: "Database adapters", icon: Database },
    { id: "queues", name: "Queues & jobs", icon: Workflow },
  ];
  const live = services.value?.data.find(
    (value) => value.service === source?.service,
  );
  const connection = !live
    ? {
        tone: "unknown",
        label: services.loading ? "Checking…" : "Not reporting",
      }
    : live.freshness == null
      ? live.signals.fromTraces
        ? { tone: "healthy", label: "Receiving traces" }
        : uncounted(live)
          ? { tone: "unknown", label: "ClickHouse unavailable" }
          : { tone: "pending", label: "Waiting for first data" }
      : live.freshness > live.freshnessMs
        ? { tone: "stale", label: `Last data ${duration(live.freshness)} ago` }
        : {
            tone: "healthy",
            label: `Receiving data · ${duration(live.freshness)} ago`,
          };
  return (
    <div className="integrations-page">
      <PageHeading
        title="Integrations"
        description="Connect a service in three steps: pick it, check its connection, then add the SDK or HTTP calls."
      />
      <DataState state={registry}>
        {!source ? (
          <div className="panel">
            <Empty
              title="Register a service first"
              icon={<Plug size={20} />}
              action={
                <Link
                  className="button primary"
                  to={`/services?${params.toString()}`}
                >
                  Add service
                </Link>
              }
            >
              Setup code is generated for each registered service, using its
              exact identity and approved metrics.
            </Empty>
          </div>
        ) : (
          <>
            <section
              className="integration-step panel"
              aria-labelledby="step-service"
            >
              <div className="integration-step-heading">
                <span className="step-number" aria-hidden="true">
                  1
                </span>
                <h2 id="step-service">Choose a service</h2>
              </div>
              <div className="integration-source">
                <Field
                  label="Integration source"
                  className="integration-source-picker"
                >
                  <Select
                    value={source.service}
                    onChange={(event) =>
                      update({ service: event.target.value })
                    }
                  >
                    {registry.value?.data.services.map((value) => (
                      <option key={value.service} value={value.service}>
                        {value.displayName} · {value.type}
                      </option>
                    ))}
                  </Select>
                </Field>
                <dl className="integration-identity">
                  <div>
                    <dt>Identity</dt>
                    <dd className="mono">
                      {source.app} / {source.environment} / {source.service}
                    </dd>
                  </div>
                  <div>
                    <dt>Heartbeat cadence</dt>
                    <dd>{source.expectedCadenceSeconds}s</dd>
                  </div>
                </dl>
                <Link
                  className="button secondary"
                  to={`/services/${source.service}?${queryWith(params)}`}
                >
                  Open service
                </Link>
              </div>
            </section>
            <section
              className="integration-step panel"
              aria-labelledby="step-connection"
            >
              <div className="integration-step-heading">
                <span className="step-number" aria-hidden="true">
                  2
                </span>
                <h2 id="step-connection">Check the connection</h2>
                <Link
                  className="integration-step-link"
                  to={`/services/${source.service}?${queryWith(params, { tab: "credentials" })}`}
                >
                  <KeyRound size={14} /> Manage ingest keys
                </Link>
              </div>
              <div className="integration-connection">
                <span className={`status ${connection.tone} connection-status`}>
                  <span className="status-dot" />
                  {connection.label}
                </span>
                <dl className="integration-identity">
                  <div>
                    <dt>Reporting instances</dt>
                    <dd>{live ? live.coverage.reportingInstances : "—"}</dd>
                  </div>
                  <div>
                    <dt>Collector reason</dt>
                    <dd>{live ? reasonLabel(live.reason) : "—"}</dd>
                  </div>
                  <div>
                    <dt>Health</dt>
                    <dd>{live ? <Status value={live.status} /> : "—"}</dd>
                  </div>
                </dl>
              </div>
              {live?.freshness == null && (
                <p className="panel-note">
                  Data appears here within a minute of the first heartbeat. Use
                  an ingest key issued for this service.
                </p>
              )}
            </section>
            <section
              className="integration-step panel"
              aria-labelledby="step-code"
            >
              <div className="integration-step-heading">
                <span className="step-number" aria-hidden="true">
                  3
                </span>
                <h2 id="step-code">Send telemetry</h2>
              </div>
              <SectionNavigation
                id="integration-guides"
                label="Integration guides"
                value={guide}
                items={guides.map((value) => ({
                  value: value.id,
                  label: value.name,
                }))}
                onChange={setGuide}
              />
              <SectionPanel id="integration-guides" value={guide}>
                {guide === "node" && (
                  <Panel
                    title={`SDK setup for ${source.displayName}`}
                    aside={
                      <Select
                        aria-label="Framework"
                        value={framework}
                        onChange={(event) => setFramework(event.target.value)}
                      >
                        <option>Fetch</option>
                        <option>Fastify</option>
                        <option>Express</option>
                      </Select>
                    }
                  >
                    <p className="guide-intro">
                      The SDK is a private compiled archive built from this
                      checkout. Fetch-compatible handlers also work in Next.js
                      Route Handlers.
                    </p>
                    <ol className="setup-steps">
                      <li>
                        <h3>Install the SDK</h3>
                        <CodeBlock
                          label="Build and install the private SDK"
                          value={installation}
                        />
                      </li>
                      <li>
                        <h3>Configure your environment</h3>
                        <p>
                          Replace the token placeholder with an ingest key for
                          this service. Keep it in your secret manager.
                        </p>
                        <CodeBlock
                          label="Server-side environment"
                          value={envSnippet(source)}
                        />
                      </li>
                      <li>
                        <h3>Instrument your application</h3>
                        <CodeBlock
                          label={`${framework} adapter example`}
                          value={sdkSnippet(source, framework)}
                        />
                      </li>
                    </ol>
                    <EvidenceNote title="Integration requirements">
                      <Notice>
                        These adapters wrap a Fetch-compatible owner handler;
                        they are explicit application glue, not SDK-specific
                        Fastify/Express plugins. Continue measured heartbeats at{" "}
                        {source.expectedCadenceSeconds}s cadence. Call
                        monitor.shutdown() on graceful shutdown.
                      </Notice>
                    </EvidenceNote>
                  </Panel>
                )}
                {guide === "http" && (
                  <Panel title="Version-1 HTTP protocol">
                    <p>
                      Aggregate locally and send immutable version-1 batches
                      from bounded background transport. Do not make monitoring
                      requests synchronously per business request.
                    </p>
                    <CodeBlock
                      label="Authenticated endpoint"
                      value={`POST ${collectorOrigin()}/v1/ingest/metrics\nAuthorization: Bearer <source-ingest-token>\nContent-Type: application/json`}
                    />
                    <CodeBlock
                      label="Identity envelope · replace all timing and measurements"
                      value={JSON.stringify(
                        {
                          version: 1,
                          app: source.app,
                          environment: source.environment,
                          service: source.service,
                          instance: `${source.service}-1`,
                          boot: "<UUID generated once per process start>",
                          sequence: 1,
                          start: "<UTC epoch ms, within one minute>",
                          end: "<UTC epoch ms, half-open interval end>",
                          metrics:
                            "<actual measurements for registered metric families>",
                        },
                        null,
                        2,
                      )}
                    />
                    <EvidenceNote title="Integration requirements">
                      <Notice>
                        Intervals are at most 60 seconds and cannot cross a UTC
                        minute. Counter values are integer interval deltas.
                        Histograms have 13 disjoint buckets; count must equal
                        their sum. Retry identical bytes after transient failure
                        within the five-minute admission window. Invalid
                        auth/schema failures are terminal.
                      </Notice>
                    </EvidenceNote>
                    <CodeBlock
                      label="Registered contract"
                      value={registeredConfig(source)}
                    />
                  </Panel>
                )}
                {guide === "database" && (
                  <Panel title="Database adapters for your existing client">
                    <p>
                      The SDK adapters require your existing source-owned
                      executor. They create no driver connection and grant no
                      database permissions. The executor must implement
                      driver/server deadlines and cancel timed-out operations.
                    </p>
                    <Table
                      rows={[
                        {
                          engine: "MySQL",
                          adapter: "mysqlAdapter",
                          stats:
                            "Connections, active workload, optional digest statistics",
                        },
                        {
                          engine: "PostgreSQL",
                          adapter: "postgresqlAdapter",
                          stats:
                            "pg_stat_database, activity, version-aware IO; optional statements",
                        },
                        {
                          engine: "ClickHouse",
                          adapter: "clickhouseAdapter",
                          stats:
                            "System metrics, merges, memory; optional query-log window",
                        },
                        {
                          engine: "Redis",
                          adapter: "redisAdapter",
                          stats: "PING and reviewed INFO capabilities",
                        },
                      ]}
                      rowKey={(value) => value.engine}
                      columns={[
                        { title: "Engine", render: (value) => value.engine },
                        {
                          title: "Actual export",
                          render: (value) => (
                            <span className="mono">{value.adapter}</span>
                          ),
                        },
                        {
                          title: "Optional evidence",
                          render: (value) => value.stats,
                        },
                      ]}
                    />
                    <CodeBlock
                      label="Source database integration"
                      value={
                        ["mysql", "postgresql", "clickhouse", "redis"].includes(
                          source.type,
                        )
                          ? sdkSnippet(source)
                          : `// First register a database source using its engine profile.\n// import { mysqlAdapter, postgresqlAdapter, clickhouseAdapter, redisAdapter }\n//   from "@pulserill/sdk/adapters";`
                      }
                    />
                    <EvidenceNote title="Integration requirements">
                      <Notice>
                        Optional statistics can be Unsupported, Not Configured
                        or Permission Denied. Client durations and server/probe
                        snapshots have different provenance. No SQL text or
                        parameters enter telemetry.
                      </Notice>
                    </EvidenceNote>
                  </Panel>
                )}
                {guide === "queues" && (
                  <Panel title="Queue and job adapters">
                    <CodeBlock
                      label="RabbitMQ · use the owner's existing channel"
                      value={`import { rabbitmqPublisher, rabbitmqConsumer } from "@pulserill/sdk/rabbitmq";\nconst identity = { engine: "rabbitmq", queue: "orders", vhost: "production" };\n// Register this exact reviewed tuple and its metric families first.\nconst observedPublisher = rabbitmqPublisher(monitor, existingChannel, identity);\n// Use the facade for the owner's existing publish operation.\n// The owner retains confirms, ACK/NACK, retry and connection lifecycle.`}
                    />
                    <CodeBlock
                      label="BullMQ · use the owner's existing queue and processor"
                      value={`import { bullmqProducer, bullmqProcessor } from "@pulserill/sdk/bullmq";\nconst identity = { engine: "bullmq", queue: "orders" };\nconst observedQueue = bullmqProducer(monitor, existingQueue, identity);\nconst observedProcessor = bullmqProcessor(monitor, identity, existingProcessor);\n// Pass observedProcessor to the owner's existing Worker construction.\n// No extra Redis connection is created by the SDK.`}
                    />
                    <CodeBlock
                      label="Generic worker / SQL job execution"
                      value={`import { jobRunner } from "@pulserill/sdk/jobs";\nconst run = jobRunner(monitor, { engine: "sql-jobs", queue: "notification-due" });\nawait run(() => existingOwner.execute(claimedJob), {\n  attempt: ownerKnownAttempt,\n  eligibleAt: ownerKnownEligibleAt,\n  retryDelayMs: ownerKnownRetryDelay,\n});`}
                    />
                    <EvidenceNote title="Integration requirements">
                      <Notice>
                        Register exact engine/queue/vhost tuples and every
                        emitted metric before using these adapters. Signed
                        MessageTraceTrust establishes producer provenance; raw
                        payload fields do not. Never wrap native RabbitMQ/BullMQ
                        execution again with jobRunner. Queue backlog snapshots
                        are separate from execution outcomes.
                      </Notice>
                    </EvidenceNote>
                  </Panel>
                )}
              </SectionPanel>
            </section>
          </>
        )}
      </DataState>
    </div>
  );
}
