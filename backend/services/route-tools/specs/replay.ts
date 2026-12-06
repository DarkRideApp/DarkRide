import type { RouteToolSpec } from '../dispatch';
import { MASKED_VALUE, maskProxyUrl } from '../../secret-masking';

/**
 * Replay tools: send a captured (or hand-built) HTTP request again through a
 * chosen egress and read the answer. Wraps backend/api/proxied-requests.ts.
 *
 * Everything these tools hand back is masked: secret-bearing header values
 * (Authorization, Cookie, Set-Cookie, API keys, tokens), and any user name or
 * password in a proxy URL the service echoes (`proxyUsed`, `proxyLabel`).
 * Bodies are capped per field so one large response cannot fill the result.
 */

// ── Header masking (shared with intercept.ts) ────────────────────────────

/** Header names whose values are always secret. */
const SECRET_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
]);

/** Names that carry a secret by convention (tokens, sessions, signatures, keys). */
const SECRET_HEADER_PATTERN = /auth|token|secret|passw|api[-_]?key|session|signature|credential|cookie|appcheck/i;

/** Challenges name a scheme, not a secret; leave them readable. */
const NOT_SECRET_HEADER_NAMES = new Set(['www-authenticate', 'proxy-authenticate']);

export function isSecretHeader(name: string): boolean {
  const n = name.toLowerCase();
  if (NOT_SECRET_HEADER_NAMES.has(n)) return false;
  return SECRET_HEADER_NAMES.has(n) || SECRET_HEADER_PATTERN.test(n);
}

/** `a=1; b=2` becomes `a=********; b=********`: cookie names stay visible. */
function maskCookiePairs(value: string): string {
  return value
    .split(';')
    .map((part) => {
      const eq = part.indexOf('=');
      return eq < 0 ? MASKED_VALUE : `${part.slice(0, eq)}=${MASKED_VALUE}`;
    })
    .join(';');
}

/** `sid=abc; Path=/; HttpOnly` becomes `sid=********; Path=/; HttpOnly`. Comma-joined lists are handled per cookie. */
function maskSetCookie(value: string): string {
  // The service joins repeated Set-Cookie headers with ", ". Split only where a
  // new `name=` follows, so an Expires date's comma is left alone.
  return value
    .split(/,\s*(?=[^;,=\s]+=)/)
    .map((cookie) => {
      const semi = cookie.indexOf(';');
      const first = semi < 0 ? cookie : cookie.slice(0, semi);
      const rest = semi < 0 ? '' : cookie.slice(semi);
      const eq = first.indexOf('=');
      return (eq < 0 ? MASKED_VALUE : `${first.slice(0, eq)}=${MASKED_VALUE}`) + rest;
    })
    .join(', ');
}

/** Mask one header value, keeping what is safe to show (cookie names, auth scheme). */
export function maskHeaderValue(name: string, value: unknown): unknown {
  if (!isSecretHeader(name)) return value;
  if (typeof value !== 'string') return MASKED_VALUE;
  const n = name.toLowerCase();
  if (n === 'cookie') return maskCookiePairs(value);
  if (n === 'set-cookie') return maskSetCookie(value);
  if (n === 'authorization' || n === 'proxy-authorization') {
    const scheme = value.match(/^([A-Za-z][\w-]*)\s+\S/);
    return scheme ? `${scheme[1]} ${MASKED_VALUE}` : MASKED_VALUE;
  }
  return MASKED_VALUE;
}

/** A header object with every secret value masked. Non-objects pass through. */
export function maskHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return headers;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) out[k] = maskHeaderValue(k, v);
  return out;
}

/** Cap a text field. Returns the value and, when cut, the full length. */
export function capText(value: unknown, max: number): { value: unknown; totalChars?: number } {
  if (typeof value !== 'string' || value.length <= max) return { value };
  return { value: `${value.slice(0, max)}\n[truncated: showing ${max} of ${value.length} characters]`, totalChars: value.length };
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

const REQUEST_FIELDS = ['url', 'method', 'body', 'timeout', 'followRedirects', 'maxRedirects', 'tlsProfile'] as const;

/** One request in the shape validateProxiedRequest (backend/api/proxied-requests.ts) reads. */
export function buildReplayRequest(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of REQUEST_FIELDS) if (args[f] !== undefined) out[f] = args[f];
  if (typeof out.method === 'string') out.method = out.method.toUpperCase();
  if (args.headers !== undefined) out.headers = normaliseRequestHeaders(args.headers);
  out.proxy = buildProxy(args.proxy);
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

/** A ProxiedHttpResponse with headers masked, proxy credentials masked and bodies capped. */
export function shapeReplayResponse(r: unknown, maxBody: number): unknown {
  if (!r || typeof r !== 'object') return r;
  const res = r as Record<string, unknown>;
  const body = capText(res.body, maxBody);
  const b64 = capText(res.bodyBase64, maxBody);
  const out: Record<string, unknown> = {
    ...res,
    headers: maskHeaders(res.headers),
    body: body.value,
    bodyBase64: b64.value,
    proxyUsed: maskUrlCredentials(res.proxyUsed),
  };
  if (body.totalChars !== undefined) out.bodyTotalChars = body.totalChars;
  if (b64.totalChars !== undefined) out.bodyBase64TotalChars = b64.totalChars;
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
  const reqBody = capText(h.body, maxBody);
  const resBody = capText(h.responseBody, maxBody);
  const resB64 = capText(h.responseBodyBase64, maxBody);
  const out: Record<string, unknown> = {
    ...h,
    headers: maskHeaders(h.headers),
    body: reqBody.value,
    proxyLabel: maskUrlCredentials(h.proxyLabel),
    responseHeaders: maskHeaders(h.responseHeaders),
    responseBody: resBody.value,
    responseBodyBase64: resB64.value,
  };
  if (reqBody.totalChars !== undefined) out.bodyTotalChars = reqBody.totalChars;
  if (resBody.totalChars !== undefined) out.responseBodyTotalChars = resBody.totalChars;
  if (resB64.totalChars !== undefined) out.responseBodyBase64TotalChars = resB64.totalChars;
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
  body: { type: 'string', description: 'Request body text. Omit for none.' },
  timeout: {
    type: 'integer',
    minimum: 1000,
    maximum: 60000,
    description: 'Per-hop timeout in ms (each redirect hop gets its own). Default 30000.',
  },
  followRedirects: { type: 'boolean', description: 'Follow 3xx redirects. Default true.' },
  maxRedirects: { type: 'integer', minimum: 0, maximum: 10, description: 'Redirect limit. Default 5.' },
  proxy: PROXY_SCHEMA,
  tlsProfile: {
    type: 'string',
    enum: ['chrome', 'okhttp', 'default'],
    description: "Client TLS cipher profile to pose as. Omit to use the capture session's profile (captureSession egress) or stock TLS.",
  },
};

const BUILD_FROM_CAPTURE =
  'To replay a captured request: call get_request_detail with the traffic id (from search_traffic or query_session_traffic) ' +
  'and copy method, url and requestHeaders (a JSON string; pass it as is or parsed). get_request_detail cuts bodies at 2500 ' +
  'characters and appends "...", so a requestBody of 2503 characters ending in "..." is truncated: do not replay it as the ' +
  'body. Use proxy {type:"captureSession", deviceId} to leave the way the app did.';

// ── Specs ────────────────────────────────────────────────────────────────

export const REPLAY_TOOLS: readonly RouteToolSpec[] = [
  {
    name: 'send_proxied_request',
    description:
      'Send one HTTP request through a chosen egress (stored proxy, NordVPN country, inline proxy URL, direct, or a ' +
      "capturing device's egress) and return the response: status, headers, body (text) or bodyBase64 (binary), final url " +
      'after redirects, timingMs and proxyUsed. ' +
      BUILD_FROM_CAPTURE +
      ' Secret header values in the response (Set-Cookie, Authorization, tokens) are masked with cookie names kept; proxy ' +
      'credentials in proxyUsed are masked; the body is capped at maxBodyChars. The request really goes out: a POST or PUT ' +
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
      'With async=false it waits and returns {results:[{index, result | error}]}, running `concurrency` at a time; ' +
      'response headers are masked and each body capped at maxBodyChars. ' +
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
          maximum: 20,
          description: 'Requests in flight at once when async=false. Default 5.',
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
    timeoutMs: 180_000,
    onTimeout: 'Finished requests appear in list_proxied_request_history. Use async=true (the default) for large batches.',
    shape: (data, args) => {
      const maxBody = clampInt(args.maxBodyChars, DEFAULT_BATCH_BODY_CHARS, 0, MAX_BATCH_BODY_CHARS);
      const d = data as Record<string, unknown> | null;
      if (d && Array.isArray(d.results)) {
        return {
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
      'Returns {id, status: pending|running|completed|failed, createdAt, completedAt, result, error}; result is the ' +
      'response (status, headers, body or bodyBase64, url, timingMs, proxyUsed) once completed, with secret headers ' +
      'masked and the body capped at maxBodyChars. Jobs are kept in memory for about 10 minutes after they finish.',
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
      'List recent replayed requests, newest first (kept in memory, last 200, cleared on restart). Each entry has the ' +
      'request (url, method, headers, body, proxyType, proxyLabel) and the outcome (status completed|failed, ' +
      'responseStatus, responseHeaders, responseBody or responseBodyBase64, timingMs, error). Secret header values ' +
      '(Authorization, Cookie, Set-Cookie, tokens, API keys) are masked with cookie names kept, proxy credentials in ' +
      'proxyLabel are masked, and every body is capped at maxBodyChars. Use it to find the result of a send that timed out.',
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
