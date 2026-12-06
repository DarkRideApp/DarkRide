import type { Request, Response } from 'express';
import type { ToolCaller } from './ai-tools';
import { InsufficientScopeError, runWithCaller } from '../auth/request-caller';

/**
 * Helpers for running a registered REST handler in process, on behalf of an
 * MCP caller, without going back out through HTTP. Shared by
 * `darkride_api_get` (api-get-tool.ts) and the route-backed tools
 * (route-tools.ts).
 *
 * The fake request carries only what a plain JSON handler reads: method,
 * path, params, query, body and the caller as `authUser`. The fake response
 * supports json/send/status/end and harmless header setters; anything else
 * (sendFile, write, pipe, redirect, cookie) throws, and the caller reports
 * that as a 500 naming the method, so a streaming or file route fails loudly
 * instead of hanging.
 */

export interface ShapedBody {
  body: unknown;
  /** Set when the body was cut to the limit. */
  truncated?: true;
  /** Length of the full body in characters; set only when truncated. */
  totalChars?: number;
}

/** Cap a body for the caller. Binary is replaced; oversize text/JSON is cut. */
export function shapeBody(data: unknown, maxChars: number): ShapedBody {
  if (data === undefined || data === null) return { body: null };
  if (Buffer.isBuffer(data)) return { body: `[binary body omitted: ${data.length} bytes]` };

  let text: string;
  if (typeof data === 'string') {
    text = data;
  } else {
    try {
      text = JSON.stringify(data);
    } catch {
      return { body: '[body could not be serialised]' };
    }
  }

  if (text.length <= maxChars) return { body: data };
  return {
    body: `${text.slice(0, maxChars)}\n[truncated: showing ${maxChars} of ${text.length} characters]`,
    truncated: true,
    totalChars: text.length,
  };
}

/**
 * A Response stand-in that records status and body. `label` names the tool in
 * the error thrown for an unsupported method.
 */
export function captureResponse(finish: (status: number, data: unknown) => void, label: string): Response {
  let status = 200;
  let finished = false;
  const done = (data: unknown) => {
    if (finished) return;
    finished = true;
    finish(status, data);
  };

  const res: Record<string | symbol, unknown> = {
    locals: {},
    get statusCode() { return status; },
    set statusCode(v: number) { status = v; },
    get headersSent() { return finished; },
    status(code: number) { status = code; return proxy; },
    sendStatus(code: number) { status = code; done(String(code)); return proxy; },
    json(data: unknown) { done(data); return proxy; },
    send(data: unknown) { done(data); return proxy; },
    end(data?: unknown) { done(data); return proxy; },
    set() { return proxy; },
    setHeader() { return proxy; },
    header() { return proxy; },
    type() { return proxy; },
    contentType() { return proxy; },
    append() { return proxy; },
    vary() { return proxy; },
    get() { return undefined; },
    getHeader() { return undefined; },
  };

  const proxy: Response = new Proxy(res, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return () => {
        throw new Error(`res.${prop}() is not supported by ${label}`);
      };
    },
  }) as unknown as Response;
  return proxy;
}

export interface FakeRequestInput {
  method: string;
  path: string;
  query: Record<string, string>;
  params: Record<string, string>;
  body?: unknown;
  caller: ToolCaller;
}

/** The request a handler sees. Headers are empty: no cookie, CSRF token or host is forwarded. */
export function buildRequest(input: FakeRequestInput): Request {
  const qs = new URLSearchParams(input.query).toString();
  const url = qs ? `${input.path}?${qs}` : input.path;
  const { caller } = input;
  return {
    method: input.method,
    path: input.path,
    url,
    originalUrl: url,
    baseUrl: '',
    params: input.params,
    query: input.query,
    body: input.body ?? {},
    headers: {},
    get: () => undefined,
    header: () => undefined,
    authUser: {
      userId: caller.userId,
      username: caller.username,
      via: caller.via,
      effectiveScopes: new Set(caller.effectiveScopes),
      ...(caller.internal ? { internal: true } : {}),
    },
  } as unknown as Request;
}

export type HandlerOutcome =
  | { kind: 'done'; status: number; data: unknown }
  | { kind: 'timeout' }
  | { kind: 'threw'; message: string; insufficientScope: boolean };

/**
 * Run a handler against a fake request and wait for its answer, at most
 * `timeoutMs`. A timed-out handler is NOT stopped: it keeps running, so a
 * caller must not report a timeout as a failure that is safe to retry.
 */
export async function runHandler(
  handler: (req: Request, res: Response) => void | Promise<void>,
  req: Request,
  timeoutMs: number,
  label: string,
): Promise<HandlerOutcome> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<HandlerOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
      const res = captureResponse((status, data) => resolve({ kind: 'done', status, data }), label);
      Promise.resolve()
        // As the HTTP auth middleware does, so code that asks currentCaller() sees this caller.
        .then(() => runWithCaller((req as any).authUser, () => handler(req, res)))
        // The HTTP wrapper answers 403 for InsufficientScopeError and 500 for anything else; keep that split.
        .catch((err: any) => resolve({
          kind: 'threw',
          message: err?.message || 'Internal Server Error',
          insufficientScope: err instanceof InsufficientScopeError,
        }));
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Reject query objects that are not flat string/number/boolean maps. */
export function normaliseQuery(query: unknown): Record<string, string> {
  if (query === undefined || query === null) return {};
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new Error('query must be an object of string, number or boolean values');
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`query key not allowed: ${key}`);
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error(`query value for "${key}" must be a string, number or boolean`);
    }
    out[key] = String(value);
  }
  return out;
}
