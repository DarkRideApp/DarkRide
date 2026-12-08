import * as http from 'http';
import { isSecretHeader } from './route-tools/specs/header-masking';
import * as https from 'https';
import * as zlib from 'zlib';
import { eq } from 'drizzle-orm';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
import { proxies, settings, clientCerts } from '../db/schema';
import type { AppDatabase } from '../db/index';
import type {
  ProxySource,
  ProxiedHttpRequest,
  ProxiedHttpResponse,
  ProxiedJob,
  ProxiedJobStatus,
  CaptureEgress,
  TlsProfileName,
} from '../../shared/types/api';
import { getTlsProfile, tlsProfileToNodeOptions } from '../../shared/lib/tls-profiles';
import { broadcastToAll } from '../websocket/index';
import { createLoggers } from '../logs';
import { guardedLookup, isPrivateHost } from '../utils/private-host';
import * as net from 'net';
import type { LookupFunction } from 'net';
import { effectiveProxiedRequestLimits, SYNC_BATCH_MAX_CONCURRENCY } from './proxied-request-limits';

const { log, error: logError } = createLoggers('proxied-request');

const MAX_RESPONSE_SIZE = 50 * 1024 * 1024; // 50MB, on the wire and after decompression

/**
 * Memory bounds for what the service keeps after a request finishes.
 *
 * The history ring and finished async jobs live on the V8 heap. Without a total
 * bound, 200 history entries of up to 50 MB each (more for base64) plus every
 * job result held for 10 minutes add up to gigabytes, and the process aborts
 * out of memory. So:
 *
 * - Every byte kept after a request finishes (history entries and finished job
 *   results together) counts against RETAINED_BODY_BUDGET_BYTES, measured with
 *   Buffer.byteLength. When a new entry pushes the total over, the oldest
 *   finished requests are dropped first: the history entry goes and the job
 *   becomes `expired`. A string shared by history and job counts once.
 * - A history entry stores at most HISTORY_BODY_MAX_BYTES of each body (request
 *   and response), with `bodyTruncated` / `responseBodyTruncated` set and the
 *   full size in `bodyBytes` / `responseBodyBytes`. The caller still gets the
 *   whole response (up to MAX_RESPONSE_SIZE) from the send or the job.
 * - The budget must hold one maximum response in base64 (50 MB is ~67 MB of
 *   base64), or a large binary async result would expire on arrival.
 * - A synchronous batch stops returning bodies once its responses pass
 *   SYNC_BATCH_BODY_BUDGET_BYTES; later items get an error instead.
 */
export const RETAINED_BODY_BUDGET_BYTES = 128 * 1024 * 1024;
export const HISTORY_BODY_MAX_BYTES = 1024 * 1024;
export const SYNC_BATCH_BODY_BUDGET_BYTES = 128 * 1024 * 1024;
/**
 * Heap one finished response can take, as counted here: 50 MB of text is at
 * most 50M UTF-16 units (2 bytes each), and 50 MB of binary is ~67 MB of base64.
 */
export const MAX_RESPONSE_HEAP_BYTES = 2 * MAX_RESPONSE_SIZE;
/**
 * Responses a synchronous batch may have in flight at once, as heap. The batch's
 * concurrency is capped at SYNC_BATCH_INFLIGHT_BUDGET_BYTES / MAX_RESPONSE_HEAP_BYTES (5).
 */
export const SYNC_BATCH_INFLIGHT_BUDGET_BYTES = 512 * 1024 * 1024;
/** Most requests waiting in the queue, across all callers. */
export const MAX_QUEUED_REQUESTS = 1000;
/** Most request-body heap the waiting requests may hold together. */
export const QUEUE_BODY_BUDGET_BYTES = 256 * 1024 * 1024;
/** History keeps at most this much of a URL when a whole entry is over the budget. */
const CLIPPED_URL_CHARS = 2048;
const MAX_HISTORY = 200;
/** A finished job keeps its result this long (from creation). */
const COMPLETED_JOB_TTL_MS = 10 * 60 * 1000;
/** A job still pending or running this long is dropped. */
const UNFINISHED_JOB_TTL_MS = 30 * 60 * 1000;
/** An expired job is still answered as `expired` (not "not found") this long. */
const EXPIRED_JOB_TTL_MS = 60 * 60 * 1000;

export const JOB_EXPIRED_MESSAGE =
  'Result expired: finished results are kept for about 10 minutes and within a memory budget, oldest dropped first. Send the request again.';
export const JOB_TOO_LARGE_MESSAGE =
  'Result not kept: this response is larger than the memory budget allows one finished result (half the total). Send it without async to get the body.';

/** The queue is full (by count or by request-body bytes). Routes answer it with 429. */
export class ProxiedQueueFullError extends Error {
  readonly status = 429;
  constructor(message: string) {
    super(message);
    this.name = 'ProxiedQueueFullError';
  }
}

/**
 * Read-only view of active capture egress. CaptureSessionManager implements
 * this; the replay path uses it to reproduce a capturing device's proxy + TLS
 * profile. Kept as a narrow interface so the service stays testable with a
 * plain stub and doesn't depend on the whole manager.
 */
export interface EgressResolver {
  getEgress(deviceId: string): CaptureEgress | null;
}

interface ResolvedProxy {
  /** Agent for plain-http targets (absolute-form requests to the proxy). */
  agent: http.Agent | undefined;
  /**
   * Agent for https targets. An http(s) proxy must tunnel these with CONNECT,
   * so the proxy only ever sees TLS. Unset means `agent` serves both (SOCKS, direct).
   */
  tlsAgent?: http.Agent;
  proxyUrl: string;
  /**
   * TLS cipher profile to pose as, when the source implies one (captureSession
   * derives it from the session). undefined = Node's stock TLS.
   */
  tlsProfile?: TlsProfileName;
}

interface PoolEntry {
  agent: http.Agent;
  displayUrl: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface ProxiedRequestHistoryEntry {
  id: string;
  url: string;
  method: string;
  headers: Record<string, string> | null;
  body: string | null;
  proxyType: string;
  proxyLabel: string;
  status: 'completed' | 'failed';
  responseStatus: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  responseBodyBase64: string | null;
  /** True when `body` holds only the first HISTORY_BODY_MAX_BYTES of the request body. */
  bodyTruncated: boolean;
  /** Full request body size in bytes (UTF-8), or null when there was none. */
  bodyBytes: number | null;
  /** True when the stored response body (text or base64) is only a prefix. */
  responseBodyTruncated: boolean;
  /** Full decoded response body size in bytes, or null when there was none. */
  responseBodyBytes: number | null;
  timingMs: number | null;
  error: string | null;
  createdAt: string;
  completedAt: string;
}

/** What one finished request keeps in memory: its history entry and/or its job result. */
interface RetainedRecord {
  history: ProxiedRequestHistoryEntry | null;
  jobId: string | null;
  bytes: number;
}

/**
 * Upper bound on the V8 heap a string takes: 2 bytes per UTF-16 unit. A string
 * of only Latin-1 characters takes half that, so this never undercounts.
 */
export function heapBytes(s: unknown): number {
  // Anything that is not a string counts 0, so a bad value can never turn the counters into NaN.
  return typeof s === 'string' ? s.length * 2 : 0;
}

/** Base64 is ASCII, so V8 stores it one byte per character. */
function base64HeapBytes(s: unknown): number {
  return typeof s === 'string' ? s.length : 0;
}

function headerBytes(h: Record<string, string> | null | undefined): number {
  if (!h) return 0;
  let n = 0;
  for (const [k, v] of Object.entries(h)) n += heapBytes(k) + heapBytes(v);
  return n;
}

/** Decoded size of a base64 string. */
export function base64DecodedBytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/**
 * The first `maxBytes` of a UTF-8 string, never splitting a character. The
 * result is a fresh string: a plain slice() of a large string can keep the
 * whole original alive on the V8 heap.
 */
export function truncateUtf8(s: string, maxBytes: number): { value: string; truncated: boolean; bytes: number } {
  const bytes = Buffer.byteLength(s, 'utf8');
  if (bytes <= maxBytes) return { value: s, truncated: false, bytes };
  const buf = Buffer.allocUnsafe(maxBytes);
  const n = buf.write(s, 'utf8'); // writes whole characters only
  return { value: buf.toString('utf8', 0, n), truncated: true, bytes };
}

/** A base64 prefix of at most `maxBytes` characters, cut on a 4-character group, as a fresh string. */
export function truncateBase64(b64: string, maxBytes: number): { value: string; truncated: boolean; bytes: number } {
  const bytes = base64DecodedBytes(b64);
  if (b64.length <= maxBytes) return { value: b64, truncated: false, bytes };
  const n = Math.floor(maxBytes / 4) * 4;
  return { value: Buffer.from(b64.slice(0, n), 'base64').toString('base64'), truncated: true, bytes };
}

interface QueueItem {
  request: ProxiedHttpRequest;
  jobId: string | null;
  trackingId: string;
  resolve: (result: ProxiedHttpResponse) => void;
  reject: (err: Error) => void;
}

export interface ProxiedRequestServiceOptions {
  maxConcurrency?: number;
  /** Wired to CaptureSessionManager so `captureSession` replays can resolve egress. */
  egressResolver?: EgressResolver;
  /**
   * Decides whether a redirect target is private/internal and must not be
   * followed. Defaults to a DNS lookup checked against private ranges; tests
   * that redirect on a loopback server pass `async () => false`.
   */
  isPrivateHost?: (hostname: string) => Promise<boolean>;
  /**
   * DNS lookup used when connecting directly (no proxy). Defaults to
   * `guardedLookup`, which refuses private addresses at connect time so DNS
   * rebinding cannot slip past the earlier check. Tests that talk to a local
   * server by name pass `null` to use Node's own lookup.
   */
  connectLookup?: LookupFunction | null;
  /** Total bytes kept across history and finished jobs. Default RETAINED_BODY_BUDGET_BYTES. */
  retainedBodyBudgetBytes?: number;
  /** Most bytes of each body a history entry keeps. Default HISTORY_BODY_MAX_BYTES. */
  historyBodyMaxBytes?: number;
  /** Most response-body bytes one synchronous batch returns. Default SYNC_BATCH_BODY_BUDGET_BYTES. */
  syncBatchBodyBudgetBytes?: number;
  /** Most requests waiting in the queue. Default MAX_QUEUED_REQUESTS. */
  maxQueuedRequests?: number;
  /** Most request-body heap the waiting requests hold. Default QUEUE_BODY_BUDGET_BYTES. */
  queueBodyBudgetBytes?: number;
}

/** Whether `location` (resolved against `base`) has the same origin as `base`; null when it does not parse. */
function sameOriginOrNull(location: string, base: string): boolean | null {
  try {
    return new URL(location, base).origin === new URL(base).origin;
  } catch {
    return null;
  }
}

export class ProxiedRequestService {
  private queue: QueueItem[] = [];
  private jobs = new Map<string, ProxiedJob>();
  private activeCount = 0;
  private maxConcurrency: number;
  private cleanupInterval: ReturnType<typeof setInterval> | null = null;
  private processing = false;
  private jobCounter = 0;
  private trackingCounter = 0;
  private history: ProxiedRequestHistoryEntry[] = [];
  /** One record per finished request still holding memory, oldest first (Map keeps insertion order). */
  private retained = new Map<string, RetainedRecord>();
  private retainedKeyByJob = new Map<string, string>();
  private retainedBytes = 0;
  private readonly retainedBudget: number;
  private readonly historyBodyMax: number;
  readonly syncBatchBodyBudgetBytes: number;
  /** Highest concurrency a synchronous batch may use, from SYNC_BATCH_INFLIGHT_BUDGET_BYTES. */
  readonly syncBatchMaxConcurrency = Math.max(
    1,
    Math.min(SYNC_BATCH_MAX_CONCURRENCY, Math.floor(SYNC_BATCH_INFLIGHT_BUDGET_BYTES / MAX_RESPONSE_HEAP_BYTES)),
  );
  private readonly maxQueued: number;
  private readonly queueBodyBudget: number;
  private queuedBodyBytes = 0;

  private proxyPool = new Map<string, PoolEntry>();
  private poolSweepInterval: ReturnType<typeof setInterval> | null = null;
  private readonly POOL_IDLE_MS = 30 * 60 * 1000;     // 30 min inactivity
  private readonly POOL_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours
  private readonly POOL_SWEEP_MS = 5 * 60 * 1000;     // sweep every 5 min

  private egressResolver?: EgressResolver;
  private isPrivateHost: (hostname: string) => Promise<boolean>;
  private connectLookup: LookupFunction | undefined;

  constructor(
    private db: AppDatabase,
    options?: ProxiedRequestServiceOptions,
  ) {
    this.maxConcurrency = options?.maxConcurrency ?? 5;
    this.egressResolver = options?.egressResolver;
    this.isPrivateHost = options?.isPrivateHost ?? isPrivateHost;
    this.connectLookup = options?.connectLookup === null ? undefined : (options?.connectLookup ?? guardedLookup);
    this.retainedBudget = options?.retainedBodyBudgetBytes ?? RETAINED_BODY_BUDGET_BYTES;
    this.historyBodyMax = options?.historyBodyMaxBytes ?? HISTORY_BODY_MAX_BYTES;
    this.syncBatchBodyBudgetBytes = options?.syncBatchBodyBudgetBytes ?? SYNC_BATCH_BODY_BUDGET_BYTES;
    this.maxQueued = options?.maxQueuedRequests ?? MAX_QUEUED_REQUESTS;
    this.queueBodyBudget = options?.queueBodyBudgetBytes ?? QUEUE_BODY_BUDGET_BYTES;
  }

  /**
   * Why `requests` would not fit in the queue now, or null when they would.
   * Routes check a whole batch with this before submitting any of it.
   */
  queueRoomError(requests: Array<Pick<ProxiedHttpRequest, 'body'>>): string | null {
    if (this.queue.length + requests.length > this.maxQueued) {
      return `Request queue is full (${this.queue.length} waiting, limit ${this.maxQueued}). Try again later.`;
    }
    let bytes = 0;
    for (const r of requests) bytes += heapBytes(r.body);
    if (this.queuedBodyBytes + bytes > this.queueBodyBudget) {
      const mb = (n: number) => `${Math.round(n / (1024 * 1024))} MB`;
      return `Request queue is full: waiting request bodies would pass ${mb(this.queueBodyBudget)}. Try again later or send smaller bodies.`;
    }
    return null;
  }

  private enqueue(item: QueueItem): void {
    const full = this.queueRoomError([item.request]);
    if (full) throw new ProxiedQueueFullError(full);
    this.queuedBodyBytes += heapBytes(item.request.body);
    this.queue.push(item);
  }

  start(): void {
    this.cleanupInterval = setInterval(() => this.cleanupJobs(), 60_000);
    this.cleanupInterval.unref?.();
    this.poolSweepInterval = setInterval(() => this.sweepPool(), this.POOL_SWEEP_MS);
    this.poolSweepInterval.unref?.();
    log('Proxied request service started');
  }

  stop(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    if (this.poolSweepInterval) {
      clearInterval(this.poolSweepInterval);
      this.poolSweepInterval = null;
    }
    for (const [key, entry] of this.proxyPool) {
      this.destroyPoolEntry(key, entry);
    }
    log('Proxied request service stopped');
  }

  /**
   * Queue a request. Throws ProxiedQueueFullError (async) or rejects with it
   * (sync) when the queue has no room.
   */
  submitRequest(req: ProxiedHttpRequest, async?: boolean): Promise<ProxiedHttpResponse> | ProxiedJob {
    const room = this.queueRoomError([req]);
    if (room) {
      if (async) throw new ProxiedQueueFullError(room);
      return Promise.reject(new ProxiedQueueFullError(room));
    }
    const trackingId = this.nextTrackingId();
    const now = new Date().toISOString();

    broadcastToAll({
      type: 'proxied-request-queued',
      id: trackingId,
      url: req.url,
      method: (req.method || 'GET').toUpperCase(),
      proxyType: req.proxy.type,
      proxyLabel: this.getProxyLabel(req.proxy),
      createdAt: now,
    });

    if (async) {
      // executeItem records the outcome on the job itself, in the same step that
      // counts it against the memory budget.
      const item: QueueItem = { request: req, jobId: null, trackingId, resolve: () => {}, reject: () => {} };
      this.enqueue(item);
      const job = this.createJob();
      item.jobId = job.id;
      this.processQueue();
      return job;
    }

    return new Promise<ProxiedHttpResponse>((resolve, reject) => {
      this.enqueue({ request: req, jobId: null, trackingId, resolve, reject });
      this.processQueue();
    });
  }

  getJob(jobId: string): ProxiedJob | null {
    return this.jobs.get(jobId) ?? null;
  }

  getStatus(): {
    queueLength: number;
    activeCount: number;
    maxConcurrency: number;
    retainedBytes: number;
    retainedBudgetBytes: number;
    historyBodyMaxBytes: number;
    queuedBodyBytes: number;
    maxQueuedRequests: number;
  } {
    return {
      queueLength: this.queue.length,
      activeCount: this.activeCount,
      maxConcurrency: this.maxConcurrency,
      retainedBytes: this.retainedBytes,
      retainedBudgetBytes: this.retainedBudget,
      historyBodyMaxBytes: this.historyBodyMax,
      queuedBodyBytes: this.queuedBodyBytes,
      maxQueuedRequests: this.maxQueued,
    };
  }

  getHistory(limit?: number): ProxiedRequestHistoryEntry[] {
    const entries = [...this.history].reverse();
    return limit ? entries.slice(0, limit) : entries;
  }

  private getProxyLabel(proxy: ProxySource): string {
    switch (proxy.type) {
      case 'proxyId': return `Proxy #${proxy.proxyId}`;
      case 'nordvpn': return `NordVPN ${proxy.country}`;
      case 'inline': return withoutCredentials(proxy.url);
      case 'direct': return 'Direct';
      case 'captureSession': return `Capture session (${proxy.deviceId})`;
    }
  }

  private nextTrackingId(): string {
    this.trackingCounter++;
    return `req_${Date.now()}_${this.trackingCounter}`;
  }

  /** A history entry for a finished request, with each body capped at historyBodyMax bytes. */
  private buildHistoryEntry(
    item: QueueItem,
    startedAt: string,
    completedAt: string,
    outcome: { result: ProxiedHttpResponse } | { error: string },
  ): ProxiedRequestHistoryEntry {
    const reqBody = item.request.body != null ? truncateUtf8(item.request.body, this.historyBodyMax) : null;
    const result = 'result' in outcome ? outcome.result : null;
    const resText = result?.body != null ? truncateUtf8(result.body, this.historyBodyMax) : null;
    const resB64 = result?.bodyBase64 ? truncateBase64(result.bodyBase64, this.historyBodyMax) : null;
    const resBody = resText ?? resB64;
    return {
      id: item.trackingId,
      url: item.request.url,
      method: (item.request.method || 'GET').toUpperCase(),
      headers: item.request.headers ?? null,
      body: reqBody ? reqBody.value : null,
      proxyType: item.request.proxy.type,
      proxyLabel: this.getProxyLabel(item.request.proxy),
      status: result ? 'completed' : 'failed',
      responseStatus: result ? result.status : null,
      responseHeaders: result ? result.headers : null,
      responseBody: resText ? resText.value : null,
      responseBodyBase64: resB64 ? resB64.value : null,
      bodyTruncated: reqBody?.truncated ?? false,
      bodyBytes: reqBody ? reqBody.bytes : null,
      responseBodyTruncated: resBody?.truncated ?? false,
      responseBodyBytes: resBody ? resBody.bytes : null,
      timingMs: result ? result.timingMs : null,
      error: 'error' in outcome ? outcome.error : null,
      createdAt: startedAt,
      completedAt,
    };
  }

  /** Bytes a record holds; a string or headers object shared by history and job counts once. */
  private recordBytes(rec: RetainedRecord): number {
    const h = rec.history;
    const job = rec.jobId ? this.jobs.get(rec.jobId) : undefined;
    const r = job?.result ?? null;
    let n = 0;
    if (h) {
      n += heapBytes(h.url) + heapBytes(h.method) + headerBytes(h.headers) + heapBytes(h.body) + heapBytes(h.proxyLabel);
      n += headerBytes(h.responseHeaders) + heapBytes(h.responseBody) + base64HeapBytes(h.responseBodyBase64) + heapBytes(h.error);
    }
    if (r) {
      n += heapBytes(r.url) + heapBytes(r.proxyUsed);
      if (!h || r.headers !== h.responseHeaders) n += headerBytes(r.headers);
      if (!h || r.body !== h.responseBody) n += heapBytes(r.body);
      if (!h || (r.bodyBase64 ?? null) !== h.responseBodyBase64) n += base64HeapBytes(r.bodyBase64);
    }
    if (job?.error) n += heapBytes(job.error);
    return n;
  }

  /** Count a finished request against the budget, then trim history and evict oldest-first. */
  private retain(entry: ProxiedRequestHistoryEntry, jobId: string | null): void {
    this.history.push(entry);
    const rec: RetainedRecord = { history: entry, jobId, bytes: 0 };
    rec.bytes = this.recordBytes(rec);
    if (rec.bytes > this.retainedBudget / 2) {
      // One request over half the budget must not push (nearly) everything else out:
      // keep only what it was, not its bodies or headers.
      this.clipRecord(rec);
      rec.bytes = this.recordBytes(rec);
    }
    this.retained.set(entry.id, rec);
    if (jobId) this.retainedKeyByJob.set(jobId, entry.id);
    this.retainedBytes += rec.bytes;

    if (this.history.length > MAX_HISTORY) {
      const old = this.history.shift()!;
      const oldRec = this.retained.get(old.id);
      if (oldRec) {
        oldRec.history = null;
        this.reweigh(old.id, oldRec);
      }
    }

    for (const [key, r] of this.retained) {
      if (this.retainedBytes <= this.retainedBudget) break;
      this.evict(key, r);
    }
  }

  /** Reduce an oversized record to metadata: bodies and headers dropped, URL clipped, flags set. */
  private clipRecord(rec: RetainedRecord): void {
    const h = rec.history;
    if (h) {
      const i = this.history.indexOf(h);
      const clipped: ProxiedRequestHistoryEntry = {
        ...h,
        url: h.url.length > CLIPPED_URL_CHARS ? Buffer.from(h.url.slice(0, CLIPPED_URL_CHARS)).toString() : h.url,
        headers: null,
        body: null,
        responseHeaders: null,
        responseBody: null,
        responseBodyBase64: null,
        bodyTruncated: h.bodyBytes != null,
        responseBodyTruncated: h.responseBodyBytes != null,
      };
      if (i >= 0) this.history[i] = clipped;
      rec.history = clipped;
    }
    if (rec.jobId) {
      const job = this.jobs.get(rec.jobId);
      if (job && job.status === 'completed') {
        job.status = 'expired';
        job.result = null;
        job.error = JOB_TOO_LARGE_MESSAGE;
      }
    }
  }

  /** Recount a record after part of it went; drop it when nothing is left. */
  private reweigh(key: string, rec: RetainedRecord): void {
    this.retainedBytes -= rec.bytes;
    if (!rec.history && !rec.jobId) {
      this.retained.delete(key);
      rec.bytes = 0;
      return;
    }
    rec.bytes = this.recordBytes(rec);
    this.retainedBytes += rec.bytes;
  }

  /** Drop a whole finished request: its history entry goes and its job becomes `expired`. */
  private evict(key: string, rec: RetainedRecord): void {
    if (rec.history) {
      const i = this.history.indexOf(rec.history);
      if (i >= 0) this.history.splice(i, 1);
    }
    if (rec.jobId) {
      // A failed job holds only its error message: keep that, it frees nothing to drop it.
      const job = this.jobs.get(rec.jobId);
      if (job && job.status === 'completed') this.expireJob(job);
      this.retainedKeyByJob.delete(rec.jobId);
    }
    this.retained.delete(key);
    this.retainedBytes -= rec.bytes;
  }

  private expireJob(job: ProxiedJob): void {
    job.status = 'expired';
    job.result = null;
    job.error = JOB_EXPIRED_MESSAGE;
  }

  /** Release a job's share of its record (TTL expiry). */
  private releaseJob(jobId: string): void {
    const key = this.retainedKeyByJob.get(jobId);
    if (key === undefined) return;
    this.retainedKeyByJob.delete(jobId);
    const rec = this.retained.get(key);
    if (!rec) return;
    rec.jobId = null;
    this.reweigh(key, rec);
  }

  resolveProxy(source: ProxySource): ResolvedProxy {
    switch (source.type) {
      case 'proxyId': {
        const row = this.db
          .select()
          .from(proxies)
          .where(eq(proxies.id, source.proxyId))
          .all()[0];
        if (!row) throw new Error(`Proxy with id ${source.proxyId} not found`);
        if (!row.enabled) throw new Error(`Proxy with id ${source.proxyId} is disabled`);

        const parsed = new URL(row.url);
        if (row.username) parsed.username = row.username;
        if (row.password) parsed.password = row.password;
        const cacheKey = parsed.toString();
        // The label goes out in responses and broadcasts, so it never carries a user name or password.
        const displayUrl = parsed.username || parsed.password ? `${parsed.protocol}//${parsed.host}` : row.url;

        return this.proxyAgents(cacheKey, displayUrl);
      }
      case 'nordvpn': {
        const usernameRow = this.db
          .select()
          .from(settings)
          .where(eq(settings.key, 'nordvpn_username'))
          .all()[0];
        const passwordRow = this.db
          .select()
          .from(settings)
          .where(eq(settings.key, 'nordvpn_password'))
          .all()[0];

        if (!usernameRow || !passwordRow) {
          throw new Error('NordVPN credentials not configured');
        }

        const host = `${source.country}.socks.nordhold.net`;
        const cacheKey = `socks5://${usernameRow.value}:${passwordRow.value}@${host}:1080`;
        const displayUrl = `socks5://${host}:1080`;

        return this.getOrCreateAgent(cacheKey, () => new SocksProxyAgent(cacheKey, { keepAlive: true }), displayUrl);
      }
      case 'inline': {
        const parsed = new URL(source.url);
        const cacheKey = parsed.toString();
        // The label goes out in responses and broadcasts, so it never carries a user name or password.
        const displayUrl = withoutCredentials(source.url);

        return this.proxyAgents(cacheKey, displayUrl, source.guarded === true);
      }
      case 'direct':
        return { agent: undefined, proxyUrl: 'direct' };
      case 'captureSession': {
        // Reproduce the capturing device's egress: same proxy + TLS profile the
        // app's own traffic used. If the device isn't capturing (or no resolver
        // is wired) we can't know its egress — fall back to direct and say so in
        // proxyUsed rather than fail the replay.
        const egress = this.egressResolver?.getEgress(source.deviceId) ?? null;
        if (!egress) {
          return {
            agent: undefined,
            proxyUrl: `capture session (device ${source.deviceId} not capturing — direct)`,
          };
        }
        const profileTag = egress.tlsProfile && egress.tlsProfile !== 'default'
          ? `, ${egress.tlsProfile}`
          : '';
        if (egress.proxyMode === 'nordvpn' && egress.proxyCountry) {
          // Reuse the exact NordVPN branch (credential lookup + SOCKS agent pool).
          const inner = this.resolveProxy({ type: 'nordvpn', country: egress.proxyCountry });
          return {
            agent: inner.agent,
            proxyUrl: `capture session (nordvpn:${egress.proxyCountry}${profileTag})`,
            tlsProfile: egress.tlsProfile,
          };
        }
        // 'normal' upstream mode picks a proxy from the rotating pool per
        // mitmproxy process — that exact selection isn't recorded in egress, so
        // it can't be reproduced deterministically here. Both 'none' and
        // 'normal' therefore egress directly; the label distinguishes them.
        const modeNote = egress.proxyMode === 'normal'
          ? 'normal upstream not reproducible — direct'
          : 'direct';
        return {
          agent: undefined,
          proxyUrl: `capture session (${modeNote}${profileTag})`,
          tlsProfile: egress.tlsProfile,
        };
      }
      default:
        throw new Error(`Unknown proxy source type: ${(source as any).type}`);
    }
  }

  async makeRequest(
    req: ProxiedHttpRequest,
    proxy: ResolvedProxy,
  ): Promise<ProxiedHttpResponse> {
    const startTime = Date.now();
    const method = (req.method || 'GET').toUpperCase();
    const followRedirects = req.followRedirects !== false;
    // Clamped here as well as refused at the route, so no caller can get round them.
    const { timeout, maxRedirects } = effectiveProxiedRequestLimits(req);

    let currentUrl = req.url;
    let currentMethod = method;
    let currentBody = req.body ?? null;
    let currentHeaders: Record<string, string> = req.headers ?? {};
    let redirectCount = 0;

    // Effective TLS profile: an explicit request-level profile wins; otherwise
    // inherit whatever the resolved proxy implied (captureSession derives it
    // from the session). undefined = Node's stock TLS.
    const tlsProfile: TlsProfileName | undefined = req.tlsProfile ?? proxy.tlsProfile;

    while (true) {
      const result = await this.doSingleRequest(
        currentUrl,
        currentMethod,
        currentHeaders,
        currentBody,
        timeout,
        proxy,
        tlsProfile,
      );

      // A 307/308 re-sends the body. Never carry a body (it may hold put-back values) to another
      // origin: answer with the redirect itself instead of following it.
      const carriesBodyAcross =
        (result.statusCode === 307 || result.statusCode === 308) &&
        currentBody != null && currentBody.length > 0 &&
        typeof result.headers.location === 'string' &&
        sameOriginOrNull(result.headers.location, currentUrl) === false;
      if (
        followRedirects &&
        !carriesBodyAcross &&
        result.statusCode &&
        [301, 302, 303, 307, 308].includes(result.statusCode) &&
        result.headers.location
      ) {
        if (redirectCount >= maxRedirects) {
          throw new Error(`Max redirects (${maxRedirects}) exceeded`);
        }
        redirectCount++;

        const location = result.headers.location;
        const previousOrigin = new URL(currentUrl).origin;
        currentUrl = new URL(location, currentUrl).toString();
        // Like curl and browsers: credentials go only to the origin they were sent to, never on to another one.
        // A Host header named the old site; the new one gets its own.
        if (new URL(currentUrl).origin !== previousOrigin) {
          currentHeaders = Object.fromEntries(
            Object.entries(withoutSecretHeaders(currentHeaders)).filter(([k]) => !/^(host|:authority)$/i.test(k)),
          );
        }
        // The route checks only the first URL; a public URL must not be able to redirect us inward.
        if (await this.isPrivateHost(new URL(currentUrl).hostname)) {
          throw new Error('Redirect to a private/internal network address is not allowed');
        }

        if ([301, 302, 303].includes(result.statusCode)) {
          currentMethod = 'GET';
          currentBody = null;
        }
        continue;
      }

      const timingMs = Date.now() - startTime;

      // Decompress response body based on Content-Encoding header
      let body = result.body;
      const contentEncoding = (result.headers['content-encoding'] || '').toLowerCase().trim();
      if (contentEncoding && body.length > 0) {
        try {
          // The wire cap alone does not bound a compressed body: a few MB can inflate to gigabytes.
          const limit = { maxOutputLength: MAX_RESPONSE_SIZE };
          if (contentEncoding === 'gzip' || contentEncoding === 'x-gzip') {
            body = Buffer.from(zlib.gunzipSync(body, limit));
          } else if (contentEncoding === 'deflate') {
            body = Buffer.from(zlib.inflateSync(body, limit));
          } else if (contentEncoding === 'br') {
            body = Buffer.from(zlib.brotliDecompressSync(body, limit));
          }
        } catch (e: any) {
          if (e?.code === 'ERR_BUFFER_TOO_LARGE') {
            throw new Error('Response too large (>50MB decompressed)');
          }
          log(`Failed to decompress ${contentEncoding} response: ${e}`);
        }
      }

      const contentType = (result.headers['content-type'] || '').toLowerCase();
      const isText = contentType.includes('text') ||
        contentType.includes('json') ||
        contentType.includes('xml') ||
        contentType.includes('javascript') ||
        contentType.includes('html') ||
        contentType.includes('css') ||
        contentType.includes('svg') ||
        contentType.includes('yaml') ||
        contentType.includes('form-urlencoded');

      const responseHeaders: Record<string, string> = {};
      for (const [key, val] of Object.entries(result.headers)) {
        if (val !== undefined) {
          responseHeaders[key] = Array.isArray(val) ? val.join(', ') : val;
        }
      }

      return {
        status: result.statusCode!,
        headers: responseHeaders,
        body: isText ? body.toString('utf-8') : null,
        bodyBase64: isText ? null : body.toString('base64'),
        url: currentUrl,
        timingMs,
        proxyUsed: proxy.proxyUrl,
      };
    }
  }

  /**
   * Agents for one proxy URL. The agent class follows the TARGET's scheme, not
   * the proxy's: an https target always goes through a CONNECT tunnel, so TLS
   * runs end to end and the proxy never sees the request, whatever the proxy
   * URL's scheme. Only plain-http targets are sent to the proxy in absolute form.
   */
  private proxyAgents(proxyUrl: string, displayUrl: string, guarded = false): ResolvedProxy {
    const protocol = new URL(proxyUrl).protocol;
    // A guarded proxy is connected through the same checked lookup as a direct
    // request, so its name cannot be rebound to a private address after the route's check.
    const lookup = guarded ? (this.connectLookup ?? guardedLookup) : undefined;
    if (protocol === 'socks5:' || protocol === 'socks5h:' || protocol === 'socks4:') {
      const key = guarded ? `${proxyUrl} guarded` : proxyUrl;
      // `socks` spreads socketOptions into net.connect for the proxy itself.
      const socksOpts = lookup ? { keepAlive: true, socketOptions: { lookup } as any } : { keepAlive: true };
      return this.getOrCreateAgent(key, () => new SocksProxyAgent(proxyUrl, socksOpts), displayUrl);
    }
    const opts = lookup ? { keepAlive: true, lookup } : { keepAlive: true };
    const suffix = guarded ? ' guarded' : '';
    const plain = this.getOrCreateAgent(
      `${proxyUrl} http${suffix}`,
      () => new HttpProxyAgent(proxyUrl, opts) as unknown as http.Agent,
      displayUrl,
    );
    const tunnel = this.getOrCreateAgent(
      `${proxyUrl} connect${suffix}`,
      () => new HttpsProxyAgent(proxyUrl, opts) as unknown as http.Agent,
      displayUrl,
    );
    return { agent: plain.agent, tlsAgent: tunnel.agent, proxyUrl: displayUrl };
  }

  private getOrCreateAgent(cacheKey: string, factory: () => http.Agent, displayUrl: string): ResolvedProxy {
    const existing = this.proxyPool.get(cacheKey);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return { agent: existing.agent, proxyUrl: existing.displayUrl };
    }

    const agent = factory();
    const now = Date.now();
    this.proxyPool.set(cacheKey, {
      agent,
      displayUrl,
      createdAt: now,
      lastUsedAt: now,
    });
    log(`Pool: created agent for ${displayUrl} (pool size: ${this.proxyPool.size})`);
    return { agent, proxyUrl: displayUrl };
  }

  sweepPool(): void {
    const now = Date.now();
    for (const [key, entry] of this.proxyPool) {
      const idle = now - entry.lastUsedAt;
      const age = now - entry.createdAt;
      if (idle > this.POOL_IDLE_MS) {
        log(`Pool: evicting idle agent for ${entry.displayUrl} (idle ${Math.round(idle / 1000)}s)`);
        this.destroyPoolEntry(key, entry);
      } else if (age > this.POOL_MAX_AGE_MS) {
        log(`Pool: evicting expired agent for ${entry.displayUrl} (age ${Math.round(age / 1000)}s)`);
        this.destroyPoolEntry(key, entry);
      }
    }
  }

  private destroyPoolEntry(key: string, entry: PoolEntry): void {
    entry.agent.destroy();
    this.proxyPool.delete(key);
  }

  private findClientCertForHostname(hostname: string): { certPem: string; keyPem: string } | null {
    const certs = this.db.select().from(clientCerts).where(eq(clientCerts.enabled, true)).all();
    for (const cert of certs) {
      const hostnames: string[] = JSON.parse(cert.hostnames);
      if (hostnames.includes(hostname)) {
        return { certPem: cert.certPem, keyPem: cert.keyPem };
      }
    }
    return null;
  }

  /**
   * Build the Node request options for a single hop. Extracted from
   * doSingleRequest so the TLS-profile / client-cert wiring is unit-testable
   * without spying on the (non-configurable) https.request namespace binding.
   */
  private buildRequestOptions(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
    proxy: ResolvedProxy,
    tlsProfile?: TlsProfileName,
  ): { options: http.RequestOptions; isHttps: boolean } {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';

    const reqHeaders = { ...headers };
    // Header names are case-insensitive: a caller's `Content-Length` must not get a second length beside it.
    const hasLength = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length');
    if (body && !hasLength) {
      reqHeaders['content-length'] = Buffer.byteLength(body).toString();
    }

    const agent = isHttps ? (proxy.tlsAgent ?? proxy.agent) : proxy.agent;
    const options: http.RequestOptions = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders,
      agent,
    };
    // Direct connections resolve the name here, so pin them to a checked address.
    // Through a proxy the proxy resolves the name, and this lookup is never called.
    if (!agent && this.connectLookup) options.lookup = this.connectLookup;

    if (isHttps && parsed.hostname) {
      // TLS names the URL's host. Left unset, Node takes the name from a Host
      // header, so a caller's Host could pick (and verify) another site's
      // certificate on the same address. An IP host sends no SNI.
      const tlsHost = parsed.hostname.replace(/^\[|\]$/g, '');
      (options as https.RequestOptions).servername = net.isIP(tlsHost) ? '' : tlsHost;

      const clientCert = this.findClientCertForHostname(parsed.hostname);
      if (clientCert) {
        (options as any).cert = clientCert.certPem;
        (options as any).key = clientCert.keyPem;
      }

      // Pose the requested client TLS cipher profile (chrome/okhttp). This is
      // cipher-list parity, NOT byte-exact JA3 — Node/OpenSSL can't control
      // GREASE or extension ordering, and exposes no per-request TLS 1.3
      // ciphersuite option. Same fidelity limit the capture session itself has
      // (mitmproxy's spoof is also cipher-list-level). Only applies to https.
      const profile = getTlsProfile(tlsProfile);
      if (profile) {
        Object.assign(options, tlsProfileToNodeOptions(profile));
      }
    }

    return { options, isHttps };
  }

  private doSingleRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
    timeout: number,
    proxy: ResolvedProxy,
    tlsProfile?: TlsProfileName,
  ): Promise<{ statusCode: number | undefined; headers: Record<string, string>; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const { options, isHttps } = this.buildRequestOptions(url, method, headers, body, proxy, tlsProfile);
      const requestFn = isHttps ? https.request : http.request;

      const req = requestFn(options, (res) => {
        const chunks: Buffer[] = [];
        let totalSize = 0;

        res.on('data', (chunk: Buffer) => {
          totalSize += chunk.length;
          if (totalSize > MAX_RESPONSE_SIZE) {
            req.destroy(new Error('Response too large (>50MB)'));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          const responseHeaders: Record<string, string> = {};
          for (const [key, val] of Object.entries(res.headers)) {
            if (val !== undefined) {
              responseHeaders[key] = Array.isArray(val) ? val.join(', ') : val;
            }
          }
          resolve({
            statusCode: res.statusCode,
            headers: responseHeaders,
            body: Buffer.concat(chunks),
          });
        });

        res.on('error', reject);
      });

      req.setTimeout(timeout, () => {
        req.destroy(new Error(`Request timeout after ${timeout}ms`));
      });

      req.on('error', reject);

      if (body) {
        req.write(body);
      }
      req.end();
    });
  }

  private createJob(): ProxiedJob {
    this.jobCounter++;
    const id = `job_${Date.now()}_${this.jobCounter}`;
    const job: ProxiedJob = {
      id,
      status: 'pending',
      createdAt: new Date().toISOString(),
      completedAt: null,
      result: null,
      error: null,
    };
    this.jobs.set(id, job);
    return job;
  }

  private processQueue(): void {
    if (this.processing) return;
    this.processing = true;

    while (this.queue.length > 0 && this.activeCount < this.maxConcurrency) {
      const item = this.queue.shift()!;
      this.queuedBodyBytes -= heapBytes(item.request.body);
      this.activeCount++;

      if (item.jobId) {
        const job = this.jobs.get(item.jobId);
        if (job) job.status = 'running';
      }

      this.executeItem(item).finally(() => {
        this.activeCount--;
        this.processing = false;
        this.processQueue();
      });
    }

    this.processing = false;
  }

  private async executeItem(item: QueueItem): Promise<void> {
    const startedAt = new Date().toISOString();
    // Whatever goes wrong below, the caller must get an answer: a sync send or batch waits on it.
    let settled = false;
    try {
      broadcastToAll({
        type: 'proxied-request-started',
        id: item.trackingId,
        startedAt,
      });

      let result: ProxiedHttpResponse | null = null;
      let failure: Error | null = null;
      try {
        const proxy = this.resolveProxy(item.request.proxy);
        result = await this.makeRequest(item.request, proxy);
      } catch (err: any) {
        failure = err instanceof Error ? err : new Error(String(err?.message ?? err));
      }

      const completedAt = new Date().toISOString();
      const job = item.jobId ? this.jobs.get(item.jobId) : undefined;

      if (result) {
        const responseSize = result.body
          ? Buffer.byteLength(result.body, 'utf-8')
          : result.bodyBase64
            ? Math.ceil((result.bodyBase64.length * 3) / 4)
            : 0;
        broadcastToAll({
          type: 'proxied-request-completed',
          id: item.trackingId,
          status: result.status,
          timingMs: result.timingMs,
          responseSize,
          proxyUsed: result.proxyUsed,
          completedAt,
        });
        if (job) {
          job.status = 'completed';
          job.completedAt = completedAt;
          job.result = result;
        }
        this.retainSafely(item, startedAt, completedAt, { result }, job);
        settled = true;
        item.resolve(result);
      } else {
        const message = failure!.message;
        broadcastToAll({
          type: 'proxied-request-failed',
          id: item.trackingId,
          error: message,
          completedAt,
        });
        if (job) {
          job.status = 'failed';
          job.completedAt = completedAt;
          job.error = message;
        }
        this.retainSafely(item, startedAt, completedAt, { error: message }, job);
        settled = true;
        item.reject(failure!);
      }
    } catch (e: any) {
      logError(`Proxied request ${item.trackingId} failed unexpectedly: ${String(e?.message ?? e)}`);
    } finally {
      if (!settled) {
        // Nothing counted this job's result against the budget, so it does not keep one.
        const job = item.jobId ? this.jobs.get(item.jobId) : undefined;
        if (job && job.status !== 'failed' && job.status !== 'expired') {
          job.status = 'failed';
          job.completedAt = new Date().toISOString();
          job.result = null;
          job.error = 'Proxied request failed unexpectedly';
        }
        item.reject(new Error('Proxied request failed unexpectedly'));
      }
    }
  }

  /**
   * Record a finished request in history and the budget. If that fails, the
   * request is still answered; a job result that could not be counted is
   * dropped, so nothing outside the budget stays in memory.
   */
  private retainSafely(
    item: QueueItem,
    startedAt: string,
    completedAt: string,
    outcome: { result: ProxiedHttpResponse } | { error: string },
    job: ProxiedJob | undefined,
  ): void {
    try {
      this.retain(this.buildHistoryEntry(item, startedAt, completedAt, outcome), job ? job.id : null);
    } catch (e: any) {
      logError(`Could not record proxied request ${item.trackingId} in history: ${String(e?.message ?? e)}`);
      if (job && job.status === 'completed') this.expireJob(job);
    }
  }

  private cleanupJobs(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      // A finished job's life runs from when it finished, not from when it was queued.
      const finishedAge = job.completedAt ? now - new Date(job.completedAt).getTime() : null;
      if (job.status === 'expired' || job.status === 'failed') {
        // A failed job keeps its own reason; it holds no body, so only its record is released.
        if (job.status === 'failed' && finishedAge !== null && finishedAge > COMPLETED_JOB_TTL_MS) this.releaseJob(id);
        if ((finishedAge ?? now - new Date(job.createdAt).getTime()) > EXPIRED_JOB_TTL_MS) this.jobs.delete(id);
      } else if (job.status === 'completed') {
        if (finishedAge !== null && finishedAge > COMPLETED_JOB_TTL_MS) {
          // Keep a small tombstone so a late poll is told the result expired, not that the job never existed.
          this.expireJob(job);
          this.releaseJob(id);
        }
      } else if (now - new Date(job.createdAt).getTime() > UNFINISHED_JOB_TTL_MS) {
        this.jobs.delete(id);
      }
    }
  }
}

/** A proxy URL fit to show: scheme and host only when it carries a user name or password. */
/** Headers without the ones that carry credentials (Authorization, Cookie, API keys, tokens). */
export function withoutSecretHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (!isSecretHeader(k)) out[k] = v;
  return out;
}

export function withoutCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? `${parsed.protocol}//${parsed.host}` : url;
  } catch {
    return '[invalid proxy url]';
  }
}
