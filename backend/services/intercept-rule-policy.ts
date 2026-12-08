import type { RequestCaller } from '../auth/request-caller';

/**
 * A `rewrite_url` rule sends every matching live request, with the app's own
 * headers and body, to the URL it names. That is a person's decision to make
 * in the UI: a token (MCP, API key) or server-minted key may not create or
 * change one. Pass `caller` undefined where no person can be behind the call
 * (the agent tools: the UI uses REST). The addon also drops the app's
 * credential headers whenever a rule moves a request to another origin.
 */
export function rewriteUrlRefusal(actions: unknown, caller: RequestCaller | undefined): string | null {
  let list: unknown = actions;
  if (typeof actions === 'string') {
    try {
      list = JSON.parse(actions);
    } catch {
      return null; // the route reports the bad JSON
    }
  }
  if (!Array.isArray(list)) return null;
  const rewrites = list.some((a) => {
    const type = a && typeof a === 'object' ? (a as { type?: unknown }).type : undefined;
    return type === 'rewrite_url' || type === 'rewrite-url';
  });
  if (!rewrites) return null;
  if (caller?.via === 'session' && !caller.internal) return null;
  return 'rewrite_url actions send live app requests to another URL; only a signed-in user in the UI may create or change them';
}

/** True when a stored rule's actions (JSON text) include a rewrite_url action. */
export function hasRewriteUrl(actions: unknown): boolean {
  return rewriteUrlRefusal(actions, undefined) !== null;
}
