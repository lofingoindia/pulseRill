import { z } from "zod";
import {
  scopeSchema,
  registrationSchema,
  status,
  capabilitySchema,
  policySchema,
  labelsSchema,
  metricNames,
  customName,
  code,
  customDefinitionSchema,
  sourcePolicySchema,
  diagnosticPolicySchema,
  queueIntegrationSchema,
  heartbeatSchema,
  attributeValueSchema,
  spanKindV2,
} from "./protocol.js";
const number = z.number().finite(),
  integer = number.int(),
  nullable = number.nullable();
const storage = z
  .object({
    bytes: number,
    freeBytes: number,
    pressure: z.enum(["normal", "soft", "hard"]),
    failure: z.string().nullable(),
    writeMs: number,
    softBytes: number,
    hardBytes: number,
  })
  .passthrough();
const capacity = scopeSchema.extend({
  at: integer,
  basis: z.literal("calibrated_indexed_rows_recent_accepted_growth"),
  budget: z.object({
    metricBytesPerApp: integer,
    protectedFraction: number,
    committedMetricBytes: integer,
    remainingMetricBytes: integer,
    allocation: z.literal("configured_max_apps"),
    customDailyLimitBytes: integer,
  }),
  custom: z.array(
    z.object({
      service: z.string(),
      name: z.string(),
      instances: integer,
      dailyBytes: integer,
      fits: z.boolean(),
    }),
  ),
  accounting: z.object({
    state: z.enum(["complete", "initializing"]),
    physicalBytesIncluded: z.literal(false),
    retained: z.array(
      z.object({
        resolution: integer,
        kind: z.enum(["builtin", "custom"]),
        bytes: integer,
        rows: integer,
      }),
    ),
  }),
  traces: z.object({
    configuredDays: integer,
    spansPerSecond: integer,
    disk: z.enum(["normal", "low_disk", "disk_full", "unavailable"]),
    dropped: z
      .object({
        windowHours: z.literal(24),
        spans: integer.meta({
          description:
            "Spans of this app and environment the collector dropped in the window, all services and reasons (span quotas and validation).",
        }),
        traces: integer.meta({
          description:
            "Whole traces refused in the window by the per-app span budget HTTP clients share; their spans are counted in spans.",
        }),
        reasons: z
          .record(z.string(), z.object({ spans: integer, traces: integer }))
          .meta({
            description:
              "The window's drops by reason (span_quota, too_old, ...); traces is 0 for a reason that drops single spans.",
          }),
        hourly: z
          .array(z.object({ hour: integer, spans: integer, traces: integer }))
          .meta({
            description:
              "The window's drops per hour (hour: epoch ms of the hour's start), hours with drops only, oldest first.",
          }),
      })
      .meta({
        description:
          "Trace data the collector dropped in the last 24 hourly buckets, the current one included.",
      }),
  }),
  delivery: z
    .object({
      pendingPackets: integer,
      pendingBytes: integer,
      oldestPendingAt: nullable,
      refusedPackets: integer,
    })
    .meta({
      description:
        "Accepted metric and event packets of all apps that ClickHouse does not hold yet; refusedPackets of them were refused and are tried again for 7 days.",
    }),
  gaps: z.object({
    evictedRows: integer,
    lastEvictedAt: nullable,
    evidence: z.literal("oldest_rows_evicted_for_app_share"),
    cleanupPending: z.boolean().nullable(),
    lastCleanupAt: nullable,
  }),
  projection: z.object({
    state: z.enum(["initializing", "unobserved", "warming", "observed"]),
    windowMs: number,
    firstReceived: nullable,
    lastReceived: nullable,
    projectedBuiltinRetainedBytes: nullable,
    scopeBuiltinBudgetBytes: number,
    estimatedCoverageFraction: nullable,
    guarantee: z.literal(false),
    resolutions: z.array(
      z.object({
        resolution: integer,
        configuredDays: integer,
        oldestRetainedAt: nullable,
        effectiveDays: number,
        newBuiltinRowsPerDay: nullable,
        builtinBytesPerDay: nullable,
        estimatedDays: nullable,
      }),
    ),
  }),
});
const incident = scopeSchema
  .extend({
    id: integer,
    service: z.string(),
    status,
    reason: z.string(),
    opened: integer,
    updated: integer,
    resolved: nullable,
    acknowledged: nullable,
    actor: z.string().nullable(),
  })
  .passthrough();
const service = registrationSchema
  .extend({
    status,
    candidate: status,
    reason: z.string(),
    since: nullable,
    freshness: nullable,
    freshnessMs: integer,
    evidenceId: integer,
    coverage: z.object({
      reportingInstances: integer,
      observedInstances: integer,
    }),
    instances: z.array(z.string()),
    capabilities: z.array(capabilitySchema),
    signals: z.object({
      requests: number,
      errors: number,
      timeouts: number,
      errorRate: nullable,
      p95: nullable,
      samples: number,
      fromTraces: z.boolean().meta({
        description:
          "True when requests, errors, timeouts and p95 are counted from the server spans received over OTLP and not from metrics the service sends itself. Sampling lowers these counts.",
      }),
      backlog: nullable,
      oldestDueSeconds: nullable,
    }),
  })
  .passthrough();
const point = scopeSchema
  .extend({
    service: z.string().nullable().meta({
      description:
        "The service measured, or null when the point sums every service: with aggregate=all and no `service` filter.",
    }),
    instance: z.string().nullable().meta({
      description:
        "The instance measured, or null when the point sums every instance: a counter or histogram read without an `instance` filter. Gauges are never merged.",
    }),
    metric: z.union([z.enum(metricNames), customName]),
    labels: z.union([labelsSchema, z.record(z.string(), code)]),
    resolution: integer,
    bucket: integer,
    value: number,
    count: integer,
    sum: number,
    buckets: z.array(number),
    measured: integer,
    received: integer,
    p50: nullable,
    p95: nullable,
    p99: nullable,
    lowSample: z.boolean(),
    overflow: integer,
  })
  .passthrough();
const metricTotal = z.object({
  from: integer,
  to: integer,
  value: number,
  count: integer,
  sum: number,
  buckets: z.array(number),
});
const policy = z
  .object({
    policy: policySchema,
    revision: integer,
    actor: z.string().nullable(),
    changed: nullable,
  })
  .passthrough();
const customDefinition = customDefinitionSchema.extend({
  revision: integer,
  labels: z.record(z.string(), z.array(code)),
});
const customRecord = z.object({
  definition: customDefinition,
  actor: z.string(),
  reason: z.string(),
  created: integer,
  changed: integer,
  dailyBytes: integer,
  retainedBytes: integer,
});
const application = z.object({
  id: z.string(),
  display_name: z.string(),
  revision: integer,
  created_at: integer,
  changed: integer,
});
const environment = z.object({
  app: z.string(),
  id: z.string(),
  display_name: z.string(),
  revision: integer,
  created: integer,
  changed: integer,
});
const sourceRecord = registrationSchema.extend({
  revision: integer,
  policy: sourcePolicySchema,
  created: integer,
  changed: integer,
  labels: z.record(z.string(), z.array(z.string().max(160))),
});
const registration = z.object({
  bounds: z.record(z.string(), integer),
  application: application.nullable(),
  environment: environment.nullable(),
  services: z.array(sourceRecord),
});
const credential = z.object({
  id: z.string(),
  role: z.enum(["ingest", "read", "admin"]),
  scopes: z.array(scopeSchema),
  service: z.string().optional(),
  services: z.union([z.literal("*"), z.array(z.string())]).optional(),
  authority: z.enum(["scoped", "installation"]),
  owner: z.string(),
  created: integer,
  revision: integer,
  expiresAt: nullable,
  revokedAt: nullable,
  disabledAt: nullable,
  hiddenAt: nullable,
  eligible: z.boolean(),
  lastUsed: nullable,
  active: z.boolean(),
});
const queueView = scopeSchema.merge(queueIntegrationSchema).extend({
  service: code,
  freshnessMs: integer,
  observationState: z.enum(["unobserved", "observed", "stale"]),
  coverage: z.enum(["unobserved", "partial", "reported"]),
  missingCapabilities: z.array(code),
  current: z
    .object({
      instance: code,
      boot: z.string(),
      measuredAt: integer,
      receivedAt: integer,
      fresh: z.boolean(),
      evidence: z.literal("source_reported"),
      capabilities: z.array(capabilitySchema),
    })
    .nullable(),
  historyQuery: scopeSchema.extend({
    service: code,
    engine: code,
    queue: code,
    vhost: z.union([code, z.literal("")]),
    instance: code.optional(),
  }),
  aggregation: z.literal("latest_observer_never_summed"),
});
const credentialChange = z.object({
  action: z
    .enum(["issue", "rotate", "revoke", "disable", "enable", "hide"])
    .optional(),
  credential,
  previous: credential.nullable(),
});
// Audit snapshots are immutable and may predate the additive lifecycle fields.
const historicalCredential = credential.extend({
  disabledAt: nullable.optional(),
  hiddenAt: nullable.optional(),
  eligible: z.boolean().optional(),
});
const auditValue = z.union([
  policySchema,
  customDefinition,
  application,
  environment,
  sourceRecord,
  historicalCredential,
  credentialChange.extend({
    credential: historicalCredential,
    previous: historicalCredential.nullable(),
  }),
  diagnosticPolicySchema,
]);
const diagnostic = scopeSchema.extend({
  service: code,
  desired: diagnosticPolicySchema.extend({
    ordinaryRate: number,
    active: z.boolean(),
    effectiveRate: number,
    effectiveExpiresAt: nullable,
  }),
  applied: z.array(
    heartbeatSchema.shape.sampling.unwrap().extend({
      instance: code,
      boot: z.string(),
      measuredAt: integer,
      receivedAt: integer,
      evidence: z.literal("source_reported"),
      state: z.enum(["stale", "pending", "expired", "limited", "applied"]),
    }),
  ),
  appliedCoverage: z.enum(["reported", "unobserved"]),
  bounds: z.record(z.string(), number),
  budget: z.object({
    sharedEnvironmentTracesPerMinute: integer,
    remainingTraceCeiling: integer,
    estimatedAdditionalTraces: z.null(),
    estimateReason: z.literal("workload_unknown"),
    payloadBytesUpperEstimate: integer,
    estimateBasis: z.literal(
      "shared_environment_payload_bound_excludes_indexes_wal",
    ),
    storagePressure: z.enum(["normal", "soft", "hard"]),
  }),
  spanRejects: z.object({
    windowHours: integer,
    total: integer,
    reasons: z.record(z.string(), integer),
  }),
});
const trace = z.object({
  id: z.string(),
  // Epoch ms; a fractional (sub-millisecond) part is kept from protocol v2 and OTLP spans.
  start: number,
  spans: integer,
  duration: number,
  errors: integer,
  rootName: z
    .string()
    .nullable()
    .meta({ description: "Name of the root span (no parent); null until it is stored." }),
  rootService: z.string().nullable(),
  services: z.array(z.string()),
  partial: z.boolean().meta({
    description:
      "No root span was seen. Detail also reports missing parents, cycles and truncation.",
  }),
});
const attributes = z.record(z.string(), attributeValueSchema);
const otel = z
  .object({
    kind: spanKindV2,
    status: z.object({
      code: z.enum(["unset", "ok", "error"]),
      message: z.string().optional(),
    }),
    traceState: z.string().nullable(),
    attributes,
    events: z.array(
      z.object({
        name: z.string(),
        time: number,
        attributes,
        droppedAttributesCount: integer,
      }),
    ),
    links: z.array(
      z.object({
        traceId: z.string(),
        spanId: z.string().optional(),
        traceState: z.string().optional(),
        attributes,
        droppedAttributesCount: integer,
      }),
    ),
    droppedAttributesCount: integer,
    droppedEventsCount: integer,
    droppedLinksCount: integer,
    resource: integer
      .nullable()
      .meta({ description: "Id of an entry in the trace's resources; null for v1 spans." }),
  })
  .meta({
    description:
      "OpenTelemetry (protocol v2) view of the span. v1 spans are mapped with the v1 to v2 rules (database to client with db.system.name, worker to consumer, error to status error).",
  });
const span = scopeSchema
  .extend({
    service: z.string(),
    instance: z.string(),
    trace: z.string(),
    id: z.string(),
    parent: z.string().nullable(),
    link: z.string().nullable(),
    name: z.string(),
    kind: z.string(),
    start: number,
    duration: number,
    error: z.string().nullable(),
    attributes: labelsSchema,
    received: integer,
    missingParent: z.boolean(),
    boundary: z.enum(["public", "internal", "local", "legacy"]),
    captureReason: z.enum(["sampled", "diagnostic", "error", "slow", "legacy"]),
    job: z
      .object({
        attempt: integer.optional(),
        queueWaitMs: number.optional(),
        retryDelayMs: number.optional(),
      })
      .nullable(),
    producerLink: z
      .object({
        traceId: z.string(),
        spanId: z.string(),
        service: z.string(),
        evidence: z.literal("source_reported"),
        retained: z.boolean(),
      })
      .nullable(),
    linkState: z.enum(["none", "legacy_unverified", "source_reported"]),
    otel,
  })
  .passthrough();
export function responseData(path: string, method: string) {
  let schema: z.ZodType = z.unknown();
  if (path.startsWith("/v1/ingest/")) {
    const ack = z.object({
      duplicate: z.boolean(),
      sequence: integer,
      sampleRate: number,
      traceMetadataVersion: z.literal(1).optional(),
      traceProtocolVersions: z
        .array(z.union([z.literal(1), z.literal(2)]))
        .optional()
        .meta({
          description: "Trace packet versions POST /v1/ingest/traces accepts.",
        }),
      sampling: z
        .object({
          revision: integer,
          ordinaryRate: number,
          diagnosticRate: nullable,
          expiresAt: nullable,
          serverTime: integer,
          maxDurationSeconds: integer,
        })
        .optional(),
    });
    schema =
      path === "/v1/ingest/traces"
        ? ack.extend({
            rejectedSpans: integer.meta({
              description:
                "Protocol v2 spans dropped one by one (the rest were stored). Always 0 for v1, which rejects a packet whole. An identical replay returns the recorded value.",
            }),
            rejectReasons: z.record(z.string(), integer).meta({
              description:
                "Dropped spans by reason (clock_skew, too_old or span_quota). Empty when nothing was dropped.",
            }),
          })
        : ack;
  }
  else if (path === "/v1/apps")
    schema = z.array(scopeSchema.extend({ services: integer }));
  else if (path.endsWith("/dependencies"))
    schema = z.array(z.object({ from: z.string(), to: z.string() }));
  else if (path === "/v1/overview")
    schema = scopeSchema.extend({
      services: z.array(service),
      incidents: z.array(incident),
      storage,
      observedAt: integer,
      externalAlertsConfigured: z.boolean(),
      collector: z.object({
        cpuPercent: nullable,
        storageBusyPercent: nullable.meta({
          description:
            "How busy the storage thread was over the last 15 s, in percent. Every read and write runs on it, so near 100 it limits throughput.",
        }),
        eventLoopP95Ms: nullable,
        measuredAt: nullable,
        rssBytes: number,
        heapBytes: number,
        uptimeSeconds: number,
        sseClients: integer,
      }),
    });
  else if (
    [
      "/v1/services",
      "/v1/databases",
      "/v1/workers",
      "/v1/apps/:id",
      "/v1/apps/:id/services",
    ].includes(path)
  )
    schema = z.array(service);
  else if (path === "/v1/services/:id") schema = service;
  else if (path === "/v1/queues") schema = z.array(queueView);
  else if (path === "/v1/capacity") schema = capacity;
  else if (path === "/v1/queues/:id") schema = queueView;
  else if (path === "/v1/metrics")
    schema = z
      .object({
        from: integer,
        to: integer,
        resolution: integer,
        points: z.array(point),
        total: metricTotal.optional().meta({
          description:
            "The one counter or histogram of the query summed over the whole range, whatever the resolution of the points, with the window it covers. The window starts later than asked where history does, and covers whole five-minute or hourly slots where nothing finer is retained. Absent for gauges, for aggregate=route and when nothing was recorded.",
        }),
        comparison: z
          .object({ current: metricTotal, previous: metricTotal })
          .optional()
          .meta({
            description:
              "With compare=previous, the totals of two periods as long as the range in whole slots, one after the other, from the finest slots retained for both. They end with the last whole slot of the range that is fully reported. Absent when history does not reach back that far or either period recorded nothing.",
          }),
        routes: integer.optional().meta({
          description:
            "With aggregate=route, how many service/route pairs reported in the range. `points` holds the busiest `limit` of them.",
        }),
      })
      .passthrough();
  else if (path === "/v1/events")
    schema = z.array(
      scopeSchema.extend({
        id: integer,
        service: code,
        measured: integer,
        received: integer,
        code,
        severity: z.enum(["info", "warning", "critical"]),
        duration: nullable,
      }),
    );
  else if (path === "/v1/availability")
    schema = z.array(
      scopeSchema.extend({
        service: z.string(),
        resolution: integer,
        bucket: integer,
        healthy: integer,
        degraded: integer,
        down: integer,
        unknown: integer,
        idle: integer,
        samples: integer,
      }),
    );
  else if (path === "/v1/incidents") schema = z.array(incident);
  else if (path === "/v1/incidents/:id")
    schema = incident.extend({
      timeline: z.array(
        z.object({
          at: integer,
          code: z.string(),
          actor: z.string().nullable(),
          reason: z.string().nullable(),
        }),
      ),
      alerts: z.array(
        z.object({
          event: z.string(),
          attempts: integer,
          delivered: nullable,
          outcome: z.string().nullable().meta({
            description:
              "null (not tried yet), accepted, rejected or transport_failed (retried), or why it will not be sent: expired, muted, no_receiver, not_announced.",
          }),
        }),
      ),
      externalAlertsConfigured: z.boolean(),
    });
  else if (path.endsWith("/acknowledge"))
    schema = z.object({ acknowledged: z.boolean() });
  else if (path === "/v1/traces") schema = z.array(trace);
  else if (path === "/v1/service-map")
    schema = z.object({
      edges: z.array(z.object({
        source: z.string(), target: z.string(), calls: integer, errors: integer, durationMs: number,
      })),
      traces: integer,
      partial: z.boolean(),
    });
  else if (path === "/v1/traces/:id")
    schema = z.object({
      id: z.string(),
      partial: z.boolean().meta({
        description:
          "A parent is missing or the display omitted spans due to a cycle, depth or size limit.",
      }),
      coverage: z.literal("retained_only"),
      spans: z.array(span),
      resources: z
        .array(
          z.object({
            id: integer,
            attributes,
            droppedAttributesCount: integer,
          }),
        )
        .meta({ description: "OpenTelemetry resources the spans reference (otel.resource)." }),
    });
  else if (path === "/v1/settings")
    schema =
      method === "PATCH"
        ? policy
        : policy.extend({
            defaults: policySchema,
            bounds: z.record(z.string(), number),
            storage,
            capacity,
            ingestionBudget: z.object({
              registeredApps: integer,
              appBatchesPerMinute: integer,
              appPointsPerMinute: integer,
              globalBatchesPerMinute: integer,
              globalPointsPerMinute: integer,
              allocation: z.literal("equal_registered_app_ceiling"),
            }),
            cleanup: z.string(),
            externalAlertsConfigured: z.boolean(),
          });
  else if (path === "/v1/settings/audit")
    schema = z.array(
      scopeSchema.extend({
        id: integer,
        at: integer,
        actor: z.string(),
        reason: z.string(),
        before: z.union([auditValue, z.null()]),
        after: auditValue,
        revision: integer,
        kind: z.enum([
          "settings",
          "custom_metric",
          "registration",
          "credential",
          "diagnostic",
        ]),
      }),
    );
  else if (path === "/v1/diagnostics") schema = diagnostic;
  else if (path === "/v1/metric-definitions")
    schema =
      method === "POST"
        ? customRecord
        : z.object({
            definitions: z.array(customRecord),
            bounds: z.record(z.string(), integer),
          });
  else if (path === "/v1/registrations") schema = registration;
  else if (path === "/v1/credentials")
    schema =
      method === "POST"
        ? credentialChange.extend({ token: z.string().optional() })
        : z.object({
            credentials: z.array(credential),
            truncated: z.boolean(),
          });
  else if (path === "/v1/openapi")
    schema = z.object({
      openapi: z.string(),
      info: z.object({ title: z.string(), version: z.string() }),
      components: z.record(z.string(), z.unknown()),
      paths: z.record(z.string(), z.unknown()),
    });
  if (path === "/v1/ingest/metrics")
    schema = (schema as z.ZodObject).extend({
      rejectedMetrics: integer.meta({
        description:
          "Metric entries (one series each) dropped from this packet; the rest were stored. 0 for an identical replay.",
      }),
      rejectedSamples: integer.meta({
        description:
          "Samples in the dropped entries; an unknown_metric entry without a count is one.",
      }),
      rejectReasons: z.record(z.string(), integer).meta({
        description:
          "Dropped entries by reason: label_not_registered (a custom entry's label key or value that its definition does not declare; built-in labels need no registration), custom_sample_limit (past the metric's per-UTC-minute sample quota), custom_storage_reservation (the definition's estimated daily growth at the service's active instances is over HM_MAX_CUSTOM_DAILY_MB, for example after an extra instance; it fits again once instances stop sending), custom_series_limit (a new series past the definition's maxSeries), series_limit (a new series, built-in or custom, past the service's or app's series ceiling; the ceilings and maxSeries count series written in the last hour) or unknown_metric (a built-in name this collector does not know, from a newer SDK). Empty when nothing was dropped.",
      }),
      rejectedMetricNames: z.array(z.string()).meta({
        description:
          "Distinct metric names with at least one dropped entry. A custom_sample_limit drop depends on what is left of the metric's per-UTC-minute quota, so a later, smaller entry of the same metric, in this packet or later in the minute, can still be accepted.",
      }),
      rejectedLabels: z
        .array(
          z.object({
            metric: z.string(),
            label: z.string(),
            value: z
              .string()
              .nullable()
              .meta({ description: "null: a label the definition requires is missing." }),
          }),
        )
        .meta({
          description:
            "For label_not_registered drops: the first label each dropped custom entry has that its definition does not declare, at most 16 distinct. Add the value to the definition to have it stored.",
        }),
    });
  return z.toJSONSchema(schema, {
    target: "draft-7",
    override: ({ jsonSchema }) => {
      // JSON object keys are already strings. Removing this tautology avoids
      // fast-json-stringify widening propertyNames to string|object for toJSON.
      const names = jsonSchema.propertyNames;
      if (
        names &&
        typeof names === "object" &&
        names.type === "string" &&
        Object.keys(names).length === 1
      )
        delete jsonSchema.propertyNames;
    },
  });
}
