# Existing workers and queues

V2 adds [generic job execution](jobs-and-trace-metadata.md), [queue current/history APIs](queues.md), optional [RabbitMQ](rabbitmq.md) and [BullMQ](bullmq.md) wrappers/probes, and signed [message trace trust](trace-trust.md). The SDK adapters reuse owner handles and preserve owner claims, acknowledgments, retries and exact processor results/errors. Native functional qualification passed 26 RabbitMQ and 31 BullMQ checks; sustained/matched source performance remains open. No broker or additional Redis queue is a mandatory collector dependency.

The monitor never chooses, replaces, claims, retries or executes a queue. A generic worker integration supplies safe aggregate progress counters, processing duration, failures/retries, active work, known backlog and oldest-due age, terminal failures, last start/success, next run and durable cursor when that implementation supports them. Unsupported values are omitted and described as unsupported capabilities. A bounded backlog query must report that it is capped; a cap is a lower bound, not an exact queue size.

```ts
await monitor.operation("worker.run", "worker", () => existingProcessJob(job), {
  stage: "email",
});
const report = () => {
  const { backlog, oldestDueSeconds, lastSuccess } = existingProgress();
  monitor.workerSnapshot({ backlog, oldestDueSeconds, lastSuccess }, "email");
  monitor.heartbeat(
    backlog === 0 ? "Idle" : "Healthy",
    backlog === 0 ? "worker_idle" : "worker_active",
  );
};
report();
setInterval(report, 60000).unref();
```

Each `operation(..., "worker", ...)` run starts its own trace, sampled on its own, even when the timer or request that scheduled it is still in a span; the scheduling trace is kept as the `pulserill.link.trace_id` attribute. Register each stage and metric family. A zero backlog with fresh successful observation is Idle; no heartbeat is Unknown, so repeat it every 60 seconds, also while no job runs (for a process that exits after each run, [set its cadence](incident-runbook.md#jobs-that-run-once-a-night), or every pause opens an incident); an old last-success or overdue backlog is Degraded. The source's normal schedule determines expected cadence. Side-effecting scheduled-work endpoints are **never** used as probes. The application's scheduler retains all existing locks, transactions, idempotency, fairness and tenant verification, while timers record safe stage outcomes in memory.

`examples/backends.ts` preserves the V1 independent HTTP API/downstream servers with injected PostgreSQL/ClickHouse executors. `tests/microservices.test.ts` provisions two separate fictional apps, distinct credentials, registered dependency graphs and actual HTTP propagation/ingestion/SSE. Its databases are explicitly fixtures; it is not native PostgreSQL/ClickHouse qualification. The [Restaurant/Hotel messaging examples](../examples/messaging/README.md) now implement HTTP → RabbitMQ → consumer → application database and HTTP → BullMQ → delayed/regular worker → application database with a separate locked SDK/driver package. Their native harness passed 28 checks across eight workloads, including an actually stopped collector and an owned nonresponding HTTP endpoint. Historical metrics, protected producer links, database child spans, business idempotency, input/authentication bounds and cross-application denial are verified. Sustained source-performance acceptance remains separate.

Use [distributed tracing](distributed-tracing.md) for execution context and delayed job links. Worker incident observations use the registered worker_failed reason and source_incidents capability; an HTTP ingestion regression and dashboard freshness check cover that contract.
