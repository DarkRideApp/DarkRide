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
 * Newest-first scan for rows whose masked URL passes every matcher.
 *
 * `fetchBatch(beforeId, size)` returns up to `size` candidate rows with
 * `id < beforeId` (or from the newest when `beforeId` is undefined), newest
 * first, already narrowed by the filters that do not look at the URL. The
 * scan stops once `limit` rows match, and yields to the event loop between
 * batches so a long scan does not hold up other requests.
 *
 * Returns the matching ids, newest first, each with its masked URL.
 */
export async function scanMaskedUrls(
  fetchBatch: (beforeId: number | undefined, size: number) => MaskedUrlRow[],
  matchers: ((maskedUrl: string) => boolean)[],
  limit: number,
): Promise<{ id: number; maskedUrl: string }[]> {
  const out: { id: number; maskedUrl: string }[] = [];
  if (limit <= 0) return out;
  let beforeId: number | undefined;
  for (;;) {
    const batch = fetchBatch(beforeId, MASKED_SCAN_BATCH);
    for (const row of batch) {
      const maskedUrl = maskedUrlText(row.requestUrl);
      if (matchers.every((m) => m(maskedUrl))) {
        out.push({ id: row.id, maskedUrl });
        if (out.length >= limit) return out;
      }
    }
    if (batch.length < MASKED_SCAN_BATCH) return out;
    beforeId = batch[batch.length - 1].id;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
