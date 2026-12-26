// The trace storage ledger (#213) checked against the rows stored now.
import assert from "node:assert/strict";
import { markBytesSql, spanBytesSql, summaryBytesSql } from "../src/traces.js";
import type { Store } from "../src/store.js";

/** The ledger equals the estimates of the rows stored now, per scope. */
export function assertLedger(store: Store) {
  // What the kept failed traces take of it: each trace's own estimate when it
  // was kept. That stays as it was when maintenance cuts some of its spans, so
  // the second check does not hold for such a trace.
  assert.deepEqual(
    store.all(
      "SELECT app,environment,kept_bytes AS kept FROM trace_storage WHERE kept_bytes<>0 ORDER BY app,environment",
    ),
    store.all(
      "SELECT app,environment,SUM(kept) AS kept FROM trace_summaries WHERE kept>0 GROUP BY app,environment ORDER BY app,environment",
    ),
  );
  assert.deepEqual(
    store.all(
      `SELECT trace FROM trace_summaries t WHERE kept>0 AND kept<>${summaryBytesSql}+(SELECT SUM(${spanBytesSql}) FROM spans WHERE app=t.app AND environment=t.environment AND trace=t.trace)+(SELECT COALESCE(SUM(${markBytesSql}),0) FROM trace_gaps WHERE app=t.app AND environment=t.environment AND trace=t.trace)`,
    ),
    [],
    "a kept trace is charged its own bytes",
  );
  const expected = new Map<string, { bytes: number; traces: number }>();
  for (const [sql, counts] of [
    [`SELECT app,environment,SUM(${spanBytesSql}) AS bytes FROM spans GROUP BY 1,2`, false],
    [`SELECT app,environment,SUM(${summaryBytesSql}) AS bytes,COUNT(*) AS traces FROM trace_summaries GROUP BY 1,2`, true],
    [`SELECT app,environment,SUM(${markBytesSql}) AS bytes FROM trace_gaps GROUP BY 1,2`, false],
  ] as const)
    for (const row of store.all<{
      app: string;
      environment: string;
      bytes: number;
      traces?: number;
    }>(sql)) {
      const key = row.app + "/" + row.environment;
      const total = expected.get(key) ?? { bytes: 0, traces: 0 };
      total.bytes += row.bytes;
      if (counts) total.traces += row.traces!;
      expected.set(key, total);
    }
  for (const row of store.all<{
    app: string;
    environment: string;
    bytes: number;
    traces: number;
  }>("SELECT app,environment,bytes,traces FROM trace_storage")) {
    const key = row.app + "/" + row.environment;
    assert.deepEqual(
      { bytes: row.bytes, traces: row.traces },
      expected.get(key) ?? { bytes: 0, traces: 0 },
      `trace ledger of ${key}`,
    );
    expected.delete(key);
  }
  assert.deepEqual([...expected.keys()], [], "every scope with traces has a ledger row");
}
