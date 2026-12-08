import type { Request, Response, NextFunction } from 'express';
import { eq } from 'drizzle-orm';
import { sessions, users } from '../db/schema';
import { scopeMatches } from './scope-matcher';
import { authenticateBearer, type AuthUser } from './bearer';
import { runWithCaller } from './request-caller';
import { BRIDGE_TOKEN_HEADER, bridgeTokenMatches } from './bridge-token';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

export type { AuthUser };

// Extend Express Request type
declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

const ANONYMOUS = Symbol.for('darkride.anonymousAllowlisted');

/** Record that the auth middleware let this request through an allow-listed path with no caller. */
function markAnonymous(req: Request): void {
  (req as any)[ANONYMOUS] = true;
}

/**
 * True when the auth middleware passed this request anonymously because its
 * path is allow-listed. A route that names a scope must then refuse it: the
 * allow-list opens a path, never a scope.
 */
export function isAnonymousAllowlisted(req: Request): boolean {
  return (req as any)[ANONYMOUS] === true;
}

export function createAuthMiddleware(
  db: BetterSQLite3Database<any>,
  allowlist: Array<string | RegExp>,
  /**
   * Internal callback paths of the mitmproxy capture addon. A request to one
   * of these skips user auth only when BOTH hold: it arrived on a loopback
   * socket, and it carries the per-process bridge secret in the
   * X-DarkRide-Bridge-Token header (see bridge-token.ts). Loopback alone is
   * not enough: X-Forwarded-For under `trust proxy`, a reverse proxy on the
   * same host, or a forward proxy on the same host all make a remote client
   * look local. Anything else falls through to normal bearer/session auth.
   */
  loopbackOnlyPaths: string[] = [],
  /** The bridge secret to accept. Empty or missing: the bypass never opens. */
  bridgeToken?: string,
) {
  const isLoopback = (ip: string | undefined): boolean =>
    ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

  return function authenticateRequest(req: Request, res: Response, nextHandler: NextFunction): void {
    // Everything after this middleware runs with the resolved caller as the
    // current caller (see request-caller.ts).
    const next = (): void => runWithCaller(req.authUser, () => nextHandler());
    const path = req.path;

    // Capture-addon callbacks: loopback socket AND the bridge secret. The
    // socket address is used, not req.ip, which `trust proxy` takes from
    // X-Forwarded-For.
    for (const p of loopbackOnlyPaths) {
      if (path === p || path.startsWith(p + '/')) {
        if (
          isLoopback(req.socket?.remoteAddress) &&
          bridgeTokenMatches(req.headers[BRIDGE_TOKEN_HEADER], bridgeToken)
        ) { next(); return; }
        break;
      }
    }

    // Determine if this path is on the allowlist.
    // Allowlisted paths don't REQUIRE auth but still TRY to authenticate
    // if credentials are present — so endpoints like /v1/auth/me can return
    // different payloads for authenticated vs unauthenticated visitors.
    let isAllowlisted = false;
    for (const pattern of allowlist) {
      if (typeof pattern === 'string') {
        if (path === pattern || path.startsWith(pattern + '/')) {
          isAllowlisted = true;
          break;
        }
      }
      if (pattern instanceof RegExp && pattern.test(path)) {
        isAllowlisted = true;
        break;
      }
    }

    // Path 1 (API key) and Path 1.5 (OAuth access token) via Authorization header.
    // A bearer header we don't recognise returns null and falls through to the cookie path.
    const bearer = authenticateBearer(db, req.headers.authorization);
    if (bearer) {
      if (!bearer.ok) {
        if (isAllowlisted) { markAnonymous(req); next(); return; }
        res.status(401).json({ success: false, error: bearer.error });
        return;
      }
      req.authUser = bearer.authUser;
      next();
      return;
    }

    // Path 2: Session via cookie
    const sessionId = req.cookies?.darkride_sid;
    if (sessionId) {
      const row = db
        .select({
          sId: sessions.id,
          userId: sessions.userId,
          csrfToken: sessions.csrfToken,
          expiresAt: sessions.expiresAt,
          revokedAt: sessions.revokedAt,
          username: users.username,
          userScopes: users.scopes,
          userEnabled: users.enabled,
        })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(eq(sessions.id, sessionId))
        .get();

      if (row && !row.revokedAt && row.expiresAt > new Date() && row.userEnabled) {
        const scopes = (Array.isArray(row.userScopes) ? row.userScopes : JSON.parse(row.userScopes as any)) as string[];
        req.authUser = {
          userId: row.userId,
          username: row.username,
          via: 'session',
          sessionId: row.sId,
          effectiveScopes: new Set(scopes),
          csrfToken: row.csrfToken,
        };
        next();
        return;
      }
    }

    // No valid auth — reject unless allowlisted
    if (isAllowlisted) {
      markAnonymous(req);
      next();
      return;
    }
    res.status(401).json({ success: false, error: 'Authentication required' });
  };
}

/**
 * Express middleware factory: checks that req.authUser has ALL the required scopes.
 */
export function requireScope(...scopes: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const missing = scopes.filter(s => !scopeMatches(req.authUser!.effectiveScopes, s));
    if (missing.length > 0) {
      res.status(403).json({
        success: false,
        error: 'Insufficient scope',
        required: scopes,
        missing,
      });
      return;
    }
    next();
  };
}

/**
 * CSRF protection. Checks X-CSRF-Token on mutating requests.
 * Skips for API key auth (non-browser).
 */
export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (req.authUser?.via === 'apikey' || req.authUser?.via === 'oauth') { next(); return; }
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) { next(); return; }
  if (!req.authUser) { next(); return; }

  // grpc-web requests (the emulator WebRTC bridge) are inherently CSRF-safe:
  // `application/grpc-web*` is a non-simple content type, so a cross-site
  // attacker cannot send one with the victim's cookies without a CORS
  // preflight — which DarkRide does not grant. No forgeable request can reach
  // here, and the grpc-web client cannot reliably attach our session CSRF
  // header to every framed call. Auth is still enforced (session + scope).
  if (String(req.headers['content-type'] ?? '').includes('application/grpc-web')) { next(); return; }

  const token = req.headers['x-csrf-token'] as string | undefined;
  if (!token || token !== req.authUser.csrfToken) {
    res.status(403).json({ success: false, error: 'Invalid CSRF token' });
    return;
  }
  next();
}
