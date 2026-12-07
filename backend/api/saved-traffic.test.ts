import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema';
import { clearEndpoints, getApiRouter } from './api-service';
import { registerSavedTrafficEndpoints } from './saved-traffic';
import { SAVED_TRAFFIC_DEFAULT_LIMIT, SAVED_TRAFFIC_MAX_LIMIT, SavedTrafficStore } from '../services/saved-traffic-store';
import { createTestDb } from '../test-utils/create-test-db';

const { capturedTraffic } = schema;

function createApp(db: BetterSQLite3Database<typeof schema>) {
  clearEndpoints();
  registerSavedTrafficEndpoints(new SavedTrafficStore(db as any), db as any);
  const app = express();
  app.use(express.json());
  app.use(getApiRouter());
  return app;
}

describe('POST /v1/traffic/saved', () => {
  let db: BetterSQLite3Database<typeof schema>;
  let app: express.Express;
  beforeEach(() => { db = createTestDb(); app = createApp(db); });

  function seedCaptured(): number {
    const row = db.insert(capturedTraffic).values({
      requestMethod: 'GET', requestUrl: 'https://api.test/x', requestHeaders: '{}',
      requestBody: null, responseStatus: 200, responseHeaders: '{}', responseBody: '{"ok":true}',
      type: 'http', capturedAt: new Date(),
    } as any).returning({ id: capturedTraffic.id }).all()[0];
    return row.id;
  }

  it('persists a captured row into saved traffic', async () => {
    const id = seedCaptured();
    const res = await request(app).post('/v1/traffic/saved').send({ id });
    expect(res.status).toBe(200);
    expect(res.body.data.saved).toBe(true);
    const saved = await request(app).get('/v1/traffic/saved');
    expect(saved.body.data.some((s: any) => s.url === 'https://api.test/x')).toBe(true);
  });

  it('404s for an unknown captured id', async () => {
    const res = await request(app).post('/v1/traffic/saved').send({ id: 99999 });
    expect(res.status).toBe(404);
  });

  it('400s when id is missing', async () => {
    const res = await request(app).post('/v1/traffic/saved').send({});
    expect(res.status).toBe(400);
  });
});

describe('GET /v1/traffic/saved paging and devices', () => {
  let db: BetterSQLite3Database<typeof schema>;
  let app: express.Express;
  let store: SavedTrafficStore;
  beforeEach(() => {
    db = createTestDb();
    clearEndpoints();
    store = new SavedTrafficStore(db as any);
    registerSavedTrafficEndpoints(store, db as any);
    app = express();
    app.use(express.json());
    app.use(getApiRouter());
  });

  function seed(n: number, deviceId: string | null = null) {
    for (let i = 0; i < n; i++) store.save({ url: `https://api.test/item/${i}`, method: 'GET', deviceId });
  }

  it('caps a list at the default limit and reports the total', async () => {
    seed(SAVED_TRAFFIC_DEFAULT_LIMIT + 5);
    const res = await request(app).get('/v1/traffic/saved');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(SAVED_TRAFFIC_DEFAULT_LIMIT);
    expect(res.body.total).toBe(SAVED_TRAFFIC_DEFAULT_LIMIT + 5);
  });

  it('clamps limit to the max and pages with offset', async () => {
    seed(5);
    const huge = await request(app).get('/v1/traffic/saved?limit=999999999');
    expect(huge.body.limit).toBe(SAVED_TRAFFIC_MAX_LIMIT);
    const page = await request(app).get('/v1/traffic/saved?limit=2&offset=4');
    expect(page.body.data).toHaveLength(1);
    expect(page.body.offset).toBe(4);
    const neg = await request(app).get('/v1/traffic/saved?limit=-1');
    expect(neg.body.limit).toBe(1);
  });

  it('pages a url search and still 404s when nothing matches', async () => {
    seed(3);
    const res = await request(app).get('/v1/traffic/saved?url=item&limit=2');
    expect(res.body.data).toHaveLength(2);
    expect(res.body.total).toBe(3);
    expect((await request(app).get('/v1/traffic/saved?url=nothing-here')).status).toBe(404);
  });

  it('keeps a save from each device instead of overwriting', async () => {
    store.save({ url: 'https://api.test/me', method: 'GET', deviceId: 'pixel-a', responseBody: 'a' });
    store.save({ url: 'https://api.test/me', method: 'GET', deviceId: 'pixel-b', responseBody: 'b' });
    store.save({ url: 'https://api.test/me', method: 'GET', deviceId: 'pixel-a', responseBody: 'a2' });
    const all = await request(app).get('/v1/traffic/saved');
    expect(all.body.total).toBe(2);
    const a = await request(app).get('/v1/traffic/saved/latest?url=/me&deviceId=pixel-a');
    expect(a.body.data.responseBody).toBe('a2');
    const b = await request(app).get('/v1/traffic/saved/latest?url=/me&deviceId=pixel-b');
    expect(b.body.data.responseBody).toBe('b');
  });

  it('still upserts saves that have no device', async () => {
    store.save({ url: 'https://api.test/me', method: 'GET', deviceId: null, responseBody: '1' });
    store.save({ url: 'https://api.test/me', method: 'GET', responseBody: '2' });
    const all = await request(app).get('/v1/traffic/saved');
    expect(all.body.total).toBe(1);
    expect(all.body.data[0].responseBody).toBe('2');
  });

  it('filters a list by deviceId', async () => {
    seed(2, 'pixel-a');
    seed(3, 'pixel-b');
    const res = await request(app).get('/v1/traffic/saved?deviceId=pixel-b');
    expect(res.body.total).toBe(3);
    expect(res.body.data.every((r: any) => r.deviceId === 'pixel-b')).toBe(true);
  });
});
