import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { Server as HttpServer } from 'http';
import { handleWebSocketRestApi } from '../api/api-service';
import { getWebsocketHandler, notifySocketScopesChanged, registerWebsocketEndpoint } from './handlers';
import { createLoggers } from '../logs';
import { scopeMatches } from '../auth/scope-matcher';
import type { SessionManager } from '../auth/session-manager';
import { users } from '../db/schema';
import type { AppDatabase } from '../db/index';
import { isFilteredChannel, getRequiredScopes } from './channel-registry';
import { verifyOrigin, buildDefaultAllowedOrigins, parseAllowedOriginsEnv } from './origin-check';
import { cleanupSocket } from './ai-chat-handlers';
import { authenticateBearer, BEARER_BROADCAST_ALLOW, isBearerVia, mayReachUnscoped, UNSCOPED_DENIED_REPLY, type AuthUser } from '../auth/bearer';
import { wsActionAccessAllowed } from '../api/endpoint-scope-policy';
import { runWithCaller } from '../auth/request-caller';
import { isDeviceSerial } from '../services/adb-exec';

const { log, error } = createLoggers('websocket');

/**
 * Sockets that authenticated with a bearer token. Membership is permanent for
 * the socket's life, so clearing `authUser` on revocation can never widen
 * what the socket receives.
 */
const bearerSockets = new WeakSet<object>();

/**
 * A socket authenticated by API key or OAuth token that may not reach targets
 * declaring no scope (see `mayReachUnscoped`). Fails closed once `authUser`
 * is cleared.
 */
function isRestrictedSocket(socket: any): boolean {
  const authUser = socket?.authUser;
  const bearer = (socket && bearerSockets.has(socket)) || isBearerVia(authUser?.via);
  if (!bearer) return false;
  return !authUser || !mayReachUnscoped(authUser);
}

/** May this restricted socket receive an unfiltered broadcast of this type? Fails closed once `authUser` is cleared. */
function restrictedMayReceive(socket: any, channelType: string | null): boolean {
  if (channelType === null || !BEARER_BROADCAST_ALLOW.has(channelType)) return false;
  const scope = BEARER_BROADCAST_ALLOW.get(channelType);
  if (!scope) return true;
  const scopes: Set<string> | undefined = socket?.authUser?.effectiveScopes;
  return !!scopes && scopeMatches(scopes, scope);
}

registerWebsocketEndpoint('__ws:subscribe', (message: any, socket: any) => {
  const channels: string[] = Array.isArray(message.channels) ? message.channels : [];
  const subs: Set<string> = socket.subscriptions ?? (socket.subscriptions = new Set());
  const authUser = socket.authUser;
  const restricted = isRestrictedSocket(socket);
  for (const ch of channels) {
    if (typeof ch !== 'string' || ch.length === 0) continue;
    const required = getRequiredScopes(ch);
    // A restricted socket only joins channels that declare a scope. Silent, like the scope denial below.
    if (restricted && required.length === 0) {
      log(`ws subscribe denied: bearer user=${authUser?.username ?? '?'} channel=${ch} declares no scope`);
      continue;
    }
    if (required.length > 0) {
      if (!authUser) {
        log(`ws subscribe denied: no auth, channel=${ch}`);
        continue;
      }
      const missing = required.filter((s) => !scopeMatches(authUser.effectiveScopes, s));
      if (missing.length > 0) {
        log(`ws subscribe denied: user=${authUser.username ?? '?'} channel=${ch} missing=${missing.join(',')}`);
        continue;
      }
    }
    subs.add(ch);
  }
});

registerWebsocketEndpoint('__ws:unsubscribe', (message: any, socket: any) => {
  const channels: string[] = Array.isArray(message.channels) ? message.channels : [];
  const subs: Set<string> | undefined = socket.subscriptions;
  if (!subs) return;
  for (const ch of channels) {
    if (typeof ch === 'string') subs.delete(ch);
  }
});

const connectedClients = new Set<WebSocket>();
let wss: WebSocketServer | null = null;

// Startup progress tracking
let currentStartupPhase: 'initializing' | 'preparing_python' | 'starting_services' | 'ready' = 'initializing';
let currentStartupMessage = 'Initializing...';

export function setStartupPhase(
  phase: typeof currentStartupPhase,
  message: string,
): void {
  currentStartupPhase = phase;
  currentStartupMessage = message;
  broadcastToAll({
    type: 'startup-progress',
    phase,
    message,
  });
}

export function isServerReady(): boolean {
  return currentStartupPhase === 'ready';
}

function parseCookies(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const pair of cookieHeader.split(';')) {
    const [name, ...rest] = pair.trim().split('=');
    if (name) cookies[name] = rest.join('=');
  }
  return cookies;
}

export function setupWebSocket(
  server: HttpServer,
  sessionManager?: SessionManager,
  db?: AppDatabase,
  opts?: { allowedOrigins?: string[]; bearerRevalidateMs?: number; heartbeatMs?: number },
): WebSocketServer {
  const bearerRevalidateMs = opts?.bearerRevalidateMs ?? 60_000;
  const heartbeatMs = opts?.heartbeatMs ?? 10_000;
  // CSWSH defence: reject WS upgrades from non-allow-listed Origins. See
  // origin-check.ts for the threat model. Default allowlist covers same-host
  // + Vite dev origin; operators can extend via WEBSOCKET_ALLOWED_ORIGINS.
  const envOrigins = parseAllowedOriginsEnv(process.env.WEBSOCKET_ALLOWED_ORIGINS);
  const defaultOrigins = buildDefaultAllowedOrigins(
    process.env.HOST || '127.0.0.1',
    parseInt(process.env.PORT || '3000', 10),
  );
  const allowedOrigins = opts?.allowedOrigins ?? [...defaultOrigins, ...envOrigins];

  // Use noServer mode so the upgrade event is handled by our shared router
  // below, keeping all path dispatch in one place.
  wss = new WebSocketServer({ noServer: true });

  // Shared upgrade router: a single 'upgrade' listener dispatches to the
  // right WSS instance based on the request path.
  const routes = new Map<string, WebSocketServer>([['/ws', wss]]);

  server.on('upgrade', (req, socket, head) => {
    // Origin allow-list check (CSWSH defence) — was previously handled by
    // the verifyClient callback in the WSS constructor options.
    if (!verifyOrigin(req.headers.origin, allowedOrigins)) {
      log(`ws upgrade rejected: disallowed origin "${req.headers.origin}" — add it to WEBSOCKET_ALLOWED_ORIGINS env var to allow (current allowlist: ${allowedOrigins.join(',') || '(empty=disabled)'})`);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const path = (req.url ?? '/').split('?')[0];
    const target = routes.get(path);
    if (!target) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    target.handleUpgrade(req, socket, head, (ws) => {
      target.emit('connection', ws, req);
    });
  });

  wss.on('connection', (socket: WebSocket, req) => {
    // Authenticate the WebSocket connection: session cookie first, then an
    // Authorization bearer token (API key or OAuth access token).
    const cookieHeader = req.headers.cookie || '';
    const cookies = parseCookies(cookieHeader);
    const sessionId = cookies.darkride_sid;

    if (sessionId && sessionManager) {
      const session = sessionManager.validate(sessionId);
      if (session) {
        (socket as any).authUser = {
          userId: session.userId,
          username: session.username,
          effectiveScopes: new Set(session.scopes),
          sessionId: session.id,
          via: 'session' as const,
        } satisfies AuthUser;
      }
    }

    // The header stays in this closure for re-validation. It is never put on
    // the socket, where a handler could echo it back.
    let bearerHeader: string | undefined;
    if (!(socket as any).authUser && db) {
      const result = authenticateBearer(db, req.headers.authorization);
      if (result && !result.ok) {
        log(`ws bearer auth rejected: ${result.error}`);
        socket.close(4001, result.error);
        return;
      }
      if (result && result.ok) {
        (socket as any).authUser = result.authUser;
        bearerSockets.add(socket);
        bearerHeader = req.headers.authorization;
      }
    }

    // If no auth, check if auth is required (users table has entries)
    if (!(socket as any).authUser && db) {
      const hasUsers = db.select({ id: users.id }).from(users).limit(1).get();
      if (hasUsers) {
        socket.close(4001, 'Authentication required');
        return;
      }
    }

    connectedClients.add(socket);
    (socket as any).subscriptions = new Set<string>();
    log(`Client connected (${connectedClients.size} total)`);

    // Send current startup state immediately
    socket.send(JSON.stringify({
      type: 'startup-progress',
      phase: currentStartupPhase,
      message: currentStartupMessage,
    }));

    // Heartbeat (every socket): ping each period; a socket that misses two
    // pongs in a row is terminated, so a phone that drops off the network
    // without a close frame does not hold its streams open.
    let missedPongs = 0;
    socket.on('pong', () => { missedPongs = 0; });
    const heartbeat = setInterval(() => {
      if (missedPongs >= 2) {
        log(`Terminating unresponsive client (${missedPongs} missed pongs)`);
        socket.terminate();
        return;
      }
      missedPongs++;
      try { socket.ping(); } catch { /* socket already closing */ }
    }, heartbeatMs);
    heartbeat.unref();

    // Re-validation (bearer sockets only): a revoked, expired or disabled
    // credential is cut off within one period; narrowed scopes take effect.
    let revalidate: ReturnType<typeof setInterval> | null = null;
    if (bearerHeader !== undefined && db) {
      const header = bearerHeader;
      revalidate = setInterval(() => {
        let result: ReturnType<typeof authenticateBearer>;
        try {
          result = authenticateBearer(db, header);
        } catch (err: any) {
          error(`ws bearer re-validation failed: ${err?.message ?? String(err)}`);
          result = { ok: false, error: 'Authentication required' };
        }
        if (!result || !result.ok) {
          const reason = result && !result.ok ? result.error : 'Authentication required';
          log(`ws bearer re-validation closed socket: ${reason}`);
          stopTimers();
          (socket as any).authUser = undefined;
          (socket as any).subscriptions?.clear();
          socket.close(4001, reason);
          return;
        }
        (socket as any).authUser = result.authUser;
        // Let handlers drop what the scope set no longer covers (stream viewers).
        notifySocketScopesChanged(socket, result.authUser.effectiveScopes);
        // Drop subscriptions the narrowed scope set no longer covers.
        const subs: Set<string> | undefined = (socket as any).subscriptions;
        if (subs) {
          for (const ch of subs) {
            const required = getRequiredScopes(ch);
            const unscopedDenied = required.length === 0 && !mayReachUnscoped(result.authUser);
            if (unscopedDenied || required.some((sc) => !scopeMatches(result.authUser.effectiveScopes, sc))) {
              subs.delete(ch);
            }
          }
        }
      }, bearerRevalidateMs);
      revalidate.unref();
    }

    function stopTimers(): void {
      clearInterval(heartbeat);
      if (revalidate) clearInterval(revalidate);
      revalidate = null;
    }

    const onMessage = async (data: RawData): Promise<void> => {
      // After a close (e.g. a revoked key) the peer can still send frames
      // until the close handshake completes. Ignore them.
      if (socket.readyState !== WebSocket.OPEN) return;
      let message: any;
      try {
        message = JSON.parse(data.toString());
      } catch {
        socket.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
        return;
      }

      const action = message.action;
      if (!action) {
        socket.send(JSON.stringify({ type: 'error', error: 'Missing action field' }));
        return;
      }

      // A restricted bearer socket may only call actions that declare a scope
      // (checked below) or are listed in endpoint-scope-policy.ts. `restapi`
      // runs the HTTP endpoint's own checks.
      if (isRestrictedSocket(socket)) {
        const declared = getWebsocketHandler(action)?.requires;
        if (!wsActionAccessAllowed(action, declared, (socket as any).authUser)) {
          socket.send(JSON.stringify(UNSCOPED_DENIED_REPLY));
          return;
        }
      }

      if (action === 'restapi') {
        await handleWebSocketRestApi(
          message.method || 'GET',
          message.path || '/',
          message.body,
          message.id || '',
          socket,
          (socket as any).authUser,
        );
        return;
      }

      // A device id reaches adb and device shells: refuse any that is not a plain serial or UDID.
      const wsDeviceId = message.deviceId;
      if (wsDeviceId !== undefined && wsDeviceId !== null && wsDeviceId !== '' && !isDeviceSerial(wsDeviceId)) {
        socket.send(JSON.stringify({ type: 'error', error: 'Invalid device id' }));
        return;
      }

      // Route to registered WebSocket-only handlers
      const entry = getWebsocketHandler(action);
      if (entry) {
        // Check scope requirements
        if (entry.requires && entry.requires.length > 0) {
          const authUser = (socket as any).authUser;
          if (!authUser) {
            socket.send(JSON.stringify({ type: 'error', error: 'Authentication required' }));
            return;
          }
          const missing = entry.requires.filter((s: string) => !scopeMatches(authUser.effectiveScopes, s));
          if (missing.length > 0) {
            socket.send(JSON.stringify({ type: 'error', error: 'Insufficient scope', required: entry.requires, missing }));
            return;
          }
        }
        try {
          await entry.handler(message, socket);
        } catch (err: any) {
          error(`WebSocket handler error for action "${action}": ${err.message}`);
        }
      } else {
        socket.send(JSON.stringify({ type: 'error', error: `Unknown action: ${action}` }));
      }
    };
    // Handlers run with the socket's identity as the current caller (see request-caller.ts).
    // A token socket whose identity was cleared stays a restricted token caller.
    const callerOf = () => (socket as any).authUser
      ?? (bearerSockets.has(socket) ? { via: 'apikey', effectiveScopes: new Set<string>() } : undefined);
    socket.on('message', (data) => runWithCaller(callerOf(), () => onMessage(data)));

    socket.on('close', () => {
      stopTimers();
      cleanupSocket(socket);
      connectedClients.delete(socket);
      log(`Client disconnected (${connectedClients.size} total)`);
    });

    socket.on('error', (err) => {
      error(`WebSocket error: ${err.message}`);
      stopTimers();
      cleanupSocket(socket);
      connectedClients.delete(socket);
    });
  });

  log('WebSocket server initialized');
  return wss;
}

export function getConnectedClients(): Set<WebSocket> {
  return connectedClients;
}

type BroadcastListener = (message: any) => void;
const broadcastListeners: BroadcastListener[] = [];

export function onBroadcast(listener: BroadcastListener): () => void {
  broadcastListeners.push(listener);
  return () => {
    const idx = broadcastListeners.indexOf(listener);
    if (idx >= 0) broadcastListeners.splice(idx, 1);
  };
}

export function broadcastToAll(message: Record<string, any>): void {
  const channelType = typeof message?.type === 'string' ? message.type : null;
  const filtered = channelType !== null && isFilteredChannel(channelType);
  const data = JSON.stringify(message);

  for (const client of connectedClients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (filtered) {
      const subs = (client as any).subscriptions as Set<string> | undefined;
      if (!subs || !subs.has(channelType as string)) continue;
    } else if (isRestrictedSocket(client) && !restrictedMayReceive(client, channelType)) {
      // Restricted token sockets get only the allow-list, each type behind its scope.
      continue;
    }
    client.send(data);
  }
  // Notify in-process listeners (e.g., notification service) — these are
  // never filtered; they're internal consumers, not WS clients.
  for (const listener of broadcastListeners) {
    try { listener(message); } catch (err: any) { error(`Broadcast listener error: ${err.message}`); }
  }
}

export function getWebSocketServer(): WebSocketServer | null {
  return wss;
}
