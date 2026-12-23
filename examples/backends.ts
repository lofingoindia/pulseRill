import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { TraceTrust } from "../sdk/trust.js";
import type { MonitorClient } from "../sdk/index.js";
import {
  postgresqlAdapter,
  clickhouseAdapter,
  type SqlReader,
} from "../sdk/adapters.js";

/** Real HTTP applications. Database executors below are injected; the demo/test uses explicit fixtures. */
export async function backendPair(options: {
  api: MonitorClient;
  downstream: MonitorClient;
  database: MonitorClient;
  engine: "postgresql" | "clickhouse";
  read: SqlReader;
}) {
  const provenanceKey = randomBytes(32).toString("hex");
  const downstreamTrust = new TraceTrust(options.downstream.options, {
    peers: [{ service: options.api.options.service, key: provenanceKey }],
  });
  let downstreamUrl = "";
  const probe =
    options.engine === "postgresql"
      ? postgresqlAdapter(options.read)
      : clickhouseAdapter(options.read);
  const downstream = createServer(async (request, response) => {
    try {
      const result = await options.downstream.span(
        "worker.run",
        "worker",
        async () => {
          const observation = await options.downstream.operation(
            "db.query",
            "db",
            probe,
            { operation: "query" },
          );
          options.database.heartbeat(
            observation.status,
            observation.reason,
            observation.capabilities,
          );
          if (observation.status === "Down")
            throw new Error("dependency_failed");
          return { accepted: true };
        },
        {
          root: true,
          ingress: downstreamTrust.verifyHttp(
            new Request(downstreamUrl + request.url, {
              method: request.method,
              headers: {
                traceparent:
                  typeof request.headers.traceparent === "string"
                    ? request.headers.traceparent
                    : "",
                "x-monitor-trace-proof":
                  typeof request.headers["x-monitor-trace-proof"] === "string"
                    ? request.headers["x-monitor-trace-proof"]
                    : "",
              },
            }),
          ),
        },
      );
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(result));
    } catch {
      response.writeHead(503).end("dependency_unavailable");
    }
  });
  downstream.listen(0, "127.0.0.1");
  await once(downstream, "listening");
  const port = (downstream.address() as { port: number }).port;
  downstreamUrl = `http://127.0.0.1:${port}`;
  options.api.options.traceTrust = new TraceTrust(options.api.options, {
    destinations: [
      {
        service: options.downstream.options.service,
        origin: downstreamUrl,
        key: provenanceKey,
      },
    ],
  });
  const handler = options.api.request("/work", async () => {
    const response = await options.api.fetch(
      `http://127.0.0.1:${port}/work`,
      { redirect: "error" },
      {
        propagate: true,
        operation: "dispatch",
        dependency: options.downstream.options.service,
      },
    );
    return new Response(await response.text(), { status: response.status });
  });
  const api = createServer(async (request, response) => {
    try {
      const result = await handler(
        new Request("http://127.0.0.1/work", {
          headers:
            typeof request.headers.traceparent === "string"
              ? { traceparent: request.headers.traceparent }
              : {},
        }),
      );
      response.writeHead(result.status).end(await result.text());
    } catch {
      response.writeHead(500).end("failed");
    }
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  return {
    url: `http://127.0.0.1:${(api.address() as { port: number }).port}/work`,
    close: async () => {
      await Promise.all(
        [api, downstream].map(
          (server) =>
            new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
              server.closeAllConnections();
            }),
        ),
      );
    },
  };
}
