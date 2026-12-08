import { MASKED_VALUE } from '../../secret-masking';
import { maskCapturedUrl } from '../../captured-sample-masking';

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
]);

/** Names that carry a secret by convention (tokens, sessions, signatures, keys, attestation). */
const SECRET_HEADER_PATTERN = /auth|token|secret|passw|api[-_]?key|session|signature|credential|cookie|appcheck/i;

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

/** Mask one header value (a string or an array of strings); non-secret headers pass through. */
export function maskHeaderValue(name: string, value: unknown): unknown {
  if (URL_HEADER_NAMES.has(name.toLowerCase())) {
    if (typeof value === 'string') return maskUrlHeader(value);
    if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? maskUrlHeader(v) : v));
    return value;
  }
  if (!isSecretHeader(name)) return value;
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
