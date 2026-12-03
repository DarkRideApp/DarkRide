import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'fs';
import path from 'path';
import * as schema from './schema';
import { applyMigrations } from '../test-utils/create-test-db';
import { ApiKeyManager } from '../auth/api-key-manager';
import { OAuthTokenManager } from '../auth/oauth-token-manager';
import { authenticateBearer } from '../auth/bearer';
import { createAuthMiddleware } from '../auth/middleware';
import { clearEndpoints, handleWebSocketRestApi } from '../api/api-service';
import { registerCredentialsEndpoints } from '../api/credentials';
import { registerProxyEndpoints } from '../api/proxies';
import { resolveToolAccess } from '../services/automation-authors';

const TAG = '0105_secrets_scopes';
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

function migrationSql(): string {
  const file = fs.readdirSync(MIGRATIONS_DIR).find((f) => f.startsWith(TAG));
  if (!file) throw new Error(`${TAG} not found`);
  return fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
}

function runMigration(db: Database.Database): void {
  for (const stmt of migrationSql().split('--> statement-breakpoint')) if (stmt.trim()) db.exec(stmt);
}

const SCOPED_TABLES = [
  'users',
  'api_keys',
  'oauth_access_tokens',
  'oauth_refresh_tokens',
  'oauth_authorization_codes',
  'automation_authors',
] as const;

describe('migration 0105: secrets scopes for existing grants', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    for (const t of SCOPED_TABLES) db.exec(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY AUTOINCREMENT, scopes TEXT NOT NULL)`);
  });

  const insert = (table: string, scopes: string) =>
    Number(db.prepare(`INSERT INTO ${table} (scopes) VALUES (?)`).run(scopes).lastInsertRowid);
  const scopesOf = (table: string, id: number) =>
    (db.prepare(`SELECT scopes FROM ${table} WHERE id = ?`).get(id) as { scopes: string }).scopes;

  it.each(SCOPED_TABLES)('adds core.credentials:secrets to %s rows holding core.credentials:read, and nothing else', (table) => {
    const holder = insert(table, '["core.credentials:read","core.devices:read"]');
    const other = insert(table, '["core.devices:read","core.credentials:write"]');
    runMigration(db);

    expect(JSON.parse(scopesOf(table, holder))).toEqual(['core.credentials:read', 'core.devices:read', 'core.credentials:secrets']);
    expect(scopesOf(table, other)).toBe('["core.devices:read","core.credentials:write"]');
  });

  it.each(SCOPED_TABLES)('adds core.proxies:secrets to %s rows holding core.proxies:manage, not to read-only holders', (table) => {
    const manager = insert(table, '["core.proxies:manage"]');
    const reader = insert(table, '["core.proxies:read"]');
    runMigration(db);

    expect(JSON.parse(scopesOf(table, manager))).toEqual(['core.proxies:manage', 'core.proxies:secrets']);
    expect(scopesOf(table, reader)).toBe('["core.proxies:read"]');
  });

  it('adds both scopes to a row holding both sources', () => {
    const id = insert('api_keys', '["core.credentials:read","core.proxies:manage"]');
    runMigration(db);
    expect(JSON.parse(scopesOf('api_keys', id))).toEqual([
      'core.credentials:read', 'core.proxies:manage', 'core.credentials:secrets', 'core.proxies:secrets',
    ]);
  });

  it('leaves wildcard grants alone, since they already cover the new scopes', () => {
    const admin = insert('users', '["core.admin:*"]');
    const creds = insert('users', '["core.credentials:*"]');
    const proxies = insert('users', '["core.proxies:*"]');
    runMigration(db);
    expect(scopesOf('users', admin)).toBe('["core.admin:*"]');
    expect(scopesOf('users', creds)).toBe('["core.credentials:*"]');
    expect(scopesOf('users', proxies)).toBe('["core.proxies:*"]');
  });

  it('does not match a scope that only contains the source as a substring', () => {
    const id = insert('users', '["core.credentials:readonly","xcore.credentials:read"]');
    runMigration(db);
    expect(scopesOf('users', id)).toBe('["core.credentials:readonly","xcore.credentials:read"]');
  });

  it('is idempotent', () => {
    const id = insert('api_keys', '["core.credentials:read","core.proxies:manage"]');
    runMigration(db);
    const once = scopesOf('api_keys', id);
    runMigration(db);
    expect(scopesOf('api_keys', id)).toBe(once);
  });

  it('skips a row that already holds the new scope', () => {
    const id = insert('users', '["core.credentials:secrets","core.credentials:read"]');
    runMigration(db);
    expect(scopesOf('users', id)).toBe('["core.credentials:secrets","core.credentials:read"]');
  });

  it('leaves malformed and non-array scope values untouched', () => {
    const bad = insert('users', 'not json');
    const text = insert('users', JSON.stringify(JSON.stringify(['core.credentials:read'])));
    const obj = insert('users', '{"core.credentials:read":true}');
    runMigration(db);
    expect(scopesOf('users', bad)).toBe('not json');
    expect(scopesOf('users', text)).toBe(JSON.stringify(JSON.stringify(['core.credentials:read'])));
    expect(scopesOf('users', obj)).toBe('{"core.credentials:read":true}');
  });
});

describe('migration 0105 journal entry', () => {
  it('is journalled as idx 105 with a when greater than every earlier entry', () => {
    const j = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'));
    const entry = j.entries.find((e: any) => e.idx === 105);
    expect(entry?.tag).toBe(TAG);
    expect(entry.breakpoints).toBe(true);
    const earlier = j.entries.filter((e: any) => e.idx < 105).map((e: any) => e.when);
    expect(entry.when).toBeGreaterThan(Math.max(...earlier));
  });
});

/**
 * End to end on the real schema: grants made before the migration go through
 * the real auth paths and routes, so a grant that the migration missed (or a
 * key whose owner was missed, since a key's effective scopes are key ∩ owner)
 * shows up as masked values.
 */
describe('migration 0105 on the full migration chain', () => {
  const PASSWORD = 'pw-0b5e77d1';
  const PROXY_PASSWORD = 'proxy-pw-a3c9';

  let sqlite: Database.Database;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    applyMigrations(sqlite);
    db = drizzle(sqlite, { schema });
    const now = new Date();
    db.insert(schema.credentials).values({ appId: 'com.a', username: 'alice', password: PASSWORD, createdAt: now, updatedAt: now }).run();
    db.insert(schema.proxies).values({ url: 'http://proxy.example.com:8080', username: 'bob', password: PROXY_PASSWORD, createdAt: now }).run();

    clearEndpoints();
    registerCredentialsEndpoints(db as any);
    registerProxyEndpoints(db as any);
  });

  function addUser(username: string, scopes: string[]): number {
    const now = new Date();
    return db.insert(schema.users).values({ username, providerId: 'local', scopes, createdAt: now, updatedAt: now }).returning().get().id;
  }

  function addSession(userId: number): string {
    const id = `sid-${userId}`;
    const now = new Date();
    db.insert(schema.sessions).values({
      id, userId, providerId: 'local', createdAt: now, lastAccessedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000), csrfToken: 'csrf',
    }).run();
    return id;
  }

  /** Authenticate with the real auth middleware, then dispatch to the registered route. */
  const get = async (path: string, auth: { bearer?: string; sid?: string }) => {
    const req: any = {
      path,
      ip: '203.0.113.9',
      headers: auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {},
      cookies: auth.sid ? { darkride_sid: auth.sid } : {},
    };
    let denied: number | undefined;
    const res: any = { status: (code: number) => { denied = code; return res; }, json: () => res };
    createAuthMiddleware(db as any, [])(req, res, () => {});
    if (denied) return { status: denied, body: null };

    const sent: string[] = [];
    await handleWebSocketRestApi('GET', path, undefined, 'r', { send: (m: string) => sent.push(m) } as any, req.authUser);
    return JSON.parse(sent[0]) as { status: number; body: any };
  };

  it('keeps raw credential values for an API key, OAuth token and browser session that held the read scope', async () => {
    const userId = addUser('reader', ['core.credentials:read', 'core.automations:edit']);
    const key = new ApiKeyManager(db as any).create(userId, 'script', ['core.credentials:read'], null).key;
    const oauth = new OAuthTokenManager(db as any).issuePair({ userId, clientId: 'client', scopes: ['core.credentials:read'] }).accessToken;
    const sid = addSession(userId);

    for (const auth of [{ bearer: key }, { bearer: oauth }, { sid }]) {
      const before = await get('/v1/credentials/list', auth);
      expect(before.status).toBe(200);
      expect(JSON.stringify(before.body)).not.toContain(PASSWORD);
    }

    runMigration(sqlite);

    for (const auth of [{ bearer: key }, { bearer: oauth }, { sid }]) {
      const after = await get('/v1/credentials/list', auth);
      expect(after.status).toBe(200);
      expect(after.body.data[0].password).toBe(PASSWORD);
    }
    const bearer = authenticateBearer(db as any, `Bearer ${key}`);
    expect(bearer?.ok && [...bearer.authUser.effectiveScopes].sort()).toEqual(['core.credentials:read', 'core.credentials:secrets']);
  });

  it('keeps raw proxy passwords for a key that held the manage scope', async () => {
    const userId = addUser('operator', ['core.proxies:manage']);
    const key = new ApiKeyManager(db as any).create(userId, 'script', ['core.proxies:manage'], null).key;

    expect(JSON.stringify((await get('/v1/proxy/list', { bearer: key })).body)).not.toContain(PROXY_PASSWORD);
    runMigration(sqlite);
    expect((await get('/v1/proxy/list', { bearer: key })).body.data[0].password).toBe(PROXY_PASSWORD);
  });

  it('gives nothing new to a key that did not hold the read scope, even when its owner did', async () => {
    const userId = addUser('owner', ['core.credentials:read', 'core.devices:read']);
    const key = new ApiKeyManager(db as any).create(userId, 'devices only', ['core.devices:read'], null).key;
    runMigration(sqlite);

    const bearer = authenticateBearer(db as any, `Bearer ${key}`);
    expect(bearer?.ok && [...bearer.authUser.effectiveScopes]).toEqual(['core.devices:read']);
  });

  it('keeps device.getCredentials working for a script whose author held the read scope', () => {
    const userId = addUser('author', ['core.credentials:read', 'core.automations:edit']);
    const now = new Date();
    const automationId = db.insert(schema.automations)
      .values({ name: 'a', code: 'x', passcode: 'p', createdAt: now, updatedAt: now }).returning().get().id;
    db.insert(schema.automationAuthors).values({ automationId, userId, scopes: ['core.credentials:read'], updatedAt: now }).run();

    runMigration(sqlite);

    const access = resolveToolAccess(db as any, automationId);
    expect(access.kind).toBe('scoped');
    if (access.kind !== 'scoped') return;
    expect(access.snapshot.has('core.credentials:secrets')).toBe(true);
    expect(access.current.has('core.credentials:secrets')).toBe(true);
  });
});
