import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fixtureDirectory } from "../tests/owned-directory.ts";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const allocation = fixtureDirectory("monitor-sdk-package-");
const { directory } = allocation;
const consumer = join(directory, "consumer");
let verification;
try {
  mkdirSync(consumer, { recursive: true });
  // Prefer the npm that launched this script; otherwise npm ships beside the
  // Node binary: <prefix>/lib/node_modules/npm.
  const npm =
    process.env.npm_execpath ||
    join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  const compiler = join(root, "node_modules/typescript/bin/tsc");
  const run = (args, cwd) => {
    const result = spawnSync(process.execPath, args, {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 1048576,
    });
    if (result.error || result.status !== 0)
      throw Error(
        result.stderr || result.stdout || "SDK package verification failed",
      );
    return result.stdout;
  };
  run([compiler, "-p", "tsconfig.json"], join(root, "sdk"));
  const packed = JSON.parse(
    run(
      [npm, "pack", "--json", "--pack-destination", directory],
      join(root, "sdk"),
    ),
  )[0];
  // What npm needs to publish it, and nothing in the archive but this source:
  // sdk/dist keeps the output of files that were since renamed or removed.
  const published = JSON.parse(
    readFileSync(join(root, "sdk/package.json"), "utf8"),
  );
  if (
    published.private ||
    published.license !== "Apache-2.0" ||
    published.publishConfig?.access !== "public" ||
    !published.repository?.url ||
    published.repository.directory !== "sdk" ||
    !published.description
  )
    throw Error("sdk/package.json is not ready to publish");
  const files = packed.files.map((file) => file.path);
  const expected = [
    "LICENSE",
    "README.md",
    "package.json",
    ...readdirSync(join(root, "sdk"))
      .filter((name) => name.endsWith(".ts"))
      .flatMap((name) =>
        [".js", ".d.ts"].map((ext) => `dist/${name.slice(0, -3)}${ext}`),
      ),
  ];
  const extra = files.filter((file) => !expected.includes(file)),
    missing = expected.filter((file) => !files.includes(file));
  if (extra.length || missing.length)
    throw Error(
      `SDK archive: unexpected ${extra.join(", ") || "none"}, missing ${missing.join(", ") || "none"}; remove sdk/dist and build again`,
    );
  for (const entry of Object.values(published.exports).flatMap((value) =>
    typeof value === "string" ? value : Object.values(value),
  ))
    if (!files.includes(entry.slice(2)))
      throw Error(`SDK archive lacks its export ${entry}`);
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  run(
    [
      npm,
      "install",
      "--offline",
      "--ignore-scripts",
      "--package-lock=false",
      "--no-audit",
      "--no-fund",
      "--cache",
      join(directory, "npm-cache"),
      join(directory, packed.filename),
    ],
    consumer,
  );
  const source = `import { MonitorClient, TraceTrust, type MetricName, type OperationCompletion } from "@pulserill/sdk";
import { EventEmitter } from "node:events";
import { mysqlAdapter } from "@pulserill/sdk/adapters";
import { catalog } from "@pulserill/sdk/metrics";
import { parseTraceparent } from "@pulserill/sdk/trace";
import { TraceTrust as OptionalTrust } from "@pulserill/sdk/trust";
import { compileCustomDefinition, bucketProfiles } from "@pulserill/sdk/custom";
import { MessageTraceTrust } from "@pulserill/sdk/message-trace";
import { queueLabels } from "@pulserill/sdk/queues";
import { jobRunner } from "@pulserill/sdk/jobs";
import { rabbitmqPublisher, rabbitmqConsumer, rabbitmqAdapter, type RabbitProbeTransport } from "@pulserill/sdk/rabbitmq";
import { bullmqProducer, bullmqProcessor, bullmqWorker, bullmqAdapter, bullmqMessageMetadata } from "@pulserill/sdk/bullmq";
const metric: MetricName = "http.requests";
// @ts-expect-error Built-ins remain closed and typed.
const invalid: MetricName = "anything.arbitrary";
const definition = compileCustomDefinition({ app:"detached", environment:"test", service:"api", name:"custom.checked.events", kind:"counter", unit:"count", description:"Reviewed detached package counter", labels:{}, updateBehavior:"interval_delta", signed:false, maxSeries:1, maxSamplesPerMinute:10, expectedCadenceSeconds:15, enabled:true, revision:1 });
const client = new MonitorClient({ app:"detached", environment:"test", service:"api", instance:"node-1", endpoint:"http://127.0.0.1:1", token:"hm_" + "a".repeat(24) + "." + "b".repeat(43), timers:false, customDefinitions:[definition], transport:async()=>new Response("{}") });
client.bindCustom(definition.name)(1);
const complete: OperationCompletion = client.beginOperation("db.query", "db");
complete("success");
// @ts-expect-error Leaf completion uses explicit success/failure outcomes.
if (false) complete("anything");
client.updateCredential("hm_" + "c".repeat(24) + "." + "d".repeat(43));
// @ts-expect-error Custom names require their namespace.
if (false) client.bindCustom("anything.arbitrary");
void metric; void invalid;
const rabbitTransport: RabbitProbeTransport = fetch;
void rabbitTransport;
if (!catalog || !mysqlAdapter || !parseTraceparent || TraceTrust !== OptionalTrust || !bucketProfiles || !MessageTraceTrust || !rabbitmqAdapter) throw Error("Broken SDK exports");
const queue = { engine:"rabbitmq" as const, queue:"orders", vhost:"production" };
if (queueLabels(queue).queue !== "orders") throw Error("Broken queue export");
const content = Buffer.from("owner-only"), publishOptions = Object.freeze({ persistent:true });
class OwnerChannel extends EventEmitter {
  publish(_exchange:string, _route:string, original:Buffer, options?:{ persistent?:boolean; headers?:Record<string,unknown> }, callback?:(error:Error|null)=>void):boolean {
    // Sampled publishes carry W3C headers on a copy of the owner's options; the owner's own object stays untouched.
    if (original !== content || options?.persistent !== true || typeof options?.headers?.traceparent !== "string" || Object.hasOwn(publishOptions, "headers")) throw Error("Owner arguments changed");
    callback?.(null); return false;
  }
  sendToQueue(route:string, original:Buffer, options?:{ persistent?:boolean; headers?:Record<string,unknown> }, callback?:(error:Error|null)=>void):boolean {
    return this.publish("",route,original,options,callback);
  }
}
const publisher = rabbitmqPublisher(client, new OwnerChannel(), queue, { confirms:true });
let confirmed = false;
if (publisher.sendToQueue("orders",content,publishOptions,(error)=>{ if(error) throw error; confirmed=true; }) !== false || !confirmed) throw Error("Broken publisher signature or return");
publisher.dispose();
const consumer = rabbitmqConsumer(client,queue,async (message)=>message?.fields.deliveryTag);
if (await consumer({ fields:{ deliveryTag:7, redelivered:false }, properties:{} }) !== 7) throw Error("Broken consumer export");
const bullIdentity = { engine:"bullmq" as const, queue:"orders" };
const bullOwnerResult = {}, bullOwnerOptions = Object.freeze({ delay:5 });
const bullOwner = { async add(_name:string, original:Buffer, options?:{delay?:number;telemetry?:{metadata?:string}}) {
  if (original !== content || options?.delay !== 5 || typeof options?.telemetry?.metadata !== "string" || Object.hasOwn(bullOwnerOptions, "telemetry")) throw Error("Bull owner arguments changed"); return bullOwnerResult;
} };
const bullProducer = bullmqProducer(client,bullOwner,bullIdentity);
if (await bullProducer.add("orders",content,bullOwnerOptions) !== bullOwnerResult) throw Error("Broken BullMQ submission declaration");
const bullWorker = bullmqWorker(client,new EventEmitter(),bullIdentity);
bullWorker.dispose();
const bullProcessor = bullmqProcessor(client,bullIdentity,async (job)=>job.name);
if (await bullProcessor({name:"orders",opts:{}}) !== "orders" || !bullmqAdapter || !bullmqMessageMetadata) throw Error("Broken BullMQ optional exports");
const runJob = jobRunner(client, { engine:"sql-jobs", queue:"notification-due" });
if (await runJob(async()=>bullOwnerResult, {attempt:2, eligibleAt:Date.now()-20, retryDelayMs:10}) !== bullOwnerResult) throw Error("Broken generic job export");
await client.shutdown();
const completed: Promise<void> = client.shutdown();
await completed;
if (client.stats().shutdown?.state !== "drained") throw Error("Packed shutdown report missing");
let accept!: (response:Response)=>void;
const gate = new Promise<Response>((resolve)=>{ accept=resolve; });
const packets:string[]=[];
const draining = new MonitorClient({ ...client.options, customDefinitions:[], transport:async(_url,init)=>{
  packets.push(init!.body as string); return packets.length===1 ? gate : new Response(null,{status:200});
} });
draining.record("http.requests",1);
const active = draining.flush();
draining.record("http.requests",2);
const shutdown = draining.shutdown();
if (shutdown !== draining.shutdown()) throw Error("Packed shutdown completion is not shared");
accept(new Response(null,{status:200}));
await Promise.all([active,shutdown]);
if (packets.length!==2 || JSON.parse(packets[1]).metrics[0].value!==2 || draining.stats().shutdown?.state!=="drained") throw Error("Packed shutdown failed final metric drain");
console.log("Detached SDK runtime and declarations passed.");
`;
  writeFileSync(join(consumer, "index.mts"), source);
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        noEmit: false,
        outDir: "compiled",
        strict: true,
        skipLibCheck: true,
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
        typeRoots: [join(root, "node_modules/@types")],
      },
      include: ["index.mts"],
    }),
  );
  run([compiler, "-p", "tsconfig.json"], consumer);
  run([join(consumer, "compiled/index.mjs")], consumer);
  const manifest = JSON.parse(
    readFileSync(
      join(consumer, "node_modules/@pulserill/sdk/package.json"),
      "utf8",
    ),
  );
  if (manifest.dependencies || manifest.peerDependencies)
    throw Error("Core SDK acquired mandatory dependencies");
  writeFileSync(
    join(directory, "result.json"),
    JSON.stringify(
      {
        passed: true,
        packageVersion: manifest.version,
        packedBytes: packed.size,
        entries: Object.keys(manifest.exports),
        compiler: "host TypeScript; detached packed declarations",
        runtimeDependencies: 0,
      },
      null,
      2,
    ),
  );
  verification = {
    passed: true,
    directory,
    packedBytes: packed.size,
    entries: Object.keys(manifest.exports),
  };
} finally {
  allocation.cleanup();
}
console.log(
  JSON.stringify({
    ...verification,
    cleanup: "owned temporary package consumer removed by finalizer",
  }),
);
