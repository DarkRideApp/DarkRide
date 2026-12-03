import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema';
import { clearEndpoints, getApiRouter } from './api-service';
import { registerProxyEndpoints } from './proxies';
import { createTestDb } from '../test-utils/create-test-db';

const { proxies } = schema;

type Caller = { via: 'session' | 'apikey' | 'oauth'; scopes: string[] } | null;

/** An admin browser session unless a caller is given; `null` means no identity at all. */
function createApp(db: BetterSQLite3Database<typeof schema>, caller: Caller = { via: 'session', scopes: ['core.admin:*'] }) {
  clearEndpoints();
  registerProxyEndpoints(db as any);
  const app = express();
  app.use(express.json());
  if (caller) {
    app.use((req, _res, next) => {
      req.authUser = { userId: 1, username: 'tester', via: caller.via, effectiveScopes: new Set(caller.scopes) };
      next();
    });
  }
  app.use(getApiRouter());
  return app;
}

describe('Proxy API Endpoints', () => {
  let db: BetterSQLite3Database<typeof schema>;
  let app: express.Express;

  beforeEach(() => {
    db = createTestDb();
    app = createApp(db);
  });

  describe('POST /v1/proxy/add', () => {
    it('should add a new proxy', async () => {
      const res = await request(app)
        .post('/v1/proxy/add')
        .send({ url: 'http://proxy.example.com:8080', username: 'user', password: 'pass' });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.url).toBe('http://proxy.example.com:8080');
      expect(res.body.data.username).toBe('user');
      expect(res.body.data.password).toBe('pass');
      expect(res.body.data.enabled).toBe(true);
      expect(res.body.data.failureCount).toBe(0);
    });

    it('should add a proxy without credentials', async () => {
      const res = await request(app)
        .post('/v1/proxy/add')
        .send({ url: 'http://proxy.example.com:8080' });

      expect(res.status).toBe(201);
      expect(res.body.data.username).toBeNull();
      expect(res.body.data.password).toBeNull();
    });

    it('should return 400 if url is missing', async () => {
      const res = await request(app)
        .post('/v1/proxy/add')
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });

  describe('GET /v1/proxy/list', () => {
    it('should return empty array when no proxies exist', async () => {
      const res = await request(app).get('/v1/proxy/list');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([]);
    });

    it('should return all proxies', async () => {
      db.insert(proxies).values({ url: 'http://p1.com:8080', createdAt: new Date() }).run();
      db.insert(proxies).values({ url: 'http://p2.com:8080', createdAt: new Date() }).run();

      const res = await request(app).get('/v1/proxy/list');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
    });
  });

  describe('GET /v1/proxy/view/:id', () => {
    it('should return proxy details', async () => {
      db.insert(proxies).values({ url: 'http://proxy.com:8080', username: 'u', createdAt: new Date() }).run();

      const res = await request(app).get('/v1/proxy/view/1');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.url).toBe('http://proxy.com:8080');
      expect(res.body.data.username).toBe('u');
    });

    it('should return 404 for non-existent proxy', async () => {
      const res = await request(app).get('/v1/proxy/view/999');

      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });

    it('should return 400 for invalid id', async () => {
      const res = await request(app).get('/v1/proxy/view/abc');

      expect(res.status).toBe(400);
    });
  });

  describe('PUT /v1/proxy/update/:id', () => {
    it('should update proxy url', async () => {
      db.insert(proxies).values({ url: 'http://old.com:8080', createdAt: new Date() }).run();

      const res = await request(app)
        .put('/v1/proxy/update/1')
        .send({ url: 'http://new.com:8080' });

      expect(res.status).toBe(200);
      expect(res.body.data.url).toBe('http://new.com:8080');
    });

    it('should update proxy credentials', async () => {
      db.insert(proxies).values({ url: 'http://proxy.com:8080', createdAt: new Date() }).run();

      const res = await request(app)
        .put('/v1/proxy/update/1')
        .send({ username: 'newuser', password: 'newpass' });

      expect(res.status).toBe(200);
      expect(res.body.data.username).toBe('newuser');
      expect(res.body.data.password).toBe('newpass');
    });

    it('should return 404 for non-existent proxy', async () => {
      const res = await request(app)
        .put('/v1/proxy/update/999')
        .send({ url: 'http://new.com:8080' });

      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /v1/proxy/delete/:id', () => {
    it('should delete a proxy', async () => {
      db.insert(proxies).values({ url: 'http://proxy.com:8080', createdAt: new Date() }).run();

      const res = await request(app).delete('/v1/proxy/delete/1');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const remaining = db.select().from(proxies).all();
      expect(remaining).toHaveLength(0);
    });

    it('should return 404 for non-existent proxy', async () => {
      const res = await request(app).delete('/v1/proxy/delete/999');

      expect(res.status).toBe(404);
    });
  });

  describe('POST /v1/proxy/enable/:id', () => {
    it('should enable a disabled proxy', async () => {
      db.insert(proxies).values({ url: 'http://proxy.com:8080', enabled: false, createdAt: new Date() }).run();

      const res = await request(app).post('/v1/proxy/enable/1');

      expect(res.status).toBe(200);
      expect(res.body.data.enabled).toBe(true);
    });

    it('should return 404 for non-existent proxy', async () => {
      const res = await request(app).post('/v1/proxy/enable/999');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /v1/proxy/disable/:id', () => {
    it('should disable an enabled proxy', async () => {
      db.insert(proxies).values({ url: 'http://proxy.com:8080', createdAt: new Date() }).run();

      const res = await request(app).post('/v1/proxy/disable/1');

      expect(res.status).toBe(200);
      expect(res.body.data.enabled).toBe(false);
    });

    it('should return 404 for non-existent proxy', async () => {
      const res = await request(app).post('/v1/proxy/disable/999');
      expect(res.status).toBe(404);
    });
  });

  describe('stored secret values', () => {
    const SECRET = 'pw-91d0c3aa';
    const URL_SECRET = 'urlpw-e4b2f7';
    const MANAGE = 'core.proxies:manage';
    const SECRETS = 'core.proxies:secrets';
    const STORED_URL = `http://bob:${URL_SECRET}@proxy.example.com:8080`;

    function seed(url = STORED_URL) {
      db.insert(proxies).values({ url, username: 'alice', password: SECRET, createdAt: new Date() }).run();
    }
    const stored = () => db.select().from(proxies).all()[0];

    function expectMasked(body: unknown) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(URL_SECRET);
    }

    const masked = (scopes: string[] = [MANAGE]) => createApp(db, { via: 'apikey', scopes });
    const revealed = () => createApp(db, { via: 'apikey', scopes: [MANAGE, SECRETS] });

    it('masks the password and the password in the URL on list, view, enable and disable', async () => {
      seed();
      const responses = [
        await request(masked()).get('/v1/proxy/list'),
        await request(masked()).get('/v1/proxy/view/1'),
        await request(masked()).post('/v1/proxy/disable/1'),
        await request(masked()).post('/v1/proxy/enable/1'),
      ];
      for (const res of responses) {
        expect(res.status).toBe(200);
        expectMasked(res.body);
      }
      const view = responses[1].body.data;
      expect(view.password).toBe('********');
      expect(view.url).toBe('http://bob:****@proxy.example.com:8080/');
      expect(view.username).toBe('alice');
    });

    it('returns a URL without a password exactly as stored', async () => {
      seed('http://proxy.example.com:8080');
      const res = await request(masked()).get('/v1/proxy/view/1');
      expect(res.body.data.url).toBe('http://proxy.example.com:8080');
      expect(res.body.data.password).toBe('********');
    });

    it('masks for a browser session without the secrets scope and for a request with no identity', async () => {
      seed();
      expectMasked((await request(createApp(db, { via: 'session', scopes: [MANAGE] })).get('/v1/proxy/list')).body);
      expectMasked((await request(createApp(db, null)).get('/v1/proxy/list')).body);
    });

    it('masks the add and update responses without the secrets scope', async () => {
      const add = await request(masked()).post('/v1/proxy/add').send({ url: STORED_URL, username: 'alice', password: SECRET });
      expect(add.status).toBe(201);
      expectMasked(add.body);

      const update = await request(masked()).put('/v1/proxy/update/1').send({ username: 'carol' });
      expect(update.status).toBe(200);
      expectMasked(update.body);
      expect(stored().password).toBe(SECRET);
    });

    it('returns raw values to an API key with the secrets scope', async () => {
      seed();
      const res = await request(revealed()).get('/v1/proxy/view/1');
      expect(res.body.data.password).toBe(SECRET);
      expect(res.body.data.url).toBe(STORED_URL);
    });

    it('returns raw values to a browser session whose user holds the secrets scope', async () => {
      seed();
      const res = await request(createApp(db, { via: 'session', scopes: [MANAGE, SECRETS] })).get('/v1/proxy/list');
      expect(res.body.data[0].password).toBe(SECRET);
    });

    it('treats core.proxies:* as covering the secrets scope', async () => {
      seed();
      const res = await request(createApp(db, { via: 'apikey', scopes: ['core.proxies:*'] })).get('/v1/proxy/list');
      expect(res.body.data[0].password).toBe(SECRET);
    });

    it('keeps the stored URL and password when the masked values are sent back', async () => {
      seed();
      const view = (await request(masked()).get('/v1/proxy/view/1')).body.data;

      const res = await request(masked())
        .put('/v1/proxy/update/1')
        .send({ url: view.url, username: 'carol', password: view.password });

      expect(res.status).toBe(200);
      expect(stored().url).toBe(STORED_URL);
      expect(stored().password).toBe(SECRET);
      expect(stored().username).toBe('carol');
    });

    it('keeps the stored URL password when the host changes but the masked password is sent', async () => {
      seed();
      await request(masked()).put('/v1/proxy/update/1').send({ url: 'http://bob:****@proxy2.example.com:9090' });
      expect(stored().url).toBe(`http://bob:${URL_SECRET}@proxy2.example.com:9090/`);
    });

    it('replaces the URL and password when new values are sent', async () => {
      seed();
      await request(masked()).put('/v1/proxy/update/1').send({ url: 'http://other.example.com:3128', password: 'new-pass' });
      expect(stored().url).toBe('http://other.example.com:3128');
      expect(stored().password).toBe('new-pass');
    });
  });
});
