import {
  packetClockSkewMs,
  type Store,
  type State,
  type Incident,
} from "./store.js";
import type { Registration, HealthStatus } from "./protocol.js";
import { percentile } from "./protocol.js";
import { traceSignals } from "./trace-health.js";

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
/**
 * Down and Degraded are one failure, Healthy and Idle one recovery. Unknown is
 * silence, or packets that say nothing about health.
 */
const condition = (status: HealthStatus, reason?: string) =>
  status === "Unknown"
    ? reason === "stopped_reporting"
      ? "silent"
      : "unknown"
    : rank[status] > rank.Unknown
      ? "failing"
      : "working";
/**
 * How many evaluations, 15 s apart, find a service silent before that is an
 * incident. With the default freshness it is about five minutes after its last
 * packet. Evaluations are counted, not time: while the collector is off, no
 * source can report.
 */
const silentEvaluations = 12;
/**
 * When any instance last sent something. Traces do not count: a traces-only
 * credential must not hide that a source went silent (#167). Neither does a
 * time from before the clock was turned back.
 */
const lastPacket = (store: Store, service: Registration, now: number) =>
  store.one<{ seen: number | null }>(
    "SELECT MAX(last_seen) AS seen FROM instances WHERE app=? AND environment=? AND service=? AND boot<>'traces' AND last_seen<=?",
    service.app,
    service.environment,
    service.service,
    now + packetClockSkewMs,
  )!.seen;
/**
 * The minutes from `from` to `to`, as JSON. The index of rollups has the bucket
 * before the service: with a range, each service would read the rows of all.
 */
const minutes = (from: number, to: number) => {
  const list: number[] = [];
  for (let at = Math.floor(from / 60000) * 60000; at <= to; at += 60000) list.push(at);
  return JSON.stringify(list);
};
export function serviceEvidence(
  store: Store,
  service: Registration,
  now = Date.now(),
  seen = lastPacket(store, service, now),
) {
  const policy = store.policy(service).policy;
  // No packet dated later is accepted, so later data is from before the clock
  // was turned back. It would hide everything newer until that time returns.
  const latest = now + packetClockSkewMs;
  // Latest measured evidence per stable instance; stale old boots cannot override a newer boot.
  // Trace identities are not health instances (#167).
  const instances = store.all<{ instance: string }>(
    "SELECT instance FROM instances WHERE app=? AND environment=? AND service=? AND boot<>'traces' GROUP BY instance ORDER BY MAX(last_seen) DESC LIMIT ?",
    service.app,
    service.environment,
    service.service,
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
    (!enabled
      ? "source_disabled"
      : // Without heartbeats, silence may only mean that nothing was measured.
        observations.length && seen !== null && now - seen > freshnessMs
        ? "stopped_reporting"
        : "telemetry_stale");
  // Only a new heartbeat behind the status is new evidence of it: a healthy
  // instance must not confirm the failure of another one.
  let confirming = fresh.filter(
    (o) => condition(o.status) === condition(status),
  );
  const window = store.all<{
    instance: string;
    metric: string;
    value: number;
    count: number;
    buckets: string;
    measured: number;
    labels: string;
  }>(
    "SELECT instance,metric,value,count,buckets,measured,labels FROM rollups INDEXED BY rollups_query WHERE app=? AND environment=? AND service=? AND resolution=60000 AND instance<>'' AND bucket IN (SELECT value FROM json_each(?)) ORDER BY measured DESC LIMIT ?",
    service.app,
    service.environment,
    service.service,
    minutes(now - 300000, latest),
    store.config.maxSeries * store.config.maxInstances * 6,
  );
  // Old SQLite rows with an empty instance came from spans, never from
  // the service. The only fallback for HTTP counts is now service_minute.
  const traces = window.some(r => r.metric === "http.requests")
    ? undefined
    : traceSignals(store, service, now);
  const fromTraces = !!traces?.requests;
  const sum = (metric: string) =>
    window.filter(r => r.metric === metric).reduce((total, r) => total + r.value, 0);
  const requests = sum("http.requests") + (traces?.requests ?? 0),
    errors = sum("http.errors") + (traces?.errors ?? 0),
    timeouts = sum("http.timeouts") + (traces?.timeouts ?? 0);
  const histograms = window.filter(r => r.metric === "http.duration");
  const counts = histograms.reduce<number[]>((total, row) => {
    const added = JSON.parse(row.buckets) as number[];
    return added.map((n, i) => n + (total[i] ?? 0));
  }, traces?.histogram ?? []);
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
      "SELECT instance,metric,value,measured,labels FROM (SELECT instance,metric,value,measured,labels,ROW_NUMBER() OVER (PARTITION BY instance,metric,labels ORDER BY measured DESC,received DESC,bucket DESC) AS latest FROM rollups INDEXED BY rollups_query WHERE app=? AND environment=? AND service=? AND resolution=60000 AND bucket IN (SELECT value FROM json_each(?)) AND measured>=? AND metric IN ('worker.backlog','worker.oldest_due_seconds','redis.subscriber_ready')) WHERE latest=1 LIMIT ?",
      service.app,
      service.environment,
      service.service,
      minutes(now - freshnessMs, latest),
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
  // The requests in its traces tell how a service does that never sent a
  // heartbeat. They must not hide that one is missing: of a service that sent
  // one, only failing requests count, and none once it stopped reporting.
  const traced =
    !fresh.length &&
    reason === "telemetry_stale" &&
    fromTraces &&
    requests > 0;
  // Any stored heartbeat counts here. `observations` has none from before the
  // clock was turned back, and none of an instance that newer ones replaced.
  if (
    traced &&
    !store.one(
      "SELECT 1 FROM observations WHERE app=? AND environment=? AND service=? LIMIT 1",
      service.app,
      service.environment,
      service.service,
    )
  ) {
    if (requests >= 100 || errors / requests < 0.5) {
      status = "Healthy";
      reason = "requests_served";
    } else reason = "too_few_requests";
  }
  if (
    traced ||
    (fresh.length && (status === "Healthy" || status === "Idle"))
  ) {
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
  // A working heartbeat alone cannot demonstrate recovery from a trace
  // error rate or latency incident when ClickHouse has lost visibility.
  let tracesLost = false;
  // Heartbeats need no ClickHouse: one that stopped in the last hour is silence.
  const silent = !fresh.length && observations.some((o) => now - o.measured < freshnessMs + 3600000);
  // It stays unproven until the five-minute window holds no lost minute.
  const { clickhouseStatus } = store;
  const lost = clickhouseStatus === "unavailable" || clickhouseStatus === "disk_full";
  if (enabled && traces && (lost || now - store.tracesLostAt < 300000) &&
      status !== "Down" && status !== "Degraded" &&
      (lost && !silent && (service.type === "api" || service.type === "http" || !fresh.length) ||
        store.one(
          "SELECT 1 FROM incidents WHERE app=? AND environment=? AND service=? AND resolved IS NULL AND reason IN ('api_error_rate','api_latency')",
          service.app, service.environment, service.service,
        ))) {
    status = "Unknown";
    reason = "clickhouse_unavailable";
    tracesLost = true;
  }
  // An instance disappearing does not prove it is down (it may have
  // intentionally scaled in); all of them being silent is "stopped_reporting".
  return {
    candidate: status,
    reason,
    tracesLost,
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
      fromTraces,
      backlog: backlog ?? null,
      oldestDueSeconds: oldestDue ?? null,
    },
  };
}

export function evaluateHealth(store: Store, now = Date.now()) {
  let changed = false;
  store.ensureStorage(false, 65536);
  store.transaction(() => {
    const tick = Math.floor(now / 15000);
    // How long ago the last evaluation was, in evaluations. More than one or
    // two: the collector was off, or could not write.
    const last =
        store.one<{ tick: number | null }>(
          "SELECT MAX(tick) AS tick FROM availability_ticks",
        )!.tick ?? tick,
      missed = tick - last;
    for (const service of store.services()) {
      const seen = lastPacket(store, service, now);
      const evidence = serviceEvidence(store, service, now, seen),
        policy = store.policy(service).policy;
      const previous = store.one<State>(
        "SELECT * FROM service_state WHERE app=? AND environment=? AND service=?",
        service.app,
        service.environment,
        service.service,
      );
      // Requests in traces count once a minute, as heartbeats usually come.
      const evaluated = previous?.evaluated ?? 0,
        newEvidence = evidence.coverage.reportingInstances
          ? evidence.evidenceId > evaluated
          : Math.floor(tick / 4) !== Math.floor(last / 4);
      const observed = condition(evidence.candidate, evidence.reason);
      // The time between two reports of the source, in evaluations.
      const cadence = Math.ceil(evidence.freshnessMs / 30000);
      let streak = 1;
      // What it sent while the collector was off, or refused it, is lost. Its
      // silence counts from now on, after the time a packet is fresh for.
      if (
        observed === "silent" &&
        (missed > cadence || previous?.reason === "source_disabled")
      )
        streak = -2 * cadence;
      else if (
        previous &&
        condition(previous.candidate, previous.reason) === observed
      )
        // Without evidence, each evaluation counts that finds none.
        streak =
          previous.streak +
          Number(newEvidence || evidence.candidate === "Unknown");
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
      if (evidence.candidate === "Unknown") status = "Unknown";
      else if (confirmed && settled) status = evidence.candidate;
      if (status !== previous?.status) changed = true;
      const changedAt = previous && status === previous.status ? previous.changed : now;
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
      // What stopped more than a day ago is no news: it was dead before an
      // update to this rule, or was stopped while the collector was off. A slow
      // source can take up to four cadences to get here.
      const stopped =
        observed === "silent" &&
        streak >= silentEvaluations &&
        now - seen! <= 86400000 + 2 * evidence.freshnessMs;
      // An incident about silence alone does not wait for a second heartbeat
      // that comes with the next run of a job: three minutes of Healthy or Idle
      // end it too, unless that heartbeat is due by then. So do other packets,
      // once a cadence passed without a heartbeat: a source that is back but
      // failing says so by then.
      const back =
        incident?.status === "Unknown" &&
        (observed === "working"
          ? service.expectedCadenceSeconds > silentEvaluations * 15 &&
            now - changedAt >= silentEvaluations * 15000
          : observed === "unknown" &&
            seen !== null &&
            now - seen <= evidence.freshnessMs &&
            streak > Math.min(cadence, silentEvaluations));
      // Nothing can recover a disabled source: its incident ends, and history
      // says why instead of claiming a recovery.
      const closing = !store.sourcePolicy(service).policy.enabled
        ? "source_disabled"
        : back ||
            (observed === "working" && streak >= policy.recoveryObservations)
          ? "resolved"
          : undefined;
      // Keep occupancy and Unknown visible during an outage, but no
      // incident transition can be inferred from unavailable telemetry.
      const paused = evidence.tracesLost;
      if (!paused && (status === "Down" || status === "Degraded" || stopped)) {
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
          (incident.reason !== evidence.reason ||
            (!stopped && incident.status !== status))
        ) {
          // An incident sends one "escalated" alert. It is kept for the news
          // that the service is Down, so nothing less may use it up.
          const worse = status === "Down" && incident.status !== "Down";
          // A failing service that stops reporting keeps the status it had.
          store.run(
            "UPDATE incidents SET status=?,reason=?,updated=? WHERE id=?",
            stopped ? incident.status : status,
            evidence.reason,
            now,
            incident.id,
          );
          store.run(
            "INSERT INTO incident_events(incident,at,code) VALUES(?,?,?)",
            incident.id,
            now,
            stopped ? "stopped_reporting" : worse ? "escalated" : "updated",
          );
          if (worse && policy.alertsEnabled)
            store.run(
              "INSERT OR IGNORE INTO alerts(incident,event,due) VALUES(?,'escalated',?)",
              incident.id,
              now,
            );
          changed = true;
        }
      } else if (!paused && incident && closing) {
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
