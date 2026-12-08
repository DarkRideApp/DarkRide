import { RE2JS } from 're2js';
import { MASKED_SCAN_BUDGET, maskedUrlText } from './masked-url-filter';
import { eq, and, desc, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { savedTraffic } from '../db/schema';
import type { AppDatabase } from '../db/index';
import { createLoggers } from '../logs';

const { log } = createLoggers('saved-traffic');

export interface SavedTrafficEntry {
  url: string;
  method: string;
  requestHeaders?: string | null;
  requestBody?: string | null;
  responseStatus?: number | null;
  responseHeaders?: string | null;
  responseBody?: string | null;
  deviceId?: string | null;
}

export type SavedTrafficRow = typeof savedTraffic.$inferSelect;

export const SAVED_TRAFFIC_DEFAULT_LIMIT = 200;
export const SAVED_TRAFFIC_MAX_LIMIT = 1000;

export interface SavedTrafficQuery {
  /** Most rows to return; clamped to 1..SAVED_TRAFFIC_MAX_LIMIT. */
  limit?: number;
  /** Rows to skip, newest first. */
  offset?: number;
  /** Only rows saved from this device. */
  deviceId?: string;
  /**
   * Match the URL pattern against the URL with secrets masked
   * (`maskCapturedUrl`), as the agent tools show it, instead of the stored
   * URL. Set for callers that only ever see masked URLs, so the pattern
   * cannot be used to guess a masked value.
   */
  matchMasked?: boolean;
}

export interface SavedTrafficPage {
  items: SavedTrafficRow[];
  /** Rows matching the filter, before limit and offset. */
  total: number;
  limit: number;
  offset: number;
  /**
   * Set when a masked match (matchMasked) stopped on the scan budget before
   * reading every saved entry: total and items cover the newest entries only.
   */
  scanTruncated?: true;
}

function pageBounds(q: SavedTrafficQuery): { limit: number; offset: number } {
  const limit = Number.isFinite(q.limit) ? Math.min(SAVED_TRAFFIC_MAX_LIMIT, Math.max(1, Math.trunc(q.limit!))) : SAVED_TRAFFIC_DEFAULT_LIMIT;
  const offset = Number.isFinite(q.offset) ? Math.max(0, Math.trunc(q.offset!)) : 0;
  return { limit, offset };
}

/** Newest first; id breaks ties between saves in the same second. */
const NEWEST_FIRST = [desc(savedTraffic.savedAt), desc(savedTraffic.id)] as const;

export class SavedTrafficStore {
  constructor(private db: AppDatabase) {}

  /** Upsert a saved traffic entry (latest wins per URL + method + device). */
  save(entry: SavedTrafficEntry): void {
    const now = new Date();
    const existing = this.db.select({ id: savedTraffic.id })
      .from(savedTraffic)
      .where(and(
        eq(savedTraffic.url, entry.url),
        eq(savedTraffic.method, entry.method),
        // Per device: a save from one phone must not replace another phone's copy.
        // SQL `= NULL` never matches, so a save with no device is matched with IS NULL.
        entry.deviceId ? eq(savedTraffic.deviceId, entry.deviceId) : isNull(savedTraffic.deviceId),
      ))
      .all();

    if (existing.length > 0) {
      this.db.update(savedTraffic)
        .set({
          requestHeaders: entry.requestHeaders ?? null,
          requestBody: entry.requestBody ?? null,
          responseStatus: entry.responseStatus ?? null,
          responseHeaders: entry.responseHeaders ?? null,
          responseBody: entry.responseBody ?? null,
          deviceId: entry.deviceId ?? null,
          savedAt: now,
        })
        .where(eq(savedTraffic.id, existing[0].id))
        .run();
      log(`Updated saved traffic: ${entry.method} ${entry.url}`);
    } else {
      this.db.insert(savedTraffic)
        .values({
          url: entry.url,
          method: entry.method,
          requestHeaders: entry.requestHeaders ?? null,
          requestBody: entry.requestBody ?? null,
          responseStatus: entry.responseStatus ?? null,
          responseHeaders: entry.responseHeaders ?? null,
          responseBody: entry.responseBody ?? null,
          deviceId: entry.deviceId ?? null,
          savedAt: now,
        })
        .run();
      log(`Saved new traffic: ${entry.method} ${entry.url}`);
    }
  }

  /**
   * Saved entries whose URL matches a pattern (an RE2 regex, or a substring
   * when it is not one), newest first, one page at a time.
   */
  searchPage(urlPattern: string, q: SavedTrafficQuery = {}): SavedTrafficPage {
    const { limit, offset } = pageBounds(q);
    // Match on URLs only, then load the full rows (bodies included) for the page alone.
    const candidates = this.db.select({ id: savedTraffic.id, url: savedTraffic.url })
      .from(savedTraffic)
      .where(this.deviceFilter(q.deviceId))
      .orderBy(...NEWEST_FIRST)
      .all();
    let matches: (url: string) => boolean;
    try {
      // RE2 runs in linear time, so a pattern like (a+)+$ cannot stall the event loop.
      const regex = RE2JS.compile(urlPattern);
      matches = (url) => regex.matcher(url).find();
    } catch {
      matches = (url) => url.includes(urlPattern);
    }
    let ids: number[];
    let scanTruncated = false;
    if (q.matchMasked) {
      // Masking costs time per URL: stop on the same budget as the captured-traffic scans.
      const started = Date.now();
      ids = [];
      for (let i = 0; i < candidates.length; i++) {
        if (i >= MASKED_SCAN_BUDGET.maxRows || (i % 1000 === 999 && Date.now() - started >= MASKED_SCAN_BUDGET.maxMs)) {
          scanTruncated = true;
          break;
        }
        if (matches(maskedUrlText(candidates[i].url))) ids.push(candidates[i].id);
      }
    } else {
      ids = candidates.filter((r) => matches(r.url)).map((r) => r.id);
    }
    const pageIds = ids.slice(offset, offset + limit);
    const items = pageIds.length === 0
      ? []
      : this.db.select().from(savedTraffic).where(inArray(savedTraffic.id, pageIds)).orderBy(...NEWEST_FIRST).all();
    return { items, total: ids.length, limit, offset, ...(scanTruncated ? { scanTruncated: true as const } : {}) };
  }

  /** Matching entries, newest first: the first page only (default limit). */
  search(urlPattern: string, q: SavedTrafficQuery = {}): SavedTrafficRow[] {
    return this.searchPage(urlPattern, q).items;
  }

  /** Saved entries, newest first: the first page only (default limit). */
  list(q: SavedTrafficQuery = {}): SavedTrafficRow[] {
    return this.listPage(q).items;
  }

  /** Saved entries, newest first, one page at a time. */
  listPage(q: SavedTrafficQuery = {}): SavedTrafficPage {
    const { limit, offset } = pageBounds(q);
    const where = this.deviceFilter(q.deviceId);
    const total = this.db.select({ n: sql<number>`count(*)` }).from(savedTraffic).where(where).all()[0]?.n ?? 0;
    const items = this.db.select().from(savedTraffic).where(where).orderBy(...NEWEST_FIRST).limit(limit).offset(offset).all();
    return { items, total, limit, offset };
  }

  private deviceFilter(deviceId: string | undefined): SQL | undefined {
    return deviceId ? eq(savedTraffic.deviceId, deviceId) : undefined;
  }

  /** Delete a saved traffic entry by ID. */
  delete(id: number): boolean {
    const result = this.db.delete(savedTraffic)
      .where(eq(savedTraffic.id, id))
      .run();
    return result.changes > 0;
  }

  /** Delete all saved traffic entries. */
  deleteAll(): void {
    this.db.delete(savedTraffic).run();
  }
}
