import { describe, it, expect, beforeEach } from 'vitest';
import { createHash, randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import { oauthAccessTokens } from '../db/oauth-schema';
import { applyMigrations } from '../test-utils/create-test-db';
import { OAuthTokenManager } from './oauth-token-manager';
import { authenticateBearer, BEARER_BROADCAST_ALLOW } from './bearer';
import type { AppDatabase } from '../db/index';

function createDb(): AppDatabase {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = OFF');
  applyMigrations(sqlite);
  return drizzle(sqlite, { schema });
}

describe('authenticateBearer', () => {
  let db: AppDatabase;
  let userId: number;

  function insertUser(scopes: string[], enabled = true): number {
    const now = new Date();
    const r = db.insert(schema.users).values({
      username: `user-${randomBytes(4).toString('hex')}`,
      providerId: 'core.local',
      scopes: JSON.stringify(scopes) as any,
      enabled,
      createdAt: now,
      updatedAt: now,
    }).run();
    return Number(r.lastInsertRowid);
  }

  function insertKey(
    owner: number,
    scopes: string[],
    extra: Partial<typeof schema.apiKeys.$inferInsert> = {},
  ): { plain: string; id: number } {
    const plain = 'darkride_pat_' + randomBytes(20).toString('hex');
    const r = db.insert(schema.apiKeys).values({
      userId: owner,
      name: 'k',
      keyHash: createHash('sha256').update(plain).digest('hex'),
      keyPrefix: plain.substring(13, 21),
      scopes: JSON.stringify(scopes) as any,
      createdAt: new Date(),
      ...extra,
    }).run();
    return { plain, id: Number(r.lastInsertRowid) };
  }

  beforeEach(() => {
    db = createDb();
    userId = insertUser(['core.devices:read', 'core.devices:manage', 'core.traffic:read']);
  });

  it('valid PAT: scopes are key ∩ user, via apikey, apiKeyId set', () => {
    // core.logs:read is on the key but not held by the user, so it is dropped.
    const { plain, id } = insertKey(userId, ['core.devices:read', 'core.logs:read']);
    const r = authenticateBearer(db, `Bearer ${plain}`);
    expect(r).not.toBeNull();
    expect(r!.ok).toBe(true);
    if (!r!.ok) return;
    expect(r!.authUser.via).toBe('apikey');
    expect(r!.authUser.apiKeyId).toBe(id);
    expect(r!.authUser.userId).toBe(userId);
    expect([...r!.authUser.effectiveScopes]).toEqual(['core.devices:read']);
    expect(r!.authUser.oauthTokenId).toBeUndefined();
  });

  it('revoked PAT → Invalid API key', () => {
    const { plain } = insertKey(userId, ['core.devices:read'], { revokedAt: new Date() });
    expect(authenticateBearer(db, `Bearer ${plain}`)).toEqual({ ok: false, error: 'Invalid API key' });
  });

  it('unknown PAT → Invalid API key', () => {
    expect(authenticateBearer(db, 'Bearer darkride_pat_' + 'ab'.repeat(20)))
      .toEqual({ ok: false, error: 'Invalid API key' });
  });

  it('expired PAT → API key expired', () => {
    const { plain } = insertKey(userId, ['core.devices:read'], { expiresAt: new Date(Date.now() - 60_000) });
    expect(authenticateBearer(db, `Bearer ${plain}`)).toEqual({ ok: false, error: 'API key expired' });
  });

  it('disabled owner → API key owner is disabled', () => {
    const disabled = insertUser(['core.devices:read'], false);
    const { plain } = insertKey(disabled, ['core.devices:read']);
    expect(authenticateBearer(db, `Bearer ${plain}`)).toEqual({ ok: false, error: 'API key owner is disabled' });
  });

  it('valid OAuth token: via oauth, oauthTokenId set, scopes intersected with the user', () => {
    const { accessToken } = new OAuthTokenManager(db as any).issuePair({
      clientId: 'client-1', userId, scopes: ['core.devices:read', 'core.host:shell'],
    });
    const row = db.select().from(oauthAccessTokens).get()!;
    const r = authenticateBearer(db, `Bearer ${accessToken}`);
    expect(r && r.ok).toBe(true);
    if (!r || !r.ok) return;
    expect(r.authUser.via).toBe('oauth');
    expect(r.authUser.oauthTokenId).toBe(row.id);
    expect(r.authUser.apiKeyId).toBeUndefined();
    expect([...r.authUser.effectiveScopes]).toEqual(['core.devices:read']);
  });

  it('OAuth `mcp` scope expands to the user\'s full scope set', () => {
    const { accessToken } = new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId, scopes: ['mcp'] });
    const r = authenticateBearer(db, `Bearer ${accessToken}`);
    expect(r && r.ok).toBe(true);
    if (!r || !r.ok) return;
    expect([...r.authUser.effectiveScopes].sort())
      .toEqual(['core.devices:manage', 'core.devices:read', 'core.traffic:read']);
  });

  it('revoked OAuth token → Authentication required', () => {
    const { accessToken } = new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId, scopes: ['mcp'] });
    db.update(oauthAccessTokens).set({ revokedAt: new Date() }).run();
    expect(authenticateBearer(db, `Bearer ${accessToken}`)).toEqual({ ok: false, error: 'Authentication required' });
  });

  it('OAuth token of a disabled user → Authentication required', () => {
    const disabled = insertUser(['core.devices:read'], false);
    const { accessToken } = new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId: disabled, scopes: ['mcp'] });
    expect(authenticateBearer(db, `Bearer ${accessToken}`)).toEqual({ ok: false, error: 'Authentication required' });
  });

  it('headers it does not handle → null', () => {
    expect(authenticateBearer(db, undefined)).toBeNull();
    expect(authenticateBearer(db, '')).toBeNull();
    expect(authenticateBearer(db, 'Bearer foo')).toBeNull();
    expect(authenticateBearer(db, 'Basic dXNlcjpwYXNz')).toBeNull();
    expect(authenticateBearer(db, 'bearer darkride_pat_abc')).toBeNull();
  });

  it('PAT lastUsedAt is written on first use and at most once per 60 s', () => {
    const recentMs = Math.floor((Date.now() - 5_000) / 1000) * 1000;
    const { plain, id } = insertKey(userId, ['core.devices:read'], { lastUsedAt: new Date(recentMs) });
    authenticateBearer(db, `Bearer ${plain}`);
    authenticateBearer(db, `Bearer ${plain}`);
    const row = () => db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id)).get()!;
    expect(row().lastUsedAt!.getTime()).toBe(recentMs);

    const oldMs = Math.floor((Date.now() - 61_000) / 1000) * 1000;
    db.update(schema.apiKeys).set({ lastUsedAt: new Date(oldMs) }).where(eq(schema.apiKeys.id, id)).run();
    authenticateBearer(db, `Bearer ${plain}`);
    expect(row().lastUsedAt!.getTime()).toBeGreaterThan(oldMs + 50_000);

    const { plain: fresh, id: freshId } = insertKey(userId, ['core.devices:read']);
    authenticateBearer(db, `Bearer ${fresh}`);
    expect(db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, freshId)).get()!.lastUsedAt).not.toBeNull();
  });

  it('OAuth lastUsedAt is throttled to once per 60 s', () => {
    const { accessToken } = new OAuthTokenManager(db as any).issuePair({ clientId: 'c', userId, scopes: ['mcp'] });
    const recentMs = Math.floor((Date.now() - 5_000) / 1000) * 1000;
    db.update(oauthAccessTokens).set({ lastUsedAt: new Date(recentMs) }).run();
    authenticateBearer(db, `Bearer ${accessToken}`);
    expect(db.select().from(oauthAccessTokens).get()!.lastUsedAt!.getTime()).toBe(recentMs);
  });
});

describe('BEARER_BROADCAST_ALLOW', () => {
  it('holds exactly the device-facing broadcast types', () => {
    expect([...BEARER_BROADCAST_ALLOW].sort()).toEqual([
      'busy-timeout-warning',
      'device-input-state',
      'device-status',
      'device-stream-started',
      'device-stream-stopped',
      'error',
      'startup-progress',
      'system:restarting',
      'time-sync',
      'video-config-change',
      'video-reset',
    ]);
  });
});
