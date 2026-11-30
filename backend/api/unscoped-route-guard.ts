/**
 * Express routes that sit outside `registerEndpoint` and declare no scope
 * (plugin `ctx.routes`, plugin file serving) follow the same rule as an
 * unscoped registered endpoint: browser sessions pass, API keys and OAuth
 * tokens need `core.admin:*` (`mayReachUnscoped`).
 */
import { METHODS } from 'http';
import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { mayReachUnscoped } from '../auth/bearer';

export function requireUnscopedAccess(req: Request, res: Response, next: NextFunction): void {
  if (!mayReachUnscoped(req.authUser)) {
    res.status(403).json({ success: false, error: 'Insufficient scope' });
    return;
  }
  next();
}

/** Every verb Express routes (`router.get`, `router.propfind`, …) plus `all`. */
const ROUTE_METHODS: ReadonlySet<string> = new Set([...METHODS.map((m) => m.toLowerCase()), 'all']);

function isPath(arg: unknown): boolean {
  if (typeof arg === 'string' || arg instanceof RegExp) return true;
  return Array.isArray(arg) && arg.length > 0 && arg.every((a) => typeof a === 'string' || a instanceof RegExp);
}

/**
 * Wrap path-less middleware so a caller who may not reach unscoped targets
 * skips it (`next()`) and falls through to the rest of the app. Error
 * handlers (four arguments) are left as they are: they only see errors.
 */
function skipUnlessAllowed(handler: unknown): unknown {
  if (Array.isArray(handler)) return handler.map(skipUnlessAllowed);
  if (typeof handler !== 'function' || handler.length === 4) return handler;
  const h = handler as RequestHandler;
  return (req: Request, res: Response, next: NextFunction) =>
    (mayReachUnscoped(req.authUser) ? h(req, res, next) : next());
}

/**
 * A view of `router` for plugin `ctx.routes`. Every route registered through
 * it, under every HTTP verb, `route()` and path-scoped `use()`, answers 403
 * to a caller who may not reach unscoped targets. Path-less `use()`
 * middleware, sub-routers and `param()` callbacks are skipped for that
 * caller, so they never handle its requests.
 */
export function guardedRouter(router: Router): Router {
  return new Proxy(router, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      if (ROUTE_METHODS.has(prop)) {
        return (path: unknown, ...handlers: unknown[]) => {
          (value as any).call(target, path, requireUnscopedAccess, ...handlers);
          return receiver;
        };
      }
      if (prop === 'use') {
        return (...args: unknown[]) => {
          if (isPath(args[0])) (value as any).call(target, args[0], requireUnscopedAccess, ...args.slice(1));
          else (value as any).apply(target, args.map(skipUnlessAllowed));
          return receiver;
        };
      }
      if (prop === 'param') {
        // Param callbacks run before a route's own handlers, so they get the same skip.
        return (name: unknown, fn: unknown) => {
          const cb = fn as (req: Request, res: Response, next: NextFunction, value: unknown, name: unknown) => unknown;
          (value as any).call(target, name, (req: Request, res: Response, next: NextFunction, v: unknown, n: unknown) =>
            (mayReachUnscoped(req.authUser) ? cb(req, res, next, v, n) : next()));
          return receiver;
        };
      }
      if (prop === 'route') {
        return (path: unknown) => (value as any).call(target, path).all(requireUnscopedAccess);
      }
      return value.bind(target);
    },
  });
}
