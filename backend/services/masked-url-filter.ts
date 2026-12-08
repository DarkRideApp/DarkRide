import { RE2JS } from 're2js';
import { maskCapturedUrl } from './captured-sample-masking';

/**
 * URL filters for the agent traffic tools, run against the masked URL.
 *
 * The traffic tools show every URL masked (`maskCapturedUrl`). If their
 * filters ran on the stored URL instead, whether a row comes back would say
 * whether a guessed prefix of a masked value is right, and a caller could
 * read a masked secret back one character at a time. So the caller's pattern
 * never touches the stored URL, not even as a SQL prefilter: each candidate
 * URL is masked once, the pattern is tried on that masked string, and the
 * same masked string is what the tool returns. A filter can then only tell
 * the caller what the result already shows.
 */

/** ASCII-only lower-casing, as SQLite's LIKE folds case. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * A predicate with SQLite `LIKE` semantics (no ESCAPE clause): `%` is any run
 * of characters, `_` is one character, ASCII letters match either case, and
 * the whole string must match. RE2 runs in linear time, so no pattern can
 * stall the event loop.
 */
export function likeMatcher(pattern: string): (text: string) => boolean {
  let source = '';
  for (const ch of asciiLower(pattern)) {
    if (ch === '%') source += '.*';
    else if (ch === '_') source += '.';
    else source += RE2JS.quote(ch);
  }
  const re = RE2JS.compile(source, RE2JS.DOTALL);
  return (text) => re.matcher(asciiLower(text)).matches();
}

/** A captured URL as the traffic tools show it: masked, as a string. */
export function maskedUrlText(url: unknown): string {
  const masked = maskCapturedUrl(url);
  return typeof masked === 'string' ? masked : '';
}

export interface MaskedUrlRow {
  id: number;
  requestUrl: string | null;
}

/** Rows read from the database per batch while scanning. */
export const MASKED_SCAN_BATCH = 1000;

/**
 * How much one scan may read before it stops and reports where it got to:
 * masking costs about 10-20µs a URL, so an unbounded scan of a large table
 * could hold the server for many seconds.
 */
export const MASKED_SCAN_BUDGET = { maxRows: 200_000, maxMs: 3000 };

export interface MaskedScanOptions {
  /** Start below this id (continue an earlier scan); undefined starts at the newest row. */
  beforeId?: number;
  maxRows?: number;
  maxMs?: number;
}

export interface MaskedScanResult {
  hits: { id: number; maskedUrl: string }[];
  /** True when the scan stopped on its budget before reaching `limit` matches or the oldest row. */
  truncated: boolean;
  /** Lowest id read so far; pass it as `beforeId` to continue. Set when truncated. */
  scannedThroughId?: number;
}

/**
 * Newest-first scan for rows whose masked URL passes every matcher.
 *
 * `fetchBatch(beforeId, size)` returns up to `size` candidate rows with
 * `id < beforeId` (or from the newest when `beforeId` is undefined), newest
 * first, already narrowed by the filters that do not look at the URL. The
 * scan stops once `limit` rows match, at the oldest row, or when it has read
 * `maxRows` rows or run `maxMs` (then `truncated` is set, with the id to
 * continue from). It yields to the event loop between batches.
 */
export async function scanMaskedUrls(
  fetchBatch: (beforeId: number | undefined, size: number) => MaskedUrlRow[],
  matchers: ((maskedUrl: string) => boolean)[],
  limit: number,
  options: MaskedScanOptions = {},
): Promise<MaskedScanResult> {
  const maxRows = options.maxRows ?? MASKED_SCAN_BUDGET.maxRows;
  const maxMs = options.maxMs ?? MASKED_SCAN_BUDGET.maxMs;
  const started = Date.now();
  const hits: { id: number; maskedUrl: string }[] = [];
  if (limit <= 0) return { hits, truncated: false };
  let beforeId = options.beforeId;
  let read = 0;
  for (;;) {
    const size = Math.min(MASKED_SCAN_BATCH, maxRows - read);
    const batch = fetchBatch(beforeId, size);
    for (const row of batch) {
      const maskedUrl = maskedUrlText(row.requestUrl);
      if (matchers.every((m) => m(maskedUrl))) {
        hits.push({ id: row.id, maskedUrl });
        if (hits.length >= limit) return { hits, truncated: false };
      }
    }
    read += batch.length;
    if (batch.length < size) return { hits, truncated: false };
    beforeId = batch[batch.length - 1].id;
    if (read >= maxRows || Date.now() - started >= maxMs) {
      return { hits, truncated: true, scannedThroughId: beforeId };
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
