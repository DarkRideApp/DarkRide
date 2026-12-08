import type { Express } from 'express';
import cookieParser from 'cookie-parser';
import { createAuthMiddleware, csrfProtection } from './middleware';
import { BRIDGE_CALLBACK_PATHS, getBridgeToken } from './bridge-token';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

/**
 * Install auth middleware on the Express app.
 * Called from index.ts after DB is initialized.
 */
export function initAuth(app: Express, db: BetterSQLite3Database<any>): void {
  // Cookie parser must come before auth middleware
  app.use(cookieParser());

  const authMiddleware = createAuthMiddleware(db, [
    '/v1/auth',              // all auth endpoints (login, logout, me, providers, setup, claim)
    // Only the passcode trigger is public; POST /v1/automation/run/:id needs a sign-in.
    /^\/v1\/automation\/run\/[^/]+\/[^/]+\/?$/,
    '/health',
    '/favicon.ico',
    '/favicon.svg',
    /^\/ui(\/|$)/,           // React SPA static files
    /^\/assets\//,           // built assets
    /^\/screenshots\//,      // screenshot images
    /^\/oauth(\/|$)/,        // OAuth endpoints (public — handled by OAuth layer)
    /^\/\.well-known\/oauth-/, // OAuth discovery endpoints
    '/mcp',                  // MCP endpoint — handler enforces auth + emits WWW-Authenticate
  ],
  // Internal callbacks from the mitmproxy capture addon. Accepted without a
  // user only over loopback AND with the per-process bridge secret.
  [...BRIDGE_CALLBACK_PATHS], getBridgeToken());

  app.use(authMiddleware);
  app.use(csrfProtection);
}
