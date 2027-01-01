import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the tail sampler decides before batching and queues accepted exports durably", () => {
  const config = JSON.parse(readFileSync("deploy/tail-sampling.yaml", "utf8"));
  const pipeline = config.service.pipelines.traces;
  assert.deepEqual(pipeline.processors, ["memory_limiter", "tail_sampling", "batch"]);
  const { policies, num_traces, decision_wait, expected_new_traces_per_sec } = config.processors.tail_sampling;
  assert(num_traces > parseInt(decision_wait, 10) * expected_new_traces_per_sec);
  assert.deepEqual(policies[0].status_code.status_codes, ["ERROR"]);
  assert.equal(policies[1].latency.threshold_ms, 1500);
  assert.equal(policies[2].probabilistic.sampling_percentage, 5);
  const exporter = config.exporters[pipeline.exporters[0]];
  assert.equal(exporter.headers.authorization, "Bearer ${env:PULSERILL_INGEST_TOKEN}");
  assert.equal(exporter.endpoint, "${env:PULSERILL_GATEWAY}");
  assert.equal(exporter.retry_on_failure.max_elapsed_time, "0s");
  assert(exporter.retry_on_failure.enabled && exporter.sending_queue.enabled);
  const store = exporter.sending_queue.storage;
  assert(config.service.extensions.includes(store));
  assert.equal(config.extensions[store].directory, "/var/lib/otelcol/queue");
  assert.equal(config.receivers.otlp.protocols.http.endpoint, "127.0.0.1:4318");
});
