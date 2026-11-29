/**
 * The identity of whoever started the current piece of work, carried
 * through async calls with AsyncLocalStorage. The HTTP auth middleware and
 * the WebSocket dispatcher set it, so code that has no request in hand (a
 * plugin's `ctx.ai.forUser`, the AI agent factory) can still apply the
 * caller rules. Work started outside a request (jobs, startup) has none.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { mayReachUnscoped } from './bearer';

export interface RequestCaller {
  via?: string;
  effectiveScopes?: Set<string>;
  internal?: boolean;
}

const storage = new AsyncLocalStorage<RequestCaller | undefined>();

/** Run `fn` with `caller` as the current caller. */
export function runWithCaller<T>(caller: RequestCaller | undefined, fn: () => T): T {
  return storage.run(caller, fn);
}

/** The current caller, or undefined outside a request. */
export function currentCaller(): RequestCaller | undefined {
  return storage.getStore();
}

/** Thrown when the current caller may not do something; dispatchers answer 403. */
export class InsufficientScopeError extends Error {
  readonly status = 403;
  constructor() {
    super('Insufficient scope');
    this.name = 'InsufficientScopeError';
  }
}

/**
 * An AI run acts with its owner's full scope set, so a token caller may start
 * one only when it may reach targets that declare no scope (`core.admin:*`).
 */
export function mayStartAiRun(caller: RequestCaller | undefined = currentCaller()): boolean {
  return mayReachUnscoped(caller);
}

export function assertMayStartAiRun(): void {
  if (!mayStartAiRun()) throw new InsufficientScopeError();
}

/**
 * Run `fn` with no current caller. For work started inside a request that
 * outlives it and serves others (a shared stream, a queue drain, a timer),
 * so that work never acts as whoever happened to start it.
 */
export function runOutsideCaller<T>(fn: () => T): T {
  return storage.exit(fn);
}
