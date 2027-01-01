import { type CheckAdmission, type Exclusions, encodeDenials, deniedReason, maxAdmissionGroups } from "./trace-admission.js";
import type { OperationNames } from "./trace-operations.js";
import type { Configuration } from "./config.js";
import { ClickHouseError } from "./clickhouse.js";
import type { Credential, OtlpTraces } from "./store.js";
import type { GatewaySettings } from "./trace-settings.js";
import { TraceQuota, traceToken, selectionToken, keepTrace, samplingRatio } from "./trace-policy.js";
import { decodeExport } from "./otlp.js";
import { OtlpDecodeError, type OtlpEncoding } from "./otlp-wire.js";
import { defaultDiagnostics, mayIngest, MonitorError, type Registration, type Scope,
  type Span, type TracesPacket, type TracesBatchV2 } from "./protocol.js";
import { traceRow, traceRowBytes, prepareResource, type TraceRow } from "./trace-row.js";

export type TraceInput = {
  body: Uint8Array; credential: Credential; now: number;
} & ({ packet: TracesPacket; encoding?: never } | { encoding: OtlpEncoding; packet?: never });
type Source = Scope & {service:string};
type Registered = GatewaySettings["sources"][number];
// What an insert without a known outcome was made from. ClickHouse skips a
// repeated token only within the same partitions, so a retry must select the
// same spans under the same retention. `kept` is unset for every trace.
type Attempt = {until:number; now:number; burst:number; prior?:Exclusions; sources:Map<string,Registered>; kept?:Set<string>};
const sourceKey = (s:Source) => [s.app,s.environment,s.service].join("/");
export type TraceWriter = (rows:TraceRow[], token:string) => Promise<void>;
export type Drop = Source & {reason:string; spans:number; traces:number};
export const unavailable = () => new MonitorError(503,"clickhouse_unavailable",undefined,1);

function checkV1(service: Registration, span: Span, now: number, registered: (name:string)=>boolean) {
  if (!(service.diagnostics ?? defaultDiagnostics).spans.includes(span.name))
    throw new MonitorError(422,"diagnostic_not_registered");
  if (span.start < now-300000 || span.start > now+5000 || span.start+span.durationMs > now+5000 ||
      Buffer.byteLength(JSON.stringify(span.attributes)) > 1024) throw new MonitorError(422,"invalid_span");
  for (const [label,value] of Object.entries(span.attributes))
    if (!service.labels[label as keyof Registration["labels"]]?.includes(value!))
      throw new MonitorError(422,"attribute_not_registered");
  if (span.producer || span.job) {
    if (span.kind !== "worker" || span.parentId || !service.queues?.some(q =>
      q.engine === span.attributes.engine && q.queue === span.attributes.queue &&
      (q.vhost ?? "") === (span.attributes.vhost ?? ""))) throw new MonitorError(422,"invalid_job_span");
    if (span.producer && (span.boundary !== "internal" || span.link !== span.producer.traceId ||
      span.traceId === span.producer.traceId || !registered(span.producer.service)))
      throw new MonitorError(422,"invalid_producer_link");
  }
}

function checkResource(batch: OtlpTraces | TracesBatchV2) {
  const attrs = batch.resource.attributes;
  if (attrs["service.name"] !== undefined && attrs["service.name"] !== batch.service)
    throw new MonitorError(422,"resource_service_mismatch");
  for (const [key,value] of [["service.namespace",batch.app],["deployment.environment.name",batch.environment],
    ["service.instance.id",batch.instance]]) {
    if (Object.hasOwn(attrs,key) && attrs[key] !== value) throw new MonitorError(422,"resource_identity_mismatch");
  }
}

export class TraceGateway {
  private partial = new Set<string>();
  private sources = new Map<string, Registered>();
  private attempts = new Map<string, Attempt>();
  private attemptTraces = 0;
  private settings!: GatewaySettings;
  private quota: TraceQuota;
  private config: Configuration;
  private write: TraceWriter;
  private active = 0;
  private admissionRetryAfter = 0;
  private overflow = new Map<string,number>();
  takeOverflow() {
    const counts = [...this.overflow].map(([app,rejectedSpans])=>({app,rejectedSpans,stored:0}));
    this.overflow.clear();
    return counts;
  }
  private bytes = 0;
  private readonly version: string;
  constructor(config: Configuration, write: TraceWriter, private admission: CheckAdmission, version = "1", private operations?: OperationNames) {
    this.version = version;
    this.config = config;
    this.write = write;
    this.quota = new TraceQuota(config.spanBurstSeconds/10);
  }
  refresh(settings: GatewaySettings) {
    this.settings = settings;
    this.partial = new Set(settings.partial);
    this.sources = new Map(settings.sources.map(s=>[sourceKey(s.service),s]));
    this.operations?.prune(new Set(this.sources.keys()));
  }
  /** Keeps a retry's selection for ten minutes, as long as receipts are kept. */
  private remember(token:string, attempt:Attempt | undefined) {
    const size = (a:Attempt) => 1 + (a.kept?.size ?? 0);
    const old = this.attempts.get(token);
    if (old) {
      this.attempts.delete(token);
      this.attemptTraces -= size(old);
    }
    if (!attempt) return;
    this.attempts.set(token,attempt);
    this.attemptTraces += size(attempt);
    for (const [key,first] of this.attempts) {
      if (this.attemptTraces <= 100000 && first.until > attempt.now) break;
      this.attempts.delete(key);
      this.attemptTraces -= size(first);
    }
  }
  private authorize(batch:Source, credential:Credential, sources = this.sources) {
    if (credential.spec.role !== "ingest" || !credential.spec.scopes.some(s =>
      s.app === batch.app && s.environment === batch.environment)) throw new MonitorError(403,"scope_denied");
    if (!mayIngest(credential.spec,batch.service,"traces")) throw new MonitorError(403,"source_denied");
    const source = sources.get(sourceKey(batch));
    if (!source) throw new MonitorError(404,"unknown_source");
    if (!source.enabled) throw new MonitorError(403,"source_disabled");
    return source;
  }
  private token({body,credential,packet,encoding}: Pick<TraceInput,"body"|"credential"|"packet"|"encoding">) {
    const {scopes,service,services} = credential.spec;
    // Compression and spacing do not make an SDK packet a new one.
    return traceToken(packet ? Buffer.from(JSON.stringify(packet)) : body, scopes[0], packet, this.version, service ?? (Array.isArray(services) ? [...services].sort() : services),encoding);
  }
  prepare(input:TraceInput) {
    return this.validate(input).admit();
  }
  private validate({body,packet,encoding,credential,now:received}:TraceInput, prior?: Exclusions, attempt?: Attempt) {
    const {config, settings} = this;
    if (!settings || settings.blocked || received >= settings.at + config.gatewayTtlMs) throw unavailable();
    const now = attempt?.now ?? received, burst = attempt?.burst ?? settings.maxSpansPerSecond*10;
    const sources = new Map<string,Registered>();
    const authorize = (batch:Source) => {
      const key = sourceKey(batch), known = (attempt?.sources ?? this.sources).get(key);
      if (known) sources.set(key,known);
      return this.authorize(batch,credential,sources);
    };
    const scope = credential.spec.scopes[0];
    const token = this.token({body,credential,packet,encoding});
    let decoded: ReturnType<typeof decodeExport> | undefined;
    if (packet) {
      authorize(packet);
      if (packet.end < packet.start || packet.end-packet.start > 60000 ||
          packet.end > now+(packet.version===2 ? config.traceClockSkewMs : 5000) ||
          packet.start < now-300000 || Math.floor(packet.start/60000) !== Math.floor(Math.max(packet.start,packet.end-1)/60000))
        throw new MonitorError(422,"timestamp_window");
    } else {
      try { decoded = decodeExport(Buffer.from(body),encoding!,credential,burst); }
      catch (error) {
        if (error instanceof OtlpDecodeError) throw new MonitorError(400,"invalid_otlp");
        throw error;
      }
    }
    // The position in the request identifies each span in a partial selection.
    let position = 0;
    const positions = new Map<TraceRow,number>();
    let sent = packet?.end ?? 0;
    if (decoded) for (const group of decoded.packets)
      for (const item of group.spans) sent = Math.max(sent, item.start + item.durationMs);
    const candidates: TraceRow[] = [];
    const counts = new Map<string,number>();
    let bytes = 0;
    const drops = new Map<string,Drop>();
    const reject = (source:Source,reason:string,count=1,traces=0) => {
      const key = sourceKey(source)+"/"+reason;
      const {app,environment,service} = source;
      const drop = drops.get(key) ?? {app,environment,service,reason,spans:0,traces:0};
      drop.spans += count;
      drop.traces += traces;
      drops.set(key,drop);
      decoded?.outcome.reject(reason,count);
    };
    const cutoff = Math.min(now + config.traceClockSkewMs, prior?.cutoff ?? Infinity);
    const oldest = Math.max(now - (decoded ? config.otlpMaxSpanAgeSeconds*1000 : 300000),
      prior?.oldest ?? -Infinity);
    const exclusions: number[] = [];
    let outsideWindow = false, earliest = Infinity, latest = -Infinity;
    const services = new Set<string>();
    let firstTrace: string | undefined, multipleTraces = false;
    const batches = packet ? [packet] : decoded!.packets;
    for (const [index,batch] of batches.entries()) {
      services.add(sourceKey(batch));
      for (const item of batch.spans) {
        firstTrace ??= item.traceId;
        if (firstTrace !== item.traceId) multipleTraces = true;
      }
      let source;
      try {
        source = authorize(batch);
        const refusal = deniedReason(prior?.denied,index);
        if (refusal) throw new MonitorError(403,refusal);
      }
      catch(error) {
        if (!("invalid" in batch) || !(error instanceof MonitorError)) throw error;
        if (error.code === "unknown_source" || error.code === "source_disabled")
          exclusions[index] = error.code === "source_disabled" ? 1 : 2;
        decoded!.outcome.reject(error.code,batch.spans.length+batch.invalid,batch.identity);
        position += batch.spans.length;
        continue;
      }
      if ("invalid" in batch && batch.invalid) reject(batch,"invalid_span",batch.invalid);
      if ("resource" in batch) checkResource(batch);
      const resource = "resource" in batch ? batch.resource : undefined;
      const prepared = prepareResource(resource);
      for (const item of batch.spans) {
        const end = item.start+item.durationMs;
        const at = position++;
        earliest = Math.min(earliest,end);
        latest = Math.max(latest,end);
        if (!resource) checkV1(source.service,item as Span,now,service=>this.sources.has(sourceKey({...scope,service})));
        else if (end > cutoff) {outsideWindow = true; reject(batch,"clock_skew"); continue;}
        else if (end < oldest) {outsideWindow = true; reject(batch,"too_old"); continue;}
        const days = source.days;
        const row = traceRow(batch,item,resource,now,days,!!decoded,prepared);
        bytes += traceRowBytes(row);
        if (bytes > 32*1024*1024) throw new MonitorError(413,"body_limit");
        candidates.push(row);
        positions.set(row,at);
        counts.set(row.t,(counts.get(row.t) ?? 0)+1);
      }
    }
    if (exclusions.length > maxAdmissionGroups) throw new MonitorError(413,"body_limit");
    const proposed = outsideWindow || exclusions.length ? {cutoff,oldest,denied:encodeDenials(exclusions)} : undefined;
    // The controller can still schedule the interval two buckets ahead.
    // A stale receiver must not infer a 100% ratio from a missing bucket.
    const bucket = Math.floor(sent / 10000);
    const sampling = multipleTraces && (proposed || bucket > Math.floor(settings.at/10000)+1)
      ? {app:scope.app, bucket} : undefined;
    // Even two timestamps newer than a stale snapshot can straddle a
    // previous attempt's skew limit. Equal end times cannot straddle it.
    const boundary = settings.at + config.traceClockSkewMs - 5000;
    const check = candidates.length > 0 && (!!proposed || !!sampling || this.partial.has(token) ||
      services.size > 1 || (earliest < latest && (latest > boundary || earliest < oldest + 10000)));
    // Reserve capacity only for the original selection, never the larger
    // set that a different gateway might provisionally accept on retry.
    const admit = (selectedRatio?:number | null) => {
      const limit = Math.floor(settings.maxSpansPerSecond*10/settings.gatewayCount);
      const ratio = selectedRatio ?? samplingRatio(settings.ratios,scope.app,sent);
      const kept = attempt ? attempt.kept ?? new Set(counts.keys()) : settings.gatewayCount === 1
        ? this.quota.admit(scope.app,now,limit,counts,ratio)
        : new Set([...counts.keys()].filter(id=>keepTrace(id,ratio)));
      const selection = {until:received+600000,now,burst,prior,sources,kept:kept.size < counts.size ? kept : undefined};
      const rows = candidates.filter(row=>{
        if (kept.has(row.t)) return true;
        reject(row,"span_quota",1,Number(counts.delete(row.t)));
        return false;
      });
      if ((attempt || settings.gatewayCount > 1) && !this.quota.reserve(scope.app,received,limit,rows.length)) {
        this.overflow.set(scope.app,(this.overflow.get(scope.app)??0)+candidates.length);
        throw new MonitorError(429,"span_quota",undefined,10-Math.floor(received/1000)%10);
      }
      const reasons = new Map<string,number>();
      for (const drop of drops.values()) reasons.set(drop.reason,(reasons.get(drop.reason)??0)+drop.spans);
      const rejectedSpans = decoded?.outcome.rejected ?? [...reasons.values()].reduce((a,b)=>a+b,0);
      const result = {
        duplicate:false, rejectedSpans, rejectReasons:Object.fromEntries(reasons),
        message:decoded && rejectedSpans ? decoded.outcome.message(decoded.total) : "",
        drops:[...drops.values()], app:scope.app, stored:rows.length, credential:credential.id,
      };
      return {rows,result,bytes,selection,
        token:rows.length === position ? token : selectionToken(token,rows.map(row=>positions.get(row)!))};
    };
    return {admit,token,bytes,proposed,check,sampling};
  }
  private receipts = new Map<string,{token:string; until:number; result:Promise<PreparedResult>}>();
  async send(input:TraceInput):Promise<PreparedResult> {
    const {packet,credential,now} = input;
    if (!this.settings || now >= this.settings.at + this.config.gatewayTtlMs) throw unavailable();
    if (packet) this.authorize(packet,credential);
    const token = this.token(input);
    const key = packet ? JSON.stringify([packet.app,packet.environment,packet.service,packet.instance,packet.boot,packet.sequence]) : token;
    const old = this.receipts.get(key);
    if (old && old.until > now) {
      if (old.token === token) return {...await old.result,duplicate:true,drops:[],stored:0};
      // A conflict means "already stored" to an SDK, so wait for the outcome.
      if (await old.result.then(()=>true,()=>false)) throw new MonitorError(409,"batch_conflict");
    }
    if (this.settings.blocked) throw unavailable();
    const result = this.commit(input);
    this.receipts.delete(key);
    // Keep only the small replay response. Per-source counters can be much
    // larger and are delivered just once, after the original insert succeeds.
    const replay = result.then(r=>({...r,drops:[],stored:0}));
    replay.catch(()=>{});
    this.receipts.set(key,{token,until:now+600000,result:replay});
    if (this.receipts.size > 100000) this.receipts.delete(this.receipts.keys().next().value!);
    try { return await result; }
    catch (error) { this.receipts.delete(key); throw error; }
  }
  // Ingest does not depend on the control plane: without an answer the
  // gateway's own selection stands, under a token of its own.
  private async decision(request: Parameters<CheckAdmission>[0]) {
    if (Date.now() < this.admissionRetryAfter) return null;
    try { return await this.admission(request); }
    catch { this.admissionRetryAfter = Date.now() + 5000; return null; }
  }
  private async commit(input:TraceInput) {
    if (this.active >= 64 || this.bytes >= 64*1024*1024) throw unavailable();
    const own = this.token(input);
    let attempt = this.attempts.get(own);
    if (attempt && attempt.until <= input.now) attempt = undefined;
    let prepared = this.validate(input,attempt?.prior,attempt);
    let reserved = 0, selection: Attempt | undefined;
    let ratio: number | null | undefined;
    const {bytes} = prepared;
    this.active++;
    this.bytes += bytes;
    try {
      if (prepared.check && !attempt) {
        const original = await this.decision({token:prepared.token,proposed:prepared.proposed,sampling:prepared.sampling});
        ratio = original?.ratio;
        if (original && (original.cutoff !== Number.MAX_SAFE_INTEGER || original.denied) &&
            (original.cutoff !== prepared.proposed?.cutoff || original.oldest !== prepared.proposed?.oldest ||
             original.denied !== prepared.proposed?.denied)) {
          prepared = this.validate(input,original);
        }
      }
      const {rows,result,token,selection:selected} = prepared.admit(ratio);
      reserved = rows.length;
      if (rows.length) {
        await this.operations?.apply(rows);
        selection = selected;
        await this.write(rows,token);
      }
      this.remember(own,undefined);
      return result;
    } catch(error) {
      if (selection) this.remember(own,error instanceof ClickHouseError && error.invalid ? undefined : selection);
      if (reserved) this.quota.release(input.credential.spec.scopes[0].app,reserved);
      if (error instanceof MonitorError) throw error;
      if (error instanceof ClickHouseError && error.invalid) throw new MonitorError(400,"invalid_row");
      throw unavailable();
    } finally {
      this.active--;
      this.bytes -= bytes;
    }
  }
}
type PreparedResult = ReturnType<TraceGateway["prepare"]>["result"];
export type TraceResult = Awaited<ReturnType<TraceGateway["send"]>>;
