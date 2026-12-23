// The storage-runtime fixture routes, with the per-minute request limits held
// in one minute, so a counting run never crosses into the next.
export { mountConsole } from "./storage-runtime-mount.js";
export const rateLimitNow = () => 0;
