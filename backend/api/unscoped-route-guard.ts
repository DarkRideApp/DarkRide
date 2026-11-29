/**
 * Express routes that sit outside `registerEndpoint` and declare no scope
 * (plugin `ctx.routes`, plugin file serving) follow the same rule as an
 * unscoped registered endpoint: browser sessions pass, API keys and OAuth
 * tokens need `core.admin:*` (`mayReachUnscoped`).
 */
import type { NextFunction, Request, Response, Router } from 'express';
import { mayReachUnscoped } from '../auth/bearer';

export function requireUnscopedAccess(req: Request, res: Response, next: NextFunction): void {
  if (!mayReachUnscoped(req.authUser)) {
    res.status(403).json({ success: false, error: 'Insufficient scope' });
    return;
  }
  next();
}

const ROUTE_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'all', 'options', 'head']);

function isPathArg(arg: unknown): boolean {
  return typeof arg === 'string' || arg instanceof RegExp || Array.isArray(arg);
}

/**
 * A view of `router` that puts `requireUnscopedAccess` in front of every
 * route registered through it. Path-less `use(fn)` middleware is passed
 * through unchanged: it is not a target of its own.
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
          if (isPathArg(args[0])) (value as any).call(target, args[0], requireUnscopedAccess, ...args.slice(1));
          else (value as any).apply(target, args);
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
