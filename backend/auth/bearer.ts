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
  /** Set for keys the server mints for its own AI runs (`api_keys.internal`); users cannot create these. */
  internal?: boolean;
}

/** The universal scope. */
export const ADMIN_SCOPE = 'core.admin:*';

/**
 * Stored in an automation author's scope snapshot when the code was saved by
 * an API key or OAuth token that may not reach targets declaring no scope.
 * It contains no `:`, so it never covers a scope. Reserved: it can never be
 * granted to a user or a key.
 */
export const RESTRICTED_AUTHOR_MARKER = '@restricted-token-author';

/** True when a scope list names the reserved marker. */
export function includesReservedScope(scopes: unknown): boolean {
  return Array.isArray(scopes) && scopes.includes(RESTRICTED_AUTHOR_MARKER);
}

/** A caller authenticated by API key or OAuth token rather than a browser session. */
export function isBearerVia(via: string | undefined): boolean {
  return via === 'apikey' || via === 'oauth';
}

/**
 * May this caller reach a target (endpoint, action, channel, broadcast, tool
 * or route) that declares no scope?
 *
 * Browser sessions and server-minted internal keys may. An API key or OAuth
 * token may only when its effective scopes include `core.admin:*`. A caller
 * with no identity is left to the auth middleware, which already decided.
 */
export function mayReachUnscoped(
  caller: { via?: string; effectiveScopes?: Set<string>; internal?: boolean } | undefined,
): boolean {
  if (!caller || !isBearerVia(caller.via)) return true;
  if (caller.internal) return true;
  return !!caller.effectiveScopes && scopeMatches(caller.effectiveScopes, ADMIN_SCOPE);
}

/**
 * The `/ws` error a restricted token gets for something that declares no
 * scope (or starts an AI run), in the same shape as other scope denials.
 */
export const UNSCOPED_DENIED_REPLY = Object.freeze({
  type: 'error',
  error: 'Insufficient scope',
  required: [ADMIN_SCOPE],
  missing: [ADMIN_SCOPE],
});

export type BearerResult =
  | { ok: true; authUser: AuthUser }
  | { ok: false; error: 'Invalid API key' | 'API key expired' | 'API key owner is disabled' | 'Authentication required' };

/**
 * Unfiltered broadcast types a restricted token socket (see
 * `mayReachUnscoped`) receives without subscribing, each with the scope it
 * needs (`null`: none). Everything else broadcast to all clients (traffic,
 * logs, automation output, …) is withheld; filtered channels reach it only
 * after a scope-checked `__ws:subscribe`. Stream messages (started, stopped,
 * input state, video resets, time-sync) are sent to a stream's own viewers,
 * not broadcast, so they need no entry here.
 */
export const BEARER_BROADCAST_ALLOW: ReadonlyMap<string, string | null> = new Map<string, string | null>([
  ['startup-progress', null],
  ['system:restarting', null],
  ['device-status', 'core.devices:read'],
  ['busy-timeout-warning', 'core.devices:read'],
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
        ...(key.internal ? { internal: true } : {}),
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
