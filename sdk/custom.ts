import { buckets } from "./metrics.js";

export const bucketProfiles = Object.freeze({
  "duration-ms": buckets,
  "duration-seconds": [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
  ],
  bytes: [
    64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216,
  ],
  count: [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000],
  ratio: [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 1],
} satisfies Record<string, readonly number[]>);
for (const profile of Object.values(bucketProfiles)) Object.freeze(profile);
export type CustomMetricName = `custom.${string}`;
export type MetricKind = "counter" | "gauge" | "histogram";
export type CustomDefinition = {
  app: string;
  environment: string;
  service: string;
  name: CustomMetricName;
  kind: MetricKind;
  unit: "ms" | "seconds" | "bytes" | "count" | "ratio";
  description: string;
  labels: Readonly<Record<string, readonly string[]>>;
  bucketProfile?: keyof typeof bucketProfiles;
  updateBehavior: "interval_delta" | "latest" | "samples";
  signed: boolean;
  maxSeries: number;
  maxSamplesPerMinute: number;
  expectedCadenceSeconds: number;
  enabled: boolean;
  revision: number;
};
const profileUnits = {
  "duration-ms": "ms",
  "duration-seconds": "seconds",
  bytes: "bytes",
  count: "count",
  ratio: "ratio",
};
const safe = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
export function compileCustomDefinition(
  input: CustomDefinition,
): Readonly<CustomDefinition> {
  const invalid = (message: string) =>
    new Error(`Invalid custom metric definition: ${message}`);
  if (!/^custom\.[a-z][a-z0-9._]{0,55}$/.test(input.name))
    throw invalid(
      'name must be "custom." and 1-56 lowercase letters, digits, "." or "_", starting with a letter',
    );
  for (const key of ["app", "environment", "service"] as const)
    if (typeof input[key] !== "string" || !safe.test(input[key]))
      throw invalid(
        `${key} must be 1-96 characters of letters, digits, ".", "_", ":" or "-", starting with a letter or digit`,
      );
  if (!["counter", "gauge", "histogram"].includes(input.kind))
    throw invalid('kind must be "counter", "gauge" or "histogram"');
  if (!["ms", "seconds", "bytes", "count", "ratio"].includes(input.unit))
    throw invalid('unit must be "ms", "seconds", "bytes", "count" or "ratio"');
  const updateBehavior = (
    {
      counter: "interval_delta",
      gauge: "latest",
      histogram: "samples",
    } as const
  )[input.kind];
  if (input.updateBehavior !== updateBehavior)
    throw invalid(`updateBehavior must be "${updateBehavior}" for a ${input.kind}`);
  if (typeof input.enabled !== "boolean")
    throw invalid("enabled must be a boolean");
  if (typeof input.signed !== "boolean")
    throw invalid("signed must be a boolean");
  if (input.signed && input.kind !== "gauge")
    throw invalid("signed must be false unless kind is \"gauge\"");
  if (
    typeof input.description !== "string" ||
    input.description.length < 1 ||
    input.description.length > 240 ||
    /[\r\n]/.test(input.description)
  )
    throw invalid("description must be 1-240 characters without line breaks");
  if (
    input.kind === "histogram"
      ? !input.bucketProfile ||
        !Object.hasOwn(bucketProfiles, input.bucketProfile) ||
        profileUnits[input.bucketProfile] !== input.unit
      : input.bucketProfile !== undefined
  )
    throw new Error(
      input.kind === "histogram"
        ? `Invalid custom histogram profile: bucketProfile must be one of ${Object.keys(profileUnits).join(", ")} whose unit matches unit "${input.unit}"`
        : "Invalid custom histogram profile: bucketProfile must be unset unless kind is \"histogram\"",
    );
  for (const [name, value, min, max] of [
    ["maxSeries", input.maxSeries, 1, 200],
    ["maxSamplesPerMinute", input.maxSamplesPerMinute, 1, 100000],
    ["expectedCadenceSeconds", input.expectedCadenceSeconds, 15, 3600],
    ["revision", input.revision, 1, Number.MAX_SAFE_INTEGER],
  ] as const)
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new Error(
        `Invalid custom metric bound: ${name} must be an integer from ${min} to ${max}`,
      );
  const labels: Record<string, readonly string[]> = {};
  const entries = Object.entries(input.labels);
  if (entries.length > 4) throw new Error("Custom label limit");
  for (const [key, values] of entries) {
    if (
      !/^[a-z][a-z0-9_]{0,31}$/.test(key) ||
      ["constructor", "prototype", "__proto__"].includes(key)
    )
      throw new Error(
        'Invalid custom fixed labels: labels keys must be 1-32 lowercase letters, digits or "_", starting with a letter, and not "constructor", "prototype" or "__proto__"',
      );
    if (
      !Array.isArray(values) ||
      values.length < 1 ||
      values.length > 20 ||
      new Set(values).size !== values.length ||
      values.some((value) => typeof value !== "string" || !safe.test(value))
    )
      throw new Error(
        `Invalid custom fixed labels: labels.${key} must be 1-20 distinct values of 1-96 characters of letters, digits, ".", "_", ":" or "-", starting with a letter or digit`,
      );
    labels[key] = Object.freeze([...values]);
  }
  const combinations = entries.reduce(
    (total, [, values]) => total * values.length,
    1,
  );
  if (combinations > input.maxSeries)
    throw new Error("Custom label combinations exceed series reservation");
  return Object.freeze({ ...input, labels: Object.freeze(labels) });
}
