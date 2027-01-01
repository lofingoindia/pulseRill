import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { actorSignature } from "../../../src/actor.js";
import { z } from "zod";
import { MonitorError, scopeSchema } from "../../../src/protocol.js";
import { permits } from "../../../src/store.js";
import { consoleStreamLimit } from "../../../src/config.js";
import type { Identity } from "../auth/identity.js";
import type { Secrets } from "../integration/secrets.js";
import { consoleRoute } from "../auth/routes.js";

/** Relayed streams one user may hold across all of their sessions. */
export const userStreamLimit = 8;
/** Relayed streams one session (browser) may hold. */
export const sessionStreamLimit = 4;
export function mountStream(
  app: FastifyInstance,
  identity: Identity,
  secrets: Secrets,
  lifetimeMs = 295000,
) {
  const active = new Map<
    symbol,
    { session: string; user: string; close: () => void }
  >();
  // A HEAD request would open a stream nobody reads.
  const streamRoute = { ...consoleRoute, exposeHeadRoute: false };
  app.get("/console/stream", streamRoute, async (request, reply) => {
    const { session, user } = identity.read(request);
    if (request.headers.origin && request.headers.origin !== identity.origin)
      throw new MonitorError(403, "origin_denied");
    const scope = scopeSchema.parse(request.query);
    identity.scope(user, scope);
    // Leave the collector's reserved stream slots to direct readers (the
    // collector enforces the same limit), and keep one user from taking the
    // Console's whole share with many sessions.
    const open = [...active.values()];
    if (
      active.size >= consoleStreamLimit(identity.store.config.maxSseClients) ||
      open.filter((value) => value.user === user.id).length >=
        userStreamLimit ||
      open.filter((value) => value.session === session.id).length >=
        sessionStreamLimit
    )
      throw new MonitorError(429, "stream_limit");
    const controller = new AbortController();
    const credential = identity.store.authenticate(
      "Bearer " + secrets.readToken,
    );
    if (credential.spec.role !== "read" || !permits(credential, scope))
      throw new MonitorError(403, "scope_denied");
    const address = app.server.address();
    if (!address || typeof address === "string")
      throw new MonitorError(503, "stream_unavailable");
    const origin = `http://${address.address === "::1" ? "[::1]" : "127.0.0.1"}:${address.port}`;
    const connection = Symbol("console-stream");
    let closed = false,
      hijacked = false;
    // Assigned once streaming starts; close() can run earlier and must see them.
    let revalidate: ReturnType<typeof setInterval> | undefined = undefined;
    let rotation: ReturnType<typeof setTimeout> | undefined = undefined;
    const connectionDeadline = setTimeout(() => controller.abort(), 5000);
    connectionDeadline.unref();
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(connectionDeadline);
      clearInterval(revalidate);
      clearTimeout(rotation);
      controller.abort();
      active.delete(connection);
      if (hijacked) reply.raw.end();
    };
    // Reserve before the first await, including connecting sockets, so parallel
    // requests cannot all observe the same free slot or replace a different tab.
    active.set(connection, { session: session.id, user: user.id, close });
    reply.raw.on("close", close);
    // Signed for this user like gateway reads, so the collector counts it
    // against the Console's own stream caps instead of the reader credential's.
    const path = `/v1/stream?${new URLSearchParams(scope)}`,
      assertion = {
        actor: `console:${user.id}`,
        timestamp: Date.now(),
        nonce: randomBytes(16).toString("hex"),
      };
    let upstream: Response;
    try {
      upstream = await fetch(origin + path, {
        headers: {
          authorization: "Bearer " + secrets.readToken,
          "x-monitor-actor": assertion.actor,
          "x-monitor-time": String(assertion.timestamp),
          "x-monitor-nonce": assertion.nonce,
          "x-monitor-signature": actorSignature(
            secrets.actorKey,
            credential.id,
            "GET",
            path,
            null,
            assertion,
          ),
          ...(typeof request.headers["x-pulserill-transport"] === "string"
            ? {
                "x-pulserill-transport":
                  request.headers["x-pulserill-transport"],
              }
            : {}),
        },
        signal: controller.signal,
      });
    } catch {
      close();
      throw new MonitorError(503, "stream_unavailable");
    }
    clearTimeout(connectionDeadline);
    if (!upstream.ok || !upstream.body) {
      close();
      throw new MonitorError(upstream.status || 503, "stream_unavailable");
    }
    // This authenticated stream has its own <=295s rotation, five-second
    // authorization checks and bounded buffers, independent of HTTP idle time.
    reply.raw.setTimeout(0);
    reply.hijack();
    hijacked = true;
    if (closed) {
      reply.raw.end();
      return;
    }
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "private, no-store, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    const validate = () => {
      try {
        const context = identity.read(request);
        identity.scope(context.user, scope);
        const current = identity.store.authenticate(
          "Bearer " + secrets.readToken,
        );
        if (current.spec.role !== "read" || !permits(current, scope))
          throw Error();
        return true;
      } catch {
        close();
        return false;
      }
    };
    revalidate = setInterval(validate, 5000);
    revalidate.unref();
    rotation = setTimeout(close, Math.max(1000, Math.min(295000, lifetimeMs)));
    rotation.unref();
    const reader = upstream.body.getReader(),
      decoder = new TextDecoder();
    let pending = "";
    try {
      while (!closed) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });
        if (pending.length > 16384) break;
        let boundary: number;
        while ((boundary = pending.indexOf("\n\n")) >= 0) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const event = /^event: (snapshot|change|heartbeat)$/m.exec(
            frame,
          )?.[1];
          const raw = /^data: (.+)$/m.exec(frame)?.[1];
          if (!event || !raw || !validate()) continue;
          const value = z
            .object({
              sequence: z.number().int().min(0),
              at: z.number().int(),
              clickhouse: z.enum([
                "normal",
                "low_disk",
                "disk_full",
                "unavailable",
              ]),
            })
            .strict()
            .parse(JSON.parse(raw));
          if (reply.raw.writableLength > 16384) {
            close();
            break;
          }
          reply.raw.write(
            `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`,
          );
        }
      }
    } catch {
      /* Disconnection is reconciled through a fresh scoped snapshot. */
    } finally {
      await reader.cancel().catch(() => {});
      close();
    }
  });
  app.addHook("preClose", async () => {
    for (const connection of active.values()) connection.close();
  });
}
