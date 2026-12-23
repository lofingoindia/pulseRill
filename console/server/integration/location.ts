import { resolve } from "node:path";
import { setting } from "../../../src/config.js";

/**
 * The Console's browser origin and compiled-asset directory. Empty values
 * count as unset, like every collector setting: `HM_CONSOLE_DIST=""` must
 * not resolve to the working directory and serve it as static files.
 */
export function consoleLocation(env: NodeJS.ProcessEnv, port: number) {
  return {
    origin: setting(env, "HM_CONSOLE_ORIGIN") ?? `http://127.0.0.1:${port}`,
    staticDir: resolve(setting(env, "HM_CONSOLE_DIST") ?? "./dist"),
  };
}
