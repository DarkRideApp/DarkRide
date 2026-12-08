import { registerEndpoint } from './api-service';
import { eq } from 'drizzle-orm';
import type { SavedTrafficQuery, SavedTrafficStore } from '../services/saved-traffic-store';
import type { AppDatabase } from '../db/index';
import { capturedTraffic } from '../db/schema';

/** A query value as a non-empty string, or undefined (repeated or empty values are ignored). */
function stringParam(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function pageQuery(query: Record<string, unknown>): SavedTrafficQuery {
  const num = (v: unknown) => (typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : undefined);
  return {
    limit: num(query.limit),
    offset: num(query.offset),
    deviceId: stringParam(query.deviceId),
    matchMasked: query.match === 'masked',
  };
}

export function registerSavedTrafficEndpoints(store: SavedTrafficStore, db: AppDatabase): void {
  // POST /v1/traffic/saved — persist a captured entry (by id) into saved traffic.
  // Lets the UI "Save this request" without an automation hook calling req.save().
  registerEndpoint('POST', '/v1/traffic/saved', (req, res) => {
    const id = Number(req.body?.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ success: false, error: 'id is required' });
      return;
    }
    const entry = db.select().from(capturedTraffic).where(eq(capturedTraffic.id, id)).all()[0];
    if (!entry) {
      res.status(404).json({ success: false, error: 'Captured traffic not found' });
      return;
    }
    store.save({
      url: entry.requestUrl,
      method: entry.requestMethod,
      requestHeaders: entry.requestHeaders ?? null,
      requestBody: entry.requestBody ?? null,
      responseStatus: entry.responseStatus ?? null,
      responseHeaders: entry.responseHeaders ?? null,
      responseBody: entry.responseBody ?? null,
      deviceId: entry.deviceId ?? null,
    });
    res.json({ success: true, data: { saved: true } });
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/traffic/saved — list or search saved traffic, newest first
  // ?url=<pattern> — filter by URL (RE2 regex, or substring when not a regex)
  // ?deviceId=<id> — only entries saved from that device
  // ?limit=<n>&offset=<n> — page (limit default 200, max 1000); the answer carries total
  // ?match=masked — match url against the URL with secrets masked (what the agent tools show)
  registerEndpoint('GET', '/v1/traffic/saved', async (req, res) => {
    const urlPattern = stringParam(req.query.url);
    const q = pageQuery(req.query);
    const page = urlPattern ? await store.searchPage(urlPattern, q) : store.listPage(q);
    const { items, ...meta } = page;
    // A search that stopped early found nothing yet, which is not "no match": 200, flagged.
    if (urlPattern && page.total === 0 && !page.totalIsLowerBound) {
      res.status(404).json({ success: false, error: 'No matching saved traffic', ...meta });
      return;
    }
    res.json({ success: true, data: items, ...meta });
  }, { requires: ['core.traffic:read'] });

  // GET /v1/traffic/saved/latest — get the single most recent match
  // ?url=<pattern> — required URL pattern (regex or substring)
  // ?deviceId=<id> — only entries saved from that device
  // ?match=masked — match url against the URL with secrets masked (what the agent tools show)
  registerEndpoint('GET', '/v1/traffic/saved/latest', async (req, res) => {
    const urlPattern = stringParam(req.query.url);
    if (!urlPattern) {
      res.status(400).json({ success: false, error: 'url query parameter is required' });
      return;
    }

    const page = await store.searchPage(urlPattern, {
      limit: 1,
      deviceId: stringParam(req.query.deviceId),
      matchMasked: req.query.match === 'masked',
      stopWhenPageFull: true,
    });
    const flags = {
      ...(page.truncated ? { truncated: true, truncatedReason: page.truncatedReason } : {}),
      ...(page.scanTruncated ? { scanTruncated: true } : {}),
      ...(page.totalIsLowerBound ? { totalIsLowerBound: true } : {}),
      ...(page.clippedInputs ? { clippedInputs: page.clippedInputs } : {}),
    };
    if (page.items.length === 0) {
      if (page.totalIsLowerBound) {
        // Stopped (time or masked row cap) before any match: one may still exist, so not a 404.
        res.json({ success: true, data: null, ...flags });
        return;
      }
      res.status(404).json({ success: false, error: 'No matching saved traffic', ...flags });
      return;
    }

    res.json({ success: true, data: page.items[0], ...flags });
  }, { requires: ['core.traffic:read'] });

  // DELETE /v1/traffic/saved/:id — delete a saved traffic entry
  registerEndpoint('DELETE', '/v1/traffic/saved/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid id' });
      return;
    }

    if (store.delete(id)) {
      res.json({ success: true });
    } else {
      res.status(404).json({ success: false, error: 'Not found' });
    }
  }, { requires: ['core.traffic:manage'] });

  // DELETE /v1/traffic/saved — delete all saved traffic
  registerEndpoint('DELETE', '/v1/traffic/saved', (_req, res) => {
    store.deleteAll();
    res.json({ success: true });
  }, { requires: ['core.traffic:manage'] });
}
