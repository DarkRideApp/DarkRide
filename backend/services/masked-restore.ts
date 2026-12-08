import { MASKED_VALUE } from './secret-masking';
import { URL_HEADER_NAMES, maskHeaderValue } from './route-tools/specs/header-masking';
import { JWT_RUN, looksLikeToken, maskCapturedUrl, maskPathSegments, maskSampleBody, maskStringValue } from './captured-sample-masking';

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
 * - JSON: a placeholder string at a path gets the original's value at that
 *   path, copied as raw text (numbers, objects and big integers unchanged),
 *   unless an array on the way changed length;
 * - form bodies and URL query strings: by name and occurrence;
 * - headers: by name, cookies by cookie name.
 * Free text has no names, so only the exact display copy is restored.
 *
 * Real values only go back to where they came from: a request whose scheme,
 * host or port differs from the original's is refused if anything in it would
 * be restored (assertSameOrigin), so a placeholder cannot be used to send a
 * captured credential to another server.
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
 * cookie keeps the others.
 */
export function restoreHeaderValue(name: string, sent: string, originals: readonly string[]): string {
  if (originals.length === 0 || !sent.includes(MASKED_VALUE)) return sent;
  const exact = originals.find((o) => sent === maskHeaderValue(name, o));
  if (exact !== undefined) return exact;
  const lower = name.toLowerCase();
  if (URL_HEADER_NAMES.has(lower)) return restoreUrl(sent, originals[0]);
  if (lower !== 'cookie' && lower !== 'set-cookie') return sent;
  const real = cookieValues(name, originals[0]);
  // The lookbehind starts a cookie name only after a separator, so a long run with no `=` is scanned once.
  return sent.replace(/(?<![^;,=\s])([^;,=\s]+)=\*{8}(?=;|,|$)/g, (whole, cookie: string) => {
    const v = real.get(cookie);
    return v === undefined ? whole : `${cookie}=${v}`;
  });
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
export function restoreHeaders(sent: Record<string, string>, original: unknown, hint: string): Record<string, string> {
  const orig = headerPairs(original);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sent)) {
    const originals = originalHeaderValues(orig, k);
    const restored = restoreHeaderValue(k, v, originals);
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

function queryPairs(search: string): Array<{ raw: string; name: string; value: string | null }> {
  if (!search || search === '?') return [];
  return search.slice(1).split('&').map((raw) => {
    const eq = raw.indexOf('=');
    return eq <= 0 ? { raw, name: decode(raw), value: null } : { raw, name: decode(raw.slice(0, eq)), value: raw.slice(eq + 1) };
  });
}

/**
 * A URL with its placeholders restored from `original`: user info, query and
 * fragment values by name and occurrence, bare query tokens by their index
 * among bare tokens, and path segments by position (see restorePath).
 */
export function restoreUrl(sent: string, original: string): string {
  if (countPlaceholders(sent) === 0) return sent;
  if (sent === maskCapturedUrl(original)) return original;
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

  if (countPlaceholders(s.pathname) > 0) s.pathname = restorePath(s.pathname, o.pathname);

  if (countPlaceholders(s.search) > 0) s.search = restorePairs(s.search, o.search);
  if (countPlaceholders(s.hash) > 0) s.hash = restorePairs(s.hash, o.hash);
  return s.toString();
}

/**
 * A path with its placeholder segments put back from `original`. Each original
 * segment is compared as it was shown (masked with its neighbour as context).
 *
 * - Same number of segments: by position, when the sent segment is the
 *   original's display copy.
 * - Different number: the sent path is lined up with the original from the
 *   start and from the end, as far as segments match their display copies.
 *   A placeholder inside one of those runs is put back only when a segment
 *   next to it in the same run is readable (not empty, not masked), so the
 *   value is anchored by real path text. A placeholder between the runs, or
 *   with no readable neighbour, is left for the caller to refuse.
 */
function restorePath(sentPath: string, originalPath: string): string {
  const s = sentPath.split('/');
  const o = originalPath.split('/');
  const shown = maskPathSegments(o);
  const out = [...s];
  const matches = (ks: number, ko: number) => s[ks] === shown[ko] || decode(s[ks]) === decode(shown[ko]);
  const masked = (k: number) => countPlaceholders(s[k]) > 0;

  if (s.length === o.length) {
    for (let i = 0; i < s.length; i++) {
      if (masked(i) && (matches(i, i) || o[i].replace(JWT_RUN, MASKED_VALUE) === decode(s[i]))) out[i] = o[i];
    }
    return out.join('/');
  }

  const min = Math.min(s.length, o.length);
  let head = 0;
  while (head < min && matches(head, head)) head++;
  let tail = 0;
  while (tail < min - head && matches(s.length - 1 - tail, o.length - 1 - tail)) tail++;
  const anchored = (k: number, lo: number, hi: number) =>
    [k - 1, k + 1].some((n) => n >= lo && n < hi && s[n] !== '' && !masked(n));
  for (let k = 0; k < head; k++) if (masked(k) && anchored(k, 0, head)) out[k] = o[k];
  for (let j = 0; j < tail; j++) {
    const ks = s.length - 1 - j;
    if (masked(ks) && anchored(ks, s.length - tail, s.length)) out[ks] = o[o.length - 1 - j];
  }
  return out.join('/');
}

/**
 * A query string (`?a=1&b=2`) or fragment (`#a=1`) with each placeholder value
 * put back from the original's pair of the same name and occurrence. A bare
 * token (`?********&v=2`) is put back from the original's bare token at the
 * same index among bare tokens, when that one was shown masked.
 */
function restorePairs(sent: string, original: string): string {
  const origPairs = queryPairs(original);
  const origBare = origPairs.filter((q) => q.value === null);
  let bare = 0;
  const seen = new Map<string, number>();
  const pairs = queryPairs(sent).map((p) => {
    if (p.value === null) {
      const match = origBare[bare++];
      return isPlaceholder(p.raw) && match && looksLikeToken(decode(match.raw)) ? match.raw : p.raw;
    }
    const n = seen.get(p.name) ?? 0;
    seen.set(p.name, n + 1);
    if (!isPlaceholder(p.value) && decode(p.value) !== MASKED_VALUE) return p.raw;
    const match = origPairs.filter((q) => q.name === p.name && q.value !== null)[n];
    return match ? `${p.raw.slice(0, p.raw.indexOf('='))}=${match.value}` : p.raw;
  });
  return `${sent[0]}${pairs.join('&')}`;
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
  // Built in one pass: splicing the string once per placeholder is quadratic on a large body.
  const parts: string[] = [];
  let at = 0;
  for (const p of s.placeholders) {
    // An array on the way that changed length could put a secret in the wrong element.
    const shifted = p.arrayKeys.some((k) => s.arrays.get(k) !== o.arrays.get(k));
    const span = o.spans.get(p.key);
    if (shifted || !span) continue;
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
