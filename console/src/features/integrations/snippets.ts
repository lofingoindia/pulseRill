import type { Source, Registration } from "../../api/types";
export { sdkSnippet } from "../../lib/sdk-snippet";
import { installationFor } from "../../lib/sdk-install";
export function collectorOrigin() {
  return import.meta.env.DEV ? "http://127.0.0.1:4187" : window.location.origin;
}
export function envSnippet(
  source: Registration,
  token = "<source-ingest-token>",
) {
  return `MONITOR_URL=${collectorOrigin()}\nMONITOR_INGEST_TOKEN=${token}\nMONITOR_APP=${source.app}\nMONITOR_ENVIRONMENT=${source.environment}\nMONITOR_SERVICE=${source.service}\nMONITOR_INSTANCE=${source.service}-1`;
}
export const installation = installationFor(
  typeof __PULSERILL_SDK_VERSION__ === "string"
    ? __PULSERILL_SDK_VERSION__
    : "<version>",
);
export function registeredConfig(source: Source) {
  return JSON.stringify(
    {
      type: source.type,
      metricNames: source.metricNames,
      labels: source.labels,
      dependencies: source.dependencies,
      expectedCadenceSeconds: source.expectedCadenceSeconds,
    },
    null,
    2,
  );
}
