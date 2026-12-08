import { MASKED_VALUE } from './secret-masking';
import { maskHeaderObject, maskHeaderValue } from './route-tools/specs/header-masking';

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
    // Only user info, a query, a fragment, matrix parameters or a long segment (20+ after a secret name) can hold a secret.
    if (!/[?#;@]|[^/]{20,}/.test(trimmed.slice(trimmed.indexOf('://') + 3))) return value;
    const masked = maskCapturedUrl(trimmed);
    return typeof masked === 'string' && masked.includes(MASKED_VALUE) ? masked : value;
  }
  // Every free-text rule needs one of these; most strings have none and skip the regex passes.
  if (!/[=:]|eyJ|bearer|basic/i.test(value)) return value;
  return maskFreeText(value);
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

/** A character of a JWT segment: letters, digits, `_` and `-`. */
function isJwtChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}

/** End of the run of JWT characters starting at `i`. */
function jwtRunEnd(text: string, i: number): number {
  while (i < text.length && isJwtChar(text.charCodeAt(i))) i++;
  return i;
}

/**
 * Shortest JWT header or payload part. Real ones are longer (`{"alg":"none"}`
 * alone is 19 characters encoded); identifiers that happen to contain `eyJ`
 * (`surveyJS.model`, `keyJar.get`, `com.monkeyJump.app`) are shorter.
 */
const JWT_MIN_PART = 10;

/** A JWT header part: base64url that decodes to the start of a JSON object (`{"`). */
function isJsonHeader(part: string): boolean {
  return Buffer.from(part.slice(0, 16), 'base64url').toString('latin1').startsWith('{"');
}

/**
 * Every JWT inside `text` (`eyJ` + segment + `.` + segment + `.` + optional
 * segment, wherever it starts, after a newline, `%3D`, `_` or a letter too;
 * the header and payload are each at least JWT_MIN_PART characters and the
 * header decodes to the start of a JSON object)
 * replaced with `replacement`. A hand scan rather than a pattern: when a
 * candidate fails, every later `eyJ` inside the same run would fail at the
 * same place, so scanning resumes past the run. Linear in the length of the
 * text.
 */
export function replaceJwts(text: string, replacement: string): string {
  let i = text.indexOf('eyJ');
  if (i < 0) return text;
  const parts: string[] = [];
  let at = 0;
  while (i >= 0) {
    const first = jwtRunEnd(text, i + 3);
    let end = -1;
    if (first - i >= JWT_MIN_PART && text.charCodeAt(first) === 46 && isJsonHeader(text.slice(i, first))) {
      const second = jwtRunEnd(text, first + 1);
      if (second - first - 1 >= JWT_MIN_PART && text.charCodeAt(second) === 46) end = jwtRunEnd(text, second + 1);
    }
    if (end < 0) {
      i = text.indexOf('eyJ', Math.max(first, i + 1));
      continue;
    }
    parts.push(text.slice(at, i), replacement);
    at = end;
    i = text.indexOf('eyJ', end);
  }
  parts.push(text.slice(at));
  return parts.join('');
}

/** A bearer or basic credential inside text. */
const BEARER_IN_TEXT = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

/** Token-shaped runs inside free text (bearer/basic credentials, then JWTs) replaced with the placeholder. */
export function maskTokenRuns(text: string): string {
  return replaceJwts(text.replace(BEARER_IN_TEXT, MASKED_VALUE), MASKED_VALUE);
}

/** `name=value` inside free text. */
// The lookbehind starts a name only at the start of a run, so a long run with no `=` is scanned once, not once per character.
const FORM_PAIR_IN_TEXT = /(?<![A-Za-z0-9_.\-[\]])([A-Za-z0-9_.\-[\]]+)=([^&\s"';,]*)/g;

/** GraphQL or JS-style `name: "value"` with an unquoted name, e.g. `login(password: "...")`. */
const BARE_NAME_PAIR_IN_TEXT = /(?<![\w"$])([A-Za-z_][A-Za-z0-9_]*)(\s*:\s*)"((?:[^"\\]|\\.)*)("?)/g;

/** A JSON scalar that is not a string, read where a value starts. */
const JSON_SCALAR_AT = /-?\d[\d.eE+-]*|true|false/y;

/** Index of the quote that closes the string opened at `open`, or -1 when the text ends first. */
function closingQuote(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 92) i++;
    else if (c === 34) return i;
  }
  return -1;
}

function skipSpace(text: string, i: number): number {
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
  }
  return i;
}

/** Index of the bracket that closes the object or array opened at `open`, or the last index when cut short. */
function closingBracket(text: string, open: number): number {
  let level = 0;
  let inString = false;
  let i = open;
  for (; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') level++;
    else if (c === '}' || c === ']') {
      level--;
      if (level === 0) return i;
    }
  }
  return text.length - 1;
}

/**
 * `"name": value` pairs inside text that is not valid JSON (a body cut short,
 * or JSON-like text in a string), with the value masked when the name looks
 * secret, or when a string value looks like a token. A string value, a number
 * or boolean, or a whole object or array (up to its closing bracket, or to the
 * end when cut short) becomes the placeholder.
 *
 * One pass from left to right, so its cost grows with the length of the text:
 * each quoted run is read once. A run that is not followed by `:` is not a
 * name, and scanning goes on from its closing quote, so a stray quote in free
 * text does not hide a later pair.
 */
function maskJsonPairsInText(text: string): string {
  const parts: string[] = [];
  let at = 0;
  let i = text.indexOf('"');
  while (i !== -1) {
    const close = closingQuote(text, i);
    if (close < 0) break;
    const colon = skipSpace(text, close + 1);
    if (text[colon] !== ':') {
      i = close;
      continue;
    }
    const secret = SECRET_KEY.test(text.slice(i + 1, close));
    const v = skipSpace(text, colon + 1);
    const c = text[v];
    if (c === '"') {
      const vClose = closingQuote(text, v);
      const vEnd = vClose < 0 ? text.length : vClose;
      if (secret || looksLikeToken(text.slice(v + 1, vEnd))) {
        parts.push(text.slice(at, v + 1), MASKED_VALUE);
        at = vEnd;
      }
      if (vClose < 0) break;
      i = text.indexOf('"', vClose + 1);
    } else if (secret && (c === '{' || c === '[')) {
      const end = closingBracket(text, v);
      parts.push(text.slice(at, v), `"${MASKED_VALUE}"`);
      at = end + 1;
      i = text.indexOf('"', at);
    } else {
      JSON_SCALAR_AT.lastIndex = v;
      const m = secret ? JSON_SCALAR_AT.exec(text) : null;
      if (m) {
        parts.push(text.slice(at, v), `"${MASKED_VALUE}"`);
        at = v + m[0].length;
      }
      i = text.indexOf('"', m ? at : v);
    }
  }
  parts.push(text.slice(at));
  return parts.join('');
}

/**
 * Free text with secrets masked: token-shaped runs; objects and arrays under
 * a secret name; and the value of any `"name": "value"`, `"name": 123`,
 * `name: "value"` or `name=value` pair whose name looks secret. Used when a
 * body cannot be parsed, so a cut-off JSON body does not pass a password through.
 * Every pass is linear in the length of the text.
 */
function maskText(text: string): string {
  return maskJsonPairsInText(maskTokenRuns(text))
    .replace(BARE_NAME_PAIR_IN_TEXT, (all, name: string, sep: string, value: string, close: string) =>
      SECRET_KEY.test(name) || looksLikeToken(value) ? `${name}${sep}"${MASKED_VALUE}${close}` : all)
    .replace(FORM_PAIR_IN_TEXT, (all, name: string, value: string) =>
      value && (isSecretParamName(name) || looksLikeToken(value)) ? `${name}=${MASKED_VALUE}` : all);
}

/**
 * How much of a string value gets every free-text rule. Past this point (in
 * a captured log or a large blob, far beyond anything a tool shows) only JWT
 * and bearer runs are masked. Every pass is linear, so this bounds work, not
 * correctness for what is shown.
 */
export const FREE_TEXT_MAX_CHARS = 65_536;

/** maskText on the first FREE_TEXT_MAX_CHARS characters; the token pass on all of it. */
function maskFreeText(text: string): string {
  if (text.length <= FREE_TEXT_MAX_CHARS) return maskText(text);
  const tokens = maskTokenRuns(text);
  return maskText(tokens.slice(0, FREE_TEXT_MAX_CHARS)) + tokens.slice(FREE_TEXT_MAX_CHARS);
}

/** A multipart/form-data body: starts with a `--boundary` line. */
const MULTIPART_START = /^--([^\r\n]{1,200})\r?\n/;

/**
 * A multipart/form-data body with each part masked: the content of a part
 * whose `name` (or file name) looks secret becomes the placeholder, and other
 * parts are masked as text. Part header names stay readable; their values are
 * masked as request headers are (an `Authorization` line inside a part, say).
 * Returns null when the text is not multipart.
 */
/** A part's header lines (`Name: value`) with each value masked as a request header's would be. */
function maskPartHeaders(head: string): string {
  return head.replace(/^([!#$%&'*+.^`|~\w-]+)([ \t]*:[ \t]*)([^\r\n]*)/gm, (all, name: string, sep: string, value: string) => {
    const masked = maskHeaderValue(name, value);
    return typeof masked === 'string' ? `${name}${sep}${masked}` : all;
  });
}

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
    const head = maskPartHeaders(piece.slice(0, sep.index + sep[0].length));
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

/** Longest sample query value shown; far below FREE_TEXT_MAX_CHARS, so what is shown is fully masked. */
export const QUERY_SAMPLE_MAX_CHARS = 4000;

/** Sample query values for one parameter, masked when the name or the value looks secret, or with the secrets inside a value masked. */
export function maskQuerySamples(paramName: string, samples: unknown): unknown[] {
  let list: unknown = samples;
  if (typeof samples === 'string') {
    try { list = JSON.parse(samples); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const secretName = isSecretParamName(paramName);
  // A value is masked inside too (a redirect URL under `next` can carry an OAuth code), then cut, so
  // every character shown has had every rule applied.
  return list.map((v) => {
    if (secretName) return MASKED_VALUE;
    if (typeof v !== 'string') return v;
    const masked = maskStringValue(v);
    return masked.length > QUERY_SAMPLE_MAX_CHARS
      ? `${masked.slice(0, QUERY_SAMPLE_MAX_CHARS)}\n[truncated: showing ${QUERY_SAMPLE_MAX_CHARS} of ${masked.length} characters]`
      : masked;
  });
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

/** Re-encode a masked value `levels` times, keeping the placeholder literal. */
function encodeLevels(value: string, levels: number): string {
  let out = value;
  for (let i = 0; i < levels; i++) out = encodeURIComponent(out);
  return out.split(encodeURIComponent(MASKED_VALUE)).join(MASKED_VALUE);
}

/** Most times a parameter value is percent-decoded to find a secret inside it. */
const MAX_DECODE_LEVELS = 2;

/**
 * A parameter value with secrets inside it masked (a redirect URL carrying a
 * code, JSON with a token), re-encoded; the raw text when nothing is secret.
 * A value encoded twice (`%253Fcode%253D...`) is decoded once more, never
 * further.
 */
function maskNestedParamValue(raw: string, decoded: string): string {
  let value = decoded;
  for (let level = 1; level <= MAX_DECODE_LEVELS; level++) {
    if (level > 1) {
      if (!/%[0-9a-f]{2}/i.test(value)) break;
      const next = decodeLoose(value);
      if (next === value) break;
      value = next;
      if (looksLikeToken(value)) return MASKED_VALUE;
    }
    const masked = maskStringValue(value);
    if (masked !== value) return encodeLevels(masked, level);
  }
  return raw;
}

/** Session ids carried as matrix parameters (`;jsessionid=...`) or in the fragment. */
const SESSION_PARAM = /^(j?session[-_]?id|sid|phpsessid|aspsessionid\w*)$/i;

/**
 * A path segment named for a one-time secret (`/reset/`, `/verify-email/`,
 * `/magic-link/`, `/invite/`, `/auth/`): the segment after it is masked when
 * it is a shorter random-looking value than the general token rule needs.
 */
const SECRET_PATH_NAME = /reset|token|verif|confirm|invit|magic|auth|activat/i;
const SECRET_PATH_MIN_CHARS = 20;

function looksLikeShortToken(value: string): boolean {
  return value.length >= SECRET_PATH_MIN_CHARS && /^[\w~=+-]+$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value);
}

/**
 * A build asset, not a secret: a static file whose name carries a content
 * hash (`main.3f9a1c0b7e2d.js`, `index-Bx9fK2mQ7vL3.css`, with `.map` after
 * it too), or any such file directly under a static-looking folder (`/static/`,
 * `/assets/`, `/_next/`...). Build hashes look like tokens but replay needs
 * them. Data files (`.json`, `.html`, `.txt`) are not exempt.
 */
const ASSET_EXTENSION = /^(?:m?js|css|map|woff2?|ttf|otf|png|jpe?g|gif|webp|avif|svg|ico)$/i;
const STATIC_FOLDER = /^(?:static|assets?|dist|build|_next|_nuxt|chunks|js|css|img|images|fonts|media|public)$/i;
const HASH_PART = /^[A-Za-z0-9_-]{8,}$/;

function isBuildAsset(name: string, folder: string): boolean {
  const dots = name.split('.');
  if (dots.length > 2 && /^map$/i.test(dots[dots.length - 1])) dots.pop();
  if (dots.length < 2 || !ASSET_EXTENSION.test(dots[dots.length - 1])) return false;
  if (STATIC_FOLDER.test(folder)) return true;
  const stem = dots.slice(0, -1);
  if (stem.length >= 2) return stem[0] !== '' && HASH_PART.test(stem[stem.length - 1]);
  const dash = stem[0].lastIndexOf('-');
  return dash > 0 && HASH_PART.test(stem[0].slice(dash + 1));
}

/** A 40-character git commit hash under a commit, tree or blob path. */
const GIT_SHA = /^[0-9a-f]{40}$/i;
const GIT_FOLDER = /^(?:commits?|tree|blob|raw|blame|sha|rev|revisions?)$/i;

/**
 * One path segment with secrets masked: a token-shaped segment (a reset or
 * magic-link token, a JWT, a long key) becomes the placeholder, and so does
 * the value of a secret-named matrix parameter (`;jsessionid=...`). After a
 * segment named for a secret (`previous`), a random-looking segment of 20 or
 * more characters is masked too. UUIDs, numbers, words, build assets and
 * commit hashes under a commit path stay readable, except after a
 * secret-named segment; JWTs are masked wherever they are.
 */
export function maskPathSegment(segment: string, previous = ''): string {
  const parts = segment.split(';');
  const head = decodeLoose(parts[0]);
  const afterSecretName = previous !== '' && SECRET_PATH_NAME.test(decodeLoose(previous));
  const folder = decodeLoose(previous);
  const fileName = isBuildAsset(head, folder) || (GIT_SHA.test(head) && GIT_FOLDER.test(folder));
  const secretHead =
    (afterSecretName && (looksLikeToken(head) || looksLikeShortToken(head) || GIT_SHA.test(head))) ||
    (!fileName && looksLikeToken(head));
  const params = parts.slice(1).map((p) => {
    const eq = p.indexOf('=');
    if (eq <= 0) return p;
    const name = decodeLoose(p.slice(0, eq));
    const value = decodeLoose(p.slice(eq + 1));
    return isSecretParamName(name) || SESSION_PARAM.test(name) || looksLikeToken(value) ? `${p.slice(0, eq)}=${MASKED_VALUE}` : p;
  });
  return replaceJwts([secretHead ? MASKED_VALUE : parts[0], ...params].join(';'), MASKED_VALUE);
}

/** Path segments (a path split on `/`) each masked, with the segment before it as context. */
export function maskPathSegments(segments: readonly string[]): string[] {
  return segments.map((seg, i) => maskPathSegment(seg, i > 0 ? segments[i - 1] : ''));
}

/** A URL path (or a catalogue path pattern such as `/v1/users/{id}`) with each segment masked. */
export function maskUrlPath(path: unknown): unknown {
  if (typeof path !== 'string') return path;
  return maskPathSegments(path.split('/')).join('/');
}

/**
 * A URL with secrets masked, or null when it is not a URL: the password (and
 * the user name unless `keepUsername`); query and fragment values whose name
 * looks secret or whose value looks like a token; token-shaped path segments,
 * secret matrix parameters, and JWTs anywhere.
 */
export function maskUrlString(url: string, keepUsername: boolean): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.username && !keepUsername) u.username = MASKED_VALUE;
  if (u.password) u.password = MASKED_VALUE;
  const path = maskUrlPath(u.pathname) as string;
  if (path !== u.pathname) u.pathname = path;
  if (u.search) u.search = `?${maskParamPairs(u.search.slice(1))}`;
  if (u.hash && u.hash.length > 1) u.hash = `#${maskParamPairs(u.hash.slice(1))}`;
  const out = replaceJwts(u.toString(), MASKED_VALUE);
  return out.split(encodeURIComponent(MASKED_VALUE)).join(MASKED_VALUE);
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
  return maskUrlString(url, false) ?? maskFreeText(url);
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
