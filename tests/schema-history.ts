// SQL that turns a current database back into an older schema, for tests
// that need an installation created by an earlier release. Each constant
// undoes a migration plus any later additive history tables.

/** Undo migration 20 (pending metric and event history). */
export const revertSchema20 = `
DROP TABLE IF EXISTS gateway_exclusions;
DROP TABLE IF EXISTS gateway_operations;
DROP TABLE IF EXISTS gateway_sampling;
DROP TABLE IF EXISTS history_pending;
DELETE FROM metadata WHERE key IN ('history_rollups_cursor','history_events_cursor');
PRAGMA user_version = 19;
`;

/** Undo migration 19 (failed traces kept beyond the ordinary history). */
export const revertSchema19 = revertSchema20 + `
DROP INDEX trace_summaries_expiry;
ALTER TABLE trace_summaries DROP COLUMN kept;
ALTER TABLE trace_storage DROP COLUMN kept_bytes;
CREATE INDEX trace_summaries_expiry ON trace_summaries(app,environment,received);
PRAGMA user_version = 18;
`;

/** Undo migration 18 (receipts without the sequence gap, index of failed traces). */
export const revertSchema18 = `
DROP INDEX trace_summaries_failed;
CREATE TABLE receipts_17 (app TEXT NOT NULL, environment TEXT NOT NULL, service TEXT NOT NULL, instance TEXT NOT NULL, boot TEXT NOT NULL, kind TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, received INTEGER NOT NULL, gap INTEGER NOT NULL, PRIMARY KEY(app,environment,service,instance,boot,kind,sequence));
ALTER TABLE receipts_17 ADD COLUMN result TEXT;
INSERT INTO receipts_17 SELECT app,environment,service,instance,boot,kind,sequence,digest,start,end,received,0,result FROM receipts;
DROP TABLE receipts;
ALTER TABLE receipts_17 RENAME TO receipts;
CREATE INDEX receipts_time ON receipts(received);
PRAGMA user_version = 17;
`;

/** Undo migration 17 (whole traces refused by a trace quota). */
export const revertSchema17 = `
ALTER TABLE span_rejects DROP COLUMN traces;
PRAGMA user_version = 16;
`;

/** Undo migration 16 (the cuts that maintenance finishes). */
export const revertSchema16 = `
DROP TABLE trace_cuts;
PRAGMA user_version = 15;
`;

/** Undo migration 15 (the trace storage ledger, cut-mark counts and summary refreshes). */
export const revertSchema15 = `
DROP TABLE trace_storage;
DROP TABLE trace_refresh;
ALTER TABLE trace_summaries DROP COLUMN marks;
PRAGMA user_version = 14;
`;

/** Undo migration 14 (metric eviction counters in place of denials, the active-series index). */
export const revertSchema14 = `
DROP INDEX series_active;
CREATE INDEX series_time ON series(last_seen);
CREATE TABLE metric_storage_status_13 (app TEXT NOT NULL, environment TEXT NOT NULL, denied_packets INTEGER NOT NULL DEFAULT 0, last_denied INTEGER, cleanup_pending INTEGER, last_cleanup INTEGER, PRIMARY KEY(app,environment), FOREIGN KEY(app,environment) REFERENCES environments(app,id));
INSERT INTO metric_storage_status_13(app,environment,cleanup_pending,last_cleanup) SELECT app,environment,cleanup_pending,last_cleanup FROM metric_storage_status;
DROP TABLE metric_storage_status;
ALTER TABLE metric_storage_status_13 RENAME TO metric_storage_status;
PRAGMA user_version = 13;
`;

/** Undo migration 13 (the span parent index). */
export const revertSchema13 = `
DROP INDEX spans_parent;
PRAGMA user_version = 12;
`;

/** Undo migration 12 (span storage for protocol v2 and trace summaries). */
export const revertSchema12 = `
DROP INDEX spans_resource;
DROP INDEX incident_events_incident;
DROP INDEX alert_attempts_alert;
DROP INDEX alert_attempts_at;
DROP INDEX incidents_expiry;
DROP TABLE span_resources;
DROP TABLE trace_summaries;
DROP TABLE trace_gaps;
DROP TABLE span_quota;
DROP TABLE span_rejects;
ALTER TABLE spans DROP COLUMN otel_kind;
ALTER TABLE spans DROP COLUMN status_code;
ALTER TABLE spans DROP COLUMN status_message;
ALTER TABLE spans DROP COLUMN trace_state;
ALTER TABLE spans DROP COLUMN otel_attributes;
ALTER TABLE spans DROP COLUMN events;
ALTER TABLE spans DROP COLUMN links;
ALTER TABLE spans DROP COLUMN dropped_attributes;
ALTER TABLE spans DROP COLUMN dropped_events;
ALTER TABLE spans DROP COLUMN dropped_links;
ALTER TABLE spans DROP COLUMN resource;
ALTER TABLE receipts DROP COLUMN result;
CREATE INDEX spans_query ON spans(app,environment,start DESC,trace);
CREATE INDEX spans_expiry ON spans(received);
PRAGMA user_version = 11;
`;
