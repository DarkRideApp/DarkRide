import { MASKED_VALUE } from './secret-masking';
import { URL_HEADER_NAMES, maskHeaderValue } from './route-tools/specs/header-masking';
import { replaceJwts, maskCapturedUrl, maskJsonValue, maskPathSegments, maskSampleBody, maskStringValue } from './captured-sample-masking';

/**
 * Putting real values back into a request an agent built from masked output.
 *
 * Agent tools show captured and held traffic with secrets replaced by
 * MASKED_VALUE. When the agent sends that request on (resolve_held_flow, or a
 * replay with fromTrafficId), each placeholder it left in place is swapped
 * back for the value it hid, taken from the original. A placeholder that
 * cannot be matched to an original value is refused rather than sent, so a
 * live API never receives `Bearer ********`.
 *
 * Matching is by position, never by guess:
 * - a value sent back exactly as it was displayed gets the whole original;
 * - JSON: a placeholder string at a path where the original was shown
 *   masked gets the original's value at that path, copied as raw text
 *   (numbers, objects and big integers unchanged), unless an array on the way
 *   changed length;
 * - form bodies: by name and occurrence;
 * - URLs (and URL headers such as Location): user info for the same origin;
 *   path, query and fragment values only for the same method and path, with
 *   the query or fragment exactly as shown apart from the placeholders
 *   (restoreUrl);
 * - headers: by name, cookies by cookie name, for any path on the same origin.
 * Free text has no names, so only the exact display copy is restored.
 *
 * Real values only go back to where they came from: a request whose scheme,
 * host or port differs from the original's is refused if anything in it would
 * be restored (assertSameOrigin, and a URL header must point at the
 * original's origin), so a placeholder cannot be used to send a captured
 * credential to another server.
 */

const ENCODED_MASK = /%2A%2A%2A%2A%2A%2A%2A%2A/gi;

/** Placeholders in a value, literal or percent-encoded. */
export function countPlaceholders(value: unknown): number {
  if (typeof value !== 'string') return 0;
  return value.split(MASKED_VALUE).length - 1 + (value.match(ENCODED_MASK)?.length ?? 0);
}

function isPlaceholder(v: string): boolean {
  return v === MASKED_VALUE || v.toUpperCase() === '%2A%2A%2A%2A%2A%2A%2A%2A';
}

/** Throw when `value` carries more placeholders than the original did: one would be sent as is. */
export function assertNoNewPlaceholder(label: string, value: unknown, original: unknown, hint: string): void {
  if (countPlaceholders(value) > countPlaceholders(original)) {
    throw new Error(`${label} still contains the masked placeholder ${MASKED_VALUE}, which would be sent as is. ${hint}`);
  }
}

/**
 * `scheme://host:port` of a URL, built from its protocol, host name and port,
 * or null when it is not a URL or has no host. `URL.origin` is not used: it is
 * the string "null" for every scheme other than http, https, ws, wss and ftp,
 * so two different `couchdb://` hosts would compare equal.
 */
export function originOf(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    if (!u.hostname) return null;
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
  } catch {
    return null;
  }
}

/** True when both URLs have the same scheme, host and port. A URL with no readable host matches nothing. */
export function sameOrigin(a: unknown, b: unknown): boolean {
  const x = originOf(a);
  return x !== null && x === originOf(b);
}

/** Refuse when `sent` goes to another origin than `original`: restored values must not leave for a new server. */
export function assertSameOrigin(sent: unknown, original: unknown, what: string): void {
  const a = originOf(sent);
  const b = originOf(original);
  if (!sameOrigin(sent, original)) {
    throw new Error(
      `${what} would put real values back into a request for ${a ?? 'an unreadable URL'}, but they were captured ` +
        `for ${b ?? 'an unknown origin'}. Restored values are only sent to the origin they came from: keep the ` +
        'scheme, host and port, or replace every masked value with one of your own.',
    );
  }
}

// ── headers ──────────────────────────────────────────────────────────────

/** `a=1; b=2` -> Map(a -> 1, b -> 2). For Set-Cookie, each cookie's first pair. */
function cookieValues(name: string, value: string): Map<string, string> {
  const out = new Map<string, string>();
  const pairs = name.toLowerCase() === 'set-cookie'
    ? value.split(/,\s*(?=[^;,=\s]+=)/).map((c) => c.split(';')[0])
    : value.split(';');
  for (const p of pairs) {
    const eq = p.indexOf('=');
    if (eq > 0) out.set(p.slice(0, eq).trim(), p.slice(eq + 1));
  }
  return out;
}

/**
 * One header value with its placeholders restored. A value sent back exactly
 * as displayed gets the original. For Cookie and Set-Cookie, each
 * `name=********` pair gets that cookie's original value, so editing one
 * cookie keeps the others. A URL header is restored like a request URL
 * (restoreUrl with `urlOptions`), and only for the original's origin.
 */
export function restoreHeaderValue(
  name: string,
  sent: string,
  originals: readonly string[],
  urlOptions: UrlRestoreOptions = {},
): string {
  if (originals.length === 0 || !sent.includes(MASKED_VALUE)) return sent;
  const exact = originals.find((o) => sent === maskHeaderValue(name, o));
  if (exact !== undefined) return exact;
  const lower = name.toLowerCase();
  if (URL_HEADER_NAMES.has(lower)) {
    // A URL header (Location, Referer, Content-Location) names where it points: values go back only
    // when it still points at the original's scheme, host and port, with the same binding as a request URL.
    return sameOrigin(sent, originals[0]) ? restoreUrl(sent, originals[0], urlOptions) : sent;
  }
  if (lower !== 'cookie' && lower !== 'set-cookie') return sent;
  const real = cookieValues(name, originals[0]);
  // Split on the separators and read each `name=value` pair whole: only a value that is exactly the
  // placeholder is put back, from the cookie of that name (`msg=sid=********` gets nothing).
  return sent.split(/([;,])/).map((piece, i) => {
    if (i % 2 === 1) return piece;
    const eq = piece.indexOf('=');
    if (eq <= 0 || piece.slice(eq + 1).trim() !== MASKED_VALUE) return piece;
    const cookie = piece.slice(0, eq).trim();
    const v = real.get(cookie);
    return v === undefined ? piece : `${piece.slice(0, eq)}=${v}`;
  }).join('');
}

/** Headers as stored or held (object, [name, value] pairs, or either as JSON text) as a list of pairs. */
export function headerPairs(headers: unknown): Array<[string, string]> {
  let parsed = headers;
  if (typeof headers === 'string') {
    try { parsed = JSON.parse(headers); } catch { return []; }
  }
  const out: Array<[string, string]> = [];
  if (Array.isArray(parsed)) {
    for (const p of parsed) if (Array.isArray(p) && typeof p[0] === 'string' && p[1] != null) out.push([p[0], String(p[1])]);
  } else if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) for (const item of v) out.push([k, String(item)]);
      else if (v != null) out.push([k, String(v)]);
    }
  }
  return out;
}

/** Original values for one header name, case ignored. */
export function originalHeaderValues(original: Array<[string, string]>, name: string): string[] {
  const lower = name.toLowerCase();
  return original.filter(([k]) => k.toLowerCase() === lower).map(([, v]) => v);
}

/** Restore every header in `sent` from `original`, then refuse any placeholder left over. */
export function restoreHeaders(
  sent: Record<string, string>,
  original: unknown,
  hint: string,
  urlOptions: UrlRestoreOptions = {},
): Record<string, string> {
  const orig = headerPairs(original);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sent)) {
    const originals = originalHeaderValues(orig, k);
    const restored = restoreHeaderValue(k, v, originals, urlOptions);
    if (restored.includes(MASKED_VALUE) && !originals.includes(restored)) {
      throw new Error(`header ${k} still contains the masked placeholder ${MASKED_VALUE}, which would be sent as is. ${hint}`);
    }
    out[k] = restored;
  }
  return out;
}

// ── URLs ─────────────────────────────────────────────────────────────────

function decode(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

/** A path segment percent-decoded. `+` stays `+`: in a path it is a plus sign, not a space. */
function decodePath(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

function queryPairs(search: string): Array<{ raw: string; name: string; value: string | null }> {
  if (!search || search === '?') return [];
  return search.slice(1).split('&').map((raw) => {
    const eq = raw.indexOf('=');
    return eq <= 0 ? { raw, name: decode(raw), value: null } : { raw, name: decode(raw.slice(0, eq)), value: raw.slice(eq + 1) };
  });
}

export interface UrlRestoreOptions {
  /**
   * True only when the request being sent uses the method of the one it was
   * copied from. Otherwise (the default) only user info is put back: a GET's
   * query secret is not carried into a POST to the same path.
   */
  sameMethod?: boolean;
  /**
   * When true (the default), path, query, bare-token and fragment values are
   * put back only into the source's own path: the same segments, with a
   * placeholder only where the source showed one. A secret then cannot be
   * moved to another endpoint of the same server (one that echoes it back,
   * say). The settings form passes false: there the user edits their own
   * stored URL, and the origin and user name checks bound it.
   */
  samePathOnly?: boolean;
}

/**
 * A URL with its placeholders restored from `original`: user info always;
 * path segments by position, for the same method and path (see
 * UrlRestoreOptions); query and fragment values, bare tokens included, by
 * position, only when the query or fragment is the original's as shown apart
 * from the placeholders (restorePairs). Without options only user info is
 * put back. Anything not put back keeps its placeholder, for the caller to
 * refuse. The caller checks the origin first.
 */
export function restoreUrl(sent: string, original: string, options: UrlRestoreOptions = {}): string {
  if (countPlaceholders(sent) === 0) return sent;
  const sameMethod = options.sameMethod === true;
  if (sameMethod && sent === maskCapturedUrl(original)) return original;
  let s: URL;
  let o: URL;
  try {
    s = new URL(sent);
    o = new URL(original);
  } catch {
    return sent;
  }
  if (isPlaceholder(s.username)) s.username = o.username;
  if (isPlaceholder(s.password)) s.password = o.password;
  if (!sameMethod) return s.toString();

  const path = restorePath(s.pathname, o.pathname);
  if (path === null && options.samePathOnly !== false) return s.toString();
  if (path !== null && countPlaceholders(s.pathname) > 0) s.pathname = path;
  let shown: URL | null = null;
  try {
    shown = new URL(maskCapturedUrl(original) as string);
  } catch { /* nothing shown to compare against: nothing put back */ }
  if (shown && countPlaceholders(s.search) > 0) s.search = restorePairs(s.search, o.search, shown.search);
  if (shown && countPlaceholders(s.hash) > 0) s.hash = restorePairs(s.hash, o.hash, shown.hash);
  return s.toString();
}

/**
 * The sent path with its placeholder segments put back from `original`, or
 * null when it is not the original's path. It is the same path when it has as
 * many segments, every readable segment equals the original's, and every
 * placeholder stands where the original showed one (the original is masked
 * with each segment's neighbour as context, as it was displayed). A path with
 * segments added, removed or changed gets nothing put back.
 */
function restorePath(sentPath: string, originalPath: string): string | null {
  const s = sentPath.split('/');
  const o = originalPath.split('/');
  if (s.length !== o.length) return null;
  const shown = maskPathSegments(o);
  const out = [...s];
  for (let i = 0; i < s.length; i++) {
    if (countPlaceholders(s[i]) === 0) {
      if (s[i] !== o[i] && decodePath(s[i]) !== decodePath(o[i])) return null;
      continue;
    }
    const asShown =
      s[i] === shown[i] || decodePath(s[i]) === decodePath(shown[i]) || replaceJwts(o[i], MASKED_VALUE) === decodePath(s[i]);
    if (!asShown || countPlaceholders(shown[i]) === 0) return null;
    out[i] = o[i];
  }
  return out.join('/');
}

/**
 * A query string (`?a=1&b=2`) or fragment (`#a=1`) with its placeholders put
 * back from the original, or returned as sent. Values go back only when the
 * sent string is the original's as shown, pair for pair: the same names in
 * the same order, every readable value unchanged as raw text (`view+all`
 * and `view%2Ball` differ), and a placeholder only where the original
 * showed one. A placeholder value then gets the
 * original's value at that position, a bare placeholder token the original's
 * bare token. Any added, removed, reordered or changed parameter means
 * nothing is put back (so `op=view&token=...` cannot become `op=echo`).
 */
function restorePairs(sent: string, original: string, shown: string): string {
  const sp = queryPairs(sent);
  const op = queryPairs(original);
  const sh = queryPairs(shown);
  if (sp.length !== op.length || sh.length !== op.length) return sent;
  const out: string[] = [];
  for (let i = 0; i < sp.length; i++) {
    const p = sp[i];
    if (p.value === null) {
      if (!isPlaceholder(p.raw)) {
        if (p.raw !== sh[i].raw) return sent;
        out.push(p.raw);
        continue;
      }
      if (sh[i].value !== null || !isPlaceholder(sh[i].raw) || op[i].value !== null) return sent;
      out.push(op[i].raw);
      continue;
    }
    if (p.name !== sh[i].name || p.name !== op[i].name || sh[i].value === null || op[i].value === null) return sent;
    const placeholder = isPlaceholder(p.value) || decode(p.value) === MASKED_VALUE;
    if (!placeholder) {
      if (p.value !== sh[i].value) return sent;
      out.push(p.raw);
      continue;
    }
    if (!isPlaceholder(sh[i].value!)) return sent;
    out.push(`${p.raw.slice(0, p.raw.indexOf('='))}=${op[i].value}`);
  }
  return `${sent[0]}${out.join('&')}`;
}

// ── bodies ───────────────────────────────────────────────────────────────

interface JsonScan {
  /** Raw text span of every value, keyed by its path. */
  spans: Map<string, [number, number]>;
  /** Length of every array, keyed by its path. */
  arrays: Map<string, number>;
  /**
   * Every string value that is or holds the placeholder, in text order, with
   * the paths of the arrays above it. `whole` is false for a longer string
   * with a placeholder inside (a masked URL or nested JSON, say).
   */
  placeholders: Array<{ key: string; arrayKeys: string[]; start: number; end: number; whole: boolean }>;
}

const PLACEHOLDER_TOKEN = JSON.stringify(MASKED_VALUE);
const NUMBER_OR_LITERAL = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/**
 * Walk JSON text and record where each value sits (when recordSpans). Positions are kept so a
 * restored value is copied as its original text, never re-serialised (a large
 * integer would lose digits). Paths are keyed as strings built on the way
 * down, so the walk stays linear. Throws on text that is not JSON.
 */
function scanJson(text: string, recordSpans: boolean): JsonScan {
  const scan: JsonScan = { spans: new Map(), arrays: new Map(), placeholders: [] };
  const n = text.length;
  let i = 0;
  const ws = () => {
    for (; i < n; i++) {
      const c = text.charCodeAt(i);
      if (c !== 32 && c !== 10 && c !== 13 && c !== 9) return;
    }
  };
  const fail = (): never => { throw new Error('not JSON'); };
  /** Skip a string token; true when it held a backslash escape. */
  const skipString = (): boolean => {
    let escaped = false;
    i++;
    while (i < n && text.charCodeAt(i) !== 34) {
      if (text.charCodeAt(i) === 92) { escaped = true; i += 2; } else i++;
    }
    if (i >= n) fail();
    i++;
    return escaped;
  };
  const value = (key: string, arrayKeys: string[]): void => {
    ws();
    const start = i;
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') i++;
      else {
        for (;;) {
          ws();
          if (text[i] !== '"') fail();
          const ks = i;
          const escaped = skipString();
          const name = escaped ? (JSON.parse(text.slice(ks, i)) as string) : text.slice(ks + 1, i - 1);
          ws();
          if (text[i] !== ':') fail();
          i++;
          value(`${key}.${JSON.stringify(name)}`, arrayKeys);
          ws();
          if (text[i] === ',') { i++; continue; }
          if (text[i] === '}') { i++; break; }
          fail();
        }
      }
    } else if (c === '[') {
      i++;
      ws();
      let count = 0;
      const below = [...arrayKeys, key];
      if (text[i] === ']') i++;
      else {
        for (;;) {
          value(`${key}[${count++}]`, below);
          ws();
          if (text[i] === ',') { i++; continue; }
          if (text[i] === ']') { i++; break; }
          fail();
        }
      }
      scan.arrays.set(key, count);
    } else if (c === '"') {
      const escaped = skipString();
      const token = text.slice(start, i);
      if (token === PLACEHOLDER_TOKEN || (escaped && JSON.parse(token) === MASKED_VALUE)) {
        scan.placeholders.push({ key, arrayKeys, start, end: i, whole: true });
      } else if (token.includes(MASKED_VALUE)) {
        scan.placeholders.push({ key, arrayKeys, start, end: i, whole: false });
      }
    } else {
      NUMBER_OR_LITERAL.lastIndex = i;
      const m = NUMBER_OR_LITERAL.exec(text);
      if (!m) fail();
      i += m![0].length;
    }
    if (recordSpans) scan.spans.set(key, [start, i]);
  };
  value('$', []);
  ws();
  if (i !== n) fail();
  return scan;
}

function restoreJson(sent: string, original: string): string | null {
  let s: JsonScan;
  let o: JsonScan;
  try {
    s = scanJson(sent, false);
    o = scanJson(original, true);
  } catch {
    return null;
  }
  // A whole placeholder goes back only where the original itself was shown masked, so `{"plain":"********"}`
  // or a placeholder moved into a field such as `redirect` cannot pull a secret out from another place.
  let shown: JsonScan | null = null;
  let shownText = '';
  if (s.placeholders.some((p) => p.whole)) {
    try {
      shownText = JSON.stringify(maskJsonValue(JSON.parse(original)));
      shown = scanJson(shownText, true);
    } catch {
      shown = null;
    }
  }
  const shownMasked = (key: string): boolean => {
    const span = shown?.spans.get(key);
    return span !== undefined && shownText.slice(span[0], span[1]) === PLACEHOLDER_TOKEN;
  };
  // Built in one pass: splicing the string once per placeholder is quadratic on a large body.
  const parts: string[] = [];
  let at = 0;
  for (const p of s.placeholders) {
    // An array on the way that changed length could put a secret in the wrong element.
    const shifted = p.arrayKeys.some((k) => s.arrays.get(k) !== o.arrays.get(k));
    const span = o.spans.get(p.key);
    if (shifted || !span) continue;
    if (p.whole && !shownMasked(p.key)) continue;
    if (!p.whole) {
      // A string with a placeholder inside goes back whole only when it is exactly how the original was shown.
      let sentValue: unknown;
      let origValue: unknown;
      try {
        sentValue = JSON.parse(sent.slice(p.start, p.end));
        origValue = JSON.parse(original.slice(span[0], span[1]));
      } catch {
        continue;
      }
      if (typeof origValue !== 'string' || maskStringValue(origValue) !== sentValue) continue;
    }
    parts.push(sent.slice(at, p.start), original.slice(span[0], span[1]));
    at = p.end;
  }
  parts.push(sent.slice(at));
  return parts.join('');
}

const FORM_BODY = /^[^\s=&]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/;

function restoreForm(sent: string, original: string): string | null {
  if (!FORM_BODY.test(sent.trim()) || !FORM_BODY.test(original.trim())) return null;
  const orig = original.trim().split('&').map((p) => [decode(p.slice(0, p.indexOf('='))), p.slice(p.indexOf('=') + 1)] as const);
  const seen = new Map<string, number>();
  return sent.trim().split('&').map((pair) => {
    const eq = pair.indexOf('=');
    const name = decode(pair.slice(0, eq));
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    if (!isPlaceholder(pair.slice(eq + 1))) return pair;
    const match = orig.filter(([k]) => k === name)[n];
    return match ? `${pair.slice(0, eq)}=${match[1]}` : pair;
  }).join('&');
}

/**
 * A body with its placeholders restored from `original`. The caller checks
 * what is left with assertNoNewPlaceholder.
 */
export function restoreBody(sent: string, original: string | null | undefined): string {
  if (countPlaceholders(sent) === 0 || typeof original !== 'string') return sent;
  // Masked up to the sent length only: a display copy sent back whole is never longer, and
  // the bound keeps a multi-megabyte original from being scanned in full.
  if (sent === maskSampleBody(original, sent.length)) return original;
  return restoreJson(sent, original) ?? restoreForm(sent, original) ?? sent;
}
