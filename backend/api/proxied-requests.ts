import { registerEndpoint } from './api-service';
import type { AppDatabase } from '../db/index';
import type { ProxiedRequestService } from '../services/proxied-request-service';
import type { ProxiedHttpRequest } from '../../shared/types/api';
import { isValidCountryCode } from '../utils/validators';
import { isPrivateHost } from '../utils/private-host';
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
): { ok: true; body: any } | { ok: false; status: number; error: string } {
  if (!body || typeof body !== 'object') return { ok: true, body };
  const { fromTrafficId, fromSavedTrafficId, ...rest } = body;
  if (fromTrafficId === undefined && fromSavedTrafficId === undefined) return { ok: true, body };
  if (fromTrafficId !== undefined && fromSavedTrafficId !== undefined) {
    return { ok: false, status: 400, error: 'give fromTrafficId or fromSavedTrafficId, not both' };
  }

  let row: { url: string; headers: string | null; body: string | null } | undefined;
  let source: string;
  if (fromTrafficId !== undefined) {
    const id = sourceId(fromTrafficId, 'fromTrafficId');
    if (typeof id === 'string') return { ok: false, status: 400, error: id };
    source = `captured request ${id}`;
    row = db
      .select({ url: schema.capturedTraffic.requestUrl, headers: schema.capturedTraffic.requestHeaders, body: schema.capturedTraffic.requestBody })
      .from(schema.capturedTraffic)
      .where(eq(schema.capturedTraffic.id, id))
      .get();
  } else {
    const id = sourceId(fromSavedTrafficId, 'fromSavedTrafficId');
    if (typeof id === 'string') return { ok: false, status: 400, error: id };
    source = `saved request ${id}`;
    row = db
      .select({ url: schema.savedTraffic.url, headers: schema.savedTraffic.requestHeaders, body: schema.savedTraffic.requestBody })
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
    if (typeof rest.url === 'string') {
      rest.url = restoreUrl(rest.url, row.url);
      assertNoNewPlaceholder('url', rest.url, row.url, hint);
    }
    if (rest.headers && typeof rest.headers === 'object' && !Array.isArray(rest.headers)) {
      rest.headers = restoreHeaders(rest.headers, row.headers, hint);
    }
    if (typeof rest.body === 'string') {
      rest.body = restoreBody(rest.body, row.body);
      assertNoNewPlaceholder('body', rest.body, row.body, hint);
    }
  } catch (err) {
    return { ok: false, status: 400, error: (err as Error).message };
  }
  return { ok: true, body: rest };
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

    const targetHostname = new URL(validation.request.url).hostname;
    if (await isPrivateHost(targetHostname)) {
      res.status(400).json({ success: false, error: 'Requests to private/internal network addresses are not allowed' });
      return;
    }

    const isAsync = req.query.async === 'true';

    if (isAsync) {
      const job = service.submitRequest(validation.request, true);
      res.status(202).json({ success: true, data: job });
      return;
    }

    try {
      const result = await (service.submitRequest(validation.request, false) as Promise<any>);
      res.json({ success: true, data: result });
    } catch (err: any) {
      res.status(502).json({ success: false, error: err.message });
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
    }

    // SSRF check: reject any request targeting a private/internal address
    for (let i = 0; i < validated.length; i++) {
      const hostname = new URL(validated[i].url).hostname;
      if (await isPrivateHost(hostname)) {
        res.status(400).json({ success: false, error: `Request at index ${i}: Requests to private/internal network addresses are not allowed` });
        return;
      }
    }

    if (isAsync) {
      const jobs = validated.map((r, index) => {
        const job = service.submitRequest(r, true);
        return { index, jobId: (job as any).id };
      });
      res.status(202).json({ success: true, data: { jobs } });
      return;
    }

    // Sync batch: run with concurrency limit
    const batchConcurrency = Math.min(Math.max(concurrency ?? 5, 1), 20);
    const results: Array<{ index: number; result?: any; error?: string }> = [];

    // Process in chunks of batchConcurrency
    for (let i = 0; i < validated.length; i += batchConcurrency) {
      const chunk = validated.slice(i, i + batchConcurrency);
      const chunkResults = await Promise.allSettled(
        chunk.map((r) => service.submitRequest(r, false) as Promise<any>),
      );

      for (let j = 0; j < chunkResults.length; j++) {
        const cr = chunkResults[j];
        if (cr.status === 'fulfilled') {
          results.push({ index: i + j, result: cr.value });
        } else {
          results.push({ index: i + j, error: cr.reason.message });
        }
      }
    }

    res.json({ success: true, data: { results } });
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
