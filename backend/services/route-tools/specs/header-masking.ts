import { MASKED_VALUE } from '../../secret-masking';
import { looksLikeToken, maskCapturedUrl, maskTokenRuns, maskUrlString } from '../../captured-sample-masking';

/**
 * Header masking for route-tool results (replay, intercept, saved traffic).
 * One implementation, so a header that is secret in one tool is secret in all.
 * Names stay visible, as do cookie names, cookie attributes and an auth scheme;
 * the values that carry the secret are replaced with MASKED_VALUE.
 */

/** Header names whose values are always secret. */
const SECRET_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'ocp-apim-subscription-key',
  'x-app-key',
  'x-client-key',
  'x-access-key',
  'x-functions-key',
  'x-amzn-oidc-data',
  'x-amzn-oidc-accesstoken',
  'x-goog-iap-jwt-assertion',
  'dpop',
]);

/** Names that carry a secret by convention (tokens, sessions, signatures, keys, attestation). */
const SECRET_HEADER_PATTERN =
  /auth|token|secret|passw|api[-_]?key|session|signature|credential|cookie|appcheck|jwt|assertion|dpop|subscription[-_]?key|oidc|(^|[-_])(app|client|access|functions|private)[-_]?key$/i;

/**
 * Names that match the pattern but never carry a secret: challenges name a
 * scheme, and the CORS credentials flag is only ever `true`.
 */
const NOT_SECRET_HEADER_NAMES = new Set(['www-authenticate', 'proxy-authenticate', 'access-control-allow-credentials']);

/**
 * Headers whose value is a URL. They are not secret, but a URL can carry one,
 * such as an OAuth code in a redirect's Location, so their query values are
 * masked as a captured URL's are.
 */
export const URL_HEADER_NAMES = new Set(['location', 'content-location', 'referer']);

/** A URL header value with its secrets masked; returned exactly as it was when nothing is secret. */
function maskUrlHeader(value: string): string {
  const masked = String(maskCapturedUrl(value));
  return masked.includes(MASKED_VALUE) ? masked : value;
}

const AUTH_SCHEME = /^(Bearer|Basic|Digest|Token|Negotiate|NTLM|AWS4-HMAC-SHA256|HMAC)\s+\S/i;

export function isSecretHeader(name: string): boolean {
  const n = name.toLowerCase();
  if (NOT_SECRET_HEADER_NAMES.has(n)) return false;
  return SECRET_HEADER_NAMES.has(n) || SECRET_HEADER_PATTERN.test(n);
}

/** `a=1; b=2` becomes `a=********; b=********`: cookie names stay visible. */
function maskCookiePairs(value: string): string {
  return value
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const eq = part.indexOf('=');
      return eq > 0 ? `${part.slice(0, eq)}=${MASKED_VALUE}` : MASKED_VALUE;
    })
    .join('; ');
}

/** `sid=abc; Path=/; HttpOnly` becomes `sid=********; Path=/; HttpOnly`. Comma-joined lists are handled per cookie. */
function maskSetCookie(value: string): string {
  // Repeated Set-Cookie headers may be joined with ", ". Split only where a new
  // `name=` follows, so an Expires date's comma is left alone.
  return value
    .split(/,\s*(?=[^;,=\s]+=)/)
    .map((cookie) => {
      const semi = cookie.indexOf(';');
      const first = semi < 0 ? cookie : cookie.slice(0, semi);
      const rest = semi < 0 ? '' : cookie.slice(semi);
      const eq = first.indexOf('=');
      return (eq > 0 ? `${first.slice(0, eq).trim()}=${MASKED_VALUE}` : MASKED_VALUE) + rest;
    })
    .join(', ');
}

function maskOne(name: string, value: string): string {
  const n = name.toLowerCase();
  if (n === 'cookie') return maskCookiePairs(value);
  if (n === 'set-cookie') return maskSetCookie(value);
  const scheme = value.match(AUTH_SCHEME);
  return scheme ? `${scheme[1]} ${MASKED_VALUE}` : MASKED_VALUE;
}


/**
 * A value under a header name that is not on the secret list: masked whole
 * when it looks like a credential (a JWT, a bearer credential, a long
 * key-like string), with any JWT or bearer run inside it masked otherwise.
 * UUIDs and ordinary values are returned exactly as they were.
 */
/**
 * Standard headers whose long random-looking values are trace ids, request
 * ids, nonces or content hashes, never credentials: left readable so the
 * shape rule below does not hide them.
 */
const SHAPE_EXEMPT_HEADER_NAMES = new Set([
  'traceparent', 'tracestate', 'x-trace-id', 'b3', 'sentry-trace', 'baggage', 'x-cloud-trace-context',
  'x-amzn-trace-id', 'x-amzn-requestid', 'x-request-id', 'x-correlation-id', 'x-amz-request-id', 'x-amz-id-2',
  'x-amz-cf-id', 'x-amz-content-sha256',
  'etag', 'if-match', 'if-none-match', 'content-md5', 'digest', 'sec-websocket-key', 'sec-websocket-accept',
]);

/** Zipkin B3 headers (`X-B3-TraceId`, `X-B3-SpanId`, `X-B3-ParentSpanId`, `X-B3-Sampled`...). */
function isShapeExempt(name: string): boolean {
  const n = name.toLowerCase();
  return SHAPE_EXEMPT_HEADER_NAMES.has(n) || n.startsWith('x-b3-');
}

function maskByShape(value: string): string {
  if (looksLikeToken(value.trim())) {
    const scheme = value.match(AUTH_SCHEME);
    return scheme ? `${scheme[1]} ${MASKED_VALUE}` : MASKED_VALUE;
  }
  return maskTokenRuns(value);
}

/**
 * Mask one header value (a string or an array of strings). Secret names are
 * masked by name, URL headers like a captured URL, and any other header by
 * the shape of its value, so a token under an unlisted name is masked too.
 */
/** A URL inside a header value, masked as a captured URL is; as it was when nothing in it is secret. */
function maskEmbeddedUrl(url: string): string {
  const masked = maskUrlString(url, false);
  return masked !== null && masked.includes(MASKED_VALUE) ? masked : url;
}

/**
 * `Link: <https://...>; rel="next"` and `Refresh: 0; url=https://...` carry
 * URLs that can hold an OAuth code or a token: the URL part is masked as a
 * captured URL is, then the rest by shape. Put back only from an exact copy.
 */
function maskLinkOrRefresh(lower: string, value: string): string {
  let out = value;
  if (lower === 'link') {
    out = value.replace(/<([^<>]*)>/g, (_all, url: string) => `<${maskEmbeddedUrl(url)}>`);
  } else {
    const at = value.search(/url\s*=/i);
    if (at >= 0) {
      const start = value.indexOf('=', at) + 1;
      const rest = value.slice(start).trim();
      const quote = rest[0] === '"' || rest[0] === "'" ? rest[0] : '';
      const url = quote && rest.endsWith(quote) ? rest.slice(1, -1) : rest;
      out = `${value.slice(0, start)}${value.slice(start).startsWith(' ') ? ' ' : ''}${quote}${maskEmbeddedUrl(url)}${quote}`;
      if (maskEmbeddedUrl(url) === url) out = value;
    }
  }
  return maskByShape(out);
}

export function maskHeaderValue(name: string, value: unknown): unknown {
  const lowerName = name.toLowerCase();
  if (lowerName === 'link' || lowerName === 'refresh') {
    if (typeof value === 'string') return maskLinkOrRefresh(lowerName, value);
    if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? maskLinkOrRefresh(lowerName, v) : v));
    return value;
  }
  if (URL_HEADER_NAMES.has(name.toLowerCase())) {
    if (typeof value === 'string') return maskUrlHeader(value);
    if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? maskUrlHeader(v) : v));
    return value;
  }
  if (!isSecretHeader(name)) {
    if (isShapeExempt(name)) {
      // Trace ids stay readable, but a JWT or bearer credential carried inside one (`baggage: userToken=eyJ...`) does not.
      if (typeof value === 'string') return maskTokenRuns(value);
      if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? maskTokenRuns(v) : v));
      return value;
    }
    if (typeof value === 'string') return maskByShape(value);
    if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? maskByShape(v) : v));
    return value;
  }
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? maskOne(name, v) : MASKED_VALUE));
  if (typeof value !== 'string') return MASKED_VALUE;
  return maskOne(name, value);
}

export const UNREADABLE_HEADERS = '[headers could not be parsed; omitted]';

/**
 * Headers with every secret value masked. Accepts an object of name -> value,
 * an array of [name, value] pairs, or either as a JSON string (as stored).
 * null and undefined pass through; anything else that cannot be read as
 * headers is replaced with UNREADABLE_HEADERS, never returned raw.
 */
export function maskHeaderObject(headers: unknown): unknown {
  if (headers === null || headers === undefined) return headers;
  let parsed = headers;
  if (typeof headers === 'string') {
    if (headers.trim() === '') return null;
    try {
      parsed = JSON.parse(headers);
    } catch {
      return UNREADABLE_HEADERS;
    }
  }
  if (Array.isArray(parsed)) {
    if (!parsed.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string')) return UNREADABLE_HEADERS;
    return parsed.map(([k, v]) => [k, maskHeaderValue(k, v)]);
  }
  if (parsed && typeof parsed === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) out[k] = maskHeaderValue(k, v);
    return out;
  }
  return UNREADABLE_HEADERS;
}
