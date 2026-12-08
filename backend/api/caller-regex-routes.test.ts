/**
 * Caller-supplied regexes on the traffic and API catalogue routes run on RE2
 * (linear time). A catastrophic pattern for a backtracking engine, such as
 * `(a+)+$` against `aaaa…b`, must come back quickly through the real route,
 * and a pattern RE2 cannot compile (lookaround, backreferences) gets a clear 400.
 *
 * The inputs are sized so a backtracking engine takes seconds on each one,
 * which the per-test timeout keeps bounded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema';
import { clearEndpoints, getApiRouter } from './api-service';
import { registerTrafficEndpoints, resetFilterRules } from './traffic';
import { registerApiCatalogueEndpoints } from './api-catalogue';
import { refreshPatternCache } from '../services/api-catalogue';
import { createTestDb } from '../test-utils/create-test-db';
import { searchLimits } from '../services/search-budget';

vi.mock('../websocket/index', () => ({ broadcastToAll: vi.fn() }));

const { capturedTraffic, apiEndpointGroupPatterns } = schema;

/** `(a+)+$` against this takes seconds on V8 and microseconds on RE2. */
const EVIL = '(a+)+$';
const EVIL_RUN = 'a'.repeat(24) + 'b';
const FAST_MS = 200;
const TIMEOUT = 60_000;

function createApp(db: BetterSQLite3Database<typeof schema>) {
  clearEndpoints();
  registerTrafficEndpoints(db as any);
  registerApiCatalogueEndpoints(db as any);
  const app = express();
  app.use(express.json());
  app.use(getApiRouter());
  return app;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}

function seedTraffic(db: BetterSQLite3Database<typeof schema>, url: string, status = 200) {
  const u = new URL(url);
  db.insert(capturedTraffic).values({
    requestMethod: 'GET',
    requestUrl: url,
    hostname: u.hostname,
    responseStatus: status,
    capturedAt: new Date(),
  }).run();
}

describe('caller regexes on traffic and catalogue routes run on RE2', () => {
  let db: BetterSQLite3Database<typeof schema>;
  let app: express.Express;

  beforeEach(() => {
    db = createTestDb();
    resetFilterRules();
    refreshPatternCache(db as any);
    app = createApp(db);
  });

  describe('API catalogue group patterns', () => {
    async function addGroup(): Promise<number> {
      const res = await request(app).post('/v1/api-catalogue/groups').send({ name: 'G' });
      expect(res.status).toBe(201);
      return res.body.data.id;
    }

    it('a stored catastrophic regex does not stall traffic ingest', async () => {
      const id = await addGroup();
      const add = await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: EVIL, patternType: 'regex' });
      expect(add.status).toBe(201);

      const { result, ms } = await timed(() => request(app).post('/v1/traffic/ingest').send({
        request: { method: 'GET', url: `https://${EVIL_RUN}/x`, headers: {} },
        response: { status: 200, body: '' },
      }));
      expect(result.status).toBe(200);
      expect(ms).toBeLessThan(FAST_MS);
    }, TIMEOUT);

    it('a catastrophic wildcard does not stall apply-patterns', async () => {
      const id = await addGroup();
      // On a backtracking engine this glob is polynomial: ^.*a.*a.*a.*a.*b$
      const add = await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: '*a*a*a*a*b', patternType: 'wildcard' });
      expect(add.status).toBe(201);
      db.run(require('drizzle-orm').sql`INSERT INTO api_endpoints (method, hostname, path_pattern, first_seen, last_seen, request_count) VALUES ('GET', ${'a'.repeat(120) + 'c'}, '/', 0, 0, 1)`);

      const { result, ms } = await timed(() => request(app).post(`/v1/api-catalogue/groups/${id}/apply-patterns`));
      expect(result.status).toBe(200);
      expect(ms).toBeLessThan(FAST_MS);
    }, TIMEOUT);

    it('refuses lookahead and backreferences with a 400 that names the limit', async () => {
      const id = await addGroup();
      for (const pattern of ['^api(?=\\.example)', '^(a)\\1$']) {
        const res = await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern, patternType: 'regex' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Invalid regex pattern/);
        expect(res.body.error).toMatch(/RE2/);
      }
    });

    it('refuses an over-long pattern with a 400 that names the cap', async () => {
      const id = await addGroup();
      const res = await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: 'a'.repeat(5000), patternType: 'regex' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/too long.*limit is \d+/);
    });

    it('measures an exact pattern before escaping it', async () => {
      const id = await addGroup();
      // 900 characters, 1350 once its dots are escaped: under the cap as written.
      const host = 'a.'.repeat(449) + 'aa';
      const res = await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: host, patternType: 'exact' });
      expect(res.status).toBe(201);
    });

    it('treats ? in a wildcard as exactly one character, and refuses [sets]', async () => {
      const id = await addGroup();
      await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: '?x.example.com', patternType: 'wildcard' }).expect(201);
      for (const url of ['https://ax.example.com/a', 'https://x.example.com/a']) {
        await request(app).post('/v1/traffic/ingest').send({ request: { method: 'GET', url, headers: {} }, response: { status: 200, body: '' } }).expect(200);
      }
      const rows = db.select().from(schema.apiEndpoints).all();
      expect(rows.find(r => r.hostname === 'ax.example.com')?.groupId).toBe(id);
      expect(rows.find(r => r.hostname === 'x.example.com')?.groupId ?? null).toBeNull();

      const bad = await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: 'api[0-9].example.com', patternType: 'wildcard' });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/character sets/);
    });

    it('normal patterns still group hostnames on ingest', async () => {
      const id = await addGroup();
      await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: '^api\\d+\\.example\\.com$', patternType: 'regex' }).expect(201);
      await request(app).post(`/v1/api-catalogue/groups/${id}/patterns`).send({ pattern: '*.example.org', patternType: 'wildcard' }).expect(201);
      for (const url of ['https://api7.example.com/a', 'https://cdn.example.org/b', 'https://other.example.net/c']) {
        await request(app).post('/v1/traffic/ingest').send({ request: { method: 'GET', url, headers: {} }, response: { status: 200, body: '' } }).expect(200);
      }
      const rows = db.select().from(schema.apiEndpoints).all();
      const groupOf = (h: string) => rows.find(r => r.hostname === h)?.groupId ?? null;
      expect(groupOf('api7.example.com')).toBe(id);
      expect(groupOf('cdn.example.org')).toBe(id);
      expect(groupOf('other.example.net')).toBeNull();
    });

    it('a stored pattern RE2 cannot compile is skipped at load; the others still apply', async () => {
      const id = await addGroup();
      // Written straight to the table, as a pattern saved before this check would be.
      db.insert(apiEndpointGroupPatterns).values({ groupId: id, pattern: '^api(?=\\.)', patternType: 'regex', createdAt: new Date() }).run();
      db.insert(apiEndpointGroupPatterns).values({ groupId: id, pattern: 'good.example.com', patternType: 'exact', createdAt: new Date() }).run();
      expect(() => refreshPatternCache(db as any)).not.toThrow();

      await request(app).post('/v1/traffic/ingest').send({ request: { method: 'GET', url: 'https://good.example.com/a', headers: {} }, response: { status: 200, body: '' } }).expect(200);
      const row = db.select().from(schema.apiEndpoints).all().find(r => r.hostname === 'good.example.com');
      expect(row?.groupId).toBe(id);
    });
  });

  describe('traffic filter rules', () => {
    it('a catastrophic path rule does not stall ingest', async () => {
      await request(app).post('/v1/traffic/rules').send({ path: EVIL }).expect(201);
      const { result, ms } = await timed(() => request(app).post('/v1/traffic/ingest').send({
        request: { method: 'GET', url: `https://api.example.com/${EVIL_RUN}`, headers: {} },
        response: { status: 200, body: '' },
      }));
      expect(result.status).toBe(200);
      expect(ms).toBeLessThan(FAST_MS);
    }, TIMEOUT);

    it('refuses lookbehind with a 400', async () => {
      const res = await request(app).post('/v1/traffic/rules').send({ hostname: '(?<=ads)\\.example\\.com' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid hostname regex/);
      expect(res.body.error).toMatch(/RE2/);
    });

    it('normal rules still filter', async () => {
      await request(app).post('/v1/traffic/rules').send({ path: '^/track/\\d+$' }).expect(201);
      const hit = await request(app).post('/v1/traffic/ingest').send({ request: { method: 'GET', url: 'https://x.example.com/track/42', headers: {} }, response: { status: 200, body: '' } });
      const miss = await request(app).post('/v1/traffic/ingest').send({ request: { method: 'GET', url: 'https://x.example.com/track/abc', headers: {} }, response: { status: 200, body: '' } });
      expect(hit.body.filtered).toBe(true);
      expect(miss.body.filtered).toBe(false);
    });
  });

  describe('GET /v1/traffic/list hostname and path filters', () => {
    it('a catastrophic path filter returns quickly', async () => {
      seedTraffic(db, `https://api.example.com/${EVIL_RUN}`);
      const { result, ms } = await timed(() => request(app).get('/v1/traffic/list').query({ path: EVIL }));
      expect(result.status).toBe(200);
      expect(result.body.data.total).toBe(0);
      expect(ms).toBeLessThan(FAST_MS);
    }, TIMEOUT);

    it('a catastrophic hostname filter returns quickly', async () => {
      seedTraffic(db, `https://${EVIL_RUN}/x`);
      const { result, ms } = await timed(() => request(app).get('/v1/traffic/list').query({ hostname: EVIL }));
      expect(result.status).toBe(200);
      expect(result.body.data.total).toBe(0);
      expect(ms).toBeLessThan(FAST_MS);
    }, TIMEOUT);

    describe('time budget', () => {
      const saved = { ...searchLimits };
      afterEach(() => Object.assign(searchLimits, saved));

      it('stops a costly regex filter at the budget and returns the newest matches, flagged partial', async () => {
        searchLimits.timeBudgetMs = 100;
        const base = Date.now() - 1_000_000;
        const rows = Array.from({ length: 2000 }, (_, i) => ({
          requestMethod: 'GET',
          requestUrl: `https://api.example.com/${'x'.repeat(1100)}?n=${i}`,
          hostname: 'api.example.com',
          responseStatus: 200,
          capturedAt: new Date(base + i * 1000),
        }));
        for (let i = 0; i < rows.length; i += 200) db.insert(capturedTraffic).values(rows.slice(i, i + 200)).run();

        const { result, ms } = await timed(() => request(app).get('/v1/traffic/list').query({ path: 'x.{999}', limit: 5 }));
        expect(ms).toBeLessThan(1000);
        expect(result.status).toBe(200);
        const data = result.body.data;
        expect(data.truncated).toBe(true);
        expect(data.totalIsLowerBound).toBe(true);
        expect(data.truncatedReason).toMatch(/Narrow the hostname or path filter/);
        expect(data.total).toBeGreaterThan(0);
        expect(data.total).toBeLessThan(2000);
        // Newest first: the scan starts from the most recent capture, and the default sort shows it first.
        expect(data.items[0].requestUrl).toMatch(/n=1999$/);
      }, TIMEOUT);

      it('a filter that finishes in time is not flagged', async () => {
        seedTraffic(db, 'https://api.example.com/v1/users/9');
        const res = await request(app).get('/v1/traffic/list').query({ path: '^/v1/' });
        expect(res.body.data.truncated).toBeUndefined();
        expect(res.body.data.total).toBe(1);
      });
    });

    it('refuses a backreference with a 400', async () => {
      const res = await request(app).get('/v1/traffic/list').query({ path: '/(v\\d)/\\1' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid path filter/);
    });

    it('normal filters still match', async () => {
      seedTraffic(db, 'https://api.example.com/v1/users/9');
      seedTraffic(db, 'https://cdn.example.com/img.png');
      const res = await request(app).get('/v1/traffic/list').query({ hostname: '^api\\.', path: '^/v1/users/\\d+$' });
      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(1);
      expect(res.body.data.items[0].requestUrl).toBe('https://api.example.com/v1/users/9');
    });
  });

  describe('GET /v1/traffic/search', () => {
    it('a catastrophic url pattern returns quickly', async () => {
      seedTraffic(db, `https://api.example.com/${EVIL_RUN}`);
      const { result, ms } = await timed(() => request(app).get('/v1/traffic/search').query({ url: EVIL }));
      expect(result.status).toBe(404);
      expect(ms).toBeLessThan(FAST_MS);
    }, TIMEOUT);

    it('refuses a counted-repeat bomb with a fast 400', async () => {
      seedTraffic(db, `https://api.example.com/${'x'.repeat(20000)}`);
      const { result, ms } = await timed(() => request(app).get('/v1/traffic/search').query({ url: 'x.{999}'.repeat(100) }));
      expect(result.status).toBe(400);
      expect(result.body.error).toMatch(/too complex.*limit is \d+/);
      expect(ms).toBeLessThan(FAST_MS);
    }, TIMEOUT);

    it('refuses lookahead with a 400', async () => {
      const res = await request(app).get('/v1/traffic/search').query({ url: 'users(?!/admin)' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid URL pattern regex/);
      expect(res.body.error).toMatch(/RE2/);
    });

    it('normal patterns still find the latest match', async () => {
      seedTraffic(db, 'https://api.example.com/v1/users/1');
      const res = await request(app).get('/v1/traffic/search').query({ url: 'users/\\d+$' });
      expect(res.status).toBe(200);
      expect(res.body.data.requestUrl).toBe('https://api.example.com/v1/users/1');
    });
  });
});
