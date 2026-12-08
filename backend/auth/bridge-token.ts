import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Shared secret between the backend and the mitmproxy capture addon
 * (python/mitmproxy_bridge.py).
 *
 * The addon posts captured traffic, intercept hooks and held flows back to a
 * handful of internal routes. A loopback source address alone is not proof
 * that the caller is the addon: `trust proxy` lets X-Forwarded-For set
 * `req.ip`, a reverse proxy on the same host makes every client loopback, and
 * a forward proxy on the same host (the capture proxy itself) relays anyone's
 * request from 127.0.0.1. So the backend makes a random secret once per
 * process, hands it to every capture mitmdump it starts through the child's
 * environment (never argv, which `ps` shows), and the addon sends it back in
 * a header on each callback.
 *
 * The secret lives only in this process's memory. It is never logged, never
 * written to disk or the database, and never put into `process.env`, so other
 * child processes (shells, plugins, AI CLIs) do not inherit it. A backend
 * restart makes a new one; capture proxies started by the old process stop
 * being accepted.
 */

/** Environment variable that carries the secret into a mitmdump child. */
export const BRIDGE_TOKEN_ENV = 'DARKRIDE_BRIDGE_TOKEN';

/** Request header the addon sends the secret in. Express lower-cases names. */
export const BRIDGE_TOKEN_HEADER = 'x-darkride-bridge-token';

/**
 * The addon's callback routes. A request to one of these (or below it) skips
 * user auth only over loopback with the bridge secret; anything else, test
 * harnesses included, needs a normal session (plus CSRF) or bearer token.
 */
export const BRIDGE_CALLBACK_PATHS: readonly string[] = [
  '/v1/traffic/ingest',
  '/v1/traffic/intercept',
  '/v1/traffic/request-started',
  '/v1/traffic/ws-start',
  '/v1/traffic/ws-message',
  '/v1/traffic/ws-end',
  '/v1/intercept/hold',    // interactive-intercept long-poll from the addon
];

let token: string | null = null;

/** This process's bridge secret: 32 random bytes as hex, made on first use. */
export function getBridgeToken(): string {
  if (token === null) token = randomBytes(32).toString('hex');
  return token;
}

/**
 * The environment for a mitmdump child that runs the capture addon: the
 * parent's environment, unbuffered Python output, and the bridge secret.
 * Any DARKRIDE_BRIDGE_TOKEN already in the parent's environment is replaced.
 */
export function bridgeChildEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONUNBUFFERED: '1', [BRIDGE_TOKEN_ENV]: getBridgeToken() };
}

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/**
 * True when `presented` is exactly `expected`, compared in constant time.
 * False for a missing, empty, repeated (array) or wrong value, and false when
 * no secret is configured, so a misconfiguration fails closed.
 */
export function bridgeTokenMatches(presented: unknown, expected: string | null | undefined): boolean {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  if (typeof presented !== 'string' || presented.length === 0) return false;
  // Hash both sides so the compare is fixed-length; timingSafeEqual throws on
  // buffers of different lengths.
  return timingSafeEqual(digest(presented), digest(expected));
}
