/**
 * Two applications of the caller rule:
 *   - starting an AI run as a user (any path) needs a browser session, an
 *     internal key, or `core.admin:*` for a token;
 *   - plugin `ctx.routes` routes, including path-less middleware, sub-routers
 *     and every HTTP verb, follow the unscoped-target rule.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { createHash, randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../db/schema';
import type { AppDatabase } from '../../db/index';
import { applyMigrations } from '../../test-utils/create-test-db';
import { createAuthMiddleware } from '../../auth/middleware';
import { OAuthTokenManager } from '../../auth/oauth-token-manager';
import { runWithCaller, currentCaller, InsufficientScopeError } from '../../auth/request-caller';
import { clearEndpoints, getApiRouter, registerEndpoint } from '../api-service';
import { registerAnalysisEndpoints } from '../analysis';
import { guardedRouter } from '../unscoped-route-guard';
import { AiAgentFactory } from '../../services/ai-agent-factory';
import { ServiceUserManager } from '../../auth/service-user-manager';
import { ApiKeyManager } from '../../auth/api-key-manager';
import { PluginContextImpl, createEmptyContributions } from '../../plugins/plugin-context';
import { HookBusImpl } from '@darkrideapp/plugin-sdk';

let db: AppDatabase;
let adminId: number;
let sessionCookie: string;

function bearerKey(scopes: string[], internal = false): string {
  const plain = 'darkride_pat_' + randomBytes(20).toString('hex');
  db.insert(schema.apiKeys).values({
    userId: adminId, name: 'k', keyHash: createHash('sha256').update(plain).digest('hex'),
    keyPrefix: plain.substring(13, 21), scopes: JSON.stringify(scopes) as any, internal, createdAt: new Date(),
  }).run();
  return `Bearer ${plain}`;
}

const oauthAdmin = () =>
  `Bearer ${new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId: adminId, scopes: ['mcp'] }).accessToken}`;

function appWith(mount: (app: express.Express) => void): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(createAuthMiddleware(db, []));
  mount(app);
  return app;
}

beforeEach(() => {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = OFF');
  applyMigrations(sqlite);
  db = drizzle(sqlite, { schema });
  const now = new Date();
  adminId = Number(db.insert(schema.users).values({
    username: 'admin', providerId: 'core.local', scopes: JSON.stringify(['core.admin:*']) as any,
    enabled: true, kind: 'human', createdAt: now, updatedAt: now,
  } as any).run().lastInsertRowid);
  const sid = randomBytes(32).toString('hex');
  db.insert(schema.sessions).values({
    id: sid, userId: adminId, providerId: 'core.local', createdAt: now, lastAccessedAt: now,
    expiresAt: new Date(Date.now() + 86_400_000), csrfToken: 'csrf',
  }).run();
  sessionCookie = `darkride_sid=${sid}`;
  clearEndpoints();
});

describe('current caller', () => {
  it('the auth middleware makes the resolved caller current for everything after it', async () => {
    let seen: any = 'unset';
    registerEndpoint('GET', '/v1/x', async (_req, res) => {
      await new Promise((r) => setTimeout(r, 1));
      seen = currentCaller();
      res.json({});
    }, { requires: ['core.devices:read'] });
    const app = appWith((a) => a.use(getApiRouter()));
    await request(app).get('/v1/x').set('Authorization', bearerKey(['core.devices:read']));
    expect(seen?.via).toBe('apikey');
    expect([...seen.effectiveScopes]).toEqual(['core.devices:read']);
    expect(currentCaller()).toBeUndefined(); // nothing leaks outside the request
  });
});

describe('starting an AI run as a user', () => {
  let factory: AiAgentFactory;

  beforeEach(() => {
    factory = new AiAgentFactory({
      db, serviceUsers: new ServiceUserManager(db), apiKeys: new ApiKeyManager(db),
      providerFactory: () => ({ kind: 'fake' } as any),
      logger: { startCall: vi.fn().mockReturnValue(1), endCall: vi.fn() } as any,
    });
  });

  const devicesKey = { via: 'apikey', effectiveScopes: new Set(['core.devices:read']) };

  it('factory.forUser refuses a token caller without core.admin:*', () => {
    expect(() => runWithCaller(devicesKey, () => factory.forUser(adminId))).toThrow(InsufficientScopeError);
    expect(() => runWithCaller({ via: 'oauth', effectiveScopes: new Set(['core.admin:*']) }, () => factory.forUser(adminId))).not.toThrow();
    expect(() => runWithCaller({ via: 'session', effectiveScopes: new Set() }, () => factory.forUser(adminId))).not.toThrow();
    expect(() => runWithCaller({ ...devicesKey, internal: true }, () => factory.forUser(adminId))).not.toThrow();
    expect(() => factory.forUser(adminId)).not.toThrow(); // jobs and startup have no caller
  });

  it('plugin ctx.ai.forUser is refused when a token caller is current', () => {
    const ctx = new PluginContextImpl('example', new HookBusImpl(), createEmptyContributions());
    ctx.setAiFactory(factory as any);
    ctx.setAiScopes(['core.apk:read']);
    expect(() => runWithCaller(devicesKey, () => ctx.ai.forUser(adminId))).toThrow('Insufficient scope');
    expect(() => runWithCaller({ via: 'session', effectiveScopes: new Set() }, () => ctx.ai.forUser(adminId))).not.toThrow();
  });

  it('a plugin endpoint that calls ctx.ai.forUser answers 403 to a devices-only PAT', async () => {
    const ctx = new PluginContextImpl('example', new HookBusImpl(), createEmptyContributions());
    ctx.setAiFactory(factory as any);
    ctx.setAiScopes(['core.apk:read']);
    registerEndpoint('POST', '/v1/example/summarise', (req, res) => {
      ctx.ai.forUser(req.authUser!.userId);
      res.json({ success: true });
    }, { requires: ['core.devices:read'] });
    const app = appWith((a) => a.use(getApiRouter()));
    expect((await request(app).post('/v1/example/summarise').set('Authorization', bearerKey(['core.devices:read']))).status).toBe(403);
    expect((await request(app).post('/v1/example/summarise').set('Authorization', oauthAdmin())).status).toBe(200);
    expect((await request(app).post('/v1/example/summarise').set('Cookie', sessionCookie).set('X-CSRF-Token', 'csrf')).status).toBe(200);
  });

  it('POST /v1/apps/analysis/:versionId/ai-review refuses a token without core.admin:*', async () => {
    const trigger = vi.fn().mockReturnValue({ started: true });
    registerAnalysisEndpoints(db as any, { triggerAiAgentManual: trigger } as any);
    const app = appWith((a) => a.use(getApiRouter()));
    const refused = await request(app).post('/v1/apps/analysis/1/ai-review').set('Authorization', bearerKey(['core.apk:manage']));
    expect(refused.status).toBe(403);
    expect(trigger).not.toHaveBeenCalled();
    expect((await request(app).post('/v1/apps/analysis/1/ai-review').set('Authorization', oauthAdmin())).status).toBe(200);
    expect((await request(app).post('/v1/apps/analysis/1/ai-review').set('Cookie', sessionCookie).set('X-CSRF-Token', 'csrf')).status).toBe(200);
    expect(trigger).toHaveBeenCalledTimes(2);
  });
});

describe('plugin ctx.routes', () => {
  let app: express.Express;
  let subRouterRan: number;
  let arrayRan: number;

  beforeEach(() => {
    subRouterRan = 0;
    arrayRan = 0;
    app = appWith((a) => {
      const router = express.Router();
      const plugin = guardedRouter(router);
      const sub = express.Router();
      sub.get('/v1/sub-plugin/item', (_req, res) => { subRouterRan++; res.json({ success: true }); });
      plugin.use(sub); // path-less sub-router
      plugin.use([
        (req: any, _res: any, next: any) => { if (req.path === '/v1/array-plugin') arrayRan++; next(); },
        (req: any, res: any, next: any) => (req.path === '/v1/array-plugin' ? res.json({ success: true }) : next()),
      ]);
      (plugin as any).propfind('/v1/dav-plugin', (_req: any, res: any) => { res.json({ success: true }); });
      plugin.search('/v1/search-plugin', (_req, res) => { res.json({ success: true }); });
      a.use(router);
    });
  });

  it('a path-less sub-router is skipped for a devices-only PAT and runs for admin and session', async () => {
    expect((await request(app).get('/v1/sub-plugin/item').set('Authorization', bearerKey(['core.devices:read']))).status).toBe(404);
    expect(subRouterRan).toBe(0);
    expect((await request(app).get('/v1/sub-plugin/item').set('Authorization', oauthAdmin())).status).toBe(200);
    expect((await request(app).get('/v1/sub-plugin/item').set('Cookie', sessionCookie)).status).toBe(200);
    expect(subRouterRan).toBe(2);
  });

  it('use([fn, fn]) wraps each function', async () => {
    expect((await request(app).get('/v1/array-plugin').set('Authorization', bearerKey(['core.devices:read']))).status).toBe(404);
    expect(arrayRan).toBe(0);
    expect((await request(app).get('/v1/array-plugin').set('Cookie', sessionCookie)).status).toBe(200);
    expect(arrayRan).toBe(1);
  });

  it('uncommon verbs are guarded', async () => {
    for (const [verb, p] of [['propfind', '/v1/dav-plugin'], ['search', '/v1/search-plugin']] as const) {
      expect((await (request(app) as any)[verb](p).set('Authorization', bearerKey(['core.devices:read']))).status).toBe(403);
      expect((await (request(app) as any)[verb](p).set('Authorization', oauthAdmin())).status).toBe(200);
      expect((await (request(app) as any)[verb](p).set('Cookie', sessionCookie)).status).toBe(200);
    }
  });
});

describe('plugin ctx.ai.forRequest', () => {
  let factory: AiAgentFactory;
  let ctx: PluginContextImpl;

  beforeEach(() => {
    factory = new AiAgentFactory({
      db, serviceUsers: new ServiceUserManager(db), apiKeys: new ApiKeyManager(db),
      providerFactory: () => ({ kind: 'fake' } as any),
      logger: { startCall: vi.fn().mockReturnValue(1), endCall: vi.fn() } as any,
    });
    ctx = new PluginContextImpl('example', new HookBusImpl(), createEmptyContributions());
    ctx.setAiFactory(factory as any);
    ctx.setAiScopes(['core.apk:read']);
  });

  const req = (via: string, scopes: string[], internal?: boolean) =>
    ({ authUser: { userId: adminId, via, effectiveScopes: new Set(scopes), ...(internal ? { internal } : {}) } });

  it('refuses a devices-only token even when the async caller context is lost', () => {
    const tokenReq = req('apikey', ['core.devices:read']);
    expect(() => runWithCaller(undefined, () => ctx.ai.forRequest(tokenReq))).toThrow(InsufficientScopeError);
    // forUser, by contrast, trusts the (lost) context: that is why endpoint code uses forRequest.
    expect(() => runWithCaller(undefined, () => ctx.ai.forUser(adminId))).not.toThrow();
  });

  it('allows session, admin-token and internal callers, acting for the request user', () => {
    for (const r of [req('session', []), req('oauth', ['core.admin:*']), req('apikey', ['core.devices:read'], true)]) {
      const agent = runWithCaller(undefined, () => ctx.ai.forRequest(r));
      expect(agent.identity).toMatchObject({ identityType: 'plugin-acting-for-user', actorUserId: adminId });
    }
  });

  it('uses the request caller even when a different caller is current', () => {
    expect(() => runWithCaller({ via: 'session' }, () => ctx.ai.forRequest(req('apikey', ['core.devices:read'])))).toThrow('Insufficient scope');
    expect(() => runWithCaller({ via: 'apikey', effectiveScopes: new Set() }, () => ctx.ai.forRequest(req('session', [])))).not.toThrow();
  });

  it('refuses a request with no caller', () => {
    expect(() => ctx.ai.forRequest({})).toThrow('Authentication required');
  });

  it('a plugin endpoint whose handler loses the context still refuses a devices-only PAT', async () => {
    registerEndpoint('POST', '/v1/example/later', async (r, res) => {
      try {
        // Simulates a body parser or queued worker that drops the async context.
        runWithCaller(undefined, () => ctx.ai.forRequest(r as any));
        res.json({ success: true });
      } catch (err) {
        res.status(err instanceof InsufficientScopeError ? 403 : 500).json({ success: false });
      }
    }, { requires: ['core.devices:read'] });
    const app = appWith((a) => a.use(getApiRouter()));
    expect((await request(app).post('/v1/example/later').set('Authorization', bearerKey(['core.devices:read']))).status).toBe(403);
    expect((await request(app).post('/v1/example/later').set('Authorization', oauthAdmin())).status).toBe(200);
    expect((await request(app).post('/v1/example/later').set('Cookie', sessionCookie).set('X-CSRF-Token', 'csrf')).status).toBe(200);
  });
});

describe('plugin ctx.routes param()', () => {
  it('param callbacks are skipped for a devices-only PAT and run for admin and session', async () => {
    let paramRan = 0;
    const app = appWith((a) => {
      const router = express.Router();
      const plugin = guardedRouter(router);
      plugin.param('itemId', (_req, _res, next) => { paramRan++; next(); });
      plugin.get('/v1/param-plugin/:itemId', (_req, res) => { res.json({ success: true }); });
      a.use(router);
    });
    expect((await request(app).get('/v1/param-plugin/1').set('Authorization', bearerKey(['core.devices:read']))).status).toBe(403);
    expect(paramRan).toBe(0);
    expect((await request(app).get('/v1/param-plugin/1').set('Authorization', oauthAdmin())).status).toBe(200);
    expect((await request(app).get('/v1/param-plugin/1').set('Cookie', sessionCookie)).status).toBe(200);
    expect(paramRan).toBe(2);
  });
});

describe('ai:message when the factory refuses', () => {
  it('answers Insufficient scope rather than a provider error', async () => {
    const { registerAiChatEndpoints } = await import('../../websocket/ai-chat-handlers');
    const { getWebsocketHandler } = await import('../../websocket/handlers');
    registerAiChatEndpoints({ aiFactory: { forUser: () => { throw new InsufficientScopeError(); } } } as any);
    const sent: any[] = [];
    const socket = { readyState: 1, send: (d: string) => sent.push(JSON.parse(d)), on: () => {} } as any;
    socket.authUser = { userId: adminId, username: 'admin', via: 'session', effectiveScopes: new Set(['core.admin:*']) };
    await getWebsocketHandler('ai:message')!.handler({ action: 'ai:message', message: 'hi' }, socket);
    expect(sent).toEqual([{ type: 'error', error: 'Insufficient scope', required: ['core.admin:*'], missing: ['core.admin:*'] }]);
  });
});
