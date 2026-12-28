import { checkAdmission } from "./trace-admission.js";
import { claimOperations } from "./trace-operations.js";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ExpectedError } from "./expected-error.js";
import { code, mayIngest, type CredentialSpec } from "./protocol.js";
import type { Store } from "./store.js";
import { gatewaySettings } from "./trace-settings.js";

export function gatewayAuthorization(secret = process.env.HM_GATEWAY_SECRET) {
  if (!secret || !/^[!-~]{32,512}$/.test(secret))
    throw new ExpectedError("HM_GATEWAY_SECRET requires 32 to 512 printable ASCII bytes without spaces");
  return "Bearer " + secret;
}

const digest = (text: string) => createHash("sha256").update(text).digest();
const count = z.number().int().min(0).max(1_000_000_000);
const counters = z.object({
  reports: z.array(z.object({
    credential: z.string().regex(/^[0-9a-f]{24}$/),
    app: code,
    stored: count,
    rejectedSpans: count,
    drops: z.array(z.object({
      app: code, environment: code, service: code,
      reason: z.string().regex(/^(clock_skew|too_old|invalid_span|span_quota)$/),
      spans: count, traces: count,
    }).strict()).max(128),
  }).strict()).max(512),
  overflow: z.array(z.object({
    app: code, stored: z.literal(0), rejectedSpans: count,
  }).strict()).max(100),
}).strict();

export type GatewayCounters = z.infer<typeof counters>;

// These routes never accept Console, administration or SDK credentials.
export function registerGatewayControl(app: FastifyInstance, store: Store, secret = process.env.HM_GATEWAY_SECRET) {
  if (!secret) return;
  const expected = digest(gatewayAuthorization(secret));
  const onRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "private, no-store");
    if (!timingSafeEqual(digest(request.headers.authorization ?? ""), expected))
      return reply.code(401).send({ error: "unauthorized" });
  };
  app.get("/internal/gateway/settings", { onRequest }, async () => gatewaySettings(store));
  const admission = z.object({
    token: z.string().regex(/^[0-9a-f]{64}$/),
    sampling: z.object({app:code,bucket:z.number().int().nonnegative()}).strict().optional(),
    proposed: z.object({
      cutoff: z.number().int().nonnegative(), oldest: z.number().int(),
      denied: z.string().max(64000).regex(/^[A-Za-z0-9_-]*$/),
    }).strict().optional(),
  }).strict();
  app.post("/internal/gateway/admission", { onRequest, bodyLimit: 70000 }, async (request, reply) => {
    const input = admission.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "invalid_admission" });
    return { original: checkAdmission(store, input.data) };
  });
  const operations = z.object({
    app: code, environment: code, service: code,
    hashes: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(1000),
  }).strict();
  app.post("/internal/gateway/operations", { onRequest, bodyLimit: 70000 }, async (request, reply) => {
    const input = operations.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "invalid_operations" });
    return { names: claimOperations(store, input.data) };
  });
  app.post("/internal/gateway/counters", { onRequest, bodyLimit: Math.min(store.config.bodyBytes, 65536) },
    async (request, reply) => {
      const parsed = counters.safeParse(request.body);
      const invalid = () => reply.code(400).send({ error: "invalid_counters" });
      if (!parsed.success) return invalid();
      const { reports, overflow } = parsed.data;
      for (const report of reports) {
        // A key can have been revoked since the gateway admitted this export.
        // Reports update activity only. They never change a credential's state.
        const row = store.one<{ spec: string }>("SELECT spec FROM credentials WHERE id=?", report.credential);
        if (!row) return invalid();
        const spec = JSON.parse(row.spec) as CredentialSpec;
        if (spec.role !== "ingest" || spec.scopes[0].app !== report.app) return invalid();
        for (const drop of report.drops) {
          if (drop.app !== report.app || drop.environment !== spec.scopes[0].environment ||
              !mayIngest(spec, drop.service, "traces") || !store.service(drop) ||
              drop.traces > drop.spans || (drop.traces && drop.reason !== "span_quota")) return invalid();
        }
      }
      for (const item of overflow) {
        if (!store.one("SELECT 1 FROM services WHERE app=? LIMIT 1", item.app)) return invalid();
      }
      if (reports.length)
        store.recordTraces(reports.map(report => ({ ...report, duplicate: false, message: "", rejectReasons: {} })));
      if (overflow.length) store.demand.observe(overflow, Date.now());
      return { accepted: true };
    });
}
