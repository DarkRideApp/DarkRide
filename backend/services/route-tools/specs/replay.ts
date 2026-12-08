import type { RouteToolSpec } from '../dispatch';
import { MASKED_VALUE, maskProxyUrl } from '../../secret-masking';
import { maskCapturedUrl, maskSampleBody } from '../../captured-sample-masking';
import { countPlaceholders } from '../../masked-restore';

/**
 * Replay tools: send a captured (or hand-built) HTTP request again through a
 * chosen egress and read the answer. Wraps backend/api/proxied-requests.ts.
 *
 * Everything these tools hand back is masked: secret-bearing header values
 * (Authorization, Cookie, Set-Cookie, API keys, tokens), secret query values
 * and user info in URLs, secret fields and tokens in text bodies, and any user
 * name or password in a proxy URL the service echoes (`proxyUsed`,
 * `proxyLabel`). Each text body is masked, then capped, so one large response
 * cannot fill the result. A binary body is given only as its size
 * (bodyBinaryBytes, responseBodyBinaryBytes): its bytes cannot be masked
 * field by field, so they are not handed over.
 *
 * A request built from masked output (get_request_detail, the saved-traffic
 * tools) carries placeholders. With fromTrafficId or fromSavedTrafficId the
 * route swaps them back from that row (masked-restore.ts), for the row's own
 * origin only; without either a placeholder is refused here, so it is never
 * sent to a live API.
 */

// Header masking lives in header-masking.ts, shared with intercept.ts and traffic.ts.
export { isSecretHeader, maskHeaderValue, maskHeaderObject as maskHeaders } from './header-masking';
import { maskHeaderObject as maskHeaders } from './header-masking';
import { PROXIED_REQUEST_LIMITS, SYNC_BATCH_MAX_CONCURRENCY } from '../../proxied-request-limits';

/** Cap a text field. Returns the value and, when cut, the full length. */
export function capText(value: unknown, max: number): { value: unknown; totalChars?: number } {
  if (typeof value !== 'string' || value.length <= max) return { value };
  return { value: `${value.slice(0, max)}\n[truncated: showing ${max} of ${value.length} characters]`, totalChars: value.length };
}

/** A text body masked, then capped. totalChars is the unmasked length, as capText reports it. */
function maskBody(value: unknown, max: number): { value: unknown; totalChars?: number } {
  if (typeof value !== 'string') return { value };
  return { value: maskSampleBody(value, max), ...(value.length > max ? { totalChars: value.length } : {}) };
}

/** Decoded size of a base64 body, or undefined when there is none. */
export function base64Bytes(value: unknown): number | undefined {
  return typeof value === 'string' && value.length > 0 ? Buffer.byteLength(value, 'base64') : undefined;
}

/** Clamp an optional numeric input into [min, max]. */
export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/** Mask user name and password in a URL-shaped string; anything else is returned as is. */
export function maskUrlCredentials(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const masked = maskProxyUrl(value);
  try {
    const u = new URL(masked);
    if (!u.username) return masked;
    u.username = '****';
    return u.toString();
  } catch {
    return masked;
  }
}

// ── Building a request body from tool inputs ─────────────────────────────

/** Headers Node must compute itself; a stale captured value breaks the request. */
const DROPPED_REQUEST_HEADERS = new Set(['content-length', 'transfer-encoding', 'connection']);

function normaliseRequestHeaders(raw: unknown): unknown {
  let headers = raw;
  if (typeof raw === 'string') {
    try {
      headers = JSON.parse(raw);
    } catch {
      return raw; // leave it for the route to refuse or the request to fail
    }
  }
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return headers;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    // HTTP/2 pseudo-headers (`:authority`, `:path`) are not valid HTTP/1.1 header names.
    if (k.startsWith(':') || DROPPED_REQUEST_HEADERS.has(k.toLowerCase())) continue;
    if (v === undefined || v === null) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/** Keep only the field the chosen egress type uses, so the route sees a clean union member. */
function buildProxy(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const p = raw as Record<string, unknown>;
  switch (p.type) {
    case 'proxyId': {
      const id = typeof p.proxyId === 'string' && /^\d+$/.test(p.proxyId) ? Number(p.proxyId) : p.proxyId;
      return { type: 'proxyId', proxyId: id };
    }
    case 'nordvpn':
      return { type: 'nordvpn', country: p.country };
    case 'inline':
      return { type: 'inline', url: p.url };
    case 'direct':
      return { type: 'direct' };
    case 'captureSession':
      return { type: 'captureSession', deviceId: p.deviceId };
    default:
      return p;
  }
}

const REQUEST_FIELDS = [
  'url', 'method', 'body', 'timeout', 'followRedirects', 'maxRedirects', 'tlsProfile', 'fromTrafficId', 'fromSavedTrafficId',
] as const;

/** Refuse a placeholder that nothing will restore: it would go to the target as is. */
function refuseUnrestorable(req: Record<string, unknown>): void {
  // The route restores from the captured or saved row and refuses what is left.
  if (req.fromTrafficId !== undefined || req.fromSavedTrafficId !== undefined) return;
  const fields: Array<[string, unknown]> = [['url', req.url], ['body', req.body]];
  if (req.headers && typeof req.headers === 'object') {
    for (const [k, v] of Object.entries(req.headers as Record<string, unknown>)) fields.push([`header ${k}`, v]);
  }
  for (const [label, v] of fields) {
    if (countPlaceholders(v) > 0) {
      throw new Error(
        `${label} contains the masked placeholder ${MASKED_VALUE}, which would be sent as is. ` +
          'Pass fromTrafficId (the captured request id you copied it from) or fromSavedTrafficId (the saved request id) ' +
          'to have the real values put back, ' +
          'or replace the placeholder with a real value.',
      );
    }
  }
}

/** One request in the shape validateProxiedRequest (backend/api/proxied-requests.ts) reads. */
export function buildReplayRequest(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of REQUEST_FIELDS) if (args[f] !== undefined) out[f] = args[f];
  // Callers often pass a JSON body as an object; the route takes text, so send it as JSON text.
  if (out.body !== null && out.body !== undefined && typeof out.body !== 'string') out.body = JSON.stringify(out.body);
  if (typeof out.method === 'string') out.method = out.method.toUpperCase();
  if (args.headers !== undefined) out.headers = normaliseRequestHeaders(args.headers);
  out.proxy = buildProxy(args.proxy);
  refuseUnrestorable(out);
  return out;
}

// ── Shaping what comes back ──────────────────────────────────────────────

const DEFAULT_RESPONSE_BODY_CHARS = 20_000;
const MAX_RESPONSE_BODY_CHARS = 50_000;
const DEFAULT_BATCH_BODY_CHARS = 2_000;
const MAX_BATCH_BODY_CHARS = 20_000;
const DEFAULT_HISTORY_LIMIT = 20;
const DEFAULT_HISTORY_BODY_CHARS = 1_000;
const MAX_HISTORY_BODY_CHARS = 10_000;

/** A ProxiedHttpResponse with headers, URL and body masked, proxy credentials masked and bodies capped. */
export function shapeReplayResponse(r: unknown, maxBody: number): unknown {
  if (!r || typeof r !== 'object') return r;
  const res = r as Record<string, unknown>;
  const body = maskBody(res.body, maxBody);
  const { bodyBase64, ...rest } = res;
  const out: Record<string, unknown> = {
    ...rest,
    url: maskCapturedUrl(res.url),
    headers: maskHeaders(res.headers),
    body: body.value,
    proxyUsed: maskUrlCredentials(res.proxyUsed),
  };
  if (body.totalChars !== undefined) out.bodyTotalChars = body.totalChars;
  const bytes = base64Bytes(bodyBase64);
  if (bytes !== undefined) out.bodyBinaryBytes = bytes;
  return out;
}

/** A ProxiedJob with its result shaped. */
function shapeJob(job: unknown, maxBody: number): unknown {
  if (!job || typeof job !== 'object') return job;
  const j = job as Record<string, unknown>;
  return { ...j, result: j.result ? shapeReplayResponse(j.result, maxBody) : (j.result ?? null) };
}

/** Sync answers a response (numeric status); async answers a job (string status). */
function shapeSingle(data: unknown, args: Record<string, unknown>): unknown {
  const maxBody = clampInt(args.maxBodyChars, DEFAULT_RESPONSE_BODY_CHARS, 0, MAX_RESPONSE_BODY_CHARS);
  if (data && typeof data === 'object' && typeof (data as Record<string, unknown>).status === 'string') {
    return shapeJob(data, maxBody);
  }
  return shapeReplayResponse(data, maxBody);
}

function shapeHistoryEntry(e: unknown, maxBody: number): unknown {
  if (!e || typeof e !== 'object') return e;
  const h = e as Record<string, unknown>;
  const reqBody = maskBody(h.body, maxBody);
  const resBody = maskBody(h.responseBody, maxBody);
  const { responseBodyBase64, ...rest } = h;
  const out: Record<string, unknown> = {
    ...rest,
    url: maskCapturedUrl(h.url),
    headers: maskHeaders(h.headers),
    body: reqBody.value,
    proxyLabel: maskUrlCredentials(h.proxyLabel),
    responseHeaders: maskHeaders(h.responseHeaders),
    responseBody: resBody.value,
  };
  if (reqBody.totalChars !== undefined) out.bodyTotalChars = reqBody.totalChars;
  if (resBody.totalChars !== undefined) out.responseBodyTotalChars = resBody.totalChars;
  const bytes = base64Bytes(responseBodyBase64);
  // A truncated history entry keeps only a prefix; report the full size it recorded.
  if (bytes !== undefined) out.responseBodyBinaryBytes = typeof h.responseBodyBytes === 'number' ? h.responseBodyBytes : bytes;
  return out;
}

// ── Input schema pieces ──────────────────────────────────────────────────

const PROXY_SCHEMA = {
  type: 'object',
  description:
    'Where the request leaves from. Set `type` and the one field that type needs: ' +
    '`proxyId` (integer id from list_proxies) for type "proxyId"; `country` (two-letter code, e.g. "us") for "nordvpn"; ' +
    '`url` (http://, https:// or socks5:// proxy URL) for "inline"; `deviceId` (from list_devices) for "captureSession", ' +
    "which reuses that device's live capture egress and TLS profile (falls back to direct if the device is not capturing); " +
    'nothing else for "direct".',
  properties: {
    type: { type: 'string', enum: ['proxyId', 'nordvpn', 'inline', 'direct', 'captureSession'] },
    proxyId: { type: 'integer', description: 'type "proxyId" only: a stored proxy id from list_proxies.' },
    country: { type: 'string', description: 'type "nordvpn" only: ISO country code, e.g. "us", "gb".' },
    url: { type: 'string', description: 'type "inline" only: proxy URL, may carry user:password (masked in anything returned).' },
    deviceId: { type: 'string', description: 'type "captureSession" only: device id from list_devices.' },
  },
  required: ['type'],
};

const REQUEST_PROPERTIES: Record<string, unknown> = {
  url: { type: 'string', description: 'Absolute http(s) URL to send to. Private and loopback addresses are refused.' },
  method: { type: 'string', description: 'HTTP method. Default GET.' },
  headers: {
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'Request headers as a name to value object. A JSON string (as get_request_detail returns requestHeaders) is also accepted. ' +
      'Content-Length, Transfer-Encoding, Connection and HTTP/2 pseudo-headers (":authority" etc.) are dropped; the length is recomputed.',
  },
  body: { type: 'string', description: 'Request body text. Omit for none. A JSON object or array given here is sent as JSON text.' },
  timeout: {
    type: 'integer',
    minimum: PROXIED_REQUEST_LIMITS.minTimeoutMs,
    maximum: PROXIED_REQUEST_LIMITS.maxTimeoutMs,
    description: `Per-hop timeout in ms (each redirect hop gets its own). Default ${PROXIED_REQUEST_LIMITS.defaultTimeoutMs}.`,
  },
  followRedirects: { type: 'boolean', description: 'Follow 3xx redirects. Default true.' },
  maxRedirects: {
    type: 'integer',
    minimum: 0,
    maximum: PROXIED_REQUEST_LIMITS.maxRedirects,
    description: `Redirect limit. Default ${PROXIED_REQUEST_LIMITS.defaultMaxRedirects}.`,
  },
  proxy: PROXY_SCHEMA,
  fromTrafficId: {
    type: 'integer',
    description:
      'The captured request id (from search_traffic or query_session_traffic) this request was copied from. ' +
      `Every ${MASKED_VALUE} you copied unchanged from get_request_detail (header values, query values, JSON body fields ` +
      'by path, form fields by name) is replaced with the real captured value before sending. A placeholder that cannot ' +
      'be matched is refused, and so is a request to another scheme, host or port than the capture: real values only go ' +
      'back to the server they came from. Without fromTrafficId or fromSavedTrafficId any placeholder is refused.',
  },
  fromSavedTrafficId: {
    type: 'integer',
    description:
      'Like fromTrafficId, for a request copied from list_saved_traffic or get_latest_saved_traffic: the saved entry id. ' +
      'Give one of the two, not both.',
  },
  tlsProfile: {
    type: 'string',
    enum: ['chrome', 'okhttp', 'default'],
    description: "Client TLS cipher profile to pose as. Omit to use the capture session's profile (captureSession egress) or stock TLS.",
  },
};

const BUILD_FROM_CAPTURE =
  'To replay a captured request: call get_request_detail with the traffic id (from search_traffic or query_session_traffic), ' +
  'copy method, requestUrl, requestHeaders and requestBody, and pass fromTrafficId with that id: secrets there are shown ' +
  `as ${MASKED_VALUE} and are put back from the capture before sending. A requestBody ending in "[truncated: showing N of ` +
  'M characters]" was cut for display: do not send it as the body. For a saved request, pass fromSavedTrafficId instead. ' +
  'Use proxy {type:"captureSession", deviceId} to leave the way the app did. Put-back values go only to the URL\'s own ' +
  'host: a Host header naming another host is refused, and so is a plain http:// URL through an inline proxy (use ' +
  'https, a stored proxy or direct). An inline proxy on a private or LAN address is refused for MCP callers.';

// ── Specs ────────────────────────────────────────────────────────────────

export const REPLAY_TOOLS: readonly RouteToolSpec[] = [
  {
    name: 'send_proxied_request',
    description:
      'Send one HTTP request through a chosen egress (stored proxy, NordVPN country, inline proxy URL, direct, or a ' +
      "capturing device's egress) and return the response: status, headers, body (text) or bodyBinaryBytes (the size of a binary body, whose bytes are not returned), final url " +
      'after redirects, timingMs and proxyUsed. ' +
      BUILD_FROM_CAPTURE +
      ' Secrets in the response are masked: header values (Set-Cookie, Authorization, tokens; cookie names kept), ' +
      'secret query values in url, and secret fields and tokens in the text body, which is then capped at maxBodyChars. ' +
      'Proxy credentials in proxyUsed are masked. The request really goes out: a POST or PUT ' +
      'to a live API acts on it. Set async=true for slow targets: it returns a job at once ({id, status}) to poll with ' +
      'get_proxied_request_job. Every send also lands in list_proxied_request_history.',
    method: 'POST',
    route: '/v1/proxied-request',
    requiredScope: 'core.traffic:manage',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        ...REQUEST_PROPERTIES,
        async: { type: 'boolean', description: 'Return a job id at once instead of waiting for the response. Default false.' },
        maxBodyChars: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_RESPONSE_BODY_CHARS,
          description: `Longest response body returned, in characters. Default ${DEFAULT_RESPONSE_BODY_CHARS}.`,
        },
      },
      required: ['url', 'proxy'],
    },
    query: ['async'],
    bodyFrom: buildReplayRequest,
    mutates: true,
    openWorld: true,
    timeoutMs: 150_000,
    onTimeout:
      'Its response will appear in list_proxied_request_history when it finishes. For slow targets pass async=true and poll get_proxied_request_job.',
    shape: shapeSingle,
  },
  {
    name: 'send_proxied_request_batch',
    description:
      'Send up to 100 HTTP requests, each with its own egress, in one call. Each item takes the same fields as ' +
      'send_proxied_request (url, method, headers, body, timeout, followRedirects, maxRedirects, proxy, tlsProfile). ' +
      'All items are validated first; one bad item refuses the whole batch, naming its index. ' +
      'Default async=true: returns {jobs:[{index, jobId}]} at once; poll each with get_proxied_request_job. ' +
      'Finished results share a memory budget and the oldest expire first, so poll large responses promptly. ' +
      'With async=false it waits and returns {results:[{index, result | error}]}, running `concurrency` at a time (at most ' + SYNC_BATCH_MAX_CONCURRENCY + ', reported back as concurrency); ' +
      'once its response bodies pass 128 MB it stops and the rest come back as errors. A full queue answers 429. ' +
      'response headers, url and body are masked as in send_proxied_request and each body capped at maxBodyChars. ' +
      BUILD_FROM_CAPTURE,
    method: 'POST',
    route: '/v1/proxied-request/batch',
    requiredScope: 'core.traffic:manage',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        requests: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: { type: 'object', properties: REQUEST_PROPERTIES, required: ['url', 'proxy'] },
          description: 'The requests to send, 1 to 100.',
        },
        async: { type: 'boolean', description: 'Return job ids at once instead of waiting. Default true.' },
        concurrency: {
          type: 'integer',
          minimum: 1,
          maximum: SYNC_BATCH_MAX_CONCURRENCY,
          description: `Requests in flight at once when async=false. Default and most ${SYNC_BATCH_MAX_CONCURRENCY}; the result's concurrency says what was used.`,
        },
        maxBodyChars: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_BATCH_BODY_CHARS,
          description: `Longest body returned per result when async=false. Default ${DEFAULT_BATCH_BODY_CHARS}.`,
        },
      },
      required: ['requests'],
    },
    bodyFrom: (args) => ({
      requests: Array.isArray(args.requests)
        ? args.requests.map((r) => (r && typeof r === 'object' ? buildReplayRequest(r as Record<string, unknown>) : r))
        : args.requests,
      async: args.async !== false,
      ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
    }),
    mutates: true,
    openWorld: true,
    timeoutMs: 180_000,
    onTimeout: 'Finished requests appear in list_proxied_request_history. Use async=true (the default) for large batches.',
    shape: (data, args) => {
      const maxBody = clampInt(args.maxBodyChars, DEFAULT_BATCH_BODY_CHARS, 0, MAX_BATCH_BODY_CHARS);
      const d = data as Record<string, unknown> | null;
      if (d && Array.isArray(d.results)) {
        return {
          ...(d.concurrency !== undefined ? { concurrency: d.concurrency } : {}),
          results: d.results.map((r) => {
            const item = r as Record<string, unknown>;
            return item && item.result ? { ...item, result: shapeReplayResponse(item.result, maxBody) } : item;
          }),
        };
      }
      return data;
    },
  },
  {
    name: 'get_proxied_request_job',
    description:
      'Read an async replay job by id (from send_proxied_request, or a jobId from send_proxied_request_batch, with async=true). ' +
      'Returns {id, status: pending|running|completed|failed|expired, createdAt, completedAt, result, error}; result is the ' +
      'response (status, headers, body or bodyBinaryBytes for a binary body, url, timingMs, proxyUsed) once completed, with secrets in headers, ' +
      'url and body masked and the body capped at maxBodyChars. A finished result is kept in memory for about 10 minutes and within ' +
      'a memory budget shared with the history (oldest dropped first); after that the job reads status expired with no result, so send it again.',
    method: 'GET',
    route: '/v1/proxied-request/job/:id',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Job id from an async send, e.g. "job_...".' },
        maxBodyChars: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_RESPONSE_BODY_CHARS,
          description: `Longest response body returned. Default ${DEFAULT_RESPONSE_BODY_CHARS}.`,
        },
      },
      required: ['id'],
    },
    mutates: false,
    shape: (data, args) =>
      shapeJob(data, clampInt(args.maxBodyChars, DEFAULT_RESPONSE_BODY_CHARS, 0, MAX_RESPONSE_BODY_CHARS)),
  },
  {
    name: 'list_proxied_request_history',
    description:
      'List recent replayed requests, newest first (kept in memory, last 200 within a memory budget, cleared on restart). ' +
      'Each stored body keeps at most its first 1 MB: bodyTruncated/responseBodyTruncated mark a cut one, bodyBytes/responseBodyBytes give the full size. Each entry has the ' +
      'request (url, method, headers, body, proxyType, proxyLabel) and the outcome (status completed|failed, ' +
      'responseStatus, responseHeaders, responseBody or responseBodyBinaryBytes for a binary body, timingMs, error). Secret header values ' +
      '(Authorization, Cookie, Set-Cookie, tokens, API keys) are masked with cookie names kept, as are secret query ' +
      'values in url, secret fields and tokens in the request and response bodies, and proxy credentials in proxyLabel. ' +
      'Every body is capped at maxBodyChars. Use it to find the result of a send that timed out.',
    method: 'GET',
    route: '/v1/proxied-request/history',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: `Entries to return. Default ${DEFAULT_HISTORY_LIMIT}.` },
        maxBodyChars: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_HISTORY_BODY_CHARS,
          description: `Longest body returned per field. Default ${DEFAULT_HISTORY_BODY_CHARS}.`,
        },
      },
    },
    query: ['limit'],
    mutates: false,
    shape: (data, args) => {
      if (!Array.isArray(data)) return data;
      const limit = clampInt(args.limit, DEFAULT_HISTORY_LIMIT, 1, 200);
      const maxBody = clampInt(args.maxBodyChars, DEFAULT_HISTORY_BODY_CHARS, 0, MAX_HISTORY_BODY_CHARS);
      return data.slice(0, limit).map((e) => shapeHistoryEntry(e, maxBody));
    },
  },
  {
    name: 'get_proxied_request_queue_status',
    description:
      'Show the replay queue: queueLength (waiting), activeCount (in flight) and maxConcurrency. Use it to see whether ' +
      'async jobs are still waiting their turn before polling get_proxied_request_job again.',
    method: 'GET',
    route: '/v1/proxied-request/status',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: { type: 'object', properties: {} },
    mutates: false,
  },
];
