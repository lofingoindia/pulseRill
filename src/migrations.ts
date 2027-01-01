export const migrations = [
  {
    version: 1,
    sql: `
CREATE TABLE collector_owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, boot TEXT NOT NULL);
CREATE TABLE apps (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
CREATE TABLE services (app TEXT NOT NULL REFERENCES apps(id), environment TEXT NOT NULL, id TEXT NOT NULL, config TEXT NOT NULL, PRIMARY KEY(app,environment,id));
CREATE TABLE credentials (id TEXT PRIMARY KEY, verifier TEXT NOT NULL, spec TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE instances (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, boot TEXT NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY(app,environment,service,instance,boot), FOREIGN KEY(app,environment,service) REFERENCES services(app,environment,id));
CREATE TABLE receipts (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, boot TEXT NOT NULL, kind TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, received INTEGER NOT NULL, gap INTEGER NOT NULL, PRIMARY KEY(app,environment,service,instance,boot,kind,sequence));
CREATE INDEX receipts_time ON receipts(received);
CREATE TABLE ingest_quota (app TEXT NOT NULL, bucket INTEGER NOT NULL, batches INTEGER NOT NULL, points INTEGER NOT NULL, PRIMARY KEY(app,bucket));
CREATE TABLE series (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, metric TEXT NOT NULL, labels TEXT NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY(app,environment,service,metric,labels));
CREATE INDEX series_time ON series(last_seen);
CREATE TABLE rollups (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, metric TEXT NOT NULL, labels TEXT NOT NULL, resolution INTEGER NOT NULL, bucket INTEGER NOT NULL, value REAL NOT NULL, count INTEGER NOT NULL, sum REAL NOT NULL, buckets TEXT NOT NULL, measured INTEGER NOT NULL, received INTEGER NOT NULL, PRIMARY KEY(app,environment,service,instance,metric,labels,resolution,bucket));
CREATE INDEX rollups_query ON rollups(app,environment,resolution,bucket,service,metric);
CREATE INDEX rollups_expiry ON rollups(resolution,bucket);
CREATE TABLE observations (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, boot TEXT NOT NULL, measured INTEGER NOT NULL, received INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, capabilities TEXT NOT NULL);
CREATE INDEX observations_query ON observations(app,environment,service,received DESC);
CREATE INDEX observations_instance ON observations(app,environment,service,instance,boot,measured DESC);
CREATE INDEX observations_stable_instance ON observations(app,environment,service,instance,measured DESC,id DESC);
CREATE TABLE service_state (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, status TEXT NOT NULL, candidate TEXT NOT NULL, streak INTEGER NOT NULL, reason TEXT NOT NULL, changed INTEGER NOT NULL, evaluated INTEGER NOT NULL, PRIMARY KEY(app,environment,service));
CREATE TABLE availability (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, resolution INTEGER NOT NULL, bucket INTEGER NOT NULL, healthy INTEGER NOT NULL DEFAULT 0, degraded INTEGER NOT NULL DEFAULT 0, down INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0, idle INTEGER NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(app,environment,service,resolution,bucket));
CREATE INDEX availability_query ON availability(app,environment,resolution,bucket);
CREATE TABLE incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, opened INTEGER NOT NULL, updated INTEGER NOT NULL, resolved INTEGER, acknowledged INTEGER, actor TEXT);
CREATE UNIQUE INDEX incident_active ON incidents(app,environment,service) WHERE resolved IS NULL;
CREATE INDEX incidents_query ON incidents(app,environment,updated DESC,id DESC);
CREATE TABLE incident_events (id INTEGER PRIMARY KEY AUTOINCREMENT, incident INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE, at INTEGER NOT NULL, code TEXT NOT NULL, actor TEXT, reason TEXT);
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, received INTEGER NOT NULL, measured INTEGER NOT NULL, code TEXT NOT NULL, severity TEXT NOT NULL, duration REAL);
CREATE INDEX events_query ON events(app,environment,received DESC);
CREATE TABLE spans (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, trace TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, link TEXT, name TEXT NOT NULL, kind TEXT NOT NULL, start INTEGER NOT NULL, duration REAL NOT NULL, error TEXT, attributes TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY(app,environment,trace,id));
CREATE INDEX spans_query ON spans(app,environment,start DESC,trace);
CREATE INDEX spans_expiry ON spans(received);
CREATE TABLE trace_quota (app TEXT NOT NULL, environment TEXT NOT NULL, bucket INTEGER NOT NULL, trace TEXT NOT NULL, PRIMARY KEY(app,environment,bucket,trace));
CREATE TABLE settings (app TEXT NOT NULL, environment TEXT NOT NULL, revision INTEGER NOT NULL, policy TEXT NOT NULL, actor TEXT NOT NULL, changed INTEGER NOT NULL, PRIMARY KEY(app,environment));
CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, environment TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE INDEX audit_query ON audit(app,environment,id DESC);
CREATE TABLE actor_nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, incident INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE, event TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, delivered INTEGER, outcome TEXT, UNIQUE(incident,event));
CREATE INDEX alert_due ON alerts(delivered,due);
CREATE TABLE alert_attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, alert INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE, at INTEGER NOT NULL, outcome TEXT NOT NULL);
CREATE TABLE metadata (key TEXT PRIMARY KEY,value INTEGER NOT NULL);
INSERT INTO metadata VALUES ('sequence',0);
`,
  },
  {
    version: 2,
    sql: `CREATE TABLE availability_ticks (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, tick INTEGER NOT NULL, PRIMARY KEY(app,environment,service));`,
  },
  {
    version: 3,
    sql: `ALTER TABLE spans ADD COLUMN boundary TEXT NOT NULL DEFAULT 'legacy';`,
  },
  {
    version: 4,
    sql: `
CREATE TABLE custom_definitions (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, name TEXT NOT NULL, definition TEXT NOT NULL, revision INTEGER NOT NULL, enabled INTEGER NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL, created INTEGER NOT NULL, changed INTEGER NOT NULL, daily_bytes INTEGER NOT NULL, retained_bytes INTEGER NOT NULL, PRIMARY KEY(app,environment,service,name), FOREIGN KEY(app,environment,service) REFERENCES services(app,environment,id));
CREATE TABLE custom_quota (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, metric TEXT NOT NULL, bucket INTEGER NOT NULL, samples INTEGER NOT NULL, PRIMARY KEY(app,environment,service,metric,bucket));
ALTER TABLE audit ADD COLUMN kind TEXT NOT NULL DEFAULT 'settings';
`,
  },
  {
    version: 5,
    sql: `
ALTER TABLE apps ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE apps ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE apps ADD COLUMN changed INTEGER NOT NULL DEFAULT 0;
UPDATE apps SET display_name=id,changed=created_at;
CREATE TABLE environments (app TEXT NOT NULL REFERENCES apps(id), id TEXT NOT NULL, display_name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, changed INTEGER NOT NULL, PRIMARY KEY(app,id));
INSERT INTO environments SELECT DISTINCT services.app,services.environment,services.environment,0,apps.created_at,apps.created_at FROM services JOIN apps ON apps.id=services.app;
ALTER TABLE services ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE services ADD COLUMN policy TEXT NOT NULL DEFAULT '{}';
ALTER TABLE services ADD COLUMN created INTEGER NOT NULL DEFAULT 0;
ALTER TABLE services ADD COLUMN changed INTEGER NOT NULL DEFAULT 0;
UPDATE services SET created=(SELECT created_at FROM apps WHERE id=services.app),changed=(SELECT created_at FROM apps WHERE id=services.app);
ALTER TABLE credentials ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE credentials ADD COLUMN expires_at INTEGER;
ALTER TABLE credentials ADD COLUMN last_used INTEGER;
CREATE TABLE source_ingest_quota (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, bucket INTEGER NOT NULL, batches INTEGER NOT NULL, points INTEGER NOT NULL, PRIMARY KEY(app,environment,service,bucket));
CREATE INDEX source_ingest_expiry ON source_ingest_quota(bucket);
CREATE INDEX custom_quota_expiry ON custom_quota(bucket);
CREATE INDEX credential_sources ON credentials(json_extract(spec,'$.role'),json_extract(spec,'$.scopes[0].app'),json_extract(spec,'$.scopes[0].environment'),json_extract(spec,'$.service'),revoked_at,expires_at);
`,
  },
  {
    version: 6,
    sql: `
CREATE TABLE diagnostic_policies (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, revision INTEGER NOT NULL, rate REAL, duration_seconds INTEGER NOT NULL, started INTEGER, expires INTEGER, changed INTEGER NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL, notified INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(app,environment,service), FOREIGN KEY(app,environment,service) REFERENCES services(app,environment,id));
CREATE INDEX diagnostic_expiry ON diagnostic_policies(expires) WHERE rate IS NOT NULL AND notified<revision;
CREATE TABLE source_sampling (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, boot TEXT NOT NULL, measured INTEGER NOT NULL, received INTEGER NOT NULL, sampling TEXT NOT NULL, PRIMARY KEY(app,environment,service,instance,boot), FOREIGN KEY(app,environment,service,instance,boot) REFERENCES instances(app,environment,service,instance,boot) ON DELETE CASCADE);
CREATE INDEX source_sampling_expiry ON source_sampling(received);
`,
  },
  {
    version: 7,
    sql: `
CREATE TABLE queue_latest (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, boot TEXT NOT NULL, engine TEXT NOT NULL, queue TEXT NOT NULL, vhost TEXT NOT NULL, measured INTEGER NOT NULL, received INTEGER NOT NULL, capabilities TEXT NOT NULL, PRIMARY KEY(app,environment,service,instance,boot,engine,queue,vhost), FOREIGN KEY(app,environment,service,instance,boot) REFERENCES instances(app,environment,service,instance,boot) ON DELETE CASCADE);
CREATE INDEX queue_latest_lookup ON queue_latest(app,environment,service,engine,queue,vhost,measured DESC,received DESC);
CREATE INDEX queue_latest_expiry ON queue_latest(received);
`,
  },
  {
    version: 8,
    sql: `
ALTER TABLE spans ADD COLUMN capture_reason TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE spans ADD COLUMN producer TEXT;
ALTER TABLE spans ADD COLUMN job TEXT;
`,
  },
  {
    version: 9,
    sql: `
ALTER TABLE rollups ADD COLUMN estimated_bytes INTEGER NOT NULL DEFAULT 0;
-- Historical rollups may outlive registry identities. The derived ledger grants no scope authority.
CREATE TABLE metric_storage (app TEXT NOT NULL, environment TEXT NOT NULL, resolution INTEGER NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL, rows INTEGER NOT NULL, PRIMARY KEY(app,environment,resolution,kind));
CREATE TABLE metric_growth (app TEXT NOT NULL, environment TEXT NOT NULL, resolution INTEGER NOT NULL, kind TEXT NOT NULL, bucket INTEGER NOT NULL, bytes INTEGER NOT NULL, rows INTEGER NOT NULL, first_received INTEGER NOT NULL, last_received INTEGER NOT NULL, PRIMARY KEY(app,environment,resolution,kind,bucket), FOREIGN KEY(app,environment) REFERENCES environments(app,id));
CREATE INDEX metric_growth_expiry ON metric_growth(bucket);
CREATE TABLE metric_storage_status (app TEXT NOT NULL, environment TEXT NOT NULL, denied_packets INTEGER NOT NULL DEFAULT 0, last_denied INTEGER, cleanup_pending INTEGER, last_cleanup INTEGER, PRIMARY KEY(app,environment), FOREIGN KEY(app,environment) REFERENCES environments(app,id));
INSERT INTO metadata VALUES('storage_backfill_cursor',0);
INSERT INTO metadata VALUES('storage_backfill_upper',COALESCE((SELECT rowid FROM rollups ORDER BY rowid DESC LIMIT 1),0));
INSERT INTO metadata VALUES('storage_backfill_complete',CASE WHEN EXISTS(SELECT 1 FROM rollups LIMIT 1) THEN 0 ELSE 1 END);
`,
  },
  {
    version: 10,
    sql: `
ALTER TABLE credentials ADD COLUMN disabled_at INTEGER;
ALTER TABLE credentials ADD COLUMN hidden_at INTEGER;
`,
  },
  {
    version: 11,
    sql: "CREATE INDEX events_measured ON events(app,environment,measured DESC,id DESC);",
  },
  {
    // Span storage for trace protocol v2 and the trace summary table.
    // Every span statement is O(schema) except the summary backfill, which the
    // Store runs after this commits, in batches (see backfillTraceSummaries). Span
    // rows are not rewritten: a row whose otel_kind is NULL is a v1 span and
    // its OpenTelemetry view is derived from the v1 columns with spanFromV1.
    // The incident and alert indexes (#57) are built from the existing rows:
    // the retention cascade, the incident timeline read and the alert rate
    // check scanned these tables without them.
    version: 12,
    sql: `
ALTER TABLE spans ADD COLUMN otel_kind TEXT;
ALTER TABLE spans ADD COLUMN status_code TEXT;
ALTER TABLE spans ADD COLUMN status_message TEXT;
ALTER TABLE spans ADD COLUMN trace_state TEXT;
ALTER TABLE spans ADD COLUMN otel_attributes TEXT;
ALTER TABLE spans ADD COLUMN events TEXT;
ALTER TABLE spans ADD COLUMN links TEXT;
ALTER TABLE spans ADD COLUMN dropped_attributes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spans ADD COLUMN dropped_events INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spans ADD COLUMN dropped_links INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spans ADD COLUMN resource INTEGER;
CREATE TABLE span_resources (id INTEGER PRIMARY KEY, app TEXT NOT NULL, environment TEXT NOT NULL, digest TEXT NOT NULL, attributes TEXT NOT NULL, dropped_attributes INTEGER NOT NULL, last_used INTEGER NOT NULL, UNIQUE(app,environment,digest));
CREATE INDEX span_resources_expiry ON span_resources(app,environment,last_used);
CREATE INDEX spans_resource ON spans(resource) WHERE resource IS NOT NULL;
CREATE TABLE trace_summaries (app TEXT NOT NULL, environment TEXT NOT NULL, trace TEXT NOT NULL, start INTEGER NOT NULL, finish REAL NOT NULL, spans INTEGER NOT NULL, errors INTEGER NOT NULL, received INTEGER NOT NULL, root TEXT, root_start INTEGER, root_name TEXT, root_service TEXT, services TEXT NOT NULL, flags INTEGER NOT NULL, facets TEXT, PRIMARY KEY(app,environment,trace));
CREATE INDEX trace_summaries_list ON trace_summaries(app,environment,start DESC,trace);
CREATE INDEX trace_summaries_expiry ON trace_summaries(app,environment,received);
CREATE TABLE trace_gaps (app TEXT NOT NULL, environment TEXT NOT NULL, trace TEXT NOT NULL, parent TEXT NOT NULL, height INTEGER NOT NULL, PRIMARY KEY(app,environment,trace,parent)) WITHOUT ROWID;
ALTER TABLE receipts ADD COLUMN result TEXT;
CREATE TABLE span_quota (app TEXT NOT NULL, environment TEXT NOT NULL, bucket INTEGER NOT NULL, spans INTEGER NOT NULL, PRIMARY KEY(app,environment,bucket));
CREATE TABLE span_rejects (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, bucket INTEGER NOT NULL, reason TEXT NOT NULL, spans INTEGER NOT NULL, PRIMARY KEY(app,environment,service,bucket,reason));
CREATE INDEX span_rejects_expiry ON span_rejects(bucket);
DROP INDEX spans_query;
DROP INDEX spans_expiry;
CREATE INDEX incident_events_incident ON incident_events(incident);
CREATE INDEX alert_attempts_alert ON alert_attempts(alert);
CREATE INDEX alert_attempts_at ON alert_attempts(at);
CREATE INDEX incidents_expiry ON incidents(app,environment,resolved) WHERE resolved IS NOT NULL;
`,
  },
  {
    // The children of a span, so a cut walks down from the cut span instead
    // of reading every span of the trace (#184).
    version: 13,
    sql: "CREATE INDEX spans_parent ON spans(app,environment,trace,parent);",
  },
  {
    // Size-based metric retention (#190): metrics packets are no longer
    // refused for the app's share, so denials give way to eviction counters.
    // The series ceilings count only recently written series (#180).
    version: 14,
    sql: `
ALTER TABLE metric_storage_status DROP COLUMN denied_packets;
ALTER TABLE metric_storage_status DROP COLUMN last_denied;
ALTER TABLE metric_storage_status ADD COLUMN evicted_rows INTEGER NOT NULL DEFAULT 0;
ALTER TABLE metric_storage_status ADD COLUMN last_evicted INTEGER;
DROP INDEX series_time;
CREATE INDEX series_active ON series(app,environment,service,last_seen);
`,
  },
  {
    // Size-based trace retention (#213): estimated bytes and summary rows
    // per scope, charged on ingest and refunded on deletion, and the
    // eviction counters. Filled from the stored traces in the migration.
    // Bounded ingest work (#203): each trace's cut-mark count on its
    // summary, cut marks of traces with no stored span (left by earlier
    // releases) deleted, and the traces whose summary a cut left wider than
    // their spans, recomputed by maintenance.
    version: 15,
    sql: `
CREATE TABLE trace_storage (app TEXT NOT NULL, environment TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, traces INTEGER NOT NULL DEFAULT 0, evicted_traces INTEGER NOT NULL DEFAULT 0, last_evicted INTEGER, PRIMARY KEY(app,environment));
ALTER TABLE trace_summaries ADD COLUMN marks INTEGER NOT NULL DEFAULT 0;
CREATE TABLE trace_refresh (app TEXT NOT NULL, environment TEXT NOT NULL, trace TEXT NOT NULL, PRIMARY KEY(app,environment,trace)) WITHOUT ROWID;
`,
  },
  {
    // Bounded cut work per packet (#222): where a cut continues. Every
    // stored span more than `keep` levels below `parent` is cut; maintenance
    // deletes them.
    version: 16,
    sql: "CREATE TABLE trace_cuts (app TEXT NOT NULL, environment TEXT NOT NULL, trace TEXT NOT NULL, parent TEXT NOT NULL, keep INTEGER NOT NULL, PRIMARY KEY(app,environment,trace,parent)) WITHOUT ROWID;",
  },
  {
    // Whole traces a trace quota refused (#181, #224), counted beside the
    // dropped spans.
    version: 17,
    sql: "ALTER TABLE span_rejects ADD COLUMN traces INTEGER NOT NULL DEFAULT 0;",
  },
  {
    // Receipts expire after ten minutes, so the gap to the previous one was
    // false for a source silent for longer, and nothing read it.
    // Failed traces, for the trace list's "failed only" search.
    version: 18,
    sql: `
ALTER TABLE receipts DROP COLUMN gap;
CREATE INDEX trace_summaries_failed ON trace_summaries(app,environment,start DESC,trace) WHERE errors>0;
`,
  },
  {
    // Failed traces outlast healthy ones when an app's trace share is full:
    // the bytes a failed trace takes of the part set aside for them (0: it is
    // in the ordinary history), their sum per scope, and the oldest trace of
    // each kind. The index replaces the one of schema 12.
    version: 19,
    sql: `
ALTER TABLE trace_summaries ADD COLUMN kept INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trace_storage ADD COLUMN kept_bytes INTEGER NOT NULL DEFAULT 0;
DROP INDEX trace_summaries_expiry;
CREATE INDEX trace_summaries_expiry ON trace_summaries(app,environment,kept>0,received);
`,
  },
  {
    version: 20,
    sql: `
DELETE FROM metadata WHERE key='trace_summary_backfill';
CREATE TABLE IF NOT EXISTS gateway_exclusions (
  token TEXT PRIMARY KEY, cutoff INTEGER NOT NULL, oldest INTEGER NOT NULL, denied TEXT NOT NULL, ratio REAL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_exclusions_expiry ON gateway_exclusions(expires);
CREATE TABLE IF NOT EXISTS gateway_operations (
  app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, names TEXT NOT NULL,
  PRIMARY KEY(app,environment,service)
);
CREATE TABLE IF NOT EXISTS gateway_sampling (bucket INTEGER PRIMARY KEY, ratios TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS history_pending (
  version INTEGER PRIMARY KEY AUTOINCREMENT, packet TEXT NOT NULL UNIQUE,
  target TEXT NOT NULL, created INTEGER NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_delivery ON history_pending(retry_at,version);
INSERT OR IGNORE INTO metadata VALUES('history_rollups_cursor',0),('history_events_cursor',0),('history_pending_bytes',0);
INSERT INTO sqlite_sequence(name,seq) SELECT 'events',0 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='events');
`,
  },
];
