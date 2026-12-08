import { registerEndpoint } from './api-service';
import type { AppDatabase } from '../db/index';
import { heapBytes, type ProxiedRequestService } from '../services/proxied-request-service';
import type { ProxiedHttpRequest } from '../../shared/types/api';
import { isValidCountryCode } from '../utils/validators';
import { isPrivateHost, PRIVATE_ADDRESS_ERROR } from '../utils/private-host';
import type { AuthUser } from '../auth/bearer';
import { proxiedRequestLimitError } from '../services/proxied-request-limits';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import {
  assertNoNewPlaceholder,
  assertSameOrigin,
  countPlaceholders,
  restoreBody,
  restoreHeaders,
  restoreUrl,
} from '../services/masked-restore';

/** Turn a captured or saved request id from the body into an integer, or explain why not. */
function sourceId(raw: unknown, field: string): number | string {
  const id = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  return typeof id === 'number' && Number.isInteger(id) ? id : `${field} must be an integer id`;
}

/**
 * `fromTrafficId` / `fromSavedTrafficId`: the request was copied from a
 * captured or saved request that agent tools showed masked. Put each
 * placeholder back from that row (URL, headers, body) and refuse any that
 * cannot be matched, so it is never sent. Values are only put back for the
 * row's own origin. Requests without either field are returned unchanged.
 */
export function restoreFromCapture(
  db: AppDatabase,
  body: any,
): { ok: true; body: any; restored: boolean } | { ok: false; status: number; error: string } {
  if (!body || typeof body !== 'object') return { ok: true, body, restored: false };
  const { fromTrafficId, fromSavedTrafficId, ...rest } = body;
  if (fromTrafficId === undefined && fromSavedTrafficId === undefined) return { ok: true, body, restored: false };
  if (fromTrafficId !== undefined && fromSavedTrafficId !== undefined) {
    return { ok: false, status: 400, error: 'give fromTrafficId or fromSavedTrafficId, not both' };
  }

  let row: { url: string; method: string; headers: string | null; body: string | null } | undefined;
  let source: string;
  if (fromTrafficId !== undefined) {
    const id = sourceId(fromTrafficId, 'fromTrafficId');
    if (typeof id === 'string') return { ok: false, status: 400, error: id };
    source = `captured request ${id}`;
    row = db
      .select({ url: schema.capturedTraffic.requestUrl, method: schema.capturedTraffic.requestMethod, headers: schema.capturedTraffic.requestHeaders, body: schema.capturedTraffic.requestBody })
      .from(schema.capturedTraffic)
      .where(eq(schema.capturedTraffic.id, id))
      .get();
  } else {
    const id = sourceId(fromSavedTrafficId, 'fromSavedTrafficId');
    if (typeof id === 'string') return { ok: false, status: 400, error: id };
    source = `saved request ${id}`;
    row = db
      .select({ url: schema.savedTraffic.url, method: schema.savedTraffic.method, headers: schema.savedTraffic.requestHeaders, body: schema.savedTraffic.requestBody })
      .from(schema.savedTraffic)
      .where(eq(schema.savedTraffic.id, id))
      .get();
  }
  if (!row) return { ok: false, status: 404, error: `${source} not found` };

  const hint = `Copy it unchanged from ${source} to have it put back, or give a real value.`;
  const headerValues = rest.headers && typeof rest.headers === 'object' ? Object.values(rest.headers) : [];
  const placeholders = [rest.url, rest.body, ...headerValues].reduce((n: number, v) => n + countPlaceholders(v), 0);
  try {
    if (placeholders > 0) assertSameOrigin(rest.url, row.url, `This request (from ${source})`);
    const method = typeof rest.method === 'string' && rest.method.trim() ? rest.method.trim().toUpperCase() : 'GET';
    const urlOptions = { sameMethod: method === row.method.toUpperCase() };
    if (typeof rest.url === 'string') {
      // Path, query and fragment values go back only for the source's own method and path.
      rest.url = restoreUrl(rest.url, row.url, urlOptions);
      assertNoNewPlaceholder('url', rest.url, row.url, hint);
    }
    if (rest.headers && typeof rest.headers === 'object' && !Array.isArray(rest.headers)) {
      rest.headers = restoreHeaders(rest.headers, row.headers, hint, urlOptions);
    }
    if (typeof rest.body === 'string') {
      rest.body = restoreBody(rest.body, row.body);
      assertNoNewPlaceholder('body', rest.body, row.body, hint);
    }
    if (placeholders > 0) assertHostHeaderMatches(rest.url, rest.headers, source);
  } catch (err) {
    return { ok: false, status: 400, error: (err as Error).message };
  }
  return { ok: true, body: rest, restored: placeholders > 0 };
}

/**
 * A Host header picks the site a shared server or CDN answers for (and, left
 * to Node, the TLS name), so put-back values must not go out under a Host other
 * than the URL's own.
 */
export function assertHostHeaderMatches(url: unknown, headers: unknown, source: string): void {
  if (typeof url !== 'string' || !headers || typeof headers !== 'object' || Array.isArray(headers)) return;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return; // validateProxiedRequest refuses it
  }
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    const lower = name.toLowerCase();
    if (lower !== 'host' && lower !== ':authority') continue;
    let host: string | null = null;
    try {
      host = new URL(`${target.protocol}//${String(value).trim()}`).host;
    } catch {
      host = null;
    }
    if (host !== target.host) {
      throw new Error(
        `The ${name} header (${String(value)}) names a different host from the URL (${target.host}). ` +
          `Values put back from ${source} go only to its own host: remove ${name}, or set it to ${target.host}.`,
      );
    }
  }
}

/**
 * Where the request may go, given who asked. Refuses private targets; refuses a
 * caller-named (inline) proxy on a private address unless the caller is a
 * signed-in person in the UI; and never sends put-back capture values to an
 * inline proxy over plain http, where that proxy would read them. Marks the
 * inline proxy `guarded` (or not) itself, ignoring any value the caller sent.
 */
export async function egressError(
  request: ProxiedHttpRequest,
  restored: boolean,
  caller: AuthUser | undefined,
): Promise<string | null> {
  const target = new URL(request.url);
  if (await isPrivateHost(target.hostname)) return PRIVATE_ADDRESS_ERROR;

  const proxy = request.proxy as { type: string; url?: string; guarded?: boolean };
  if (proxy.type !== 'inline' || typeof proxy.url !== 'string') return null;

  const trusted = caller?.via === 'session' && !caller.internal;
  request.proxy = trusted ? { type: 'inline', url: proxy.url } : { type: 'inline', url: proxy.url, guarded: true };
  if (!trusted && (await isPrivateHost(new URL(proxy.url).hostname))) {
    return 'proxy.url is on a private/internal network address; only a signed-in user in the UI may use one. Use a stored proxy (proxyId) instead';
  }
  if (restored && target.protocol === 'http:') {
    return 'Values put back from a capture are not sent to an inline proxy over plain http, where the proxy could read them. Use https, a stored proxy (proxyId), or direct';
  }
  return null;
}

function validateProxiedRequest(body: any): { valid: true; request: ProxiedHttpRequest } | { valid: false; error: string } {
  if (!body.url || typeof body.url !== 'string') {
    return { valid: false, error: 'url is required and must be a string' };
  }

  try {
    new URL(body.url);
  } catch {
    return { valid: false, error: 'url is not a valid URL' };
  }

  const limitError = proxiedRequestLimitError(body);
  if (limitError) return { valid: false, error: limitError };

  if (body.body !== undefined && body.body !== null && typeof body.body !== 'string') {
    return { valid: false, error: 'body must be a string (send JSON as text)' };
  }

  if (!body.proxy || typeof body.proxy !== 'object') {
    return { valid: false, error: 'proxy is required' };
  }

  const { proxy } = body;
  if (!proxy.type || !['proxyId', 'nordvpn', 'inline', 'direct', 'captureSession'].includes(proxy.type)) {
    return { valid: false, error: 'proxy.type must be one of: proxyId, nordvpn, inline, direct, captureSession' };
  }

  if (proxy.type === 'proxyId') {
    if (typeof proxy.proxyId !== 'number' || !Number.isInteger(proxy.proxyId)) {
      return { valid: false, error: 'proxy.proxyId must be an integer' };
    }
  } else if (proxy.type === 'nordvpn') {
    if (!proxy.country || typeof proxy.country !== 'string') {
      return { valid: false, error: 'proxy.country is required for nordvpn type' };
    }
    if (!isValidCountryCode(proxy.country)) {
      return { valid: false, error: 'Invalid country code' };
    }
  } else if (proxy.type === 'inline') {
    if (!proxy.url || typeof proxy.url !== 'string') {
      return { valid: false, error: 'proxy.url is required for inline type' };
    }
    try {
      new URL(proxy.url);
    } catch {
      return { valid: false, error: 'proxy.url is not a valid URL' };
    }
  } else if (proxy.type === 'captureSession') {
    if (!proxy.deviceId || typeof proxy.deviceId !== 'string') {
      return { valid: false, error: 'proxy.deviceId is required for captureSession type' };
    }
  }

  // tlsProfile is optional for every source. captureSession auto-derives it from
  // the session when omitted; any source may set it explicitly.
  if (body.tlsProfile !== undefined && !['chrome', 'okhttp', 'default'].includes(body.tlsProfile)) {
    return { valid: false, error: "tlsProfile must be one of: chrome, okhttp, default" };
  }

  return {
    valid: true,
    request: {
      url: body.url,
      method: body.method,
      headers: body.headers,
      body: body.body,
      timeout: body.timeout,
      followRedirects: body.followRedirects,
      maxRedirects: body.maxRedirects,
      proxy: body.proxy,
      tlsProfile: body.tlsProfile,
    },
  };
}

/** Heap a response body takes, counted as the service counts it (2 bytes per text unit, 1 per base64 character). */
function responseBodyBytes(r: { body?: string | null; bodyBase64?: string | null } | null | undefined): number {
  if (!r) return 0;
  return heapBytes(r.body) + (r.bodyBase64 ? r.bodyBase64.length : 0);
}

function budgetLabel(budget: number): string {
  return budget >= 1024 * 1024 ? `${Math.round(budget / (1024 * 1024))} MB` : `${budget} bytes`;
}

function batchBodyBudgetError(budget: number): string {
  return `Response not returned: this batch's response bodies passed ${budgetLabel(budget)}, so the batch stopped. It is in the history (body capped); send large requests in smaller batches.`;
}

function batchNotSentError(budget: number): string {
  return `Not sent: this batch's response bodies passed ${budgetLabel(budget)} before this request started. Send it in a smaller batch.`;
}

export function registerProxiedRequestEndpoints(
  db: AppDatabase,
  service: ProxiedRequestService,
): void {
  // POST /v1/proxied-request — single request
  registerEndpoint('POST', '/v1/proxied-request', async (req, res) => {
    const restored = restoreFromCapture(db, req.body);
    if (!restored.ok) {
      res.status(restored.status).json({ success: false, error: restored.error });
      return;
    }
    const validation = validateProxiedRequest(restored.body);
    if (!validation.valid) {
      res.status(400).json({ success: false, error: validation.error });
      return;
    }

    const egress = await egressError(validation.request, restored.restored, (req as any).authUser);
    if (egress) {
      res.status(400).json({ success: false, error: egress });
      return;
    }

    const isAsync = req.query.async === 'true';

    const full = service.queueRoomError([validation.request]);
    if (full) {
      res.status(429).json({ success: false, error: full });
      return;
    }

    if (isAsync) {
      const job = service.submitRequest(validation.request, true);
      res.status(202).json({ success: true, data: job });
      return;
    }

    try {
      const result = await (service.submitRequest(validation.request, false) as Promise<any>);
      res.json({ success: true, data: result });
    } catch (err: any) {
      res.status(err?.status === 429 ? 429 : 502).json({ success: false, error: err.message });
    }
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/proxied-request/job/:id — poll async job
  registerEndpoint('GET', '/v1/proxied-request/job/:id', (req, res) => {
    const job = service.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ success: false, error: 'Job not found' });
      return;
    }
    res.json({ success: true, data: job });
  }, { requires: ['core.traffic:read'] });

  // POST /v1/proxied-request/batch — batch requests
  registerEndpoint('POST', '/v1/proxied-request/batch', async (req, res) => {
    const { requests, concurrency, async: isAsync } = req.body;

    if (!Array.isArray(requests)) {
      res.status(400).json({ success: false, error: 'requests must be an array' });
      return;
    }

    if (requests.length === 0) {
      res.status(400).json({ success: false, error: 'requests array must not be empty' });
      return;
    }

    if (requests.length > 100) {
      res.status(400).json({ success: false, error: 'Maximum 100 requests per batch' });
      return;
    }

    // Validate all requests first
    const validated: ProxiedHttpRequest[] = [];
    const restoredFlags: boolean[] = [];
    for (let i = 0; i < requests.length; i++) {
      const restored = restoreFromCapture(db, requests[i]);
      if (!restored.ok) {
        res.status(restored.status).json({ success: false, error: `Request at index ${i}: ${restored.error}` });
        return;
      }
      const v = validateProxiedRequest(restored.body);
      if (!v.valid) {
        res.status(400).json({ success: false, error: `Request at index ${i}: ${v.error}` });
        return;
      }
      validated.push(v.request);
      restoredFlags.push(restored.restored);
    }

    // Egress check: private targets, inline proxies, put-back values over plain http
    for (let i = 0; i < validated.length; i++) {
      const egress = await egressError(validated[i], restoredFlags[i], (req as any).authUser);
      if (egress) {
        res.status(400).json({ success: false, error: `Request at index ${i}: ${egress}` });
        return;
      }
    }

    if (isAsync) {
      // All or nothing: a batch that does not fit is refused before any of it is queued.
      const full = service.queueRoomError(validated);
      if (full) {
        res.status(429).json({ success: false, error: full });
        return;
      }
      const jobs = validated.map((r, index) => {
        const job = service.submitRequest(r, true);
        return { index, jobId: (job as any).id };
      });
      res.status(202).json({ success: true, data: { jobs } });
      return;
    }

    // Sync batch. The whole answer is held in memory until it is sent, so:
    // - concurrency is capped so the responses in flight fit SYNC_BATCH_INFLIGHT_BUDGET_BYTES;
    // - each response is counted as it arrives, and once the bodies pass the
    //   batch budget the batch stops: that response and any still in flight come
    //   back as errors, and requests not yet started are not sent.
    const asked = typeof concurrency === 'number' && Number.isFinite(concurrency) ? Math.floor(concurrency) : 5;
    const batchConcurrency = Math.min(Math.max(asked, 1), service.syncBatchMaxConcurrency);
    const bodyBudget = service.syncBatchBodyBudgetBytes;
    const results: Array<{ index: number; result?: any; error?: string }> = new Array(validated.length);
    let next = 0;
    let bodyBytes = 0;
    let spent = false;

    const worker = async (): Promise<void> => {
      while (next < validated.length) {
        const i = next++;
        if (spent) {
          results[i] = { index: i, error: batchNotSentError(bodyBudget) };
          continue;
        }
        try {
          const result = await (service.submitRequest(validated[i], false) as Promise<any>);
          const size = responseBodyBytes(result);
          if (spent || bodyBytes + size > bodyBudget) {
            spent = true;
            results[i] = { index: i, error: batchBodyBudgetError(bodyBudget) };
            continue;
          }
          bodyBytes += size;
          results[i] = { index: i, result };
        } catch (err: any) {
          results[i] = { index: i, error: String(err?.message ?? err) };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(batchConcurrency, validated.length) }, worker));

    // `concurrency` is what the batch actually ran with, after the in-flight cap.
    res.json({ success: true, data: { results, concurrency: batchConcurrency } });
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/proxied-request/status — service status
  registerEndpoint('GET', '/v1/proxied-request/status', (_req, res) => {
    res.json({ success: true, data: service.getStatus() });
  }, { requires: ['core.traffic:read'] });

  // GET /v1/proxied-request/history — request history
  registerEndpoint('GET', '/v1/proxied-request/history', (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 200);
    res.json({ success: true, data: service.getHistory(limit) });
  }, { requires: ['core.traffic:read'] });
}
