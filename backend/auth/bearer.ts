/**
 * Bearer-token authentication shared by the HTTP auth middleware and the
 * `/ws` upgrade (plus its periodic re-validation).
 *
 * Two token kinds are handled, selected by prefix:
 *   - `darkride_pat_…`  personal API key: effective scopes = key ∩ user
 *   - `oauth_at_…`      OAuth access token: `mcp` expands to the user's full
 *                       scope set, anything else is intersected with it
 *
 * Any other Authorization header returns `null` ("not ours"), so callers can
 * fall through to their next auth path.
 */
import { createHash } from 'crypto';
import { eq, and, isNull } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { users, apiKeys } from '../db/schema';
import { oauthAccessTokens } from '../db/oauth-schema';
import { scopeMatches } from './scope-matcher';
import { OAuthTokenManager } from './oauth-token-manager';
import type { AppDatabase } from '../db/index';

export interface AuthUser {
  userId: number;
  username: string;
  via: 'session' | 'apikey' | 'oauth';
  sessionId?: string;
  apiKeyId?: number;
  oauthTokenId?: number;
  effectiveScopes: Set<string>;
  csrfToken?: string;
}

export type BearerResult =
  | { ok: true; authUser: AuthUser }
  | { ok: false; error: 'Invalid API key' | 'API key expired' | 'API key owner is disabled' | 'Authentication required' };

/**
 * Broadcast types a bearer-authenticated `/ws` socket receives without
 * subscribing. Everything else broadcast to all clients (traffic, logs,
 * automation output, …) is withheld from bearer sockets; filtered channels
 * reach them only after a scope-checked `__ws:subscribe`.
 */
export const BEARER_BROADCAST_ALLOW: ReadonlySet<string> = new Set([
  'startup-progress',
  'device-stream-started',
  'device-stream-stopped',
  'device-input-state',
  'video-reset',
  'video-config-change',
  'time-sync',
  'error',
  'device-status',
  'busy-timeout-warning',
  'system:restarting',
]);

const LAST_USED_THROTTLE_MS = 60_000;

function parseScopes(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : JSON.parse(raw as string)) as string[];
}

/**
 * Authenticate an `Authorization` header value.
 *
 * Returns `null` when the header is absent or not a bearer token this server
 * issues. Otherwise returns the outcome; a success also performs the
 * throttled (once per 60 s) `lastUsedAt` write.
 */
export function authenticateBearer(
  db: AppDatabase | BetterSQLite3Database<any>,
  authorizationHeader: string | undefined,
): BearerResult | null {
  if (!authorizationHeader) return null;

  if (authorizationHeader.startsWith('Bearer darkride_pat_')) {
    const keyPlain = authorizationHeader.substring(7); // strip 'Bearer '
    const keyHash = createHash('sha256').update(keyPlain).digest('hex');

    const key = db.select().from(apiKeys)
      .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
      .get();
    if (!key) return { ok: false, error: 'Invalid API key' };
    if (key.expiresAt && key.expiresAt < new Date()) return { ok: false, error: 'API key expired' };

    const user = db.select().from(users).where(eq(users.id, key.userId)).get();
    if (!user || !user.enabled) return { ok: false, error: 'API key owner is disabled' };

    // Intersection invariant: effective = key.scopes ∩ user.scopes
    const userScopes = new Set(parseScopes(user.scopes));
    const effective = new Set(parseScopes(key.scopes).filter((ks) => scopeMatches(userScopes, ks)));

    if (!key.lastUsedAt || Date.now() - new Date(key.lastUsedAt).getTime() > LAST_USED_THROTTLE_MS) {
      db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id)).run();
    }

    return {
      ok: true,
      authUser: {
        userId: user.id,
        username: user.username,
        via: 'apikey',
        apiKeyId: key.id,
        effectiveScopes: effective,
      },
    };
  }

  if (authorizationHeader.startsWith('Bearer oauth_at_')) {
    const tokenPlain = authorizationHeader.substring(7); // strip 'Bearer '
    const tokenRow = new OAuthTokenManager(db as any).findAccessTokenByPlaintext(tokenPlain);
    if (!tokenRow) return { ok: false, error: 'Authentication required' };

    const user = db.select().from(users).where(eq(users.id, tokenRow.userId)).get();
    if (!user || !user.enabled) return { ok: false, error: 'Authentication required' };

    const userScopes = new Set(parseScopes(user.scopes));
    const tokenScopes: string[] = JSON.parse(tokenRow.scopes || '[]');
    // `mcp` scope grants the user's full scope set; future scope-specific logic can refine
    const effective = tokenScopes.includes('mcp')
      ? userScopes
      : new Set(tokenScopes.filter((s) => userScopes.has(s)));

    if (!tokenRow.lastUsedAt || Date.now() - tokenRow.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
      db.update(oauthAccessTokens).set({ lastUsedAt: new Date() })
        .where(eq(oauthAccessTokens.id, tokenRow.id)).run();
    }

    return {
      ok: true,
      authUser: {
        userId: user.id,
        username: user.username,
        effectiveScopes: effective,
        via: 'oauth',
        oauthTokenId: tokenRow.id,
      },
    };
  }

  return null;
}
