import type { WebSocket } from 'ws';

type WebSocketHandler = (message: any, socket: WebSocket) => void | Promise<void>;

interface WsEndpointEntry {
  handler: WebSocketHandler;
  requires?: string[];
}

const wsHandlers = new Map<string, WsEndpointEntry>();

export function registerWebsocketEndpoint(
  actionId: string,
  handler: WebSocketHandler,
  opts?: { requires?: string[] },
): void {
  wsHandlers.set(actionId, { handler, requires: opts?.requires });
}

export function getWebsocketHandler(actionId: string): WsEndpointEntry | undefined {
  return wsHandlers.get(actionId);
}

export function clearWebsocketHandlers(): void {
  wsHandlers.clear();
}

type ScopesChangedListener = (socket: WebSocket, effectiveScopes: Set<string>) => void;
const scopesChangedListeners = new Set<ScopesChangedListener>();

/**
 * Called after a token socket's re-validation gives it a (possibly narrower)
 * scope set, so handlers can drop what the socket may no longer hold.
 * Returns an unsubscribe function.
 */
export function onSocketScopesChanged(listener: ScopesChangedListener): () => void {
  scopesChangedListeners.add(listener);
  return () => { scopesChangedListeners.delete(listener); };
}

export function notifySocketScopesChanged(socket: WebSocket, effectiveScopes: Set<string>): void {
  for (const listener of scopesChangedListeners) listener(socket, effectiveScopes);
}
