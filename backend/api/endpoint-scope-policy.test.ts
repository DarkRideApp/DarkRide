/**
 * Guard: every HTTP endpoint and WebSocket action declares `requires`, or is
 * listed in endpoint-scope-policy.ts with a reason. Scans the source of
 * backend/ and plugins/ with the TypeScript compiler, so an endpoint fails
 * here the moment it is written, whether or not any test registers it.
 *
 * Also covers the `session` kind: account endpoints refuse API keys and
 * OAuth tokens over HTTP and REST-over-WebSocket.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { createHash, randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema';
import type { AppDatabase } from '../db/index';
import { applyMigrations } from '../test-utils/create-test-db';
import { createAuthMiddleware } from '../auth/middleware';
import { OAuthTokenManager } from '../auth/oauth-token-manager';
import { clearEndpoints, getApiRouter, handleWebSocketRestApi, registerEndpoint } from './api-service';
import { UNSCOPED_HTTP_ENDPOINTS, UNSCOPED_WS_ACTIONS, isSessionOnlyEndpoint } from './endpoint-scope-policy';

const ROOT = path.resolve(__dirname, '../..');

/** Files that define or forward the registration functions rather than register endpoints. */
const FORWARDERS = new Set(['backend/api/api-service.ts', 'backend/plugins/plugin-context.ts', 'backend/websocket/handlers.ts']);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'testing' || e.name === 'test-utils') continue;
      sourceFiles(p, out);
    } else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) {
      out.push(p);
    }
  }
  return out;
}

interface Registration {
  kind: 'http' | 'ws';
  key: string; // "GET /v1/x" or action id
  where: string;
  scoped: boolean;
}

/** Resolve an identifier to the initializer of a `const` with that name in the same file. */
function resolveConst(sf: ts.SourceFile, name: string): ts.Expression | undefined {
  let found: ts.Expression | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) {
      found = n.initializer;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/** True when `e` is, or names a same-file const holding, a non-empty array literal. */
function isNonEmptyScopeList(sf: ts.SourceFile, e: ts.Expression): boolean {
  let v = unwrap(e);
  if (ts.isIdentifier(v)) {
    const init = resolveConst(sf, v.text);
    if (!init) return false;
    v = unwrap(init);
  }
  return ts.isArrayLiteralExpression(v) && v.elements.length > 0;
}

/** The `requires` expression inside `opts` (an object literal, or a same-file const holding one). */
function requiresExpr(sf: ts.SourceFile, opts: ts.Expression | undefined): ts.Expression | undefined {
  if (!opts) return undefined;
  let e = unwrap(opts);
  if (ts.isIdentifier(e)) {
    const init = resolveConst(sf, e.text);
    if (!init) return undefined;
    e = unwrap(init);
  }
  if (!ts.isObjectLiteralExpression(e)) return undefined;
  for (const p of e.properties) {
    if (!p.name || !ts.isIdentifier(p.name) || p.name.text !== 'requires') continue;
    if (ts.isPropertyAssignment(p)) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p)) return p.name;
  }
  return undefined;
}

/** True when `opts` carries a non-empty `requires` that the scanner can see. */
function declaresRequires(sf: ts.SourceFile, opts: ts.Expression | undefined): boolean {
  const r = requiresExpr(sf, opts);
  return !!r && isNonEmptyScopeList(sf, r);
}

/**
 * A local helper such as `const route = (method, path, requires, h) =>
 * registerEndpoint(method, path, …, { requires })`. Its registrations are its
 * call sites: each must pass a literal method and path and a non-empty scope
 * list (literal, or a same-file const). The helper must not be exported, so
 * every caller is in this file.
 */
function forwarderRegistrations(
  sf: ts.SourceFile, rel: string, call: ts.CallExpression,
): { regs: Registration[]; problems: string[] } {
  const where = `${rel}:${sf.getLineAndCharacterOfPosition(call.getStart()).line + 1}`;
  const fail = (why: string) => ({ regs: [], problems: [`${where}: ${why}`] });
  let fnNode: ts.Node | undefined = call.parent;
  while (fnNode && !ts.isArrowFunction(fnNode) && !ts.isFunctionExpression(fnNode) && !ts.isFunctionDeclaration(fnNode)) {
    fnNode = fnNode.parent;
  }
  if (!fnNode) return fail('registerEndpoint needs a literal method and path');
  const fn = fnNode as ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
  let name: string | undefined;
  let exported = false;
  if (ts.isFunctionDeclaration(fn) && fn.name) {
    name = fn.name.text;
    exported = !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  } else if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    name = fn.parent.name.text;
    const stmt = fn.parent.parent?.parent;
    exported = !!stmt && ts.isVariableStatement(stmt) && !!stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  }
  if (!name || exported) return fail('a registerEndpoint forwarder must be a named, non-exported local helper');
  const paramIndex = (e: ts.Expression | undefined) => {
    if (!e) return -1;
    const u = unwrap(e);
    return ts.isIdentifier(u) ? fn.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === u.text) : -1;
  };
  const [m, p, , opts] = call.arguments;
  const mi = paramIndex(m);
  const pi = paramIndex(p);
  const ri = paramIndex(requiresExpr(sf, opts));
  if (mi < 0 || pi < 0 || ri < 0) return fail('a registerEndpoint forwarder must take method, path and requires as parameters');

  const regs: Registration[] = [];
  const problems: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) {
      const at = `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
      const cm = n.arguments[mi];
      const cp = n.arguments[pi];
      const cr = n.arguments[ri];
      if (!cm || !cp || !ts.isStringLiteralLike(cm) || !ts.isStringLiteralLike(cp)) {
        problems.push(`${at}: ${name}() needs a literal method and path`);
      } else if (!cr || !isNonEmptyScopeList(sf, cr)) {
        problems.push(`${at}: ${name}() needs a non-empty scope list (literal or a const in this file)`);
      } else {
        regs.push({ kind: 'http', key: `${cm.text} ${cp.text}`, where: at, scoped: true });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { regs, problems };
}

function collectRegistrations(): { regs: Registration[]; problems: string[] } {
  const regs: Registration[] = [];
  const problems: string[] = [];
  const files = [...sourceFiles(path.join(ROOT, 'backend')), ...sourceFiles(path.join(ROOT, 'plugins'))];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('registerEndpoint') && !text.includes('registerWebsocketEndpoint')) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        const fn = n.expression.text;
        const where = `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
        if (fn === 'registerEndpoint' && !FORWARDERS.has(rel)) {
          const [m, p, , opts] = n.arguments;
          if (!m || !p || !ts.isStringLiteralLike(m) || !ts.isStringLiteralLike(p)) {
            const fwd = forwarderRegistrations(sf, rel, n);
            regs.push(...fwd.regs);
            problems.push(...fwd.problems);
          } else {
            regs.push({ kind: 'http', key: `${m.text} ${p.text}`, where, scoped: declaresRequires(sf, opts) });
          }
        } else if (fn === 'registerWebsocketEndpoint' && !FORWARDERS.has(rel)) {
          const [id, , opts] = n.arguments;
          if (!id || !ts.isStringLiteralLike(id)) {
            problems.push(`${where}: registerWebsocketEndpoint needs a literal action id so its scope can be checked`);
          } else {
            regs.push({ kind: 'ws', key: id.text, where, scoped: declaresRequires(sf, opts) });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { regs, problems };
}

describe('endpoint scope guard', () => {
  const { regs, problems } = collectRegistrations();

  it('finds the registrations (sanity check on the scanner)', () => {
    expect(regs.filter((r) => r.kind === 'http').length).toBeGreaterThan(200);
    expect(regs.filter((r) => r.kind === 'ws').length).toBeGreaterThan(30);
    expect(regs.find((r) => r.key === 'GET /v1/device/list')?.scoped).toBe(true);
    expect(regs.find((r) => r.key === 'GET /v1/tools/status')?.scoped).toBe(true); // opts via a const
    expect(regs.find((r) => r.key === 'GET /v1/auth/me')?.scoped).toBe(false);
    // Reached through a local forwarder; each call site is checked.
    expect(regs.find((r) => r.key === 'GET /v1/adb-proxy/status')?.scoped).toBe(true);
  });

  it('every registration call has a literal method/path or action id', () => {
    expect(problems).toEqual([]);
  });

  it('every HTTP endpoint declares requires or is on the unscoped list', () => {
    const offenders = regs
      .filter((r) => r.kind === 'http' && !r.scoped && !UNSCOPED_HTTP_ENDPOINTS.has(r.key))
      .map((r) => `${r.where} ${r.key}`);
    expect(offenders).toEqual([]);
  });

  it('every WebSocket action declares requires or is on the unscoped list', () => {
    const offenders = regs
      .filter((r) => r.kind === 'ws' && !r.scoped && !UNSCOPED_WS_ACTIONS.has(r.key))
      .map((r) => `${r.where} ${r.key}`);
    expect(offenders).toEqual([]);
  });

  it('every unscoped-list entry matches an unscoped registration (no stale or redundant entries)', () => {
    const unscopedHttp = new Set(regs.filter((r) => r.kind === 'http' && !r.scoped).map((r) => r.key));
    const unscopedWs = new Set(regs.filter((r) => r.kind === 'ws' && !r.scoped).map((r) => r.key));
    expect([...UNSCOPED_HTTP_ENDPOINTS.keys()].filter((k) => !unscopedHttp.has(k))).toEqual([]);
    expect([...UNSCOPED_WS_ACTIONS.keys()].filter((k) => !unscopedWs.has(k))).toEqual([]);
  });

  it('every unscoped entry gives a reason', () => {
    for (const [k, v] of [...UNSCOPED_HTTP_ENDPOINTS, ...UNSCOPED_WS_ACTIONS]) {
      expect(v.reason.length, k).toBeGreaterThan(0);
    }
  });
});

describe('session-only account endpoints', () => {
  let db: AppDatabase;
  let app: express.Express;
  let userId: number;
  let sessionCookie: string;

  function bearerFor(scopes: string[]): string {
    const plain = 'darkride_pat_' + randomBytes(20).toString('hex');
    db.insert(schema.apiKeys).values({
      userId,
      name: 'k',
      keyHash: createHash('sha256').update(plain).digest('hex'),
      keyPrefix: plain.substring(13, 21),
      scopes: JSON.stringify(scopes) as any,
      createdAt: new Date(),
    }).run();
    return `Bearer ${plain}`;
  }

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = OFF');
    applyMigrations(sqlite);
    db = drizzle(sqlite, { schema });
    const now = new Date();
    userId = Number(db.insert(schema.users).values({
      username: 'admin', providerId: 'core.local', scopes: JSON.stringify(['core.admin:*']) as any,
      enabled: true, createdAt: now, updatedAt: now,
    }).run().lastInsertRowid);
    const sid = randomBytes(32).toString('hex');
    db.insert(schema.sessions).values({
      id: sid, userId, providerId: 'core.local', createdAt: now, lastAccessedAt: now,
      expiresAt: new Date(Date.now() + 86_400_000), csrfToken: 'csrf',
    }).run();
    sessionCookie = `darkride_sid=${sid}`;

    clearEndpoints();
    registerEndpoint('GET', '/v1/profile/api-keys', (_req, res) => { res.json({ success: true, data: [] }); });
    registerEndpoint('GET', '/v1/scoped-thing', (_req, res) => { res.json({ success: true }); }, { requires: ['core.traffic:read'] });
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(createAuthMiddleware(db, []));
    app.use(getApiRouter());
  });

  it('the profile, API-key and OAuth-grant endpoints are session-only', () => {
    expect(isSessionOnlyEndpoint('POST', '/v1/profile/api-keys')).toBe(true);
    expect(isSessionOnlyEndpoint('DELETE', '/v1/profile/oauth-grants/:clientId')).toBe(true);
    expect(isSessionOnlyEndpoint('GET', '/v1/auth/me')).toBe(false);
    expect(isSessionOnlyEndpoint('GET', '/v1/device/list')).toBe(false);
  });

  it('a browser session reaches an account endpoint', async () => {
    const res = await request(app).get('/v1/profile/api-keys').set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
  });

  it('an API key is refused on an account endpoint over HTTP, even with full scopes', async () => {
    const res = await request(app).get('/v1/profile/api-keys').set('Authorization', bearerFor(['core.users:admin']));
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, error: 'Insufficient scope' });
  });

  it('an OAuth token is refused on an account endpoint', async () => {
    const { accessToken } = new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId, scopes: ['mcp'] });
    const res = await request(app).get('/v1/profile/api-keys').set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(403);
  });

  it('an API key is refused on an account endpoint over REST-over-WebSocket', async () => {
    const sent: any[] = [];
    const socket = { send: (d: string) => sent.push(JSON.parse(d)) } as any;
    await handleWebSocketRestApi('GET', '/v1/profile/api-keys', {}, 'r1', socket, {
      userId, username: 'admin', via: 'apikey', apiKeyId: 1, effectiveScopes: new Set(['core.admin:*']),
    });
    expect(sent).toEqual([{ type: 'restapi', id: 'r1', status: 403, body: { success: false, error: 'Insufficient scope' } }]);
    sent.length = 0;
    await handleWebSocketRestApi('GET', '/v1/profile/api-keys', {}, 'r2', socket, {
      userId, username: 'admin', via: 'session', effectiveScopes: new Set(['core.admin:*']),
    });
    expect(sent[0].status).toBe(200);
  });

  it('a scoped endpoint refuses a key without the scope and admits an admin OAuth token', async () => {
    expect((await request(app).get('/v1/scoped-thing').set('Authorization', bearerFor(['core.devices:read']))).status).toBe(403);
    expect((await request(app).get('/v1/scoped-thing').set('Authorization', bearerFor(['core.traffic:read']))).status).toBe(200);
    const { accessToken } = new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId, scopes: ['mcp'] });
    expect((await request(app).get('/v1/scoped-thing').set('Authorization', `Bearer ${accessToken}`)).status).toBe(200);
  });
});
