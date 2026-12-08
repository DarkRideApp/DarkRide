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

/**
 * A path glob an agent tool may set (intercept rules and armed holds), or the
 * reason it may not. The proxy matches the glob against the live path, and a
 * rule that fires shows it (its actions, `matchedRules`, a held flow). A glob
 * that mixes a wildcard with literal characters inside one segment
 * (`/reset/eyJh*`) would test a guess at a token in that segment one
 * character at a time. So `*` may stand only for a whole segment
 * (`/v1/*` + `/confirm`) or as a trailing `/*`, and `?` and `[` are refused.
 * Anything after a `?` or `#` counts as part of the last segment.
 */
export function agentPathGlobRefusal(path: unknown, field: string): string | null {
  if (path === undefined || path === null || path === '') return null;
  if (typeof path !== 'string') return `${field} must be a string`;
  if (path.includes('?') || path.includes('[')) {
    return `${field} may not use ? or [ here; use * for a whole path segment`;
  }
  const segments = path.split('/');
  if (segments.some((seg) => seg.includes('*') && seg !== '*')) {
    return `${field} may use * only as a whole path segment (for example /v1/*/confirm or /v1/orders/*); ` +
      'a wildcard mixed with other characters in a segment is only available to a signed-in user in the UI';
  }
  return null;
}

/**
 * Matchers an agent tool may not set on an intercept rule. The proxy tests
 * `matchHeader: "Name: <glob>"` against the live header value and
 * `matchBody` as a substring of the live body, and a matching rule's actions
 * (and `matchedRules` on the captured row) show whether it fired. An agent
 * that may not read a header or body field in clear could otherwise read it
 * by trying one guess per rule. So the agent tools take a header NAME only
 * (fires when the header is present), no body substring, and a path glob
 * whose wildcards stand for whole segments (agentPathGlobRefusal). A person
 * sets any matcher in the UI, over REST, as before.
 *
 * Returns the refusal message, or null when the matchers are allowed.
 */
export function agentMatcherRefusal(params: {
  matchHeader?: unknown;
  matchBody?: unknown;
  matchPath?: unknown;
  matchHostname?: unknown;
}): string | null {
  const { matchHeader, matchBody, matchPath, matchHostname } = params;
  if (matchHeader !== undefined && matchHeader !== null && typeof matchHeader !== 'string') {
    return 'matchHeader must be a header name (a string)';
  }
  if (typeof matchHeader === 'string' && matchHeader.includes(':')) {
    return 'matchHeader takes a header name only here (the rule fires when the header is present); ' +
      'matching on a header value is only available to a signed-in user in the UI';
  }
  if (matchBody !== undefined && matchBody !== null && matchBody !== '') {
    return 'matchBody is only available to a signed-in user in the UI';
  }
  if (matchHostname !== undefined && matchHostname !== null && typeof matchHostname !== 'string') {
    return 'matchHostname must be a string';
  }
  return agentPathGlobRefusal(matchPath, 'matchPath');
}

/**
 * Why an agent tool may not change or switch a stored rule a person made
 * with a header-value or body matcher, or null when it may. Changing such a
 * rule's actions, or turning it on, would let the agent observe a matcher it
 * could not have written itself.
 */
export function storedMatcherRefusal(rule: { matchHeader?: unknown; matchBody?: unknown }): string | null {
  const headerValue = typeof rule.matchHeader === 'string' && rule.matchHeader.includes(':');
  const body = typeof rule.matchBody === 'string' && rule.matchBody !== '';
  return headerValue || body
    ? 'This rule matches on a header value or body text; only a signed-in user in the UI may change it or turn it on or off'
    : null;
}
