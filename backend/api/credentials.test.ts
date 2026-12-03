import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema';
import { clearEndpoints, getApiRouter, handleWebSocketRestApi } from './api-service';
import { registerCredentialsEndpoints } from './credentials';
import { createTestDb } from '../test-utils/create-test-db';

const { credentials } = schema;

type Caller = { via: 'session' | 'apikey' | 'oauth'; scopes: string[] } | null;

/** An admin browser session unless a caller is given; `null` means no identity at all. */
function createApp(db: BetterSQLite3Database<typeof schema>, caller: Caller = { via: 'session', scopes: ['core.admin:*'] }) {
  clearEndpoints();
  registerCredentialsEndpoints(db as any);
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

describe('Credentials API Endpoints', () => {
  let db: BetterSQLite3Database<typeof schema>;
  let app: express.Express;

  beforeEach(() => {
    db = createTestDb();
    app = createApp(db);
  });

  describe('POST /v1/credentials/add', () => {
    it('should create a credential', async () => {
      const res = await request(app)
        .post('/v1/credentials/add')
        .send({ appId: 'com.example.app', username: 'user1', password: 'pass1' });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.appId).toBe('com.example.app');
      expect(res.body.data.username).toBe('user1');
      expect(res.body.data.password).toBe('pass1');
      expect(res.body.data.customFields).toBeNull();
    });

    it('should return 400 if appId is missing', async () => {
      const res = await request(app)
        .post('/v1/credentials/add')
        .send({ username: 'user1', password: 'pass1' });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe('appId is required');
    });

    it('should return 400 if username is missing', async () => {
      const res = await request(app)
        .post('/v1/credentials/add')
        .send({ appId: 'com.example.app', password: 'pass1' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('username is required');
    });

    it('should return 400 if password is missing', async () => {
      const res = await request(app)
        .post('/v1/credentials/add')
        .send({ appId: 'com.example.app', username: 'user1' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('password is required');
    });

    it('should create a credential with customFields', async () => {
      const res = await request(app)
        .post('/v1/credentials/add')
        .send({
          appId: 'com.example.app',
          username: 'user1',
          password: 'pass1',
          customFields: { apiKey: 'abc123', region: 'us-east' },
        });

      expect(res.status).toBe(201);
      expect(res.body.data.customFields).toEqual({ apiKey: 'abc123', region: 'us-east' });
    });
  });

  describe('GET /v1/credentials/list', () => {
    it('should return empty array when no credentials', async () => {
      const res = await request(app).get('/v1/credentials/list');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([]);
    });

    it('should return all credentials', async () => {
      const now = new Date();
      db.insert(credentials).values({ appId: 'com.a', username: 'u1', password: 'p1', createdAt: now, updatedAt: now }).run();
      db.insert(credentials).values({ appId: 'com.b', username: 'u2', password: 'p2', createdAt: now, updatedAt: now }).run();

      const res = await request(app).get('/v1/credentials/list');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
    });

    it('should filter by appId', async () => {
      const now = new Date();
      db.insert(credentials).values({ appId: 'com.a', username: 'u1', password: 'p1', createdAt: now, updatedAt: now }).run();
      db.insert(credentials).values({ appId: 'com.b', username: 'u2', password: 'p2', createdAt: now, updatedAt: now }).run();

      const res = await request(app).get('/v1/credentials/list?appId=com.a');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].appId).toBe('com.a');
    });
  });

  describe('PUT /v1/credentials/update/:id', () => {
    it('should update a credential', async () => {
      const now = new Date();
      db.insert(credentials).values({ appId: 'com.a', username: 'old', password: 'old', createdAt: now, updatedAt: now }).run();

      const res = await request(app)
        .put('/v1/credentials/update/1')
        .send({ username: 'new-user', password: 'new-pass' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.username).toBe('new-user');
      expect(res.body.data.password).toBe('new-pass');
    });

    it('should partial update (only username)', async () => {
      const now = new Date();
      db.insert(credentials).values({ appId: 'com.a', username: 'old', password: 'keep', createdAt: now, updatedAt: now }).run();

      const res = await request(app)
        .put('/v1/credentials/update/1')
        .send({ username: 'new-user' });

      expect(res.status).toBe(200);
      expect(res.body.data.username).toBe('new-user');
      expect(res.body.data.password).toBe('keep');
    });

    it('should return 404 if credential not found', async () => {
      const res = await request(app)
        .put('/v1/credentials/update/999')
        .send({ username: 'x' });

      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });
  });

  describe('DELETE /v1/credentials/delete/:id', () => {
    it('should delete a credential', async () => {
      const now = new Date();
      db.insert(credentials).values({ appId: 'com.a', username: 'u', password: 'p', createdAt: now, updatedAt: now }).run();

      const res = await request(app).delete('/v1/credentials/delete/1');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const remaining = db.select().from(credentials).all();
      expect(remaining).toHaveLength(0);
    });

    it('should return 404 if credential not found', async () => {
      const res = await request(app).delete('/v1/credentials/delete/999');

      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });
  });

  describe('stored secret values', () => {
    const SECRET = 'pw-7f3a91c2';
    const FIELD_SECRET = 'field-5b8e04d6';
    const READ = 'core.credentials:read';
    const WRITE = 'core.credentials:write';
    const SECRETS = 'core.credentials:secrets';

    function seed() {
      const now = new Date();
      db.insert(credentials).values({
        appId: 'com.a',
        username: 'alice',
        password: SECRET,
        customFields: JSON.stringify({ apiKey: FIELD_SECRET, pin: '4321' }),
        createdAt: now,
        updatedAt: now,
      }).run();
    }

    const stored = () => db.select().from(credentials).all()[0];

    function expectMasked(body: unknown) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(FIELD_SECRET);
      expect(text).not.toContain('4321');
    }

    describe('GET /v1/credentials/list', () => {
      it('masks the password and every custom field value for an API key with only the read scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'apikey', scopes: [READ] })).get('/v1/credentials/list');

        expect(res.status).toBe(200);
        expect(res.body.data[0].username).toBe('alice');
        expect(res.body.data[0].password).toBe('********');
        expect(res.body.data[0].customFields).toEqual({ apiKey: '********', pin: '********' });
        expectMasked(res.body);
      });

      it('masks for an OAuth token with only the read scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'oauth', scopes: [READ] })).get('/v1/credentials/list');
        expect(res.status).toBe(200);
        expectMasked(res.body);
      });

      it('masks for a browser session whose user holds only the read scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'session', scopes: [READ] })).get('/v1/credentials/list');
        expect(res.status).toBe(200);
        expectMasked(res.body);
      });

      it('masks when the request carries no identity', async () => {
        seed();
        const res = await request(createApp(db, null)).get('/v1/credentials/list');
        expect(res.status).toBe(200);
        expectMasked(res.body);
      });

      it('returns raw values to an API key with the secrets scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'apikey', scopes: [READ, SECRETS] })).get('/v1/credentials/list');

        expect(res.body.data[0].password).toBe(SECRET);
        expect(res.body.data[0].customFields).toEqual({ apiKey: FIELD_SECRET, pin: '4321' });
      });

      it('returns raw values to a browser session whose user holds the secrets scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'session', scopes: [READ, SECRETS] })).get('/v1/credentials/list');
        expect(res.body.data[0].password).toBe(SECRET);
      });

      it('returns raw values to an admin browser session', async () => {
        seed();
        const res = await request(createApp(db)).get('/v1/credentials/list');
        expect(res.body.data[0].password).toBe(SECRET);
      });

      it('treats core.credentials:* as covering the secrets scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'apikey', scopes: ['core.credentials:*'] })).get('/v1/credentials/list');
        expect(res.body.data[0].password).toBe(SECRET);
      });

      it('still refuses a caller without the read scope, even with the secrets scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'apikey', scopes: [SECRETS] })).get('/v1/credentials/list');
        expect(res.status).toBe(403);
        expectMasked(res.body);
      });
    });

    describe('over the WebSocket REST bridge (how the browser UI calls it)', () => {
      async function wsList(scopes: string[]) {
        const sent: string[] = [];
        const socket = { send: (m: string) => sent.push(m) } as any;
        await handleWebSocketRestApi('GET', '/v1/credentials/list', undefined, 'r1', socket,
          { userId: 1, username: 'tester', via: 'session', effectiveScopes: new Set(scopes) } as any);
        return JSON.parse(sent[0]);
      }

      it('masks for a session without the secrets scope and returns raw values with it', async () => {
        seed();
        const masked = await wsList([READ]);
        expect(masked.status).toBe(200);
        expectMasked(masked);

        const raw = await wsList([READ, SECRETS]);
        expect(raw.body.data[0].password).toBe(SECRET);
      });
    });

    describe('POST /v1/credentials/add', () => {
      it('masks the created entry for a caller without the secrets scope', async () => {
        const res = await request(createApp(db, { via: 'apikey', scopes: [WRITE] }))
          .post('/v1/credentials/add')
          .send({ appId: 'com.a', username: 'alice', password: SECRET, customFields: { apiKey: FIELD_SECRET } });

        expect(res.status).toBe(201);
        expectMasked(res.body);
        expect(stored().password).toBe(SECRET);
      });

      it('returns the created entry raw to a caller with the secrets scope', async () => {
        const res = await request(createApp(db, { via: 'apikey', scopes: [WRITE, SECRETS] }))
          .post('/v1/credentials/add')
          .send({ appId: 'com.a', username: 'alice', password: SECRET });
        expect(res.body.data.password).toBe(SECRET);
      });
    });

    describe('PUT /v1/credentials/update/:id', () => {
      it('masks the stored password in the response to a partial update without the secrets scope', async () => {
        seed();
        const res = await request(createApp(db, { via: 'apikey', scopes: [WRITE] }))
          .put('/v1/credentials/update/1')
          .send({ username: 'bob' });

        expect(res.status).toBe(200);
        expect(res.body.data.username).toBe('bob');
        expectMasked(res.body);
      });

      it('keeps the stored password and custom field values when the masked values are sent back', async () => {
        seed();
        const caller = { via: 'session' as const, scopes: [READ, WRITE] };
        const list = await request(createApp(db, caller)).get('/v1/credentials/list');
        const entry = list.body.data[0];

        const res = await request(createApp(db, caller))
          .put('/v1/credentials/update/1')
          .send({ appId: entry.appId, username: 'bob', password: entry.password, customFields: { ...entry.customFields, region: 'eu' } });

        expect(res.status).toBe(200);
        expect(stored().username).toBe('bob');
        expect(stored().password).toBe(SECRET);
        expect(JSON.parse(stored().customFields!)).toEqual({ apiKey: FIELD_SECRET, pin: '4321', region: 'eu' });
      });

      it('replaces a value that is sent in full and drops a field that is left out', async () => {
        seed();
        await request(createApp(db, { via: 'apikey', scopes: [WRITE] }))
          .put('/v1/credentials/update/1')
          .send({ password: 'new-pass', customFields: { apiKey: 'new-key' } });

        expect(stored().password).toBe('new-pass');
        expect(JSON.parse(stored().customFields!)).toEqual({ apiKey: 'new-key' });
      });

      it('stores the mask literally for a custom field that has no stored value', async () => {
        seed();
        await request(createApp(db, { via: 'apikey', scopes: [WRITE] }))
          .put('/v1/credentials/update/1')
          .send({ customFields: { other: '********' } });

        expect(JSON.parse(stored().customFields!)).toEqual({ other: '********' });
      });
    });
  });
});
