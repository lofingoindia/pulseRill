import { fixtureDirectory } from "./owned-directory.js";
import { randomUUID } from "node:crypto";
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
import type { MetricsBatch } from "../src/protocol.js";
export function fixture(env: NodeJS.ProcessEnv = { NODE_ENV: "test" }) {
  if (env.HM_DATA_DIR !== undefined)
    throw new Error("HM_DATA_DIR cannot override an owned test fixture");
  const allocation = fixtureDirectory("monitor-fault-");
  const { directory } = allocation;
  let opened: Store | undefined;
  try {
    const config = configuration({
      HM_DATA_DIR: directory,
      HM_DISK_HEADROOM_MB: "0",
      HM_ACTOR_KEY: "a".repeat(64),
      ...env,
    });
    const store = (opened = new Store(config)),
      scope = { app: "restaurant", environment: "test" };
    store.register({
      ...scope,
      service: "api",
      type: "api",
      displayName: "Orders",
      metricNames: [
        "http.requests",
        "http.errors",
        "http.duration",
        "http.active",
        "http.timeouts",
      ],
      labels: { route: ["/orders/:id", "/health"] },
      dependencies: [],
      expectedCadenceSeconds: 60,
    });
    const ingest = store.issue({
      role: "ingest",
      owner: "tests",
      scopes: [scope],
      service: "api",
    });
    const read = store.issue({ role: "read", owner: "tests", scopes: [scope] });
    return {
      directory,
      config,
      store,
      scope,
      ingest,
      read,
      credential: store.authenticate("Bearer " + ingest.token),
      destroy: () => {
        try {
          if (store.db.open) store.close();
        } finally {
          allocation.cleanup();
        }
      },
    };
  } catch (error) {
    try {
      if (opened?.db.open) opened.close();
    } finally {
      allocation.cleanup();
    }
    throw error;
  }
}
export function metricBatch(now = Date.now()): MetricsBatch {
  const end = now - 100,
    start = Math.floor(end / 60000) * 60000;
  return {
    version: 1,
    app: "restaurant",
    environment: "test",
    service: "api",
    instance: "node-1",
    boot: randomUUID(),
    sequence: 1,
    start,
    end,
    metrics: [
      { name: "http.requests", value: 10, labels: { route: "/orders/:id" } },
    ],
  };
}
