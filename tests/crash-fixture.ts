import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
import { metricBatch } from "./fixture.js";
const store = new Store(
  configuration({ HM_DATA_DIR: process.argv[2], HM_DISK_HEADROOM_MB: "0" }),
);
const token = store.issue({
  role: "ingest",
  owner: "crash",
  scopes: [{ app: "restaurant", environment: "test" }],
  service: "api",
});
store.ingestMetrics(metricBatch(), store.authenticate("Bearer " + token.token));
process.send?.("committed");
setInterval(() => {}, 1000);
