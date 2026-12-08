import { MASKED_VALUE } from './secret-masking';
import { maskHeaderObject } from './route-tools/specs/header-masking';

/**
 * Masking for values DarkRide captured from an app's traffic and keeps as
 * samples: catalogue endpoint samples (headers, bodies, query values) and the
 * response specs inferred from them. Used by tools that hand those samples to
 * an agent, so a token seen once in traffic is not passed on.
 *
 * Masked: any value under a secret-looking name (and everything beneath it),
 * and any string that looks like a credential whatever its name. Names, shapes
 * and non-secret values stay readable.
 */

// ── inferred response specs: mask example values, bound the tree ────────────

/** A field name that looks like it holds a secret. Everything under it is masked too. */
export const SECRET_KEY =
  /cred|secret|token|passw|passphrase|pwd|auth|cert|jw[kt]|bearer|cookie|session|signature|api[-_]?key|private[-_]?key|signing[-_]?key|code[-_]?verifier|^(keys?|sig|otp|pin|nonce|device[-_]?code)$/i;

/**
 * A query or form parameter name that holds a secret. Adds `code`, the OAuth
 * authorization code, which can be traded for tokens. In JSON a `code` field
 * is usually an error or status code, so it stays readable there.
 */
export function isSecretParamName(name: string): boolean {
  return SECRET_KEY.test(name) || /^code$/i.test(name);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A value that looks like a credential whatever its field is called. UUIDs are left readable. */
export function looksLikeToken(value: string): boolean {
  if (/^eyJ[\w-]+\.[\w-]+\./.test(value)) return true; // JWT
  if (/^(bearer|basic)\s+\S/i.test(value)) return true;
  if (UUID.test(value)) return false;
  return value.length >= 32 && /^[A-Za-z0-9_\-+/=.]+$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value);
}

export const SPEC_MAX_DEPTH = 8;
export const SPEC_MAX_PROPERTIES = 100;

export interface SpecField {
  type?: unknown;
  required?: unknown;
  examples?: unknown[];
  min?: number;
  max?: number;
  properties?: Record<string, SpecField>;
  items?: SpecField;
}

/** Copy an inferred spec field with secret examples masked and the tree cut to a fixed size. */
export function sanitiseSpecField(field: SpecField, depth = 0, secret = false): Record<string, unknown> {
  const out: Record<string, unknown> = { type: field.type, required: field.required };
  if (Array.isArray(field.examples)) {
    out.examples = field.examples.map((e) =>
      secret ? MASKED_VALUE : typeof e === 'string' ? maskStringValue(e) : e,
    );
  }
  if (field.min !== undefined) out.min = secret ? MASKED_VALUE : field.min;
  if (field.max !== undefined) out.max = secret ? MASKED_VALUE : field.max;
  const hasChildren = (field.properties && Object.keys(field.properties).length > 0) || field.items;
  if (hasChildren && depth >= SPEC_MAX_DEPTH) {
    out.truncated = `nested deeper than ${SPEC_MAX_DEPTH} levels; not shown`;
    return out;
  }
  if (field.properties) {
    const keys = Object.keys(field.properties);
    const props: Record<string, unknown> = {};
    for (const key of keys.slice(0, SPEC_MAX_PROPERTIES)) {
      props[key] = sanitiseSpecField(field.properties[key], depth + 1, secret || SECRET_KEY.test(key));
    }
    out.properties = props;
    if (keys.length > SPEC_MAX_PROPERTIES) out.omittedProperties = keys.length - SPEC_MAX_PROPERTIES;
  }
  if (field.items) out.items = sanitiseSpecField(field.items, depth + 1, secret);
  return out;
}

// ── captured bodies and query values ───────────────────────────────────────

export const SAMPLE_BODY_MAX_CHARS = 4000;
const JSON_MAX_DEPTH = 32;

/** Longest string leaf that is opened as nested JSON; longer ones are masked as text. */
const NESTED_JSON_MAX_CHARS = 1_000_000;

/**
 * One string value with secrets masked, wherever they sit inside it: the
 * whole string when it looks like a token; JSON held in a string, masked
 * field by field; a URL's secret query, fragment and path parts; otherwise
 * free-text rules (JWT and bearer runs, `name=value` and `"name":value`
 * pairs, GraphQL arguments). A string with nothing secret in it is returned
 * as it was.
 */
export function maskStringValue(value: string, depth = 0): string {
  if (looksLikeToken(value)) return MASKED_VALUE;
  const trimmed = value.trim();
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length <= NESTED_JSON_MAX_CHARS && depth < JSON_MAX_DEPTH) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const masked = maskJsonValue(parsed, false, depth + 1);
        const before = JSON.stringify(parsed);
        const after = JSON.stringify(masked);
        return after === before ? value : after;
      }
    } catch { /* not JSON: fall through to text */ }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(trimmed)) {
    // Only user info, a query, a fragment, matrix parameters or a long segment can hold a secret.
    if (!/[?#;@]|[^/]{32,}/.test(trimmed.slice(trimmed.indexOf('://') + 3))) return value;
    const masked = maskCapturedUrl(trimmed);
    return typeof masked === 'string' && masked.includes(MASKED_VALUE) ? masked : value;
  }
  // Every free-text rule needs one of these; most strings have none and skip the regex passes.
  if (!/[=:]|eyJ|bearer|basic/i.test(value)) return value;
  return maskText(value);
}

/** A parsed JSON value with secrets masked. */
export function maskJsonValue(value: unknown, secret = false, depth = 0): unknown {
  if (secret) return value === null ? null : MASKED_VALUE;
  if (typeof value === 'string') return maskStringValue(value, depth);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= JSON_MAX_DEPTH) return MASKED_VALUE;
  if (Array.isArray(value)) return value.map((v) => maskJsonValue(v, false, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = maskJsonValue(v, SECRET_KEY.test(k), depth + 1);
  return out;
}

/** Token-shaped runs inside free text (JWTs, bearer/basic credentials). */
const TOKEN_IN_TEXT = /eyJ[\w-]+\.[\w-]+\.[\w-]*|\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

/** `"name": "value"` inside text that is not valid JSON (a body cut short, or JSON-like text). */
const JSON_PAIR_IN_TEXT = /"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)("?)/g;
/** `name=value` inside free text. */
// The lookbehind starts a name only at the start of a run, so a long run with no `=` is scanned once, not once per character.
const FORM_PAIR_IN_TEXT = /(?<![A-Za-z0-9_.\-[\]])([A-Za-z0-9_.\-[\]]+)=([^&\s"';,]*)/g;

/** `"name": 123`, `"name": true` inside text: a scalar that is not a string. */
const JSON_SCALAR_PAIR_IN_TEXT = /"((?:[^"\\]|\\.)*)"(\s*:\s*)(-?\d[\d.eE+-]*|true|false)/g;
/** GraphQL or JS-style `name: "value"` with an unquoted name, e.g. `login(password: "...")`. */
const BARE_NAME_PAIR_IN_TEXT = /(?<![\w"$])([A-Za-z_][A-Za-z0-9_]*)(\s*:\s*)"((?:[^"\\]|\\.)*)("?)/g;
/** A quoted secret-looking name followed by an object or array. */
const JSON_CONTAINER_AFTER_NAME = /"((?:[^"\\]|\\.)*)"\s*:\s*[{[]/g;

/**
 * `"auth": { ... }` inside text: the object or array under a secret name is
 * replaced by the placeholder, up to its matching close bracket, or to the end
 * of the text when it was cut before closing.
 */
function maskSecretContainers(text: string): string {
  let out = '';
  let at = 0;
  JSON_CONTAINER_AFTER_NAME.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JSON_CONTAINER_AFTER_NAME.exec(text)) !== null) {
    if (!SECRET_KEY.test(m[1])) continue;
    const open = m.index + m[0].length - 1;
    let level = 0;
    let i = open;
    let inString = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{' || c === '[') level++;
      else if (c === '}' || c === ']') {
        level--;
        if (level === 0) break;
      }
    }
    out += `${text.slice(at, open)}"${MASKED_VALUE}"`;
    at = Math.min(i + 1, text.length);
    JSON_CONTAINER_AFTER_NAME.lastIndex = at;
  }
  return out + text.slice(at);
}

/**
 * Free text with secrets masked: token-shaped runs; objects and arrays under
 * a secret name; and the value of any `"name": "value"`, `"name": 123`,
 * `name: "value"` or `name=value` pair whose name looks secret. Used when a
 * body cannot be parsed, so a cut-off JSON body does not pass a password through.
 */
function maskText(text: string): string {
  return maskSecretContainers(text.replace(TOKEN_IN_TEXT, MASKED_VALUE))
    .replace(JSON_PAIR_IN_TEXT, (all, name: string, sep: string, value: string, close: string) =>
      SECRET_KEY.test(name) || looksLikeToken(value) ? `"${name}"${sep}"${MASKED_VALUE}${close}` : all)
    .replace(JSON_SCALAR_PAIR_IN_TEXT, (all, name: string, sep: string) =>
      SECRET_KEY.test(name) ? `"${name}"${sep}"${MASKED_VALUE}"` : all)
    .replace(BARE_NAME_PAIR_IN_TEXT, (all, name: string, sep: string, value: string, close: string) =>
      SECRET_KEY.test(name) || looksLikeToken(value) ? `${name}${sep}"${MASKED_VALUE}${close}` : all)
    .replace(FORM_PAIR_IN_TEXT, (all, name: string, value: string) =>
      value && (isSecretParamName(name) || looksLikeToken(value)) ? `${name}=${MASKED_VALUE}` : all);
}

/** A multipart/form-data body: starts with a `--boundary` line. */
const MULTIPART_START = /^--([^\r\n]{1,200})\r?\n/;

/**
 * A multipart/form-data body with each part masked: the content of a part
 * whose `name` (or file name) looks secret becomes the placeholder, and other
 * parts are masked as text. Part headers stay readable. Returns null when the
 * text is not multipart.
 */
function maskMultipart(text: string): string | null {
  const m = text.match(MULTIPART_START);
  if (!m) return null;
  const delimiter = `--${m[1]}`;
  const pieces = text.split(delimiter);
  if (pieces.length < 3) return null;
  return pieces.map((piece, i) => {
    if (i === 0 || piece.startsWith('--')) return piece;
    const sep = piece.match(/\r?\n\r?\n/);
    if (!sep || sep.index === undefined) return maskText(piece);
    const head = piece.slice(0, sep.index + sep[0].length);
    const body = piece.slice(sep.index + sep[0].length);
    const name = head.match(/\bname="([^"]*)"/i)?.[1] ?? '';
    if (isSecretParamName(name)) {
      const tail = body.match(/\r?\n$/)?.[0] ?? '';
      return `${head}${MASKED_VALUE}${tail}`;
    }
    return head + maskText(body);
  }).join(delimiter);
}

function maskFormBody(body: string): string {
  return body
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq <= 0) return pair;
      const name = pair.slice(0, eq);
      let value = pair.slice(eq + 1);
      try { value = decodeURIComponent(value.replace(/\+/g, ' ')); } catch { /* keep raw */ }
      let decodedName = name;
      try { decodedName = decodeURIComponent(name); } catch { /* keep raw */ }
      if (isSecretParamName(decodedName) || looksLikeToken(value)) return `${name}=${MASKED_VALUE}`;
      return `${name}=${maskNestedParamValue(pair.slice(eq + 1), value)}`;
    })
    .join('&');
}

/** Characters past the cut point still masked, so a secret that straddles the cut is matched whole. */
const MASK_MARGIN_CHARS = 2000;

/**
 * Free text is masked only up to the cut point plus a margin: what lies past
 * that is never shown, and masking it would only cost time on a large body.
 * Text cut here keeps its full length in the truncation note.
 */
function textForMasking(text: string, max: number): string {
  const end = max + MASK_MARGIN_CHARS;
  return text.length > end ? text.slice(0, end) : text;
}

/**
 * A captured request or response body with secrets masked, then cut to
 * `max` characters. JSON is masked field by field, a form body pair by pair,
 * and other text has token-shaped runs replaced.
 */
export function maskSampleBody(body: unknown, max = SAMPLE_BODY_MAX_CHARS): string | null {
  if (body === null || body === undefined) return null;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  let masked: string;
  let unscanned = 0; // characters of free text past the masking margin; never shown, still counted
  const maskFree = () => {
    const scanned = textForMasking(text, max);
    unscanned = text.length - scanned.length;
    return maskText(scanned);
  };
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    // A JSON document, or JSON text encoded again as one JSON string.
    try {
      masked = JSON.stringify(maskJsonValue(JSON.parse(trimmed)));
    } catch {
      masked = maskFree();
    }
  } else if (MULTIPART_START.test(trimmed)) {
    const scanned = textForMasking(text, max);
    unscanned = text.length - scanned.length;
    masked = maskMultipart(scanned) ?? maskText(scanned);
  } else if (/^[^\s=&]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/.test(trimmed)) {
    masked = maskFormBody(trimmed);
  } else {
    masked = maskFree();
  }
  const total = masked.length + unscanned;
  return total > max ? `${masked.slice(0, max)}\n[truncated: showing ${max} of ${total} characters]` : masked;
}

/** Sample query values for one parameter, masked when the name or the value looks secret. */
export function maskQuerySamples(paramName: string, samples: unknown): unknown[] {
  let list: unknown = samples;
  if (typeof samples === 'string') {
    try { list = JSON.parse(samples); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const secretName = isSecretParamName(paramName);
  return list.map((v) => (secretName || (typeof v === 'string' && looksLikeToken(v)) ? MASKED_VALUE : v));
}

/** Request/response headers as stored (JSON text) with secret values masked. */
export function maskSampleHeaders(headers: unknown): unknown {
  return maskHeaderObject(headers);
}

/** A response spec as stored (JSON text or object), masked and bounded; null when absent or unreadable. */
export function maskStoredSpec(spec: unknown): Record<string, unknown> | null {
  let parsed: unknown = spec;
  if (typeof spec === 'string') {
    try { parsed = JSON.parse(spec); } catch { return null; }
  }
  return parsed && typeof parsed === 'object' ? sanitiseSpecField(parsed as never) : null;
}

// ── captured traffic rows, as the traffic tools return them ─────────────────

/**
 * A captured URL with secrets masked: user info, and query values whose name
 * looks secret or whose value looks like a token. The scheme, host and path
 * stay readable, apart from JWTs in the path. A string that is not a URL is
 * masked as free text.
 */
function decodeLoose(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

/** `a=1&b=2` with the value of each secret-named or token-shaped pair masked. */
function maskParamPairs(text: string): string {
  return text.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq <= 0) return looksLikeToken(decodeLoose(pair)) ? MASKED_VALUE : pair;
    const rawName = pair.slice(0, eq);
    const name = decodeLoose(rawName);
    const value = decodeLoose(pair.slice(eq + 1));
    if (isSecretParamName(name) || looksLikeToken(value)) return `${rawName}=${MASKED_VALUE}`;
    return `${rawName}=${maskNestedParamValue(pair.slice(eq + 1), value)}`;
  }).join('&');
}

/**
 * A parameter value with secrets inside it masked (a redirect URL carrying a
 * code, JSON with a token), re-encoded; the raw text when nothing is secret.
 */
function maskNestedParamValue(raw: string, decoded: string): string {
  const masked = maskStringValue(decoded);
  if (masked === decoded) return raw;
  return encodeURIComponent(masked).split(encodeURIComponent(MASKED_VALUE)).join(MASKED_VALUE);
}

/** Session ids carried as matrix parameters (`;jsessionid=...`) or in the fragment. */
const SESSION_PARAM = /^(j?session[-_]?id|sid|phpsessid|aspsessionid\w*)$/i;

/**
 * One path segment with secrets masked: a token-shaped segment (a reset or
 * magic-link token, a JWT, a long key) becomes the placeholder, and so does
 * the value of a secret-named matrix parameter (`;jsessionid=...`). UUIDs,
 * numbers and words stay readable.
 */
export function maskPathSegment(segment: string): string {
  const parts = segment.split(';');
  const head = looksLikeToken(decodeLoose(parts[0])) ? MASKED_VALUE : parts[0];
  const params = parts.slice(1).map((p) => {
    const eq = p.indexOf('=');
    if (eq <= 0) return p;
    const name = decodeLoose(p.slice(0, eq));
    const value = decodeLoose(p.slice(eq + 1));
    return isSecretParamName(name) || SESSION_PARAM.test(name) || looksLikeToken(value) ? `${p.slice(0, eq)}=${MASKED_VALUE}` : p;
  });
  return [head, ...params].join(';').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, MASKED_VALUE);
}

/** A URL path (or a catalogue path pattern such as `/v1/users/{id}`) with each segment masked. */
export function maskUrlPath(path: unknown): unknown {
  if (typeof path !== 'string') return path;
  return path.split('/').map(maskPathSegment).join('/');
}

/**
 * A captured URL with secrets masked: user info; query and fragment values
 * whose name looks secret or whose value looks like a token (an OAuth
 * implicit-flow `#access_token=` included); token-shaped path segments,
 * secret matrix parameters such as `;jsessionid=`, and JWTs anywhere. The
 * scheme, host and the readable parts of the path stay as they are. A string
 * that is not a URL is masked as free text.
 */
export function maskCapturedUrl(url: unknown): unknown {
  if (typeof url !== 'string') return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return maskText(url);
  }
  if (u.username) u.username = MASKED_VALUE;
  if (u.password) u.password = MASKED_VALUE;
  const path = maskUrlPath(u.pathname) as string;
  if (path !== u.pathname) u.pathname = path;
  if (u.search) u.search = `?${maskParamPairs(u.search.slice(1))}`;
  if (u.hash && u.hash.length > 1) u.hash = `#${maskParamPairs(u.hash.slice(1))}`;
  const out = u.toString().replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, MASKED_VALUE);
  return out.split(encodeURIComponent(MASKED_VALUE)).join(MASKED_VALUE);
}

/** Captured-traffic columns a traffic tool returns as they are: none of them hold captured content. */
const PLAIN_TRAFFIC_FIELDS = [
  'id', 'sessionId', 'deviceId', 'requestMethod', 'hostname', 'responseStatus', 'responseContentType', 'type',
  'wsCloseCode', 'wsCloseReason', 'wsMessageCount', 'capturedAt', 'matchedRules', 'durationMs', 'timings',
  'responseCategory', 'responseSizeBytes', 'isGraphql', 'isProtobuf',
] as const;

/**
 * A captured_traffic row as an agent sees it: URL, headers and bodies masked,
 * each body masked and then cut to `bodyMax` characters. The binary response
 * body is replaced by its size. Any column not listed here is left out, so a
 * new column is not handed over unmasked by accident.
 */
export function maskCapturedTraffic(row: Record<string, unknown>, bodyMax: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of PLAIN_TRAFFIC_FIELDS) if (k in row) out[k] = row[k];
  out.requestUrl = maskCapturedUrl(row.requestUrl);
  out.requestHeaders = maskSampleHeaders(row.requestHeaders);
  out.requestBody = maskSampleBody(row.requestBody, bodyMax);
  out.responseHeaders = maskSampleHeaders(row.responseHeaders);
  out.responseBody = maskSampleBody(row.responseBody, bodyMax);
  const bin = row.responseBodyBinary as { length?: number } | null | undefined;
  if (bin && typeof bin.length === 'number') out.responseBodyBinaryBytes = bin.length;
  return out;
}
