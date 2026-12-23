import type { FastifyBaseLogger, FastifyInstance } from "fastify";

/**
 * The public front's pino logger: info level, no request bodies or headers,
 * errors and above on stderr, everything else on stdout. Per-request logging
 * stays off (the front's caller passes `disableRequestLogging`).
 */
export const frontLogger = {
  level: "info",
  serializers: {
    req: () => ({}),
    err: () => ({
      type: "CollectorError",
      message: "collector_failure",
      stack: "",
    }),
  },
  stream: {
    write(line: string) {
      // pino writes `{"level":N,...`; route error (50) and fatal (60) lines.
      (/^\{"level":[56]\d\b/.test(line)
        ? process.stderr
        : process.stdout
      ).write(line);
    },
  },
};

/**
 * Listen without Fastify's own "Server listening at ..." info line(s): the
 * worker's port is an internal loopback detail, and the public front reports
 * its address once as `pulserill_started`.
 */
export async function listenQuietly(
  app: FastifyInstance<any, any, any, FastifyBaseLogger>,
  options: { host: string; port: number },
) {
  const level = app.log.level;
  app.log.level = "warn";
  try {
    return await app.listen(options);
  } finally {
    app.log.level = level;
  }
}
