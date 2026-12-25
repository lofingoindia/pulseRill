import {
  packetClockSkewMs,
  traceBoot,
  type Store,
  type State,
  type Incident,
} from "./store.js";
import type { Registration, HealthStatus } from "./protocol.js";
import { percentile } from "./protocol.js";

type Observation = {
  id: number;
  instance: string;
  boot: string;
  measured: number;
  received: number;
  status: HealthStatus;
  reason: string;
  capabilities: string;
};
const rank: Record<HealthStatus, number> = {
  Healthy: 0,
  Idle: 0,
  Unknown: 1,
  Degraded: 2,
  Down: 3,
};
/** Down and Degraded are one failure, Healthy and Idle one recovery. */
const condition = (status: HealthStatus) =>
  status === "Unknown"
    ? "unknown"
    : rank[status] > rank.Unknown
      ? "failing"
      : "working";
export function serviceEvidence(
  store: Store,
  service: Registration,
  now = Date.now(),
) {
  const policy = store.policy(service).policy;
  // No packet dated later is accepted, so later data is from before the clock
  // was turned back. It would hide everything newer until that time returns.
  const latest = now + packetClockSkewMs;
  // Latest measured evidence per stable instance; stale old boots cannot override a newer boot.
  // Trace identities are not health instances (#167).
  const instances = store.all<{ instance: string }>(
    "SELECT instance FROM instances WHERE app=? AND environment=? AND service=? AND boot<>? GROUP BY instance ORDER BY MAX(last_seen) DESC LIMIT ?",
    service.app,
    service.environment,
    service.service,
    traceBoot,
    store.config.maxInstances,
  );
  const observations = instances
    .map((instance) =>
      store.one<Observation>(
        "SELECT * FROM observations WHERE app=? AND environment=? AND service=? AND instance=? AND measured<=? ORDER BY measured DESC,id DESC LIMIT 1",
        service.app,
        service.environment,
        service.service,
        instance.instance,
        latest,
      ),
    )
    .filter((o): o is Observation => !!o);
  const freshnessMs =
    Math.max(policy.staleSeconds, service.expectedCadenceSeconds * 2) * 1000;
  // A disabled source is refused, so what it sent before says nothing any more.
  const { enabled } = store.sourcePolicy(service).policy;
  const fresh = enabled
    ? observations.filter((o) => now - o.measured <= freshnessMs)
    : [];
  let status: HealthStatus = fresh.length
    ? fresh.reduce(
        (worst, o) => (rank[o.status] > rank[worst] ? o.status : worst),
        fresh[0].status,
      )
    : "Unknown";
  let reason =
    fresh.find((o) => o.status === status)?.reason ??
    (enabled ? "telemetry_stale" : "source_disabled");
  // Only a new heartbeat behind the status is new evidence of it: a healthy
  // instance must not confirm the failure of another one.
  let confirming = fresh.filter(
    (o) => condition(o.status) === condition(status),
  );
  const rows = store.all<{
    metric: string;
    value: number;
    count: number;
    buckets: string;
    measured: number;
    labels: string;
  }>(
    "SELECT metric,value,count,buckets,measured,labels FROM rollups WHERE app=? AND environment=? AND service=? AND resolution=60000 AND bucket>=? AND bucket<=? ORDER BY measured DESC LIMIT ?",
    service.app,
    service.environment,
    service.service,
    Math.floor((now - 300000) / 60000) * 60000,
    latest,
    store.config.maxSeries * store.config.maxInstances * 6,
  );
  const sum = (metric: string) =>
    rows
      .filter((r) => r.metric === metric)
      .reduce((total, r) => total + r.value, 0);
  const requests = sum("http.requests"),
    errors = sum("http.errors"),
    timeouts = sum("http.timeouts");
  const histograms = rows.filter((r) => r.metric === "http.duration");
  const counts = histograms.reduce<number[]>((total, row) => {
    const added = JSON.parse(row.buckets) as number[];
    return added.map((n, i) => n + (total[i] ?? 0));
  }, []);
  const samples = counts.reduce((a, b) => a + b, 0),
    p95 = percentile(counts, 0.95);
  type Gauge = {
    instance: string;
    metric: string;
    value: number;
    measured: number;
    labels: string;
  };
  const gauges = store
    .all<Gauge>(
      "SELECT instance,metric,value,measured,labels FROM (SELECT instance,metric,value,measured,labels,ROW_NUMBER() OVER (PARTITION BY instance,metric,labels ORDER BY measured DESC,received DESC,bucket DESC) AS latest FROM rollups WHERE app=? AND environment=? AND service=? AND resolution=60000 AND bucket>=? AND bucket<=? AND measured>=? AND metric IN ('worker.backlog','worker.oldest_due_seconds','redis.subscriber_ready')) WHERE latest=1 LIMIT ?",
      service.app,
      service.environment,
      service.service,
      Math.floor((now - freshnessMs) / 60000) * 60000,
      latest,
      now - freshnessMs,
      store.config.maxSeries * store.config.maxInstances,
    )
    .filter((row) =>
      fresh.some((observation) => observation.instance === row.instance),
    );
  const workerGroups = new Map<string, { backlog?: Gauge; age?: Gauge }>();
  for (const row of gauges) {
    if (row.metric === "redis.subscriber_ready") continue;
    const key = JSON.stringify([row.instance, row.labels]),
      group = workerGroups.get(key) ?? {};
    if (row.metric === "worker.backlog") group.backlog = row;
    else group.age = row;
    workerGroups.set(key, group);
  }
  const workers = [...workerGroups.values()].map((group) => ({
    instance: (group.backlog ?? group.age)!.instance,
    backlog: group.backlog?.value,
    // Backlog and age describe the same original observation, not two maxima.
    oldestDue:
      group.backlog && group.age?.measured === group.backlog.measured
        ? group.age.value
        : undefined,
    measured: group.backlog?.measured ?? group.age?.measured ?? 0,
  }));
  const overdue = workers.filter(
    (worker) =>
      (worker.backlog ?? 0) > 0 &&
      (worker.oldestDue ?? -1) >= policy.backlogAgeSeconds,
  );
  const representative =
    overdue[0] ??
    workers.sort(
      (a, b) =>
        (b.backlog ?? -1) - (a.backlog ?? -1) || b.measured - a.measured,
    )[0];
  const backlog = representative?.backlog,
    oldestDue = representative?.oldestDue;
  const missingSubscribers = gauges.filter((row) => {
    if (row.metric !== "redis.subscriber_ready" || row.value !== 0)
      return false;
    const observation = fresh.find((value) => value.instance === row.instance)!;
    const capabilities = (
      JSON.parse(observation.capabilities) as { name: string; state: string }[]
    ).filter((value) => value.name === "subscriber_readiness");
    return (
      !capabilities.length ||
      capabilities.some((value) => value.state === "available")
    );
  });
  const reportedBy = (sources: { instance: string }[]) =>
    fresh.filter((o) => sources.some((source) => source.instance === o.instance));
  // A few failures are a high rate of little traffic: below 100 requests it
  // takes five of them, and half of all requests.
  const failing =
    requests >= 100
      ? errors / requests >= policy.errorRate
      : requests > 0 && errors >= 5 && errors / requests >= 0.5;
  if (fresh.length && (status === "Healthy" || status === "Idle")) {
    if (failing) {
      status = "Degraded";
      reason = "api_error_rate";
    } else if (samples >= 100 && p95 !== null && p95 >= policy.latencyMs) {
      status = "Degraded";
      reason = "api_latency";
    } else if (overdue.length) {
      status = "Degraded";
      reason = "worker_backlog_overdue";
      confirming = reportedBy(overdue);
    } else if (missingSubscribers.length) {
      status = "Degraded";
      reason = "redis_subscriber_missing";
      confirming = reportedBy(missingSubscribers);
    } else if (
      service.type === "worker" &&
      workers.length &&
      workers.every((worker) => worker.backlog === 0)
    ) {
      status = "Idle";
      reason = "worker_idle";
    }
  }
  // An instance disappearing does not prove it is down (it may have intentionally scaled in).
  return {
    candidate: status,
    reason,
    evidenceId: confirming.reduce((max, o) => Math.max(max, o.id), 0),
    freshness: observations.length
      ? now - Math.max(...observations.map((o) => o.measured))
      : null,
    freshnessMs,
    coverage: {
      reportingInstances: fresh.length,
      observedInstances: observations.length,
    },
    instances: instances.map((instance) => instance.instance),
    capabilities: fresh.flatMap((o) => JSON.parse(o.capabilities) as unknown[]),
    signals: {
      requests,
      errors,
      timeouts,
      errorRate: requests ? errors / requests : null,
      p95,
      samples,
      backlog: backlog ?? null,
      oldestDueSeconds: oldestDue ?? null,
    },
  };
}

export function evaluateHealth(store: Store, now = Date.now()) {
  let changed = false;
  store.ensureStorage(false, 65536);
  store.transaction(() => {
    for (const service of store.services()) {
      const evidence = serviceEvidence(store, service, now),
        policy = store.policy(service).policy;
      const previous = store.one<State>(
        "SELECT * FROM service_state WHERE app=? AND environment=? AND service=?",
        service.app,
        service.environment,
        service.service,
      );
      const evaluated = previous?.evaluated ?? 0,
        newEvidence = evidence.evidenceId > evaluated;
      const observed = condition(evidence.candidate);
      const streak =
        previous && condition(previous.candidate) === observed
          ? previous.streak + Number(newEvidence)
          : 1;
      let status = previous?.status ?? "Unknown";
      const confirmed =
        observed === "failing"
          ? streak >= policy.failureObservations
          : status === "Unknown" || streak >= policy.recoveryObservations;
      // Within one condition a worse status shows at once and any other when it
      // repeats: alternating Down and Degraded stays Down, not an incident
      // update every observation.
      const settled =
        condition(status) !== observed ||
        rank[evidence.candidate] > rank[status] ||
        (newEvidence && previous?.candidate === evidence.candidate);
      if (observed === "unknown") status = "Unknown";
      else if (confirmed && settled) status = evidence.candidate;
      if (status !== previous?.status) changed = true;
      const changedAt = status === previous?.status ? previous.changed : now;
      store.run(
        "INSERT OR REPLACE INTO service_state VALUES(?,?,?,?,?,?,?,?,?)",
        service.app,
        service.environment,
        service.service,
        status,
        evidence.candidate,
        streak,
        evidence.reason,
        changedAt,
        Math.max(evaluated, evidence.evidenceId),
      );
      const incident = store.one<Incident>(
        "SELECT * FROM incidents WHERE app=? AND environment=? AND service=? AND resolved IS NULL",
        service.app,
        service.environment,
        service.service,
      );
      // Nothing can recover a disabled source: its incident ends, and history
      // says why instead of claiming a recovery.
      const closing = !store.sourcePolicy(service).policy.enabled
        ? "source_disabled"
        : observed === "working" && streak >= policy.recoveryObservations
          ? "resolved"
          : undefined;
      if (status === "Down" || status === "Degraded") {
        if (!incident) {
          const id = Number(
            store.run(
              "INSERT INTO incidents(app,environment,service,status,reason,opened,updated) VALUES(?,?,?,?,?,?,?)",
              service.app,
              service.environment,
              service.service,
              status,
              evidence.reason,
              now,
              now,
            ).lastInsertRowid,
          );
          store.run(
            "INSERT INTO incident_events(incident,at,code) VALUES(?,?,'opened')",
            id,
            now,
          );
          if (policy.alertsEnabled)
            store.run(
              "INSERT INTO alerts(incident,event,due) VALUES(?,'opened',?)",
              id,
              now,
            );
          changed = true;
        } else if (
          // While it recovers, the status is still the failure's and the
          // evidence is not: the incident keeps the cause it had.
          evidence.candidate === status &&
          (incident.status !== status || incident.reason !== evidence.reason)
        ) {
          store.run(
            "UPDATE incidents SET status=?,reason=?,updated=? WHERE id=?",
            status,
            evidence.reason,
            now,
            incident.id,
          );
          store.run(
            "INSERT INTO incident_events(incident,at,code) VALUES(?,?,?)",
            incident.id,
            now,
            rank[status] > rank[incident.status] ? "escalated" : "updated",
          );
          if (rank[status] > rank[incident.status] && policy.alertsEnabled)
            store.run(
              "INSERT OR IGNORE INTO alerts(incident,event,due) VALUES(?,'escalated',?)",
              incident.id,
              now,
            );
          changed = true;
        }
      } else if (incident && closing) {
        store.run(
          "UPDATE incidents SET resolved=?,updated=? WHERE id=?",
          now,
          now,
          incident.id,
        );
        store.run(
          "INSERT INTO incident_events(incident,at,code) VALUES(?,?,?)",
          incident.id,
          now,
          closing,
        );
        if (policy.alertsEnabled)
          store.run(
            "INSERT INTO alerts(incident,event,due) VALUES(?,'resolved',?)",
            incident.id,
            now,
          );
        changed = true;
      }
      // Occupancy samples at a fixed 15s evaluator cadence; missing time is not converted to uptime.
      const tick = Math.floor(now / 15000);
      const sampled = store.run(
        "INSERT INTO availability_ticks VALUES(?,?,?,?) ON CONFLICT(app,environment,service) DO UPDATE SET tick=excluded.tick WHERE tick<excluded.tick",
        service.app,
        service.environment,
        service.service,
        tick,
      ).changes;
      if (!sampled) continue;
      const column = status.toLowerCase();
      for (const resolution of [60000, 300000, 3600000]) {
        const bucket = Math.floor(now / resolution) * resolution;
        store.run(
          `INSERT INTO availability(app,environment,service,resolution,bucket,${column},samples) VALUES(?,?,?,?,?,1,1) ON CONFLICT(app,environment,service,resolution,bucket) DO UPDATE SET ${column}=${column}+1,samples=samples+1`,
          service.app,
          service.environment,
          service.service,
          resolution,
          bucket,
        );
      }
    }
    if (changed) store.bump();
  });
  return changed;
}
