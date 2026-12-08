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

/** Insert many rows fast: one transaction, 200 per statement. */
function seedMany(db: BetterSQLite3Database<typeof schema>, n: number, url: (i: number) => string, extra: Record<string, unknown> = {}) {
  const base = Date.now() - 10_000_000;
  const rows = Array.from({ length: n }, (_, i) => {
    const u = url(i);
    return { requestMethod: 'GET', requestUrl: u, hostname: new URL(u).hostname, responseStatus: 200, capturedAt: new Date(base + i * 1000), ...extra };
  });
  for (let i = 0; i < rows.length; i += 200) db.insert(capturedTraffic).values(rows.slice(i, i + 200) as any).run();
}

/** SQL text of every statement prepared while `fn` runs. */
async function preparedSql(db: BetterSQLite3Database<typeof schema>, fn: () => Promise<unknown>): Promise<string[]> {
  const client = (db as any).$client;
  const spy = vi.spyOn(client, 'prepare');
  try { await fn(); return spy.mock.calls.map(([q]) => String(q).toLowerCase()); } finally { spy.mockRestore(); }
}

// Accepted by the instruction cap; never matches the paths below; about 1 ms per 300 characters.
const SLOW = '[xy]{50}[^xy]$';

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

    it('lists a stored pattern that no longer compiles as inactive, with the reason', async () => {
      const id = await addGroup();
      // Saved before the width limit: refused now, so skipped when grouping.
      db.insert(apiEndpointGroupPatterns).values({ groupId: id, pattern: '.{0,1000}', patternType: 'regex', createdAt: new Date() }).run();
      db.insert(apiEndpointGroupPatterns).values({ groupId: id, pattern: 'good.example.com', patternType: 'exact', createdAt: new Date() }).run();
      const list = await request(app).get(`/v1/api-catalogue/groups/${id}/patterns`);
      const byPattern = Object.fromEntries((list.body.data as any[]).map((p) => [p.pattern, p]));
      expect(byPattern['.{0,1000}'].active).toBe(false);
      expect(byPattern['.{0,1000}'].inactiveReason).toMatch(/too costly to match/);
      expect(byPattern['good.example.com'].active).toBe(true);
      const groups = await request(app).get('/v1/api-catalogue/groups');
      const g = (groups.body.data as any[]).find((x) => x.id === id);
      expect(g.patterns.find((p: any) => p.pattern === '.{0,1000}').active).toBe(false);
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

        const { result, ms } = await timed(() => request(app).get('/v1/traffic/list').query({ path: '.{0,40}x$', limit: 5 }));
        expect(ms).toBeLessThan(1000);
        expect(result.status).toBe(200);
        const data = result.body.data;
        expect(data.truncated).toBe(true);
        expect(data.totalIsLowerBound).toBe(true);
        expect(data.truncatedReason).toMatch(/Narrow the hostname, path or URL filter/);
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

    describe('urlFilter', () => {
      const saved = { ...searchLimits };
      afterEach(() => Object.assign(searchLimits, saved));

      it('runs in JavaScript under the time budget, never as a SQLite function', async () => {
        searchLimits.timeBudgetMs = 100;
        seedMany(db, 2000, (i) => `https://api.example.com/${'x'.repeat(1000)}?n=${i}`);
        let res: any;
        const statements = await preparedSql(db, async () => {
          const t = await timed(() => request(app).get('/v1/traffic/list').query({ urlFilter: SLOW, limit: 5 }));
          res = t.result;
          expect(t.ms).toBeLessThan(1000);
        });
        expect(res.status).toBe(200);
        expect(res.body.data.truncated).toBe(true);
        expect(res.body.data.totalIsLowerBound).toBe(true);
        expect(statements.some((q) => q.includes('darkride_url_match'))).toBe(false);
      }, TIMEOUT);

      it('still filters by URL, case-insensitively, with an exact total', async () => {
        seedTraffic(db, 'https://api.example.com/v1/users/9');
        seedTraffic(db, 'https://cdn.example.com/img.png');
        const res = await request(app).get('/v1/traffic/list').query({ urlFilter: 'API\\.EXAMPLE' });
        expect(res.status).toBe(200);
        expect(res.body.data.total).toBe(1);
        expect(res.body.data.truncated).toBeUndefined();
        expect(res.body.data.items[0].requestUrl).toBe('https://api.example.com/v1/users/9');
      });
    });

    it('the regex fallback never reads bodies for the whole table, only for the page', async () => {
      seedMany(db, 30, (i) => `https://api.example.com/v1/users/${i}`, { responseBody: 'B'.repeat(1000), requestBody: 'R' });
      let res: any;
      const statements = await preparedSql(db, async () => {
        res = await request(app).get('/v1/traffic/list').query({ path: '^/v1/users/\\d+$', limit: 5 });
      });
      expect(res.body.data.total).toBe(30);
      expect(res.body.data.items).toHaveLength(5);
      expect(res.body.data.items[0].responseBody).toBe('B'.repeat(1000));
      const reads = statements.filter((q) => q.startsWith('select') && q.includes('from "captured_traffic"'));
      for (const q of reads) {
        if (q.includes('"response_body"')) expect(q).toMatch(/\blimit\b/);
      }
    });

    it('matches a very long path on its first 4000 characters and says so', async () => {
      seedTraffic(db, `https://api.example.com/${'a'.repeat(5000)}END`);
      seedTraffic(db, `https://api.example.com/${'a'.repeat(100)}END`);
      const res = await request(app).get('/v1/traffic/list').query({ path: 'END$' });
      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(1);
      expect(res.body.data.clippedInputs).toBe(1);
    });

    describe('hostExact and pathExact (the Traffic tree)', () => {
      beforeEach(() => {
        seedTraffic(db, 'https://api.example.com/c++/one?x=1');
        seedTraffic(db, 'https://api.example.com/c++/one');
        seedTraffic(db, 'https://api.example.com/c++/one/two');
        seedTraffic(db, 'https://api.example.com:8443/c++/one');
        seedTraffic(db, 'https://apiXexample.com/c++/one');
        seedTraffic(db, 'https://cdn.example.com/c++/one');
        seedTraffic(db, 'https://api.example.com');
      });

      it('match the host and the exact path, as the tree counts them, without reading bodies for the table', async () => {
        let res: any;
        const statements = await preparedSql(db, async () => {
          res = await request(app).get('/v1/traffic/list').query({ hostExact: 'api.example.com', pathExact: '/c++/one', limit: 50 });
        });
        expect(res.status).toBe(200);
        expect(res.body.data.items.map((r: any) => r.requestUrl).sort()).toEqual([
          'https://api.example.com/c++/one',
          'https://api.example.com/c++/one?x=1',
          'https://api.example.com:8443/c++/one',
        ]);
        expect(res.body.data.total).toBe(3);
        const reads = statements.filter((q) => q.startsWith('select') && q.includes('from "captured_traffic"') && !q.includes('count('));
        expect(reads.length).toBeGreaterThan(0);
        for (const q of reads) {
          if (!/\blimit\b/.test(q)) expect(q).not.toMatch(/"response_body"|"request_body"/);
          // The host narrows the scan in SQL.
          expect(q).toMatch(/"hostname" = \?|"id" in/);
        }
      });

      it('give "/" for a URL with nothing after the host', async () => {
        const res = await request(app).get('/v1/traffic/list').query({ hostExact: 'api.example.com', pathExact: '/' });
        expect(res.body.data.items.map((r: any) => r.requestUrl)).toEqual(['https://api.example.com']);
      });

      it('use the pathname the tree shows: encoded, dot segments resolved, no query or fragment', async () => {
        for (const u of ['https://h.example/a b', 'https://h.example/ä', 'https://h.example/a#frag', 'https://h.example/x/../b', 'https://h.example?next=/a']) {
          seedTraffic(db, u);
        }
        const cases: Array<[string, string[]]> = [
          ['/a%20b', ['https://h.example/a b']],
          ['/%C3%A4', ['https://h.example/ä']],
          ['/a', ['https://h.example/a#frag']],
          ['/b', ['https://h.example/x/../b']],
          ['/', ['https://h.example?next=/a']],
        ];
        for (const [p, urls] of cases) {
          const res = await request(app).get('/v1/traffic/list').query({ hostExact: 'h.example', pathExact: p });
          expect(res.body.data.items.map((r: any) => r.requestUrl), p).toEqual(urls);
        }
        const tree = await request(app).get('/v1/traffic/tree').query({ hostname: 'h.example' });
        for (const p of tree.body.data.paths as Array<{ path: string; count: number }>) {
          const res = await request(app).get('/v1/traffic/list').query({ hostExact: 'h.example', pathExact: p.path });
          expect(res.body.data.total, p.path).toBe(p.count);
        }
      });

      it('agree with the tree for every path it lists', async () => {
        const tree = await request(app).get('/v1/traffic/tree').query({ hostname: 'api.example.com' });
        for (const p of tree.body.data.paths as Array<{ path: string; count: number }>) {
          const res = await request(app).get('/v1/traffic/list').query({ hostExact: 'api.example.com', pathExact: p.path });
          expect(res.body.data.total, p.path).toBe(p.count);
        }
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

    describe('time budget', () => {
      const saved = { ...searchLimits };
      afterEach(() => Object.assign(searchLimits, saved));

      it('stops at the budget, yields while it runs, and says a match may exist', async () => {
        searchLimits.timeBudgetMs = 100;
        seedMany(db, 500, (i) => `https://api.example.com/${'x'.repeat(3000)}?n=${i}`);
        let last = performance.now();
        let stall = 0;
        const timer = setInterval(() => { const now = performance.now(); stall = Math.max(stall, now - last); last = now; }, 2);
        let t: { result: any; ms: number };
        try {
          t = await timed(() => request(app).get('/v1/traffic/search').query({ url: SLOW }));
        } finally { clearInterval(timer); }
        expect(t.ms).toBeLessThan(1000);
        // Not a 404: a match may exist past where it stopped.
        expect(t.result.status).toBe(200);
        expect(t.result.body.data).toBeNull();
        expect(t.result.body.truncated).toBe(true);
        expect(t.result.body.truncatedReason).toMatch(/stopped after 100 ms/);
        expect(stall).toBeLessThan(100);
      }, TIMEOUT);

      it('matches a URL on its first 4000 characters', async () => {
        seedTraffic(db, `https://api.example.com/${'a'.repeat(5000)}END`);
        const res = await request(app).get('/v1/traffic/search').query({ url: 'END$' });
        expect(res.status).toBe(404);
        expect(res.body.truncated).toBe(false);
        expect(res.body.clippedInputs).toBe(1);
      });
    });

    it('normal patterns still find the latest match', async () => {
      seedTraffic(db, 'https://api.example.com/v1/users/1');
      const res = await request(app).get('/v1/traffic/search').query({ url: 'users/\\d+$' });
      expect(res.status).toBe(200);
      expect(res.body.data.requestUrl).toBe('https://api.example.com/v1/users/1');
    });
  });
});
