/**
 * Every HTTP endpoint (`registerEndpoint`) and WebSocket action
 * (`registerWebsocketEndpoint`) declares the scopes it needs in `requires`.
 * The few that deliberately declare none are listed here, each with its
 * reason. `endpoint-scope-policy.test.ts` fails when an endpoint has neither
 * `requires` nor an entry here, and when an entry here no longer matches a
 * registration.
 *
 * Kinds:
 *   - `public`         reachable without signing in (the auth middleware
 *                      allow-list); the endpoint does its own checks.
 *   - `authenticated`  any signed-in caller; returns only harmless metadata,
 *                      or enforces scopes itself per request.
 *   - `session`        the caller's own account (profile, sessions, API
 *                      keys, OAuth grants). Browser sessions only: API keys
 *                      and OAuth tokens are refused with 403.
 */
export type UnscopedKind = 'public' | 'authenticated' | 'session';

export interface UnscopedEntry {
  kind: UnscopedKind;
  reason: string;
}

/** Keyed by `"<METHOD> <registered path>"`, e.g. `"GET /v1/auth/me"`. */
export const UNSCOPED_HTTP_ENDPOINTS: ReadonlyMap<string, UnscopedEntry> = new Map<string, UnscopedEntry>([
  // Sign-in and bootstrap
  ['GET /v1/auth/providers', { kind: 'public', reason: 'login page lists sign-in providers' }],
  ['GET /v1/auth/scopes', { kind: 'public', reason: 'scope catalogue (names and labels only)' }],
  ['GET /v1/auth/me', { kind: 'public', reason: 'reports who the caller is, or that setup is required' }],
  ['POST /v1/auth/login', { kind: 'public', reason: 'sign-in' }],
  ['POST /v1/auth/setup', { kind: 'public', reason: 'first-admin setup, guarded by the bootstrap check' }],
  ['POST /v1/auth/logout', { kind: 'public', reason: 'ends the caller\'s own session' }],
  ['POST /v1/auth/claim', { kind: 'public', reason: 'claim flow, guarded by a one-time claim token' }],
  ['GET /v1/automation/run/:id/:passcode', { kind: 'public', reason: 'webhook trigger authenticated by its passcode' }],
  ['POST /v1/automation/run/:id/:passcode', { kind: 'public', reason: 'webhook trigger authenticated by its passcode' }],

  // UI metadata any signed-in user needs
  ['GET /v1/system/status', { kind: 'authenticated', reason: 'restart-required flag only' }],
  ['GET /v1/changelog', { kind: 'authenticated', reason: 'release notes' }],
  ['GET /v1/plugins/list', { kind: 'authenticated', reason: 'plugin names and versions only' }],
  ['GET /v1/plugins/registry', { kind: 'authenticated', reason: 'plugin UI contributions the frontend renders' }],
  ['GET /v1/tools', { kind: 'authenticated', reason: 'lists only the tools the caller\'s scopes allow' }],
  ['POST /v1/tools/:name', { kind: 'authenticated', reason: 'checks the named tool\'s scope against the caller' }],

  // The caller's own account
  ['GET /v1/profile', { kind: 'session', reason: 'own profile' }],
  ['PATCH /v1/profile', { kind: 'session', reason: 'own profile' }],
  ['POST /v1/profile/password', { kind: 'session', reason: 'own password' }],
  ['GET /v1/profile/sessions', { kind: 'session', reason: 'own sessions' }],
  ['DELETE /v1/profile/sessions/:id', { kind: 'session', reason: 'own sessions' }],
  ['GET /v1/profile/api-keys', { kind: 'session', reason: 'own API keys' }],
  ['POST /v1/profile/api-keys', { kind: 'session', reason: 'own API keys' }],
  ['DELETE /v1/profile/api-keys/:id', { kind: 'session', reason: 'own API keys' }],
  ['GET /v1/profile/oauth-grants', { kind: 'session', reason: 'own OAuth grants' }],
  ['DELETE /v1/profile/oauth-grants/:clientId', { kind: 'session', reason: 'own OAuth grants' }],
]);

/** Keyed by action id. */
export const UNSCOPED_WS_ACTIONS: ReadonlyMap<string, UnscopedEntry> = new Map<string, UnscopedEntry>([
  ['__ws:subscribe', { kind: 'authenticated', reason: 'checks each channel\'s own `requires`' }],
  ['__ws:unsubscribe', { kind: 'authenticated', reason: 'only removes the caller\'s own subscriptions' }],
  ['livelog/unsubscribe', { kind: 'authenticated', reason: 'only removes the caller\'s own subscription' }],
]);

/** True when `method path` (as registered) is limited to browser sessions. */
export function isSessionOnlyEndpoint(method: string, registeredPath: string): boolean {
  return UNSCOPED_HTTP_ENDPOINTS.get(`${method.toUpperCase()} ${registeredPath}`)?.kind === 'session';
}

/** True for a caller authenticated by API key or OAuth token. */
export function isBearerCaller(authUser: { via?: string } | undefined): boolean {
  return authUser?.via === 'apikey' || authUser?.via === 'oauth';
}
