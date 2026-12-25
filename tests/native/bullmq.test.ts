import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { errorMonitor } from "node:events";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Queue,
  Worker,
  FlowProducer,
  createNodeRedisClient,
  type Job,
  type Processor,
  type WorkerOptions,
} from "bullmq";
import { nativeBullRedisFixture } from "../bullmq-native-fixture.js";
import { fixture } from "../fixture.js";
import { createMonitor } from "../../src/server.js";
import { defaultDiagnostics } from "../../src/protocol.js";
import {
  MonitorClient,
  catalog,
  parseTraceparent,
  type MonitorOptions,
} from "../../sdk/index.js";
import { MessageTraceTrust } from "../../sdk/message-trace.js";
import {
  bullmqProducer,
  bullmqProcessor,
  bullmqWorker,
  bullmqAdapter,
  bullmqMessageMetadata,
  recordBullSnapshot,
  type BullSnapshot,
} from "../../sdk/bullmq.js";

const pause = (milliseconds: number) =>
  new Promise((accept) => setTimeout(accept, milliseconds));
async function until(check: () => boolean | Promise<boolean>, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() >= deadline) throw Error("Native BullMQ condition deadline");
    await pause(20);
  }
}
const capability = (snapshot: BullSnapshot, name: string) =>
  snapshot.queue.capabilities.find((value) => value.name === name);
const producerTrace = (job: Job) => {
  const metadata = job.opts.telemetry?.metadata;
  assert.ok(metadata);
  assert.ok(metadata.startsWith("health-monitor-message-v1:"));
  const proof = JSON.parse(metadata.slice("health-monitor-message-v1:".length));
  const parent = parseTraceparent(proof.traceparent);
  assert.ok(parent);
  return parent.traceId;
};
type Child = {
  process: ChildProcess;
  messages: Record<string, unknown>[];
  exited: boolean;
};
type PerformanceResult = {
  mode: string;
  processed: number;
  durationMs: number;
  cpuMs: number;
  rssStartBytes: number;
  rssEndBytes: number;
  jobsPerSecond: number;
};

test(
  "BullMQ 6.3.12 / Redis 8.0.5 native qualification",
  { timeout: 300000 },
  async (context) => {
    const redis = await nativeBullRedisFixture(),
      f = fixture();
    const monitor = await createMonitor({
      config: f.config,
      store: f.store,
      timers: false,
      logger: false,
    });
    const raw = redis.client(true),
      clients: MonitorClient[] = [],
      queues: Queue[] = [],
      workers: Worker[] = [],
      observers: ReturnType<typeof bullmqWorker>[] = [],
      children: Child[] = [];
    const history: { test: string; passed: boolean }[] = [],
      performance: PerformanceResult[] = [];
    const commandCost: Record<string, number> = {};
    const queueNames = [
      "orders",
      "retry",
      "delayed",
      "pause",
      "restart",
      "stalled",
      "parallel",
      "trace",
      "bulk",
      "flow-parent",
      "flow-child",
      "scheduler",
      "offline",
      "locks",
      "perf",
      "denied",
    ];
    const registered = new Set<string>();
    let redisStopped = false;
    const run = async (name: string, work: () => Promise<void>) => {
      await context.test(name, async () => {
        try {
          await work();
          history.push({ test: name, passed: true });
        } catch (error) {
          history.push({ test: name, passed: false });
          throw error;
        }
      });
      if (!history.at(-1)?.passed)
        throw Error("Native BullMQ qualification stopped after a failed case");
    };
    const closeChild = async (child: Child) => {
      if (child.exited) return;
      child.process.send?.({ event: "close" });
      try {
        await until(() => child.exited, 10000);
      } catch {
        child.process.kill();
        await until(() => child.exited, 5000);
        throw Error("Native worker close deadline");
      }
    };
    try {
      await raw.connect();
      await monitor.app.listen({ host: "127.0.0.1", port: 0 });
      const endpoint =
        "http://127.0.0.1:" +
        (monitor.app.server.address() as { port: number }).port;
      const sourceOptions = (
        service: string,
        instance = "native-1",
        sampleRate = 0,
      ): MonitorOptions => {
        if (!registered.has(service)) {
          f.store.register({
            ...f.scope,
            service,
            type: "bullmq",
            displayName: service,
            metricNames: Object.keys(catalog),
            labels: {
              engine: ["bullmq"],
              queue: queueNames,
              route: ["/native-queue"],
              operation: ["reviewed"],
            },
            queues: queueNames.map((queue) => ({
              engine: "bullmq",
              queue,
              displayName: queue,
              role: "observer",
              capabilities: [
                "waiting",
                "active",
                "delayed",
                "prioritized",
                "failed_retained",
                "completed_retained",
                "waiting_children",
                "paused",
                "paused_waiting",
                "metrics_completed_total",
                "metrics_failed_total",
                "oldest_eligible_age",
                "workers",
                "queue_statistics",
              ],
              metrics: [
                "queue.waiting",
                "queue.active",
                "queue.delayed",
                "queue.prioritized",
                "queue.failed_retained",
                "queue.completed_retained",
                "queue.waiting_children",
                "queue.paused",
                "queue.paused_waiting",
                "queue.metrics_completed_total",
                "queue.metrics_failed_total",
              ],
            })),
            dependencies: [],
            diagnostics: {
              reasons: ["connected", "probe_timeout", "probe_unavailable"],
              events: [],
              capabilities: ["connectivity"],
              spans: [
                ...defaultDiagnostics.spans,
                "queue.bulk",
                "queue.flow",
                "queue.schedule",
              ],
            },
            expectedCadenceSeconds: 30,
          });
          registered.add(service);
        }
        const credential = f.store.issue({
          role: "ingest",
          owner: "native-test",
          scopes: [f.scope],
          service,
        });
        return {
          ...f.scope,
          service,
          instance,
          endpoint,
          token: credential.token,
          timers: false,
          runtimeMetrics: false,
          sampleRate,
        };
      };
      const source = (service: string, sampleRate = 0) => {
        const client = new MonitorClient(
          sourceOptions(service, "native-1", sampleRate),
        );
        clients.push(client);
        return client;
      };
      const producerMonitor = source("bull-producer"),
        workerMonitor = source("bull-worker"),
        brokerMonitor = source("bull-queue");
      const connection = createNodeRedisClient(raw);
      const identity = (queue: string) => ({
        engine: "bullmq" as const,
        queue,
      });
      const queue = async (name: string) => {
        const handle = new Queue(name, { connection });
        handle.on("error", () => {});
        queues.push(handle);
        await handle.waitUntilReady();
        return handle;
      };
      const worker = async (
        name: string,
        processor: Processor,
        owner: Partial<WorkerOptions> = {},
        client = workerMonitor,
        tracing?: Parameters<typeof bullmqProcessor>[3],
      ) => {
        const handle = new Worker(
          name,
          bullmqProcessor(client, identity(name), processor, tracing),
          { connection, autorun: false, ...owner },
        );
        handle.on("error", () => {});
        workers.push(handle);
        const observation = bullmqWorker(client, handle, identity(name), {
          fromStart: true,
        });
        observers.push(observation);
        await handle.waitUntilReady();
        void handle.run().catch(() => {});
        return { handle, observation };
      };
      const producer = (
        handle: Queue,
        client = producerMonitor,
        options?: Parameters<typeof bullmqProducer>[3],
      ) => bullmqProducer(client, handle, identity(handle.name), options);
      const snapshot = async (handle: Queue, metricsConfigured = false) => {
        const result = await bullmqAdapter(handle, identity(handle.name), {
          metricsConfigured,
        })();
        recordBullSnapshot(brokerMonitor, result);
        return result;
      };
      const flush = async () => {
        for (const client of clients) await client.flush();
      };
      const metrics = (service: string, metric: string, name?: string) =>
        f.store
          .metrics({
            ...f.scope,
            service,
            metric,
            from: Date.now() - 600000,
            to: Date.now() + 1000,
            resolution: 60000,
            limit: 1000,
          })
          .filter((point) => !name || point.labels.queue === name);
      const total = (service: string, metric: string, name?: string) =>
        metrics(service, metric, name).reduce(
          (sum, point) => sum + point.value,
          0,
        );
      const traceSpans = async (service: string, queueName?: string) => {
        const query = new URLSearchParams({ ...f.scope, service }),
          headers = { Authorization: "Bearer " + f.read.token };
        if (queueName) query.set("queue", queueName);
        const response = await fetch(endpoint + "/v1/traces?" + query, {
          headers,
        });
        assert.equal(response.status, 200);
        const list = (await response.json()).data as { id: string }[],
          spans: ReturnType<typeof f.store.traces>["spans"] = [];
        for (const item of list) {
          const detail = await fetch(
            endpoint + "/v1/traces/" + item.id + "?" + query,
            { headers },
          );
          assert.equal(detail.status, 200);
          spans.push(...(await detail.json()).data.spans);
        }
        return spans;
      };
      const info = async (section: string, name: string) => {
        const data = await raw.info(section),
          match = new RegExp("^" + name + ":([0-9]+)\\r?$", "m").exec(data);
        assert.ok(match, "Expected native INFO counter");
        return Number(match[1]);
      };
      const commands = () => info("stats", "total_commands_processed");
      const spawnWorker = async (
        name: string,
        options: {
          monitor?: MonitorOptions;
          peer?: { service: string; key: string };
          hold?: boolean;
          delayMs?: number;
          concurrency?: number;
          performanceCount?: number;
          deterministicSampling?: boolean;
        } = {},
      ) => {
        const childProcess = spawn(
          process.execPath,
          [fileURLToPath(new URL("./bullmq-worker.js", import.meta.url))],
          { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
        );
        const child: Child = {
          process: childProcess,
          messages: [],
          exited: false,
        };
        children.push(child);
        childProcess.on("error", () =>
          child.messages.push({ event: "spawn_failed" }),
        );
        childProcess.on("exit", () => {
          child.exited = true;
        });
        childProcess.on("message", (message: Record<string, unknown>) =>
          child.messages.push(message),
        );
        childProcess.send?.({
          connection: redis.connection,
          queue: name,
          ...options,
        });
        await until(() => {
          if (
            child.exited ||
            child.messages.some((message) =>
              /failed/.test(String(message.event)),
            )
          )
            throw Error("Independent native worker failed");
          return child.messages.some((message) => message.event === "ready");
        });
        return child;
      };
      let orders!: Queue,
        accepted!: Job,
        heldWorker!: Awaited<ReturnType<typeof worker>>,
        processed = 0;
      let release!: () => void;
      const held = new Promise<void>((accept) => {
        release = accept;
      });
      await run(
        "01 actual queue creation with existing authenticated Node Redis adapter",
        async () => {
          orders = await queue("orders");
          assert.equal(orders.name, "orders");
          const observed = await snapshot(orders);
          assert.equal(observed.status, "Healthy");
          await brokerMonitor.flush();
          const response = await fetch(
            `${endpoint}/v1/queues/orders?${new URLSearchParams({ ...f.scope, service: "bull-queue", engine: "bullmq" })}`,
            { headers: { authorization: "Bearer " + f.read.token } },
          );
          assert.equal(response.status, 200);
          const view = (await response.json()).data;
          assert.equal(view.current.measuredAt, observed.observedAt);
          assert.equal(
            view.current.capabilities.find(
              (value: { name: string }) => value.name === "waiting",
            ).value,
            0,
          );
          assert.equal(
            view.current.capabilities.find(
              (value: { name: string }) =>
                value.name === "metrics_completed_total",
            ).state,
            "not_configured",
          );
          assert.equal(
            view.current.capabilities.find(
              (value: { name: string }) => value.name === "workers",
            ).state,
            "unsupported",
          );
        },
      );
      await run(
        "02 native acceptance preserves business data and options",
        async () => {
          const data = Object.freeze({ privatePayload: "NATIVE-OWNER-ONLY" }),
            options = Object.freeze({ attempts: 1 });
          accepted = await producer(orders).add(
            "private-job-family-NATIVE-OWNER-ONLY",
            data,
            options,
          );
          assert.deepEqual(accepted.data, data);
          assert.equal(accepted.opts.attempts, 1);
        },
      );
      await run(
        "03 waiting state is measured without consuming a job",
        async () => {
          assert.equal(await accepted.getState(), "waiting");
          assert.equal(capability(await snapshot(orders), "waiting")?.value, 1);
          assert.equal(await accepted.getState(), "waiting");
        },
      );
      await run(
        "04 actual active event and bounded local observation",
        async () => {
          heldWorker = await worker(
            "orders",
            async (job, token) => {
              assert.deepEqual(job.data, {
                privatePayload: "NATIVE-OWNER-ONLY",
              });
              assert.equal(typeof token, "string");
              processed++;
              await job.updateProgress({
                privateProgress: "NATIVE-OWNER-ONLY",
              });
              await job.updateProgress(50);
              await held;
              return { privateResult: "NATIVE-OWNER-ONLY" };
            },
            { metrics: { maxDataPoints: 10 } },
          );
          await until(() => heldWorker.observation.tracked() === 1);
          assert.equal(await accepted.getState(), "active");
          assert.equal(capability(await snapshot(orders), "active")?.value, 1);
        },
      );
      await run(
        "05 completion, numeric progress and retained counts",
        async () => {
          release();
          await until(async () => (await accepted.getState()) === "completed");
          await until(() => heldWorker.observation.tracked() === 0);
          assert.equal(processed, 1);
          await flush();
          assert.equal(total("bull-worker", "queue.processed", "orders"), 1);
          assert.equal(
            total("bull-worker", "queue.progress_events", "orders"),
            2,
          );
          assert.equal(
            metrics("bull-worker", "queue.last_progress", "orders").at(-1)
              ?.value,
            50,
          );
        },
      );
      let retryQueue!: Queue;
      await run(
        "06 real processing failure is terminal only when native job is finished",
        async () => {
          retryQueue = await queue("retry");
          await worker(
            "retry",
            async (job) => {
              if (job.name === "terminal" || job.attemptsMade === 0)
                throw Error("NATIVE-OWNER-ONLY");
              return true;
            },
            { metrics: { maxDataPoints: 10 } },
          );
          const job = await producer(retryQueue).add("terminal", {
            private: "NATIVE-OWNER-ONLY",
          });
          await until(async () => (await job.getState()) === "failed");
          await flush();
          assert.equal(total("bull-worker", "queue.failed", "retry"), 1);
          assert.equal(total("bull-worker", "queue.terminal", "retry"), 1);
        },
      );
      await run(
        "07 owner configured native retries and backoff retain exact attempt counts",
        async () => {
          const job = await producer(retryQueue).add(
            "retry",
            {},
            { attempts: 2, backoff: { type: "fixed", delay: 180 } },
          );
          await until(async () => (await job.getState()) === "completed");
          assert.equal((await retryQueue.getJob(job.id!))?.attemptsMade, 2);
          await flush();
          assert.equal(total("bull-worker", "queue.failed", "retry"), 2);
          assert.equal(total("bull-worker", "queue.retries", "retry"), 1);
          assert.equal(total("bull-worker", "queue.terminal", "retry"), 1);
          assert.equal(
            metrics("bull-worker", "queue.retry_delay", "retry").reduce(
              (n, p) => n + p.count,
              0,
            ),
            1,
          );
        },
      );
      await run(
        "08 delayed eligibility and execution remain separate",
        async () => {
          const delayed = await queue("delayed"),
            eligible = Date.now() + 450;
          const job = await producer(delayed).add(
            "delayed",
            {},
            { timestamp: eligible - 450, delay: 450 },
          );
          assert.equal(await job.getState(), "delayed");
          assert.equal(
            capability(await snapshot(delayed), "delayed")?.value,
            1,
          );
          let eligibilityReadAt = 0,
            processorEnteredAt = 0;
          await worker(
            "delayed",
            async () => {
              processorEnteredAt = Date.now();
              await pause(80);
              return true;
            },
            {},
            workerMonitor,
            {
              eligibleAt: () => {
                eligibilityReadAt = Date.now();
                return eligible;
              },
            },
          );
          await until(async () => (await job.getState()) === "completed");
          await flush();
          const wait = metrics("bull-worker", "queue.queue_wait", "delayed"),
            execution = metrics(
              "bull-worker",
              "queue.processing_duration",
              "delayed",
            );
          assert.equal(
            wait.reduce((n, p) => n + p.count, 0),
            1,
          );
          assert.ok(execution.reduce((n, p) => n + p.sum, 0) >= 70);
          // Native scheduling can be late on a loaded host. Compare against the
          // real wrapper/owner clocks, instead of assuming delay < schedule length.
          const measuredWait = wait.reduce((n, p) => n + p.sum, 0);
          assert.ok(eligibilityReadAt >= eligible);
          assert.ok(measuredWait >= eligibilityReadAt - eligible);
          assert.ok(measuredWait <= processorEnteredAt - eligible);
        },
      );
      await run(
        "09 actual queue pause/resume exposes paused backlog distinctly",
        async () => {
          const paused = await queue("pause");
          await paused.pause();
          const job = await producer(paused).add("pause", {}),
            view = await snapshot(paused);
          assert.equal(capability(view, "paused")?.value, 1);
          assert.equal(capability(view, "paused_waiting")?.value, 1);
          assert.equal(capability(view, "waiting")?.value, 1);
          const owner = await worker("pause", async () => true);
          await pause(100);
          assert.equal(owner.observation.tracked(), 0);
          await paused.resume();
          await until(async () => (await job.getState()) === "completed");
        },
      );
      await run(
        "10 owner worker stop/restart retains jobs and observer removes only its listeners",
        async () => {
          const handle = await queue("restart"),
            first = await worker("restart", async () => true);
          await first.handle.close();
          const listeners = () =>
              new Map(
                first.handle
                  .eventNames()
                  .map((event) => [event, first.handle.listeners(event)]),
              ),
            before = listeners(),
            observer = bullmqWorker(
              workerMonitor,
              first.handle,
              identity("restart"),
            );
          assert.notDeepEqual(listeners(), before);
          assert.ok(before.get("error")?.length);
          assert.deepEqual(
            first.handle.listeners("error"),
            before.get("error"),
            "The observer never counts as an error handler",
          );
          observer.dispose();
          assert.deepEqual(listeners(), before);
          first.observation.dispose();
          assert.deepEqual(
            first.handle.listeners("error"),
            before.get("error"),
          );
          assert.equal(first.handle.listenerCount(errorMonitor), 0);
          const job = await producer(handle).add("restart", {});
          assert.equal(await job.getState(), "waiting");
          await worker("restart", async () => true);
          await until(async () => (await job.getState()) === "completed");
        },
      );
      await run(
        "11 actual Redis shutdown and durable restart recover business processing",
        async () => {
          const handle = await queue("restart");
          await handle.pause();
          const job = await producer(handle).add("durable", {});
          await redis.stop();
          redisStopped = true;
          await until(() => !raw.isReady);
          assert.equal(
            (
              await bullmqAdapter(handle, identity("restart"), {
                timeoutMs: 100,
              })()
            ).status,
            "Unknown",
          );
          await redis.start();
          redisStopped = false;
          await until(() => raw.isReady);
          await handle.resume();
          await until(async () => (await job.getState()) === "completed");
        },
      );
      await run(
        "12 killed independent worker produces native stall and reclaim",
        async () => {
          const handle = await queue("stalled"),
            crashed = await spawnWorker("stalled", { hold: true });
          const job = await producer(handle).add("crash", {});
          await until(() =>
            crashed.messages.some((message) => message.event === "active"),
          );
          assert.equal(await job.getState(), "active");
          crashed.process.kill();
          await until(() => crashed.exited);
          let recovered = 0,
            stalls = 0;
          const rescue = await worker(
            "stalled",
            async () => {
              recovered++;
              return true;
            },
            { lockDuration: 750, stalledInterval: 250 },
          );
          rescue.handle.on("stalled", () => {
            stalls++;
          });
          await until(async () => (await job.getState()) === "completed");
          assert.equal(recovered, 1);
          assert.ok(stalls >= 1);
          await flush();
          assert.equal(
            total("bull-worker", "queue.stalled", "stalled"),
            stalls,
          );
        },
      );
      await run(
        "13 two actual worker processes consume concurrently without duplicate claims",
        async () => {
          const handle = await queue("parallel");
          await handle.pause();
          const first = await spawnWorker("parallel", {
              monitor: sourceOptions("parallel-worker", "process-1"),
              delayMs: 80,
            }),
            second = await spawnWorker("parallel", {
              monitor: sourceOptions("parallel-worker", "process-2"),
              delayMs: 80,
            });
          assert.notEqual(first.process.pid, second.process.pid);
          await handle.addBulk(
            Array.from({ length: 12 }, () => ({ name: "parallel", data: {} })),
          );
          await handle.resume();
          await until(
            () =>
              [first, second].reduce(
                (n, child) =>
                  n +
                  child.messages.filter((m) => m.event === "completed").length,
                0,
              ) === 12,
          );
          assert.ok(first.messages.some((m) => m.event === "completed"));
          assert.ok(second.messages.some((m) => m.event === "completed"));
          await closeChild(first);
          await closeChild(second);
          assert.equal(
            total("parallel-worker", "queue.processed", "parallel"),
            12,
          );
        },
      );
      await run(
        "14 fixed scalar counts match real retained native states",
        async () => {
          const view = await snapshot(retryQueue);
          assert.equal(capability(view, "failed_retained")?.value, 1);
          assert.equal(capability(view, "completed_retained")?.value, 1);
          assert.equal(
            capability(view, "oldest_eligible_age")?.state,
            "unsupported",
          );
          assert.equal(capability(view, "workers")?.state, "unsupported");
        },
      );
      await run(
        "15 optional owner enabled built-in metrics read lifetime gauges",
        async () => {
          const view = await snapshot(retryQueue, true);
          assert.equal(capability(view, "metrics_completed_total")?.value, 1);
          assert.equal(capability(view, "metrics_failed_total")?.value, 1);
          assert.equal(
            capability(await snapshot(orders), "metrics_completed_total")
              ?.state,
            "not_configured",
          );
        },
      );
      await run(
        "16 QueueEvents is unnecessary and passive monitoring adds no Redis connection",
        async () => {
          for (const handle of workers) await handle.close();
          for (const observation of observers) observation.dispose();
          const owner = new Worker("locks", async () => true, {
            connection,
            autorun: false,
          });
          workers.push(owner);
          owner.on("error", () => {});
          await owner.waitUntilReady();
          await pause(100);
          const before = await info("clients", "connected_clients");
          const observation = bullmqWorker(
            workerMonitor,
            owner,
            identity("locks"),
            { fromStart: true },
          );
          observers.push(observation);
          assert.equal(await info("clients", "connected_clients"), before);
          commandCost.passiveExtraConnections = 0;
          await owner.close();
          observation.dispose();
        },
      );
      await run(
        "17 optional QueueEvents deliberately omitted with zero automatic event-stream readers",
        async () => {
          assert.equal(
            /^cmdstat_xread:/m.test(await raw.info("commandstats")),
            false,
          );
          commandCost.queueEventsConnections = 0;
          commandCost.queueEventsReadCommands = 0;
        },
      );
      const traceProducer = source("trace-producer", 0.1),
        traceWorker = source("trace-worker", 0.1),
        key = randomBytes(32).toString("hex");
      traceProducer.heartbeat("Healthy", "connected");
      traceWorker.heartbeat("Healthy", "connected");
      await traceProducer.flush();
      await traceWorker.flush();
      const outgoing = new MessageTraceTrust(traceProducer.options, {
        destinations: [
          "trace",
          "bulk",
          "flow-parent",
          "flow-child",
          "scheduler",
        ].map((name) => ({ ...identity(name), service: "trace-worker", key })),
      });
      const incoming = new MessageTraceTrust(traceWorker.options, {
        peers: ["trace", "bulk", "flow-parent", "flow-child", "scheduler"].map(
          (name) => ({ ...identity(name), service: "trace-producer", key }),
        ),
      });
      let traceQueue!: Queue;
      await run(
        "18 real HTTP producer and independent process worker have verified links and fresh roots",
        async () => {
          const random = context.mock.method(Math, "random", () => 0);
          traceQueue = await queue("trace");
          const child = await spawnWorker("trace", {
            monitor: sourceOptions("trace-worker", "process-trace", 0.1),
            peer: { service: "trace-producer", key },
            deterministicSampling: true,
          });
          const publisher = producer(traceQueue, traceProducer, {
            trust: outgoing,
            messageMetadata: true,
            destinationService: "trace-worker",
          });
          const handler = traceProducer.request("/native-queue", async () => {
            await publisher.add("reviewed", { private: "NATIVE-OWNER-ONLY" });
            return new Response("accepted", { status: 202 });
          });
          const server = createServer((request, response) => {
            void handler(
              new Request("http://127.0.0.1/native-queue", {
                method: request.method,
              }),
            )
              .then(async (result) => {
                response.writeHead(result.status);
                response.end(await result.text());
              })
              .catch(() => {
                response.writeHead(500);
                response.end();
              });
          });
          await new Promise<void>((accept) =>
            server.listen(0, "127.0.0.1", accept),
          );
          try {
            const response = await fetch(
              "http://127.0.0.1:" +
                (server.address() as { port: number }).port +
                "/native-queue",
            );
            assert.equal(response.status, 202);
            await response.body?.cancel();
            await until(() =>
              child.messages.some((m) => m.event === "completed"),
            );
            await closeChild(child);
            await flush();
            const spans = await traceSpans("trace-producer"),
              publish = spans.find((span) => span.name.startsWith("publish "));
            assert.ok(publish);
            assert.ok(
              spans.some(
                (span) =>
                  span.kind === "server" && span.trace === publish.trace,
              ),
            );
            const processSpan = (
              await traceSpans("trace-worker", "trace")
            ).find(
              (span) => span.kind === "worker" && span.link === publish.trace,
            );
            assert.ok(
              processSpan,
              "Independent receiver must verify and retain sampled provenance",
            );
            assert.notEqual(processSpan.trace, publish.trace);
            assert.equal(processSpan.parent, null);
            assert.equal(processSpan.boundary, "internal");
            assert.equal(processSpan.captureReason, "sampled");
            assert.equal(processSpan.job?.attempt, 1);
            assert.deepEqual(processSpan.producerLink, {
              traceId: publish.trace,
              spanId: publish.id,
              service: "trace-producer",
              evidence: "source_reported",
              retained: true,
            });
          } finally {
            random.mock.restore();
            await new Promise<void>((accept) => server.close(() => accept()));
          }
        },
      );
      await run(
        "19 native jobs with unsigned, malformed, expired and other-queue metadata start unlinked roots",
        async () => {
          const random = context.mock.method(Math, "random", () => 0);
          try {
            const old = context.mock.method(Date, "now", () =>
              Math.floor(
                globalThis.performance.timeOrigin +
                  globalThis.performance.now() -
                  4000000,
              ),
            );
            let expired: string;
            try {
              expired =
                "health-monitor-message-v1:" +
                JSON.stringify(
                  outgoing.sign(
                    identity("trace"),
                    "trace-worker",
                    "00-" + "1".repeat(32) + "-" + "2".repeat(16) + "-01",
                  ),
                );
            } finally {
              old.mock.restore();
            }
            const wrong = await traceProducer.span(
              "queue.schedule",
              "client",
              async () =>
                bullmqMessageMetadata(
                  outgoing,
                  identity("bulk"),
                  "trace-worker",
                ),
            );
            const parent =
              "00-" + "3".repeat(32) + "-" + "4".repeat(16) + "-01";
            const unsigned = outgoing.sign(
              identity("trace"),
              "trace-worker",
              parent,
            )!;
            const tampered = {
              ...unsigned,
              "x-monitor-message-proof":
                unsigned["x-monitor-message-proof"].slice(0, -2) + "AA",
            };
            const foreign = new MessageTraceTrust(
              { ...traceProducer.options, app: "foreign" },
              {
                destinations: [
                  { ...identity("trace"), service: "trace-worker", key },
                ],
              },
            ).sign(identity("trace"), "trace-worker", parent);
            const invalid = [
                undefined,
                "health-monitor-message-v1:{broken",
                expired,
                wrong?.metadata,
                "health-monitor-message-v1:" +
                  JSON.stringify({ traceparent: parent }),
                "health-monitor-message-v1:" + JSON.stringify(tampered),
                "health-monitor-message-v1:" + JSON.stringify(foreign),
              ],
              before = (await traceSpans("trace-worker", "trace")).length;
            const jobs: Job[] = [];
            for (const metadata of invalid)
              jobs.push(
                await traceQueue.add(
                  "untrusted",
                  {},
                  metadata ? { telemetry: { metadata } } : {},
                ),
              );
            await worker("trace", async () => true, {}, traceWorker, {
              trust: incoming,
            });
            await until(async () =>
              (await Promise.all(jobs.map((job) => job.getState()))).every(
                (state) => state === "completed",
              ),
            );
            await flush();
            const added = (await traceSpans("trace-worker", "trace")).filter(
              (span) => span.name.startsWith("process ") && span.link === null,
            );
            assert.ok(added.length >= invalid.length);
            assert.ok(
              added.every(
                (span) => span.boundary === "public" && span.parent === null,
              ),
            );
            assert.ok(
              (await traceSpans("trace-worker", "trace")).length >=
                before + invalid.length,
            );
          } finally {
            random.mock.restore();
          }
        },
      );
      await run(
        "20 unavailable eligibility is not fabricated from retry or flow creation timestamps",
        async () => {
          await flush();
          assert.equal(
            metrics("bull-worker", "queue.queue_wait", "retry").length,
            0,
          );
          assert.equal(
            metrics("bull-worker", "queue.queue_wait", "orders").length,
            0,
          );
          assert.equal(
            capability(await snapshot(traceQueue), "oldest_eligible_age")
              ?.state,
            "unsupported",
          );
        },
      );
      await run(
        "21 SQLite evidence contains no payload, raw job name, return value, failure body or credentials",
        async () => {
          await flush();
          const evidence = JSON.stringify({
            metrics: f.store.all("SELECT * FROM rollups"),
            spans: f.store.all("SELECT * FROM spans"),
          });
          assert.equal(evidence.includes("NATIVE-OWNER-ONLY"), false);
          assert.equal(evidence.includes(key), false);
          assert.equal(evidence.includes(redis.connection.password), false);
          assert.equal(evidence.includes("x-monitor-message-proof"), false);
        },
      );
      await run(
        "22 unreachable collector preserves successful native business processing and finite buffers",
        async () => {
          const offline = new MonitorClient({
            ...sourceOptions("offline-worker"),
            endpoint: "http://127.0.0.1:1",
            timeoutMs: 100,
          });
          clients.push(offline);
          const handle = await queue("offline");
          await worker("offline", async () => true, {}, offline);
          const jobs = await handle.addBulk(
            Array.from({ length: 20 }, () => ({ name: "offline", data: {} })),
          );
          await until(async () =>
            (await Promise.all(jobs.map((job) => job.getState()))).every(
              (state) => state === "completed",
            ),
          );
          await offline.flush();
          assert.ok(offline.stats().flushFailures >= 1);
          assert.ok(offline.stats().pending <= 12);
          assert.ok(offline.stats().series <= 200);
        },
      );
      await run(
        "23 monitoring leaves native concurrency, claim token and lease ownership intact",
        async () => {
          const handle = await queue("locks");
          let live = 0,
            maximum = 0;
          const owner = await worker(
            "locks",
            async (job, token) => {
              live++;
              maximum = Math.max(maximum, live);
              try {
                const lock = "bull:locks:" + job.id + ":lock";
                assert.equal(await raw.get(lock), token);
                assert.equal((await snapshot(handle)).status, "Healthy");
                assert.equal(await raw.get(lock), token);
                await pause(40);
                return true;
              } finally {
                live--;
              }
            },
            { concurrency: 2, lockDuration: 30000 },
          );
          const jobs = await handle.addBulk(
            Array.from({ length: 6 }, () => ({ name: "lock", data: {} })),
          );
          await until(async () =>
            (await Promise.all(jobs.map((job) => job.getState()))).every(
              (state) => state === "completed",
            ),
          );
          assert.equal(maximum, 2);
          assert.equal(owner.handle.concurrency, 2);
        },
      );
      await run(
        "24 actual command and connection costs are measured with no background workers",
        async () => {
          for (const handle of workers) await handle.close();
          for (const observation of observers) observation.dispose();
          await pause(100);
          const before = await commands(),
            beforeConnections = await info("clients", "connected_clients");
          await snapshot(retryQueue);
          commandCost.defaultProbeRedisCommandsIncludingLua =
            (await commands()) - before - 2;
          assert.equal(
            await info("clients", "connected_clients"),
            beforeConnections,
          );
          const metricsBefore = await commands();
          await snapshot(retryQueue, true);
          commandCost.configuredMetricsProbeRedisCommandsIncludingLua =
            (await commands()) - metricsBefore - 1;
          assert.ok(commandCost.defaultProbeRedisCommandsIncludingLua > 0);
          assert.ok(
            commandCost.configuredMetricsProbeRedisCommandsIncludingLua >
              commandCost.defaultProbeRedisCommandsIncludingLua,
          );
          commandCost.probeExtraConnections = 0;
          const idle = new Worker("locks", async () => true, {
            connection,
            autorun: false,
          });
          idle.on("error", () => {});
          workers.push(idle);
          await idle.waitUntilReady();
          await pause(100);
          const passiveBefore = await commands();
          const observation = bullmqWorker(
            workerMonitor,
            idle,
            identity("locks"),
          );
          observation.dispose();
          commandCost.passiveExtraCommands =
            (await commands()) - passiveBefore - 1;
          assert.equal(commandCost.passiveExtraCommands, 0);
          await idle.close();
        },
      );
      await run(
        "25 fresh-process before/after worker throughput, CPU and RSS with matched owner policy",
        async () => {
          const handle = await queue("perf"),
            count = 500;
          for (const mode of [
            "disabled",
            "instrumented",
            "instrumented",
            "disabled",
          ]) {
            await handle.pause();
            await handle.addBulk(
              Array.from({ length: count }, () => ({
                name: "perf",
                data: {},
                opts: { removeOnComplete: true },
              })),
            );
            const monitorOptions =
              mode === "instrumented"
                ? sourceOptions(
                    "performance-worker",
                    "run-" + performance.length,
                  )
                : undefined;
            const child = await spawnWorker("perf", {
              monitor: monitorOptions,
              concurrency: 8,
              performanceCount: count,
            });
            await handle.resume();
            await until(
              () => child.messages.some((m) => m.event === "performance"),
              30000,
            );
            const measured = child.messages.find(
              (m) => m.event === "performance",
            )!;
            assert.equal(measured.processed, count);
            performance.push({
              mode,
              processed: count,
              durationMs: Number(measured.durationMs),
              cpuMs: Number(measured.cpuMs),
              rssStartBytes: Number(measured.rssStartBytes),
              rssEndBytes: Number(measured.rssEndBytes),
              jobsPerSecond: (count * 1000) / Number(measured.durationMs),
            });
            await closeChild(child);
          }
          assert.equal(performance.length, 4);
        },
      );
      await run(
        "26 owner bulk metadata helper links real bulk jobs without altering data",
        async () => {
          const random = context.mock.method(Math, "random", () => 0);
          try {
            const handle = await queue("bulk");
            const jobs = await traceProducer.span(
              "queue.bulk",
              "client",
              async () => {
                const telemetry = bullmqMessageMetadata(
                  outgoing,
                  identity("bulk"),
                  "trace-worker",
                );
                return handle.addBulk(
                  [1, 2].map((value) => ({
                    name: "bulk",
                    data: { value },
                    opts: { telemetry },
                  })),
                );
              },
            );
            await worker(
              "bulk",
              async (job) => {
                assert.ok([1, 2].includes(job.data.value));
                return true;
              },
              {},
              traceWorker,
              { trust: incoming },
            );
            await until(async () =>
              (await Promise.all(jobs.map((job) => job.getState()))).every(
                (state) => state === "completed",
              ),
            );
            await flush();
            const root = (await traceSpans("trace-producer")).find(
              (span) => span.name === "queue.bulk",
            );
            assert.ok(root);
            assert.equal(
              (await traceSpans("trace-worker")).filter(
                (span) => span.link === root.trace,
              ).length,
              2,
            );
          } finally {
            random.mock.restore();
          }
        },
      );
      await run(
        "27 real flows retain waiting-children dependency semantics and verified provenance",
        async () => {
          const random = context.mock.method(Math, "random", () => 0),
            flow = new FlowProducer({ connection });
          flow.on("error", () => {});
          try {
            const parent = await queue("flow-parent");
            await queue("flow-child");
            const tree = await traceProducer.span(
              "queue.flow",
              "client",
              async () =>
                flow.add({
                  name: "parent",
                  queueName: "flow-parent",
                  data: { private: "NATIVE-OWNER-ONLY" },
                  opts: {
                    telemetry: bullmqMessageMetadata(
                      outgoing,
                      identity("flow-parent"),
                      "trace-worker",
                    ),
                  },
                  children: [
                    {
                      name: "child",
                      queueName: "flow-child",
                      data: {},
                      opts: {
                        telemetry: bullmqMessageMetadata(
                          outgoing,
                          identity("flow-child"),
                          "trace-worker",
                        ),
                      },
                    },
                  ],
                }),
            );
            assert.equal(await tree.job.getState(), "waiting-children");
            assert.equal(
              capability(await snapshot(parent), "waiting_children")?.value,
              1,
            );
            let childDone = false;
            await worker(
              "flow-parent",
              async () => {
                assert.equal(childDone, true);
                return true;
              },
              {},
              traceWorker,
              { trust: incoming },
            );
            await worker(
              "flow-child",
              async () => {
                childDone = true;
                return true;
              },
              {},
              traceWorker,
              { trust: incoming },
            );
            await until(
              async () => (await tree.job.getState()) === "completed",
            );
            await flush();
            const root = (await traceSpans("trace-producer")).find(
              (span) => span.name === "queue.flow",
            );
            assert.ok(root);
            assert.equal(
              (await traceSpans("trace-worker")).filter(
                (span) => span.link === root.trace,
              ).length,
              2,
            );
          } finally {
            random.mock.restore();
            await flow.close();
          }
        },
      );
      await run(
        "28 native v6 Job Scheduler preserves owner schedule and template metadata",
        async () => {
          const random = context.mock.method(Math, "random", () => 0);
          try {
            const handle = await queue("scheduler");
            let completed = 0;
            const job = await traceProducer.span(
              "queue.schedule",
              "client",
              async () =>
                handle.upsertJobScheduler(
                  "safe-scheduler",
                  { every: 250, limit: 2 },
                  {
                    name: "scheduled",
                    data: { private: "NATIVE-OWNER-ONLY" },
                    opts: {
                      telemetry: bullmqMessageMetadata(
                        outgoing,
                        identity("scheduler"),
                        "trace-worker",
                      ),
                    },
                  },
                ),
            );
            await worker(
              "scheduler",
              async (actual) => {
                assert.equal(actual.data.private, "NATIVE-OWNER-ONLY");
                completed++;
                return true;
              },
              {},
              traceWorker,
              { trust: incoming },
            );
            await until(() => completed === 2);
            await until(async () => (await job.getState()) === "completed");
            await handle.removeJobScheduler("safe-scheduler");
            await flush();
            const root = (await traceSpans("trace-producer")).find(
              (span) =>
                span.name === "queue.schedule" &&
                span.trace === producerTrace(job),
            );
            assert.ok(root);
            assert.ok(
              (await traceSpans("trace-worker")).filter(
                (span) => span.link === root.trace,
              ).length >= 2,
            );
          } finally {
            random.mock.restore();
          }
        },
      );
      await run(
        "29 signed configured retry generates fresh worker roots linked to one producer",
        async () => {
          const random = context.mock.method(Math, "random", () => 0);
          try {
            for (const owner of workers.filter(
              (value) => value.name === "trace",
            ))
              await owner.close();
            const job = await producer(traceQueue, traceProducer, {
              trust: outgoing,
              messageMetadata: true,
              destinationService: "trace-worker",
            }).add(
              "signed-retry",
              {},
              { attempts: 2, backoff: { type: "fixed", delay: 100 } },
            );
            await worker(
              "trace",
              async (actual) => {
                if (!actual.attemptsMade) throw Error("NATIVE-OWNER-ONLY");
                return true;
              },
              {},
              traceWorker,
              { trust: incoming },
            );
            await until(async () => (await job.getState()) === "completed");
            await flush();
            const publish = (await traceSpans("trace-producer")).find(
              (span) =>
                span.name.startsWith("publish ") &&
                span.trace === producerTrace(job),
            );
            assert.ok(publish);
            const attempts = (await traceSpans("trace-worker", "trace")).filter(
              (span) => span.link === publish.trace,
            );
            assert.equal(attempts.length, 2);
            assert.deepEqual(
              attempts.map((span) => span.job?.attempt).sort(),
              [1, 2],
            );
            assert.ok(
              attempts.every(
                (span) =>
                  span.producerLink?.spanId === publish.id &&
                  span.producerLink.retained,
              ),
            );
            assert.notEqual(attempts[0].trace, attempts[1].trace);
            assert.ok(
              attempts.every(
                (span) => span.parent === null && span.boundary === "internal",
              ),
            );
          } finally {
            random.mock.restore();
          }
        },
      );
      await run(
        "30 native Redis ACL denial reports Unknown and cannot invent healthy counts",
        async () => {
          await raw.sendCommand([
            "ACL",
            "SETUSER",
            "monitor-denied",
            "on",
            ">" + redis.connection.password,
            "~bull:denied:*",
            "+ping",
            "+info",
            "+client|setname",
          ]);
          const { createClient } = await import("redis");
          const restricted = createClient({
            username: "monitor-denied",
            password: redis.connection.password,
            socket: {
              host: "127.0.0.1",
              port: redis.port,
              reconnectStrategy: false,
            },
            disableOfflineQueue: true,
          });
          restricted.on("error", () => {});
          await restricted.connect();
          const handle = new Queue("denied", {
            connection: createNodeRedisClient(restricted),
          });
          handle.on("error", () => {});
          try {
            const view = await bullmqAdapter(handle, identity("denied"), {
              timeoutMs: 500,
            })();
            assert.equal(view.status, "Unknown");
            assert.equal(capability(view, "waiting"), undefined);
          } finally {
            await handle.close();
            if (restricted.isOpen) restricted.destroy();
          }
        },
      );
      await run(
        "31 signed delayed native execution retains provenance and genuine eligibility",
        async () => {
          const random = context.mock.method(Math, "random", () => 0);
          try {
            for (const owner of workers.filter(
              (value) => value.name === "trace",
            ))
              await owner.close();
            const eligible = Date.now() + 300;
            const job = await producer(traceQueue, traceProducer, {
              trust: outgoing,
              messageMetadata: true,
              destinationService: "trace-worker",
            }).add(
              "signed-delayed",
              {},
              { timestamp: eligible - 300, delay: 300 },
            );
            assert.equal(await job.getState(), "delayed");
            await worker(
              "trace",
              async () => {
                await pause(25);
                return true;
              },
              {},
              traceWorker,
              { trust: incoming, eligibleAt: () => eligible },
            );
            await until(async () => (await job.getState()) === "completed");
            await flush();
            const execution = (await traceSpans("trace-worker", "trace")).find(
              (span) => span.link === producerTrace(job),
            );
            assert.ok(execution);
            assert.equal(execution.parent, null);
            assert.equal(execution.boundary, "internal");
            assert.ok(execution.duration >= 20);
            assert.equal(
              metrics("trace-worker", "queue.queue_wait", "trace").reduce(
                (n, p) => n + p.count,
                0,
              ),
              1,
            );
            const evidence = JSON.stringify(f.store.all("SELECT * FROM spans"));
            assert.equal(evidence.includes("NATIVE-OWNER-ONLY"), false);
            assert.equal(evidence.includes(key), false);
          } finally {
            random.mock.restore();
          }
        },
      );
    } finally {
      const report = {
        schema: 1,
        completedAt: new Date().toISOString(),
        versions: {
          node: process.version,
          bullmq: "6.3.12",
          redis: "8.0.5",
          nodeRedis: "6.3.0",
        },
        passed: false,
        cleanupPassed: false,
        cases: history,
        uiWork: false,
        nativeWorkerProcesses: true,
        queueEventsUsed: false,
        performanceAcceptance: false,
        performance,
        commandCost,
        limitations: [
          "Short local worker measurements are not the sustained mixed-workload performance gate.",
          "Redis command counts include nested Lua commands; getter count and wire commands are different measures.",
          "Queue wait requires genuine owner supplied eligibility; unsupported observations remain unsupported.",
          "Worker cost samples begin at ready/run and end at completion; RSS endpoints are not a continuous peak measure.",
        ],
      };
      writeFileSync(
        join(redis.directory, "qualification.json"),
        JSON.stringify(report, null, 2) + "\n",
      );
      let cleanupPassed = true;
      const cleanup = async (work: () => Promise<unknown> | unknown) => {
        try {
          await work();
        } catch {
          cleanupPassed = false;
        }
      };
      if (redisStopped) {
        await cleanup(() => redis.start());
        redisStopped = false;
      }
      for (const child of children)
        if (!child.exited) {
          try {
            await closeChild(child);
          } catch {
            cleanupPassed = false;
            if (!child.exited) {
              child.process.kill();
              await cleanup(() => until(() => child.exited, 5000));
            }
          }
        }
      for (const observation of observers) observation.dispose();
      for (const handle of workers)
        if (!handle.closing) await cleanup(() => handle.close(true));
      for (const handle of queues) await cleanup(() => handle.close());
      if (raw.isOpen) raw.destroy();
      for (const client of clients) await cleanup(() => client.shutdown());
      await cleanup(() => monitor.close());
      await cleanup(() => f.destroy());
      await cleanup(() => redis.close());
      report.cleanupPassed = cleanupPassed;
      report.passed =
        cleanupPassed &&
        history.length === 31 &&
        history.every((row) => row.passed);
      report.completedAt = new Date().toISOString();
      // Redis close has reclaimed its exact owned directory. Emit the final
      // cleanup verdict to the outer qualification owner's private log instead
      // of recreating, or writing into, an allocation that no longer exists.
      console.log(
        JSON.stringify({
          nativeBullQualification: true,
          passed: report.passed,
          cleanupPassed: report.cleanupPassed,
          cases: history.length,
          versions: report.versions,
          performance: report.performance,
          commandCost: report.commandCost,
        }),
      );
      assert.equal(
        cleanupPassed,
        true,
        "Disposable native resources must close successfully",
      );
    }
  },
);
