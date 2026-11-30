/**
 * The runtime rule for targets that declare no scope: browser sessions and
 * server-minted internal keys pass; API keys and OAuth tokens need
 * `core.admin:*`. Exercised through the real auth middleware on every
 * surface it applies to.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../db/schema';
import { oauthAuthorizationCodes } from '../../db/oauth-schema';
import type { AppDatabase } from '../../db/index';
import { applyMigrations } from '../../test-utils/create-test-db';
import { createAuthMiddleware } from '../../auth/middleware';
import { mayReachUnscoped } from '../../auth/bearer';
import { OAuthTokenManager } from '../../auth/oauth-token-manager';
import { clearEndpoints, getApiRouter, handleWebSocketRestApi, registerEndpoint } from '../api-service';
import { registerOAuthRoutes } from '../oauth';
import { registerToolApiEndpoints } from '../tool-api';
import { guardedRouter } from '../unscoped-route-guard';
import { mountFileServing } from '../file-serving';
import { AiToolRegistry } from '../../services/ai-tools';
import { runApiGet } from '../../services/api-get-tool';

let db: AppDatabase;
let adminId: number;
let sessionCookie: string;

function createDb(): AppDatabase {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = OFF');
  applyMigrations(sqlite);
  return drizzle(sqlite, { schema });
}

/** Insert a key row directly: user-created keys cannot hold wildcards, internal ones can. */
function bearerKey(scopes: string[], internal = false): string {
  const plain = 'darkride_pat_' + randomBytes(20).toString('hex');
  db.insert(schema.apiKeys).values({
    userId: adminId,
    name: 'k',
    keyHash: createHash('sha256').update(plain).digest('hex'),
    keyPrefix: plain.substring(13, 21),
    scopes: JSON.stringify(scopes) as any,
    internal,
    createdAt: new Date(),
  }).run();
  return `Bearer ${plain}`;
}

function oauthBearer(scopes: string[]): string {
  const { accessToken } = new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId: adminId, scopes });
  return `Bearer ${accessToken}`;
}

beforeEach(() => {
  db = createDb();
  const now = new Date();
  adminId = Number(db.insert(schema.users).values({
    username: 'admin', providerId: 'core.local', scopes: JSON.stringify(['core.admin:*']) as any,
    enabled: true, createdAt: now, updatedAt: now,
  }).run().lastInsertRowid);
  const sid = randomBytes(32).toString('hex');
  db.insert(schema.sessions).values({
    id: sid, userId: adminId, providerId: 'core.local', createdAt: now, lastAccessedAt: now,
    expiresAt: new Date(Date.now() + 86_400_000), csrfToken: 'csrf',
  }).run();
  sessionCookie = `darkride_sid=${sid}`;
  clearEndpoints();
});

function appWith(mount: (app: express.Express) => void): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(createAuthMiddleware(db, ['/v1/auth', /^\/oauth(\/|$)/]));
  mount(app);
  return app;
}

describe('mayReachUnscoped', () => {
  it('passes sessions, internal keys and admin tokens; refuses other tokens', () => {
    const s = (x: string[]) => new Set(x);
    expect(mayReachUnscoped(undefined)).toBe(true);
    expect(mayReachUnscoped({ via: 'session', effectiveScopes: s([]) })).toBe(true);
    expect(mayReachUnscoped({ via: 'apikey', effectiveScopes: s(['core.devices:read']), internal: true })).toBe(true);
    expect(mayReachUnscoped({ via: 'apikey', effectiveScopes: s(['core.admin:*']) })).toBe(true);
    expect(mayReachUnscoped({ via: 'oauth', effectiveScopes: s(['core.admin:*']) })).toBe(true);
    expect(mayReachUnscoped({ via: 'apikey', effectiveScopes: s(['core.devices:read']) })).toBe(false);
    expect(mayReachUnscoped({ via: 'oauth', effectiveScopes: s(['core.devices:read', 'core.traffic:*']) })).toBe(false);
  });
});

describe('OAuth authorization is browser-session only', () => {
  let app: express.Express;
  let clientId: string;
  const consentBody = () => ({
    client_id: clientId, redirect_uri: 'http://127.0.0.1:1234/cb', scope: 'mcp',
    code_challenge: 'chal', code_challenge_method: 'S256', allow: true,
  });

  beforeEach(async () => {
    app = appWith((a) => registerOAuthRoutes(a, db));
    const reg = await request(app).post('/oauth/register').send({ client_name: 'T', redirect_uris: ['http://127.0.0.1:1234/cb'] });
    clientId = reg.body.client_id;
  });

  it('a PAT cannot obtain an authorization code', async () => {
    const res = await request(app).post('/oauth/authorize/consent')
      .set('Authorization', bearerKey(['core.devices:read'])).send(consentBody());
    expect(res.status).toBe(403);
    expect(res.body.location).toBeUndefined();
    expect(db.select().from(oauthAuthorizationCodes).all()).toEqual([]);
  });

  it('an OAuth token, even with full scopes, cannot obtain one', async () => {
    const res = await request(app).post('/oauth/authorize/consent')
      .set('Authorization', oauthBearer(['mcp'])).send(consentBody());
    expect(res.status).toBe(403);
    expect(db.select().from(oauthAuthorizationCodes).all()).toEqual([]);
  });

  it('GET /oauth/authorize refuses a bearer caller instead of forwarding to consent', async () => {
    const q = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: 'http://127.0.0.1:1234/cb',
      code_challenge: 'chal', code_challenge_method: 'S256', scope: 'mcp',
    });
    const res = await request(app).get(`/oauth/authorize?${q}`).set('Authorization', bearerKey(['core.devices:read']));
    expect(res.status).toBe(403);
    const ok = await request(app).get(`/oauth/authorize?${q}`).set('Cookie', sessionCookie);
    expect(ok.status).toBe(302);
    expect(ok.headers.location).toMatch(/^\/ui\/oauth\/consent\?/);
  });

  it('a browser session still obtains a code', async () => {
    const res = await request(app).post('/oauth/authorize/consent').set('Cookie', sessionCookie)
      .set('X-CSRF-Token', 'csrf').send(consentBody());
    expect(res.status).toBe(200);
    expect(new URL(res.body.location).searchParams.get('code')).toBeTruthy();
  });
});

describe('tools', () => {
  let app: express.Express;
  let registry: AiToolRegistry;

  beforeEach(() => {
    registry = new AiToolRegistry();
    registry.register({ name: 'unscoped_tool', description: 'u', inputSchema: {}, context: ['x'], execute: async () => 'ran-u' });
    registry.register({ name: 'scoped_tool', description: 's', inputSchema: {}, context: ['x'], requiredScope: 'core.devices:read', execute: async () => 'ran-s' });
    registerToolApiEndpoints(registry);
    app = appWith((a) => a.use(getApiRouter()));
  });

  const names = (res: request.Response) => res.body.data.map((t: any) => t.name).sort();

  it('a devices-only PAT cannot list or run an unscoped tool', async () => {
    const auth = bearerKey(['core.devices:read']);
    expect(names(await request(app).get('/v1/tools').set('Authorization', auth))).toEqual(['scoped_tool']);
    const run = await request(app).post('/v1/tools/unscoped_tool').set('Authorization', auth).send({});
    expect(run.status).toBe(403);
    expect((await request(app).post('/v1/tools/scoped_tool').set('Authorization', auth).send({})).body.data).toBe('ran-s');
  });

  it('an admin PAT (row inserted directly) and an admin OAuth token can', async () => {
    for (const auth of [bearerKey(['core.admin:*']), oauthBearer(['mcp'])]) {
      expect(names(await request(app).get('/v1/tools').set('Authorization', auth))).toEqual(['scoped_tool', 'unscoped_tool']);
      expect((await request(app).post('/v1/tools/unscoped_tool').set('Authorization', auth).send({})).body.data).toBe('ran-u');
    }
  });

  it('a session and an internal key keep unscoped tools', async () => {
    expect(names(await request(app).get('/v1/tools').set('Cookie', sessionCookie))).toEqual(['scoped_tool', 'unscoped_tool']);
    const internal = bearerKey(['core.devices:read'], true);
    expect((await request(app).post('/v1/tools/unscoped_tool').set('Authorization', internal).send({})).body.data).toBe('ran-u');
  });

  it('the registry filters MCP-style listing and calls the same way', async () => {
    const scopes = new Set(['core.devices:read']);
    expect(registry.getToolDefinitionsForContextsForUser(['x'], scopes, undefined, false).map((t) => t.name))
      .toEqual(['scoped_tool', 'request_tools']);
    await expect(registry.executeTool('unscoped_tool', {}, scopes, undefined, undefined, false))
      .rejects.toThrow('Insufficient scope: core.admin:* required for tool unscoped_tool');
    await expect(registry.executeTool('unscoped_tool', {}, undefined, undefined, undefined, false))
      .rejects.toThrow('Insufficient scope');
  });
});

describe('unscoped registered endpoints (plugin ctx.api and anything unlisted)', () => {
  let app: express.Express;

  beforeEach(() => {
    registerEndpoint('GET', '/v1/some-plugin/data', (_req, res) => { res.json({ success: true }); });
    registerEndpoint('GET', '/v1/system/status', (_req, res) => { res.json({ success: true }); }); // listed: any signed-in caller
    app = appWith((a) => a.use(getApiRouter()));
  });

  it('HTTP: a devices-only PAT gets 403; admin tokens and sessions pass; listed endpoints stay open', async () => {
    expect((await request(app).get('/v1/some-plugin/data').set('Authorization', bearerKey(['core.devices:read']))).status).toBe(403);
    expect((await request(app).get('/v1/some-plugin/data').set('Authorization', bearerKey(['core.admin:*']))).status).toBe(200);
    expect((await request(app).get('/v1/some-plugin/data').set('Authorization', oauthBearer(['mcp']))).status).toBe(200);
    expect((await request(app).get('/v1/some-plugin/data').set('Cookie', sessionCookie)).status).toBe(200);
    expect((await request(app).get('/v1/system/status').set('Authorization', bearerKey(['core.devices:read']))).status).toBe(200);
  });

  it('WS restapi: a devices-only key gets 403', async () => {
    const sent: any[] = [];
    const socket = { send: (d: string) => sent.push(JSON.parse(d)) } as any;
    await handleWebSocketRestApi('GET', '/v1/some-plugin/data', {}, 'r', socket, {
      userId: adminId, username: 'admin', via: 'apikey', effectiveScopes: new Set(['core.devices:read']),
    });
    expect(sent).toEqual([{ type: 'restapi', id: 'r', status: 403, body: { success: false, error: 'Insufficient scope' } }]);
  });

  it('darkride_api_get applies the rule to unscoped routes', async () => {
    // An allow-listed plugin prefix with an unscoped route, as a plugin would register it.
    registerEndpoint('GET', '/disney-menus/status', (_req, res) => { res.json({ success: true }); });
    const caller = (scopes: string[]) => ({ userId: adminId, username: 'admin', via: 'oauth', effectiveScopes: new Set(scopes) });
    expect((await runApiGet({ path: '/disney-menus/status' }, caller(['core.devices:read']))).status).toBe(403);
    expect((await runApiGet({ path: '/disney-menus/status' }, caller(['core.admin:*']))).status).toBe(200);
    expect((await runApiGet({ path: '/disney-menus/status' }, { ...caller(['core.devices:read']), internal: true })).status).toBe(200);
  });
});

describe('plugin raw routes and file serving', () => {
  let app: express.Express;
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unscoped-files-'));
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'hi');
    const fileStorage = { forPlugin: () => ({ getFilePath: async () => path.join(dir, 'hello.txt') }) } as any;
    app = appWith((a) => {
      const router = express.Router();
      const plugin = guardedRouter(router);
      plugin.get('/v1/raw-plugin/thing', (_req, res) => { res.json({ success: true }); });
      plugin.route('/v1/raw-plugin/chain').get((_req, res) => { res.json({ success: true }); });
      plugin.use('/v1/raw-plugin/mw', (_req, res) => { res.json({ success: true }); });
      a.use(router);
      mountFileServing(a, fileStorage);
    });
  });

  for (const p of ['/v1/raw-plugin/thing', '/v1/raw-plugin/chain', '/v1/raw-plugin/mw', '/v1/files/demo/hello.txt']) {
    it(`${p}: devices-only PAT refused, admin token and session pass`, async () => {
      expect((await request(app).get(p).set('Authorization', bearerKey(['core.devices:read']))).status).toBe(403);
      expect((await request(app).get(p).set('Authorization', oauthBearer(['mcp']))).status).toBe(200);
      expect((await request(app).get(p).set('Cookie', sessionCookie)).status).toBe(200);
    });
  }
});
