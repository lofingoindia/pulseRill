// Runs maintenance passes back to back on a collector's database until it is
// killed, reporting each pass (#222).
import { configuration } from "../src/config.js";
import { Store } from "../src/store.js";
const store = new Store(
  configuration({ HM_DATA_DIR: process.argv[2], HM_DISK_HEADROOM_MB: "0" }),
);
const pass = () => {
  store.cleanup();
  process.send?.("pass");
  setImmediate(pass);
};
pass();
