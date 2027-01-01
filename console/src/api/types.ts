import type {
  Registration,
  HealthStatus,
  Attributes,
  AttributeValue,
} from "../../../src/protocol.js";
import type { Capability, Labels } from "../../../sdk/types.js";
import type { Policy } from "../../../src/config.js";
export type {
  Capability,
  Policy,
  Registration,
  HealthStatus,
  Attributes,
  AttributeValue,
};
export type Scope = { app: string; environment: string };
export type User = {
  id: string;
  username: string;
  role: "Owner" | "Admin" | "Viewer";
  scopes: Scope[];
  enabled: boolean;
  mfa: boolean;
  created: number;
};
export type AuthSession = {
  user: User;
  csrf: string;
  verified: boolean;
  needsMfa?: boolean;
  needsPassword?: boolean;
  expires?: number;
  recoveryCodes?: string[];
};
export type Envelope<T> = {
  data: T;
  sequence: number;
  nextCursor?: string | null;
  metadata?: Metadata[];
  service?: string;
};
export type Metadata = {
  service: string;
  description: string;
  revision: number;
};
export type Catalog = {
  scopes: (Scope & {
    services: number;
    health?: Record<string, number>;
    healthAt?: number;
  })[];
  applications: { id: string; display_name: string; revision: number }[];
};
export type Service = Registration & {
  status: HealthStatus;
  candidate: HealthStatus;
  reason: string;
  since: number | null;
  freshness: number | null;
  freshnessMs: number;
  evidenceId: number;
  coverage: { reportingInstances: number; observedInstances: number };
  instances: string[];
  capabilities: Capability[];
  signals: {
    requests: number;
    errors: number;
    timeouts: number;
    errorRate: number | null;
    p95: number | null;
    samples: number;
    /** Requests, errors and latency are counted from its OTLP server spans. */
    fromTraces: boolean;
    backlog: number | null;
    oldestDueSeconds: number | null;
  };
};
export type Storage = {
  bytes: number;
  freeBytes: number;
  pressure: "normal" | "soft" | "hard";
  failure: string | null;
  writeMs: number;
  softBytes: number;
  hardBytes: number;
};
export type Overview = Scope & {
  services: Service[];
  incidents: Incident[];
  observedAt: number;
  storage: Storage;
  externalAlertsConfigured: boolean;
  collector: {
    cpuPercent: number | null;
    storageBusyPercent: number | null;
    eventLoopP95Ms: number | null;
    measuredAt: number | null;
    rssBytes: number;
    heapBytes: number;
    uptimeSeconds: number;
    sseClients: number;
  };
};
export type MetricPoint = Scope & {
  /** null: summed over every service (aggregate=all). */
  service: string | null;
  /** null: summed over every instance. */
  instance: string | null;
  metric: string;
  labels: Labels;
  resolution: number;
  bucket: number;
  value: number;
  count: number;
  sum: number;
  buckets: number[];
  measured: number;
  received: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  lowSample: boolean;
  overflow: number;
};
/** A counter or histogram summed over the window it covers. */
export type MetricTotal = {
  from: number;
  to: number;
  value: number;
  count: number;
  sum: number;
  buckets: number[];
};
export type Metrics = {
  from: number;
  to: number;
  resolution: number;
  points: MetricPoint[];
  /** The whole range summed; absent when nothing was recorded. */
  total?: MetricTotal;
  /** compare=previous: two periods of equal length, one after the other. */
  comparison?: { current: MetricTotal; previous: MetricTotal };
  /** aggregate=route: how many pairs there are; `points` has the busiest. */
  routes?: number;
  aggregation?: string;
  missing?: string;
};
export type Availability = Scope & {
  service: string;
  resolution: number;
  bucket: number;
  healthy: number;
  degraded: number;
  down: number;
  unknown: number;
  idle: number;
  samples: number;
};
export type DiagnosticEvent = Scope & {
  id: number;
  service: string;
  measured: number;
  received: number;
  code: string;
  severity: "info" | "warning" | "critical";
  duration: number | null;
};
export type Incident = Scope & {
  id: number;
  service: string;
  status: HealthStatus;
  reason: string;
  opened: number;
  updated: number;
  resolved: number | null;
  acknowledged: number | null;
  actor: string | null;
  timeline?: {
    at: number;
    code: string;
    actor: string | null;
    reason: string | null;
  }[];
  alerts?: {
    event: string;
    attempts: number;
    delivered: number | null;
    outcome: string | null;
  }[];
  externalAlertsConfigured?: boolean;
};
export type SourcePolicy = {
  enabled: boolean;
  maxSeries: number;
  maxInstances: number;
  maxBatchesPerMinute: number;
  maxPointsPerMinute: number;
};
export type Source = Registration & {
  revision: number;
  policy: SourcePolicy;
  created: number;
  changed: number;
};
export type Registry = {
  bounds: Record<string, number>;
  application: { id: string; display_name: string; revision: number } | null;
  environment: { id: string; display_name: string; revision: number } | null;
  services: Source[];
};
export type Credential = {
  id: string;
  role: string;
  scopes: Scope[];
  service?: string;
  authority: string;
  owner: string;
  created: number;
  revision: number;
  expiresAt: number | null;
  revokedAt: number | null;
  disabledAt: number | null;
  hiddenAt: number | null;
  eligible: boolean;
  lastUsed: number | null;
  active: boolean;
};
export type Credentials = { credentials: Credential[]; truncated: boolean };
export type KeyChange = {
  credential: Credential;
  previous: Credential | null;
  token?: string;
};
export type Audit = Scope & {
  id: number;
  at: number;
  actor: string;
  reason: string;
  revision: number;
  kind: string;
  before: unknown;
  after: unknown;
};
export type ServiceMap = {
  traces: number;
  partial: boolean;
  edges: {
    source: string;
    target: string;
    calls: number;
    errors: number;
    durationMs: number;
  }[];
};

export type Trace = {
  id: string;
  start: number;
  spans: number;
  duration: number;
  errors: number;
  /** Name and service of the trace's root span; null when no root is stored. */
  rootName: string | null;
  rootService: string | null;
  services: string[];
  /** The trace list has no root for this trace. Detail checks the span tree. */
  partial: boolean;
};
export type SpanEvent = {
  name: string;
  time: number;
  attributes: Attributes;
  droppedAttributesCount: number;
};
export type SpanLink = {
  traceId: string;
  spanId?: string;
  traceState?: string;
  attributes: Attributes;
  droppedAttributesCount: number;
};
export type Span = Scope & {
  service: string;
  instance: string;
  trace: string;
  id: string;
  parent: string | null;
  /** Legacy (v1) trace-only link to the trace that caused this span. */
  link?: string | null;
  name: string;
  kind: string;
  start: number;
  duration: number;
  error: string | null;
  attributes: Labels;
  missingParent: boolean;
  boundary: string;
  captureReason: string;
  job: { attempt?: number; queueWaitMs?: number; retryDelayMs?: number } | null;
  producerLink: {
    traceId: string;
    spanId: string;
    service: string;
    evidence: string;
    retained: boolean;
  } | null;
  linkState: string;
  /** OpenTelemetry view; resource is null for v1 spans. Absent on older collectors. */
  otel?: {
    kind: "internal" | "server" | "client" | "producer" | "consumer";
    status: { code: "unset" | "ok" | "error"; message?: string };
    traceState: string | null;
    attributes: Attributes;
    events: SpanEvent[];
    links: SpanLink[];
    droppedAttributesCount: number;
    droppedEventsCount: number;
    droppedLinksCount: number;
    resource: number | null;
  };
};
export type SpanResource = {
  id: number;
  attributes: Attributes;
  droppedAttributesCount: number;
};
export type TraceDetail = {
  id: string;
  /** Missing parents, loops, depth limits or a truncated result. */
  partial: boolean;
  coverage: "retained_only";
  spans: Span[];
  /** Resources the v2 spans reference by otel.resource. */
  resources?: SpanResource[];
};
export type Queue = Scope & {
  service: string;
  engine: string;
  queue: string;
  vhost?: string;
  displayName: string;
  role: string;
  capabilities: string[];
  metrics: string[];
  observationState: "unobserved" | "observed" | "stale";
  coverage: string;
  missingCapabilities: string[];
  freshnessMs: number;
  current: {
    instance: string;
    boot: string;
    measuredAt: number;
    receivedAt: number;
    fresh: boolean;
    evidence: string;
    capabilities: Capability[];
  } | null;
  historyQuery: Scope & {
    service: string;
    engine: string;
    queue: string;
    vhost: string;
    instance?: string;
  };
  aggregation: string;
};
export type Capacity = Scope & {
  at: number;
  basis: string;
  budget: {
    metricBytesPerApp: number;
    committedMetricBytes: number;
    remainingMetricBytes: number;
    customDailyLimitBytes: number;
  };
  custom: {
    service: string;
    name: string;
    instances: number;
    dailyBytes: number;
    fits: boolean;
  }[];
  accounting: {
    state: string;
    physicalBytesIncluded: boolean;
    retained: {
      resolution: number;
      kind: string;
      bytes: number;
      rows: number;
    }[];
  };
  /** Size-based trace retention (#213). */
  traces: {
    configuredDays: number;
    spansPerSecond: number;
    disk: "normal" | "low_disk" | "disk_full" | "unavailable";
    /** Spans and traces the collector refused (#224). Older collectors leave it out. */
    dropped?: TraceDrops;
  };
  /** Accepted metric and event packets ClickHouse does not hold yet, all apps. */
  delivery: {
    pendingPackets: number;
    pendingBytes: number;
    oldestPendingAt: number | null;
    refusedPackets: number;
  };
  gaps: {
    evictedRows: number;
    lastEvictedAt: number | null;
    cleanupPending: boolean | null;
    lastCleanupAt: number | null;
  };
  projection: {
    state: string;
    guarantee: false;
    estimatedCoverageFraction: number | null;
    resolutions: {
      resolution: number;
      configuredDays: number;
      oldestRetainedAt: number | null;
      effectiveDays: number;
      estimatedDays: number | null;
      builtinBytesPerDay: number | null;
    }[];
  };
};
/** Spans and traces dropped over the last `windowHours` (#224). */
export type TraceDrops = {
  windowHours: number;
  spans: number;
  traces: number;
  reasons: Record<string, { spans: number; traces: number }>;
  /** Non-empty hours only, ascending; `hour` is the hour's start in epoch ms. */
  hourly: { hour: number; spans: number; traces: number }[];
};
export type Settings = {
  policy: Policy;
  revision: number;
  actor: string | null;
  changed: number | null;
  defaults: Policy;
  bounds: Record<string, number>;
  storage: Storage;
  capacity: Capacity;
  ingestionBudget: {
    registeredApps: number;
    appBatchesPerMinute: number;
    appPointsPerMinute: number;
    globalBatchesPerMinute: number;
    globalPointsPerMinute: number;
  };
  cleanup: string;
  externalAlertsConfigured: boolean;
};
export type Diagnostics = Scope & {
  service: string;
  desired: {
    revision: number;
    rate: number | null;
    ordinaryRate: number;
    effectiveRate: number;
    expiresAt: number | null;
    effectiveExpiresAt: number | null;
    active: boolean;
    reason: string | null;
  };
  applied: {
    instance: string;
    boot: string;
    measuredAt: number;
    appliedRate: number;
    diagnosticCeiling: number;
    state: string;
    expiresAt: number | null;
  }[];
  appliedCoverage: string;
  bounds: Record<string, number>;
  budget: {
    remainingTraceCeiling: number;
    estimatedAdditionalTraces: null;
    estimateReason: string;
  };
};
export type CustomDefinition = {
  app: string;
  environment: string;
  service: string;
  name: string;
  kind: "counter" | "gauge" | "histogram";
  unit: "ms" | "seconds" | "bytes" | "count" | "ratio";
  description: string;
  labels: Record<string, string[]>;
  bucketProfile?: string;
  updateBehavior: string;
  signed: boolean;
  maxSeries: number;
  maxSamplesPerMinute: number;
  expectedCadenceSeconds: number;
  enabled: boolean;
  revision: number;
};
export type CustomDefinitions = {
  definitions: {
    definition: CustomDefinition;
    actor: string;
    reason: string;
    created: number;
    changed: number;
    dailyBytes: number;
    retainedBytes: number;
  }[];
  bounds: Record<string, number>;
};
